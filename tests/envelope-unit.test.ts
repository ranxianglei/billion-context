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
    envelopeGateOn,
    envelopeLaneGuard,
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

function fakeEgressStore(maxSeq: number, view: { msgid: string }[]): () => void {
    const fake = {
        egressStateMaxSeq: (sid: string) => (sid === SID ? maxSeq : 0),
        egressStateView: (sid: string) => (sid === SID ? view : []),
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
        // never recorded → re-anchor (one create re-converges the ledger)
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

test("buildAck: '<seq>,<non-system count>' — system rows excluded", () => {
    const restore = fakeEgressStore(12, [
        { msgid: "egress-system" },
        { msgid: "u1" },
        { msgid: "a1" },
        { msgid: "u2" },
    ]);
    try {
        assert.equal(buildAck(SID), "12,3");
    } finally {
        restore();
        _resetStoreForTest();
    }
});

test("buildAck: v5 element count — Path A part rows (one element msgid across cores) count once", () => {
    const restore = fakeEgressStore(7, [
        { msgid: "egress-system" },
        { msgid: "u1" },
        { msgid: "u1" }, // the kernel split the element into cores — same element msgid
        { msgid: "a1" },
    ]);
    try {
        assert.equal(buildAck(SID), "7,2");
    } finally {
        restore();
        _resetStoreForTest();
    }
});

test("envelopeLaneGuard: x_bili_env on a non-openai lane is stripped + 400 malformed", () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-lane-"));
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevEnv = process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
    process.env.XDG_CONFIG_HOME = dir;
    try {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
        // gate off + present → drift 400
        let body: Record<string, unknown> = { x_bili_env: { v: 1, cmd: "create", entries: [] } };
        assert.throws(
            () => envelopeLaneGuard(body, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed" && e.message.includes("gate is off"),
        );
        assert.equal("x_bili_env" in body, false, "the field is stripped either way — upstream never sees it");
        // gate on + present → non-openai-lane 400
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
        process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
        body = { x_bili_env: { v: 1, cmd: "create", entries: [] } };
        assert.throws(
            () => envelopeLaneGuard(body, SID),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed" && e.message.includes("OpenAI lane"),
        );
        assert.equal("x_bili_env" in body, false);
        // absent → no-op
        body = { model: "m" };
        envelopeLaneGuard(body, SID);
        assert.deepEqual(body, { model: "m" });
    } finally {
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
        if (prevPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevPlane;
        if (prevEnv === undefined) delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE; else process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = prevEnv;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("buildAck: no store / empty flow -> undefined (client stays in create mode)", () => {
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
        assert.equal(envelopeGateOn(SID), false, "both off");
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
        assert.equal(envelopeGateOn(SID), false, "plane on, feature off (default 0)");
        process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
        assert.equal(envelopeGateOn(SID), true, "both on");
    } finally {
        if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
        if (prevPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevPlane;
        if (prevEnv === undefined) delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE; else process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = prevEnv;
        rmSync(dir, { recursive: true, force: true });
    }
});
