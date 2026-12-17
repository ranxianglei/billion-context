// Plugin envelope (discussions/7978) — protocol unit tests: parse/validation
// (P1: malformed is a 400 fault, never a degrade), the append anchor check
// (id-only: the anchor row is NEVER re-sent, owner ruling 2026-11-30), the
// replay fence, and the ack builder.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
    buildAck,
    checkAppendAnchor,
    checkAppendReplay,
    checkBaseMatches,
    checkCreateNotFirst,
    currentBaseRid,
    envelopeGateOn,
    EnvelopeRejectError,
    parseEnvelope,
    type Envelope,
} from "../src/server/envelope.js";
import { _resetStoreForTest, _setStoreForTest } from "../src/persist.js";

const SID = "sess-env-unit";
const entry = (id: string, role: string, text: string) => ({ id, msg: { role, content: text } });

test("parseEnvelope: create with valid entries (v5 — wire messages)", () => {
    const env = parseEnvelope({ v: 1, cmd: "create", entries: [entry("u1", "user", "hi"), entry("a1", "assistant", "yo")] }, SID);
    assert.equal(env.cmd, "create");
    assert.deepEqual(env.ids, ["u1", "a1"]);
    assert.deepEqual(env.entries[0]!.msg, { role: "user", content: "hi" }, "the wire message is carried verbatim");
});

test("parseEnvelope: v5 agentic wire shapes pass", () => {
    const parts: Record<string, unknown> = {
        id: "u1",
        msg: {
            role: "user",
            content: [
                { type: "text", text: "look" },
                { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
        },
    };
    const toolCall: Record<string, unknown> = {
        id: "a1",
        msg: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"x\"}" } }],
        },
    };
    const toolRes: Record<string, unknown> = {
        id: "t1",
        msg: { role: "tool", tool_call_id: "call_1", content: "file body" },
    };
    const thinking: Record<string, unknown> = {
        id: "a2",
        msg: { role: "assistant", content: "done", reasoning_content: "let me see" },
    };
    const env = parseEnvelope({ v: 1, cmd: "create", entries: [parts, toolCall, toolRes, thinking] }, SID);
    assert.deepEqual(env.ids, ["u1", "a1", "t1", "a2"]);
    assert.equal(env.entries.length, 4, "one entry per WIRE ELEMENT — the kernel splits them into cores downstream");
});

test("parseEnvelope: system/developer and core-shaped entries are faults (v5)", () => {
    const cases: { name: string; msg: Record<string, unknown> }[] = [
        { name: "system in entries", msg: { role: "system", content: "you are" } },
        { name: "developer in entries", msg: { role: "developer", content: "you are" } },
        { name: "core-shaped (no content)", msg: { role: "user", text: "hi", contentType: "text" } },
        { name: "assistant without tool_calls and without content", msg: { role: "assistant" } },
        { name: "tool without content", msg: { role: "tool", tool_call_id: "c1" } },
        { name: "missing role", msg: { content: "hi" } },
    ];
    for (const c of cases) {
        assert.throws(
            () => parseEnvelope({ v: 1, cmd: "create", entries: [{ id: "u1", msg: c.msg }] }, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed",
            `${c.name} must throw envelope_malformed`,
        );
    }
    // the system fault says where the system belongs
    assert.throws(
        () => parseEnvelope({ v: 1, cmd: "create", entries: [{ id: "s1", msg: { role: "system", content: "x" } }] }, SID),
        (e: unknown) => e instanceof EnvelopeRejectError && e.message.includes("x_bili_system"),
    );
});

test("parseEnvelope: append = anchorId + only the new entries (no row re-send)", () => {
    const env = parseEnvelope({ v: 1, cmd: "append", anchorId: "u1", entries: [entry("a1", "assistant", "again")] }, SID);
    assert.equal(env.cmd, "append");
    assert.equal(env.anchorId, "u1");
    assert.deepEqual(env.ids, ["a1"], "the anchor id is not in the entry ids — it is a ledger lookup, not an entry");
    assert.equal("seq" in env, false, "the Envelope type has no seq field");
});

test("parseEnvelope: malformed shapes are faults (P1 — never degrade)", () => {
    const good = [entry("u1", "user", "hi")];
    const cases: { name: string; raw: unknown }[] = [
        { name: "not an object", raw: "envelope" },
        { name: "array", raw: [] },
        { name: "null", raw: null },
        { name: "wrong v", raw: { v: 2, cmd: "create", entries: good } },
        { name: "missing v", raw: { cmd: "create", entries: good } },
        { name: "bad cmd", raw: { v: 1, cmd: "patch", entries: good } },
        { name: "entries not an array", raw: { v: 1, cmd: "create", entries: { u1: 1 } } },
        { name: "empty entries", raw: { v: 1, cmd: "create", entries: [] } },
        { name: "entry not an object", raw: { v: 1, cmd: "create", entries: ["u1"] } },
        { name: "entry without id", raw: { v: 1, cmd: "create", entries: [{ msg: { role: "user", content: "hi" } }] } },
        { name: "entry id not a string", raw: { v: 1, cmd: "create", entries: [{ id: 7, msg: { role: "user", content: "hi" } }] } },
        { name: "msg not an object", raw: { v: 1, cmd: "create", entries: [{ id: "u1", msg: "hi" }] } },
        { name: "bad role", raw: { v: 1, cmd: "create", entries: [{ id: "u1", msg: { role: "toolresult", content: "hi" } }] } },
        { name: "reserved-prefix id", raw: { v: 1, cmd: "create", entries: [{ id: "acp_summary_p", msg: { role: "user", content: "hi" } }] } },
        { name: "duplicate id", raw: { v: 1, cmd: "create", entries: [entry("u1", "user", "a"), entry("u1", "assistant", "b")] } },
        { name: "append without anchorId", raw: { v: 1, cmd: "append", entries: good } },
        { name: "append with empty anchorId", raw: { v: 1, cmd: "append", anchorId: "", entries: good } },
    ];
    for (const c of cases) {
        assert.throws(
            () => parseEnvelope(c.raw, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed",
            `${c.name} must throw envelope_malformed`,
        );
    }
});

function fakeEgressStore(maxSeq: number, view: { msgid: string; rid?: number }[], base?: number | null, prefix?: string[] | null): () => void {
    const fake = {
        egressStateMaxSeq: (sid: string) => (sid === SID ? maxSeq : 0),
        egressStateView: (sid: string) => (sid === SID ? view : []),
        // #8753/#8796: the stored base (sessions.egress_base_rid) + the
        // recorded ROW prefix up to a rid. The `prefix` arg is element msgids;
        // each becomes a single-row element (partNum null) — the handshake
        // groups rows into elements itself. Defaults: NULL base (never acked)
        // and a never-recorded rid — existing tests keep their semantics.
        getEgressBaseRid: (sid: string) => (sid === SID ? base ?? null : null),
        setEgressBaseRid: (_sid: string, _rid: number) => undefined,
        egressFlowRowsUpToRid: (sid: string, _rid: number) => (sid === SID ? (prefix == null ? null : prefix.map((msgid, i) => ({ msgid, partNum: null, rid: i + 1 }))) : null),
        // #8815: dropped prefix elements retire through the op machinery; the
        // fake accepts the write (retire effects are pinned on a real store in
        // tests/issue8815-base-handshake-deletion.test.ts).
        egressAppendTurn: () => [],
        closeQuietly: () => undefined, // _resetStoreForTest closes whatever is installed
    };
    const prev = (globalThis as Record<string, unknown>).__envPrevUnset;
    _setStoreForTest({
        egressOpLogStore: () => fake,
        closeQuietly: () => undefined, // _resetStoreForTest closes whatever is installed
        setSessionCommitListener: (_fn: unknown) => undefined,
    } as never);
    return () => { if (prev === undefined) _resetStoreForTest(); else _setStoreForTest(prev as never); };
}

test("checkAppendAnchor: the anchor must be a LIVE ledger row (id lookup, no bytes)", () => {
    const mk = (cmd: "create" | "append", anchorId: string | undefined, ids: string[]): Envelope =>
        ({ cmd, anchorId, ids, entries: ids.map((id) => ({ id, msg: { role: "user", content: "x" } })) });
    const ledger = () => fakeEgressStore(9, [{ msgid: "u1" }, { msgid: "a1" }]);
    let restore = ledger();
    try {
        // known anchor passes — the position proof the tail continues from
        checkAppendAnchor(mk("append", "a1", ["u2"]), SID);
    } finally { restore(); }
    restore = ledger();
    try {
        // never recorded → re-anchor (under the 2026-12-15 fence the create
        // recovery is gone: terminal mid-session, new sid)
        assert.throws(() => checkAppendAnchor(mk("append", "u9", ["u2"]), SID), (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor");
    } finally { restore(); }
    restore = fakeEgressStore(99, []);
    try {
        // empty ledger (fresh session must not append) → re-anchor
        assert.throws(() => checkAppendAnchor(mk("append", "u1", ["u2"]), SID), (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor");
    } finally { restore(); }
    restore = fakeEgressStore(9, [{ msgid: "u1" }]);
    try {
        // create never anchor-checks
        checkAppendAnchor(mk("create", undefined, ["u1", "a1"]), SID);
    } finally { restore(); _resetStoreForTest(); }
});

test("currentBaseRid: the rid of the LAST non-system view row, not the max (#8718)", () => {
    // the system carrier (rid 0) is excluded; the last conversation row's rid
    // wins even when a fold carrier at the FRONT holds a higher rid.
    let restore = fakeEgressStore(9, [
        { msgid: "acp_summary_b1", rid: 50 }, // fold carrier at the front, max rid
        { msgid: "u1", rid: 1 },
        { msgid: "a1", rid: 2 },
        { msgid: "egress-system", rid: 0 },
    ]);
    try {
        assert.equal(currentBaseRid(SID), 2, "the last conversation row's rid, not the fold carrier's max");
    } finally { restore(); _resetStoreForTest(); }
    restore = fakeEgressStore(0, []);
    try {
        assert.equal(currentBaseRid(SID), 0, "empty ledger → base 0");
    } finally { restore(); _resetStoreForTest(); }
    restore = fakeEgressStore(0, [{ msgid: "egress-system", rid: 0 }]);
    try {
        assert.equal(currentBaseRid(SID), 0, "system-only view → base 0");
    } finally { restore(); _resetStoreForTest(); }
});

test("checkBaseMatches: echoed base must equal the server's current base (m02371 restart/fork fence)", () => {
    const mk = (base: number | undefined): Envelope =>
        ({ cmd: "append", anchorId: "a1", base, ids: ["u2"], entries: [{ id: "u2", msg: { role: "user", content: "x" } }] });
    // a live ledger whose current base is 2 (last conversation row rid)
    let restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2);
    try {
        // matching base passes
        checkBaseMatches(mk(2), SID);
    } finally { restore(); }
    restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2);
    try {
        // stale base (restart/fork) → 400 envelope_base_mismatch
        assert.throws(() => checkBaseMatches(mk(1), SID), (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch");
    } finally { restore(); }
    restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2);
    try {
        // a not-yet-upgraded client echoes no base → the check is skipped
        checkBaseMatches(mk(undefined), SID);
    } finally { restore(); _resetStoreForTest(); }
});

test("parseEnvelope: base is parsed when a non-negative integer, else malformed", () => {
    const e = parseEnvelope({ v: 1, cmd: "append", anchorRid: 2, base: 2, entries: [{ id: "u2", msg: { role: "user", content: "x" } }] }, SID);
    assert.equal(e.base, 2);
    const zero = parseEnvelope({ v: 1, cmd: "create", base: 0, entries: [{ id: "u1", msg: { role: "user", content: "x" } }] }, SID);
    assert.equal(zero.base, 0, "base 0 (fresh session) is a valid echo");
    const absent = parseEnvelope({ v: 1, cmd: "create", entries: [{ id: "u1", msg: { role: "user", content: "x" } }] }, SID);
    assert.equal(absent.base, undefined, "no base → undefined (check skipped)");
    // #8753: a NEGATIVE base is a client bug — surfaced as a hard malformed 400,
    // never silently dropped (the echo check would skip and the divergence hide).
    assert.throws(
        () => parseEnvelope({ v: 1, cmd: "create", base: -1, entries: [{ id: "u1", msg: { role: "user", content: "x" } }] }, SID),
        (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed",
    );
});

// ── #8753 ③ / #8796: the "base" handshake resolution. A client with no ack
// sends its whole branch as cmd "base"; the server resolves the continuation
// point in the same request: empty ledger → it IS the create; otherwise the
// branch's id-runs must align with the recorded elements up to the stored
// base (the divergence fence) and the remainder is appended.
test("resolveBaseEnvelope: an empty ledger resolves the handshake into the session's create", () => {
    let restore = fakeEgressStore(0, []);
    try {
        const env = parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("a1", "assistant", "yo")] }, SID);
        assert.equal(env.cmd, "create");
        assert.deepEqual(env.ids, ["u1", "a1"]);
        assert.equal(env.entries.length, 2);
        assert.equal(env.anchorRid, undefined);
    } finally { restore(); }
});

test("resolveBaseEnvelope: an aligned branch resolves into the append of its remainder", () => {
    // stored base = rid 2 (the last recorded element); the recorded prefix is
    // [u1, a1]; the client's whole branch is [u1, a1, u2] → append [u2].
    let restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2, ["u1", "a1"]);
    try {
        const env = parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("a1", "assistant", "yo"), entry("u2", "user", "again")] }, SID);
        assert.equal(env.cmd, "append");
        assert.equal(env.anchorRid, 2, "the anchor is the stored base rid");
        assert.equal(env.anchorId, "a1", "the anchor element's msgid rides along for the pin handoff");
        assert.deepEqual(env.ids, ["u2"]);
        assert.deepEqual(env.entries.map((e) => e.id), ["u2"], "only the remainder past the recorded prefix is appended");
        assert.equal(env.base, undefined, "the resolved append carries no echo — the fence applies to client-shaped appends");
    } finally { restore(); }
});

test("resolveBaseEnvelope: a recorded idless slot ('') matches ANY client id (orphan/h_ degradation)", () => {
    let restore = fakeEgressStore(9, [{ msgid: "", rid: 1 }, { msgid: "a1", rid: 2 }], 2, ["", "a1"]);
    try {
        const env = parseEnvelope({ v: 1, cmd: "base", entries: [entry("tool-xyz", "tool", "r"), entry("a1", "assistant", "yo"), entry("u2", "user", "again")] }, SID);
        assert.equal(env.cmd, "append");
        assert.deepEqual(env.ids, ["u2"]);
    } finally { restore(); }
});

test("resolveBaseEnvelope: a diverged branch is fenced 400 envelope_base_mismatch (restart with stale state / fork)", () => {
    // the recorded prefix is [u1, a1] but the client's branch is [u1, z9, u2]
    // — a1 is gone with no later resync (substituted suffix / truncation):
    // still the hard fence (#8815 boundary: deletion needs a resync).
    let restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2, ["u1", "a1"]);
    try {
        assert.throws(
            () => parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("z9", "assistant", "no"), entry("u2", "user", "again")] }, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
        );
    } finally { restore(); }
    // a branch SHORTER than the recorded prefix (compaction/fork shrink) → 400
    restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2, ["u1", "a1"]);
    try {
        assert.throws(
            () => parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi")] }, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
        );
    } finally { restore(); }
});

test("resolveBaseEnvelope #8815: a dropped element WITH a later resync resolves; insertion and nothing-survives still fence", () => {
    // mid deletion: prefix [u1, a1, u2], branch drops a1 and resyncs on u2.
    let restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }, { msgid: "u2", rid: 3 }], 3, ["u1", "a1", "u2"]);
    try {
        const env = parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("u2", "user", "again"), entry("u3", "user", "more")] }, SID);
        assert.equal(env.cmd, "append");
        assert.equal(env.anchorRid, 3, "anchor is the last consumed element (u2)");
        assert.equal(env.anchorId, "u2");
        assert.deepEqual(env.ids, ["u3"], "the dropped a1 consumed no run");
    } finally { restore(); }
    // insertion before a survivor: a1 still exists later in the branch → 400.
    restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2, ["u1", "a1"]);
    try {
        assert.throws(
            () => parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("z9", "assistant", "no"), entry("a1", "assistant", "yo")] }, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
        );
    } finally { restore(); }
    // nothing survives: a foreign branch on this sid → 400.
    restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2, ["u1", "a1"]);
    try {
        assert.throws(
            () => parseEnvelope({ v: 1, cmd: "base", entries: [entry("z9", "user", "hi")] }, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
        );
    } finally { restore(); }
    // a dropped idless "" slot: the next run belongs to a later element, so
    // the "" is the dropped one and a1 resyncs (wildcard rule).
    restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "", rid: 2 }, { msgid: "a1", rid: 3 }], 3, ["u1", "", "a1"]);
    try {
        const env = parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("a1", "assistant", "yo"), entry("u2", "user", "again")] }, SID);
        assert.equal(env.cmd, "append");
        assert.equal(env.anchorRid, 3);
        assert.equal(env.anchorId, "a1");
        assert.deepEqual(env.ids, ["u2"]);
    } finally { restore(); }
});

test("resolveBaseEnvelope: a NULL stored base falls back to the view-derived base (pre-upgrade sessions)", () => {
    // stored = NULL (never acked since the upgrade) — the handshake still works:
    // the base is derived from the live view (the same walk buildAck uses).
    let restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], null, ["u1", "a1"]);
    try {
        const env = parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("a1", "assistant", "yo"), entry("u2", "user", "again")] }, SID);
        assert.equal(env.cmd, "append");
        assert.equal(env.anchorRid, 2, "the derived base is the last view row's rid");
        assert.deepEqual(env.ids, ["u2"]);
    } finally { restore(); }
});

test("resolveBaseEnvelope: a base rid the flow never recorded is a hard 400 (never guess)", () => {
    let restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }], 7, null);
    try {
        assert.throws(
            () => parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi")] }, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
        );
    } finally { restore(); }
});

test("resolveBaseEnvelope: a full-branch handshake with an empty tail resolves to an empty-tail append (restart after the last ack)", () => {
    // the client restarted AFTER the server recorded its whole branch: the
    // handshake resolves to an empty-tail append — the replay fence's empty-tail
    // exemption lets it re-ack the same boundary (the idempotent retry path).
    let restore = fakeEgressStore(9, [{ msgid: "u1", rid: 1 }, { msgid: "a1", rid: 2 }], 2, ["u1", "a1"]);
    try {
        const env = parseEnvelope({ v: 1, cmd: "base", entries: [entry("u1", "user", "hi"), entry("a1", "assistant", "yo")] }, SID);
        assert.equal(env.cmd, "append");
        assert.equal(env.anchorRid, 2);
        assert.deepEqual(env.ids, []);
        assert.deepEqual(env.entries, []);
    } finally { restore(); }
});

test("parseEnvelope: cmd \"base\" with empty entries is malformed (nothing to resolve)", () => {
    let restore = fakeEgressStore(0, []);
    try {
        assert.throws(
            () => parseEnvelope({ v: 1, cmd: "base", entries: [] }, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed",
        );
    } finally { restore(); }
});

test("checkAppendReplay: full replay re-anchors, partial drift and create pass", () => {
    const mk = (cmd: "create" | "append", anchorId: string | undefined, ids: string[]): Envelope => ({ cmd, anchorId, ids, entries: ids.map((id) => ({ id, msg: { role: "user", content: "x" } })) });
    const ledger = () => fakeEgressStore(9, [{ msgid: "u1" }, { msgid: "a1" }]);
    let restore = ledger();
    try {
        // full replay — every append id already live
        assert.throws(() => checkAppendReplay(mk("append", "a1", ["u1", "a1"]), SID), (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor");
    } finally { restore(); }
    restore = ledger();
    try {
        // partial drift — one new id converges in the content diff
        checkAppendReplay(mk("append", "a1", ["a1", "u2"]), SID);
    } finally { restore(); }
    restore = fakeEgressStore(0, []);
    try {
        // empty ledger passes
        checkAppendReplay(mk("append", "a1", ["a1"]), SID);
    } finally { restore(); }
    restore = fakeEgressStore(99, [{ msgid: "u1" }, { msgid: "a1" }]);
    try {
        // create never fences
        checkAppendReplay(mk("create", undefined, ["u1", "a1"]), SID);
    } finally { restore(); _resetStoreForTest(); }
});

test("checkAppendReplay: a tail that EXTENDS a live element passes (count-granular, #8732)", () => {
    const mk = (ids: string[]): Envelope =>
        ({ cmd: "append", anchorId: "u1", ids, entries: ids.map((id) => ({ id, msg: { role: "user", content: "x" } })) });
    // Ledger: u1 ×1, a1 ×2 — a reply-time-recorded tool step (reasoning + fc).
    let restore = fakeEgressStore(9, [{ msgid: "u1" }, { msgid: "a1" }, { msgid: "a1" }]);
    try {
        // The follow-up tail re-lists a1 with the fn_output items: 3 > 2 —
        // the tail carries a1's next part rows → a new append, not a replay.
        checkAppendReplay(mk(["a1", "a1", "a1"]), SID);
        // A mixed tail still extends: u1 fits (1×1) but a1 overflows.
        checkAppendReplay(mk(["u1", "a1", "a1", "a1"]), SID);
    } finally { restore(); _resetStoreForTest(); }
    // Same ledger, every tail count fits (identical content resent) → replay.
    restore = fakeEgressStore(9, [{ msgid: "u1" }, { msgid: "a1" }, { msgid: "a1" }]);
    try {
        assert.throws(() => checkAppendReplay(mk(["u1", "a1", "a1"]), SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor");
    } finally { restore(); _resetStoreForTest(); }
});

test("parseEnvelope: an EMPTY tail is a valid append (no-growth re-ask, 2026-12-15 fence); create still requires entries", () => {
    // append with entries:[] — the client's no-growth retry ships an empty tail;
    // the server rebuilds the acked prefix, records nothing, re-acks. Must parse.
    const env = parseEnvelope({ v: 1, cmd: "append", anchorRid: 2, anchorId: "u2", entries: [] }, SID);
    assert.equal(env.cmd, "append");
    assert.deepEqual(env.ids, []);
    assert.equal(env.anchorRid, 2);
    assert.equal(env.anchorId, "u2");
    // create with entries:[] is still malformed — create must carry the branch.
    assert.throws(
        () => parseEnvelope({ v: 1, cmd: "create", entries: [] }, SID),
        (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed",
    );
});

test("checkAppendReplay: an EMPTY tail is a no-op, not a replay (2026-12-15 fence)", () => {
    const mk = (cmd: "create" | "append", anchorId: string | undefined, ids: string[]): Envelope =>
        ({ cmd, anchorId, ids, entries: ids.map((id) => ({ id, msg: { role: "user", content: "x" } })) });
    const restore = fakeEgressStore(9, [{ msgid: "u1" }, { msgid: "a1" }]);
    try {
        // ids=[] — there is nothing to replay/fence; the anchor check still applies upstream.
        checkAppendReplay(mk("append", "u1", []), SID);
    } finally { restore(); _resetStoreForTest(); }
});

test("checkCreateNotFirst: create is the first-message bootstrap only (owner ruling 2026-12-15 封死)", () => {
    const mk = (cmd: "create" | "append", anchorId: string | undefined, ids: string[]): Envelope =>
        ({ cmd, anchorId, ids, entries: ids.map((id) => ({ id, msg: { role: "user", content: "x" } })) });
    let restore = fakeEgressStore(0, []);
    try {
        // empty ledger = the session's first message: the bootstrap create passes
        checkCreateNotFirst(mk("create", undefined, ["u1", "a1"]), SID);
    } finally { restore(); }
    restore = fakeEgressStore(9, [{ msgid: "u1" }, { msgid: "a1" }]);
    try {
        // non-empty ledger: a full-branch create is a re-seed of a live ledger — hard 400
        assert.throws(
            () => checkCreateNotFirst(mk("create", undefined, ["u1", "a1", "u2"]), SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_create_not_first",
        );
    } finally { restore(); }
    restore = fakeEgressStore(9, [{ msgid: "u1" }]);
    try {
        // append is untouched by the fence
        checkCreateNotFirst(mk("append", "u1", ["u2"]), SID);
    } finally { restore(); _resetStoreForTest(); }
});

test("checkCreateNotFirst: a ledger holding ONLY the egress-system carrier row is still first-message (A1)", () => {
    const mk = (cmd: "create" | "append", anchorId: string | undefined, ids: string[]): Envelope =>
        ({ cmd, anchorId, ids, entries: ids.map((id) => ({ id, msg: { role: "user", content: "x" } })) });
    // rid 0 is the egress-system carrier (the system prompt) — NOT conversation.
    // A ledger holding only that row has never carried a message, and buildAck
    // returns undefined for it (leaving the client no boundary but `create`), so
    // the fence must treat it as first-message — the SAME criterion as buildAck.
    const restore = fakeEgressStore(0, [{ msgid: "egress-system", rid: 0 }]);
    try {
        checkCreateNotFirst(mk("create", undefined, ["u1", "a1"]), SID);
    } finally { restore(); _resetStoreForTest(); }
});

test("checkCreateNotFirst: no egress store, and an unreadable ledger, cannot prove first-message status — same fault", () => {
    const mk = (cmd: "create" | "append", anchorId: string | undefined, ids: string[]): Envelope =>
        ({ cmd, anchorId, ids, entries: ids.map((id) => ({ id, msg: { role: "user", content: "x" } })) });
    // The egress plane off (no op-log store): the envelope channel cannot exist
    // at all — the fence refuses to GUESS first-message status either way.
    _setStoreForTest({
        egressOpLogStore: () => null,
        closeQuietly: () => undefined,
    } as never);
    try {
        assert.throws(
            () => checkCreateNotFirst(mk("create", undefined, ["u1"]), SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_create_not_first",
            "no egress store must fault, never pass",
        );
    } finally { _resetStoreForTest(); }
    const corrupt = {
        egressStateView: (_sid: string): never => { throw new Error("corrupt view"); },
        closeQuietly: () => undefined,
    };
    _setStoreForTest({
        egressOpLogStore: () => corrupt,
        closeQuietly: () => undefined,
        setSessionCommitListener: (_fn: unknown) => undefined,
    } as never);
    try {
        assert.throws(
            () => checkCreateNotFirst(mk("create", undefined, ["u1"]), SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_create_not_first",
            "an unreadable ledger must fault, never pass",
        );
    } finally { _resetStoreForTest(); }
});

test("buildAck: the bare '<base_rid>' — system rows excluded (#8716: the anchor is the server-issued rid)", () => {
    // maxSeq is 99 (≠ any rid) so this proves the anchor is the rid, not the
    // op_seq page cursor: master's buildAck (which echoed egressStateMaxSeq)
    // would answer "99" here, the rid anchor answers "12".
    const restore = fakeEgressStore(99, [
        { msgid: "egress-system", rid: 9 },
        { msgid: "u1", rid: 10 },
        { msgid: "a1", rid: 11 },
        { msgid: "u2", rid: 12 },
    ]);
    try {
        // base_rid = the last view row's rid (u2 = 12); egress-system excluded
        assert.equal(buildAck(SID), "12");
    } finally {
        restore();
        _resetStoreForTest();
    }
});

test("buildAck: a base rid on an element's PART row is that part row's rid — the element counts once for the base (#8753 ④: no count field)", () => {
    const restore = fakeEgressStore(7, [
        { msgid: "egress-system", rid: 4 },
        { msgid: "u1", rid: 5 },
        { msgid: "u1", rid: 6 }, // the kernel split the element into cores — same element msgid, own rid each
        { msgid: "a1", rid: 7 },
    ]);
    try {
        // base_rid = 7 (the last part row — the split element counts once for the base)
        assert.equal(buildAck(SID), "7");
    } finally {
        restore();
        _resetStoreForTest();
    }
});

test("buildAck: the anchor is the LAST view row's rid, not the max rid — a fold carrier holds the max but sits at the front (#8718)", () => {
    // A fold retired u1..u4 into the carrier (acp_summary_b1). The carrier was
    // dispatched LAST (max rid 13) but inserted where the run was — at the FRONT
    // of the view; the live rows u5..u12 follow. The anchor must be the last view
    // row's rid (u12 = 12) so the next append's rebuilt prefix spans the whole
    // view. Anchoring on the max rid (the carrier) would resolve to index 1 and
    // truncate the prefix to the carrier alone, silently dropping u5..u12.
    // maxSeq is set to 99 (≠ any rid) so this also proves the anchor is the rid,
    // not the op_seq page cursor (master's buildAck would answer "99,...").
    const restore = fakeEgressStore(99, [
        { msgid: "egress-system", rid: 0 },
        { msgid: "acp_summary_b1", rid: 13 }, // carrier: max rid, but FIRST in view order
        { msgid: "u5", rid: 5 },
        { msgid: "u6", rid: 6 },
        { msgid: "u7", rid: 7 },
        { msgid: "u8", rid: 8 },
        { msgid: "u9", rid: 9 },
        { msgid: "u10", rid: 10 },
        { msgid: "u11", rid: 11 },
        { msgid: "u12", rid: 12 }, // last view row → the anchor
    ]);
    try {
        // base_rid = 12 (the last view row u12), NOT 13 (the carrier's max rid)
        assert.equal(buildAck(SID), "12");
    } finally {
        restore();
        _resetStoreForTest();
    }
});

test("buildAck: no store / empty flow -> undefined (no boundary — a fresh session shapes create, a live one keeps its ack)", () => {
    _resetStoreForTest();
    assert.equal(buildAck(SID), undefined);
    const restore = fakeEgressStore(0, []);
    try {
        assert.equal(buildAck(SID), undefined);
    } finally {
        restore();
        _resetStoreForTest();
    }
});

test("envelopeGateOn: egress plane AND the pluginEnvelope feature", () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-gate-"));
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevEnv = process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
    process.env.XDG_CONFIG_HOME = dir;
    try {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
        // #8452 flipped the egress-plane default ON and pluginEnvelope ships
        // percent 100, so ABSENT env now means ON for BOTH gates (the old
        // "plane off dominates" premise is gone).
        assert.equal(envelopeGateOn(SID), true, "both gates absent → both default ON");
        // the egress plane is the MASTER gate: explicitly off → envelope off.
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
        assert.equal(envelopeGateOn(SID), false, "plane explicitly off → envelope off regardless of the feature");
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
        // #8279 GA: pluginEnvelope ships percent 100, so "feature off" is now an
        // EXPLICIT "0" — deleting the env means ON.
        process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "0";
        assert.equal(envelopeGateOn(SID), false, "plane on, feature off (explicit 0)");
        process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
        assert.equal(envelopeGateOn(SID), true, "both on");
    } finally {
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
        if (prevPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevPlane;
        if (prevEnv === undefined) delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE; else process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = prevEnv;
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Fold-aware anchor resolution (resolveAnchorIndex, 2026-12-10 fold-retired-anchor fix). When a
// fold retires the append anchor into a block, the anchor is no longer a live
// row, but the block's summary carrier (acp_summary_<blockId>) sits at the fold
// point in the live view. resolveAnchorIndex maps the anchor to that carrier so
// the append continues from the fold point instead of faulting. checkAppendAnchor
// is the gate that 400'd; rebuildAppendPrefix shares the same resolveAnchorIndex
// call. Pinned here: the fold resolution + every safe-degradation path (a
// corrupt/absent block view, or a block without effectiveMessageIds, degrades to
// the direct -1 answer → envelope_reanchor — NEVER a false resolution).
// ---------------------------------------------------------------------------

/** A fake egress store whose op-log view also carries a block snapshot map
 *  (egressBlockView), so resolveAnchorIndex can resolve a folded anchor.
 *  `flowMsgidByRid` backs the #8716 rid→msgid recovery (the append-only flow
 *  log) so a folded anchor's RID resolves to its original msgid → carrier. */
function fakeEgressStoreWithBlocks(
    view: { msgid: string; rid?: number }[],
    blocks: Map<string, { effectiveMessageIds?: string[] }>,
    opts: { blockViewThrows?: boolean; flowMsgidByRid?: Map<number, string> } = {},
): () => void {
    const fake = {
        egressStateMaxSeq: (sid: string) => (sid === SID ? view.length : 0),
        egressStateView: (sid: string) => (sid === SID ? view : []),
        egressBlockView: (sid: string) => {
            if (opts.blockViewThrows) throw new Error("corrupt block store");
            return sid === SID ? blocks : new Map();
        },
        egressFlowMsgidByRid: (_sid: string, rid: number) => opts.flowMsgidByRid?.get(rid) ?? null,
        closeQuietly: () => undefined,
    };
    _setStoreForTest({
        egressOpLogStore: () => fake,
        closeQuietly: () => undefined,
        setSessionCommitListener: (_fn: unknown) => undefined,
    } as never);
    return () => _resetStoreForTest();
}

const appendEnv = (anchorId: string): Envelope => ({
    cmd: "append",
    anchorId,
    ids: ["u-new"],
    entries: [{ id: "u-new", msg: { role: "user", content: "the next turn" } }],
});

test("checkAppendAnchor: a folded anchor resolves to its block's summary carrier (fold-aware, no 400)", () => {
    // The anchor "folded-anchor" is NOT a live row — a fold retired it into
    // block b1. Block b1's effectiveMessageIds carries it, and the live view
    // holds b1's summary carrier "acp_summary_b1" at the fold point.
    // resolveAnchorIndex maps the anchor → the carrier → the append passes.
    const view = [{ msgid: "egress-system" }, { msgid: "u1" }, { msgid: "acp_summary_b1" }];
    const blocks = new Map([["b1", { effectiveMessageIds: ["folded-anchor", "u1", "more"] }]]);
    const restore = fakeEgressStoreWithBlocks(view, blocks);
    try {
        checkAppendAnchor(appendEnv("folded-anchor"), SID); // must NOT throw
    } finally { restore(); }
});

test("checkAppendAnchor: a folded anchor resolves via its RID → flow-log msgid → block carrier (#8716)", () => {
    // The client anchors on the SERVER-ISSUED rid of a row a fold has retired —
    // the rid is NOT in the live view. resolveAnchorIndexByRid: direct rid
    // lookup misses → egressFlowMsgidByRid recovers the original msgid from the
    // append-only flow log → resolveAnchorIndex maps it → block b1's carrier.
    const view = [{ msgid: "egress-system" }, { msgid: "u1", rid: 2 }, { msgid: "acp_summary_b1", rid: 9 }];
    const blocks = new Map([["b1", { effectiveMessageIds: ["folded-anchor", "u1", "more"] }]]);
    const restore = fakeEgressStoreWithBlocks(view, blocks, { flowMsgidByRid: new Map([[5, "folded-anchor"]]) });
    try {
        const env: Envelope = {
            cmd: "append",
            anchorRid: 5, // the folded row's rid — absent from the live view
            ids: ["u-new"],
            entries: [{ id: "u-new", msg: { role: "user", content: "the next turn" } }],
        };
        checkAppendAnchor(env, SID); // must NOT throw — resolves to the carrier
    } finally { restore(); }
});

test("checkAppendAnchor: a live anchor RID resolves directly (no fold, no flow-log lookup)", () => {
    const view = [{ msgid: "egress-system" }, { msgid: "u1", rid: 2 }, { msgid: "a1", rid: 3 }];
    const blocks = new Map<string, { effectiveMessageIds?: string[] }>();
    const restore = fakeEgressStoreWithBlocks(view, blocks, { flowMsgidByRid: new Map() });
    try {
        const env: Envelope = {
            cmd: "append",
            anchorRid: 3, // live row a1
            ids: ["u2"],
            entries: [{ id: "u2", msg: { role: "user", content: "next" } }],
        };
        checkAppendAnchor(env, SID); // must NOT throw
    } finally { restore(); }
});

test("checkAppendAnchor: an anchor RID that is neither live nor in the flow log faults envelope_reanchor", () => {
    const view = [{ msgid: "egress-system" }, { msgid: "acp_summary_b1", rid: 9 }];
    const blocks = new Map([["b1", { effectiveMessageIds: ["some-other"] }]]);
    const restore = fakeEgressStoreWithBlocks(view, blocks, { flowMsgidByRid: new Map() });
    try {
        const env: Envelope = {
            cmd: "append",
            anchorRid: 77, // never recorded
            ids: ["u-new"],
            entries: [{ id: "u-new", msg: { role: "user", content: "x" } }],
        };
        assert.throws(
            () => checkAppendAnchor(env, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor",
        );
    } finally { restore(); _resetStoreForTest(); }
});

test("checkAppendAnchor: a genuinely absent anchor (not live, not in any block) still faults envelope_reanchor", () => {
    // Never recorded / branch divergence — no block carries it → -1 → 400.
    const view = [{ msgid: "egress-system" }, { msgid: "acp_summary_b1" }];
    const blocks = new Map([["b1", { effectiveMessageIds: ["some-other-anchor"] }]]);
    const restore = fakeEgressStoreWithBlocks(view, blocks);
    try {
        assert.throws(
            () => checkAppendAnchor(appendEnv("never-recorded"), SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor",
        );
    } finally { restore(); _resetStoreForTest(); }
});

test("checkAppendAnchor: a block WITHOUT effectiveMessageIds degrades to envelope_reanchor (never a false resolution)", () => {
    // Pre-#7658 block snapshots carry no effectiveMessageIds → the includes()
    // short-circuits → -1 → the OLD 400. The fix degrades safely (no false
    // resolution), it does not silently invent a position.
    const view = [{ msgid: "egress-system" }, { msgid: "acp_summary_b1" }];
    const blocks = new Map([["b1", {}]]); // no effectiveMessageIds
    const restore = fakeEgressStoreWithBlocks(view, blocks);
    try {
        assert.throws(
            () => checkAppendAnchor(appendEnv("folded-anchor"), SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor",
        );
    } finally { restore(); _resetStoreForTest(); }
});

test("checkAppendAnchor: a corrupt block view (egressBlockView throws) degrades to envelope_reanchor", () => {
    // resolveAnchorIndex wraps egressBlockView in try/catch → a throwing block
    // store degrades to the direct -1 answer → 400, never a crash / false hit.
    const view = [{ msgid: "egress-system" }, { msgid: "acp_summary_b1" }];
    const restore = fakeEgressStoreWithBlocks(view, new Map(), { blockViewThrows: true });
    try {
        assert.throws(
            () => checkAppendAnchor(appendEnv("folded-anchor"), SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_reanchor",
        );
    } finally { restore(); _resetStoreForTest(); }
});

test("checkAppendAnchor: a LIVE anchor wins over the block view (live row preferred, fold resolution not consulted)", () => {
    // The anchor IS a live row (not folded) → resolveAnchorIndex returns the
    // live index immediately; the block view is never consulted (a stale block
    // that also carries the id must not redirect a live anchor).
    const view = [{ msgid: "egress-system" }, { msgid: "live-anchor" }, { msgid: "acp_summary_b1" }];
    const blocks = new Map([["b1", { effectiveMessageIds: ["live-anchor"] }]]);
    const restore = fakeEgressStoreWithBlocks(view, blocks);
    try {
        checkAppendAnchor(appendEnv("live-anchor"), SID); // passes on the live row
    } finally { restore(); }
});
