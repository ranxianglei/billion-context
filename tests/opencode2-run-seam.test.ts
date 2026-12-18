// #8732 opencode2 native review lane — the id-seam fix, end to end at the
// unit/integration level. Two mechanisms are under test here:
//
// 1. RUN semantics (src/msgid-pin.ts + src/server/envelope.ts): one opencode
//    assistant message fans out across several responses-wire items
//    (reasoning / message / function_call×N / function_call_output×M). The
//    prover stamps every item of the step with the step's host id, so the
//    envelope declares ELEMENTS as adjacent-equal RUNS of ids. Validation is
//    run-aware (per-entry format rules + per-DISTINCT-run uniqueness; "" stays
//    an idless per-entry singleton); pinning runs part ordinals continuously
//    across a run's groups, so every core of one host message records under
//    the host msgid with partNum 0..k (the Path A split-element model the
//    ledger, the structural-key diff and the freeze all already speak).
//
// 2. REPLY-TIME recording (src/server/egress-lane-io.ts): host sessions skip
//    recordEgressReply (a "" reply row would collide with the idless
//    sentinel), so the reply used to enter the flow only on the NEXT
//    request's resend — after the lane's 1.5s reply check and after R6's
//    final-turn expectation. The plugin now observes session.step.ended
//    (assistantMessageID + responseId) and reports it; the stashed reply
//    cores are recorded under the HOST message id the moment the report
//    lands, stamped with citation tags (R5) and partNum ordinals that the
//    next request's resend re-pins identically (structural-key convergence).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BiliMessage } from "acp-kernel/wire";
import { UnifiedStore } from "../src/storage/store.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { DbLike } from "../src/storage/snap.ts";
import { tryIncrementalPin } from "../src/snapshot/stage0.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import {
    runsOfIds, hasIdRuns, validateRunIds, validateWireMsgIds,
    wirePinGroups, applyWireMsgIdPin, renderCoreId,
} from "../src/msgid-pin.ts";
import { parseEnvelopeForLane } from "../src/server/envelope.ts";
// #8856: the citation stamper tests moved — stampEgressCitations (the
// serve-time stamper) is retired; the record-time stamper
// (stampEgressOpCitations / assertEgressCitationInvariant) is pinned by
// tests/egress-acp-tag-8856.test.ts.

process.env.BILI_PERSIST_ZSTD = "0";
// KDD #25: force the full table set so UnifiedStore.open creates the egress
// tables regardless of the host's rollout.
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

const quietLog = (_level: string, _msg: string): void => { /* capture nothing */ };

// ── 1. run semantics: pure units ────────────────────────────────────────────

test("runsOfIds: adjacent equal NON-EMPTY ids merge into one run; \"\" is always a singleton", () => {
    assert.deepEqual(runsOfIds(["U", "A", "A", "A", "", "", "B"]), [
        { id: "U", from: 0, to: 0 },
        { id: "A", from: 1, to: 3 },
        { id: "", from: 4, to: 4 },
        { id: "", from: 5, to: 5 },
        { id: "B", from: 6, to: 6 },
    ]);
    assert.deepEqual(runsOfIds([]), []);
    assert.deepEqual(runsOfIds(["only"]), [{ id: "only", from: 0, to: 0 }]);
});

test("hasIdRuns: only multi-item adjacent repeats are runs", () => {
    assert.equal(hasIdRuns(["U", "A", "A", "B"]), true);
    assert.equal(hasIdRuns(["U", "A", "B", "C"]), false);
    // adjacent "" repeats are NOT a run (idless singletons never merge)
    assert.equal(hasIdRuns(["", ""]), false);
    assert.equal(hasIdRuns(["", "A", "A"]), true);
});

test("validateRunIds: uniqueness applies per DISTINCT run; per-entry format rules stand", () => {
    // one run per host message is the whole point
    assert.equal(validateRunIds(["U", "A", "A", "A"], true).ok, true);
    assert.equal(validateRunIds(["U", "A", "B", "B"], true).ok, true);
    // non-adjacent repeats = two distinct runs of the same id → duplicate
    const dup = validateRunIds(["A", "B", "A"], true);
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.reason, "duplicate");
    // "" rides only with allowEmpty; repeats of "" never merge and never dup
    assert.equal(validateRunIds(["", ""], true).ok, true);
    assert.equal(validateRunIds(["", ""], false).ok, false);
    // entry rules unchanged under the run form
    assert.equal(validateRunIds(["acp_summary_x"], true).ok, false);
    assert.equal(validateRunIds(["x1"], true).ok, false);
    assert.equal(validateRunIds(["a b"], true).ok, false);
    assert.equal(validateRunIds(["x".repeat(513)], true).ok, false);
    assert.equal(validateRunIds([42], true).ok, false);
    assert.equal(validateRunIds("nope", true).ok, false);
});

test("validateWireMsgIds: runs opt-in; without it the legacy per-entry duplicate rejection is UNCHANGED", () => {
    const msgs = [
        { id: "d0", role: "user", contentType: "text", text: "a", wireIndex: 0 },
        { id: "d1", role: "assistant", contentType: "text", text: "b", wireIndex: 1 },
        { id: "d2", role: "assistant", contentType: "tool-call", text: "{}", toolCallId: "tc1", wireIndex: 2 },
        { id: "d3", role: "tool", contentType: "tool-result", text: "c", toolCallId: "tc1", wireIndex: 3 },
    ] as unknown as BiliMessage[];
    const g = wirePinGroups(msgs)!;
    assert.equal(g.size, 4);
    // legacy form: adjacent duplicates rejected (strict lanes keep their rule)
    assert.equal(validateWireMsgIds(["U", "A", "A", "B"], g, true).ok, false);
    // run form: same list validates (A is one run spanning items 1-2)
    assert.equal(validateWireMsgIds(["U", "A", "A", "B"], g, true, { runs: true }).ok, true);
    // length stays ITEM-granular under the run form
    assert.equal(validateWireMsgIds(["U", "A", "A"], g, true, { runs: true }).ok, false);
    // entry rules stand under the run form
    assert.equal(validateWireMsgIds(["U", "A", "A", "h 1"], g, true, { runs: true }).ok, false);
    assert.equal(validateWireMsgIds(["U", "A", "A", "A", "B"], g, true, { runs: true }).ok, false, "length");
    // non-adjacent repeats still duplicate
    assert.equal(validateWireMsgIds(["A", "B", "C", "A"], g, true, { runs: true }).ok, false);
});

test("applyWireMsgIdPin: a run's part ordinals run continuously across its groups", () => {
    // group at wireIndex 1 splits into 2 cores; the run "A" spans groups 1-2
    const msgs = [
        { id: "d0", role: "user", contentType: "text", text: "a", wireIndex: 0 },
        { id: "d1", role: "assistant", contentType: "text", text: "b", wireIndex: 1 },
        { id: "d2", role: "assistant", contentType: "tool-call", text: "{}", toolCallId: "tc1", wireIndex: 1 },
        { id: "d3", role: "tool", contentType: "tool-result", text: "c", toolCallId: "tc1", wireIndex: 2 },
    ] as unknown as BiliMessage[];
    const g = wirePinGroups(msgs)!;
    assert.equal(g.split, true);
    // run-form ids: U is its own element; A fans across the split item AND the
    // next item (fo of the same assistant step) → one element, ordinals 0..2
    const v = validateWireMsgIds(["U", "A", "A"], g, true, { runs: true });
    assert.ok(v.ok);
    assert.deepEqual(applyWireMsgIdPin(msgs, g, v.ids).map((m) => m.id), ["U", "A", "A#p1", "A#p2"]);
    // run-free input is byte-identical to the legacy per-group pos pin
    const v2 = validateWireMsgIds(["U", "B", "C"], g, true);
    assert.ok(v2.ok);
    assert.deepEqual(applyWireMsgIdPin(msgs, g, v2.ids).map((m) => m.id), ["U", "B", "B#p1", "C"]);
    // "" entries stay singletons under the run form (idless lanes untouched)
    const v3 = validateWireMsgIds(["U", "A", ""], g, true, { runs: true });
    assert.ok(v3.ok);
    assert.deepEqual(applyWireMsgIdPin(msgs, g, v3.ids).map((m) => m.id), ["U", "A", "A#p1", ""]);
});

test("parseEnvelopeForLane: responses lane accepts run ids; every other lane keeps strict duplicate rejection", () => {
    const mk = (ids: string[]) => ({
        v: 1, cmd: "create",
        entries: ids.map((id, i) => ({
            id,
            msg: { type: "message", role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` },
        })),
    });
    // responses: adjacent repeats = one element per host message
    const env = parseEnvelopeForLane(mk(["U", "A", "A", "A"]), "responses", "ses_run_1");
    assert.deepEqual(env.ids, ["U", "A", "A", "A"]);
    // responses: "" entries ride (idless per-entry sentinel)
    const envEmpty = parseEnvelopeForLane(mk(["U", "", ""]), "responses", "ses_run_2");
    assert.deepEqual(envEmpty.ids, ["U", "", ""]);
    // responses: non-adjacent repeats are still duplicates
    assert.throws(() => parseEnvelopeForLane(mk(["A", "B", "A"]), "responses", "ses_run_3"),
        /envelope_malformed/);
    // anthropic: ANY duplicate rejected (the strict rule is untouched)
    assert.throws(() => parseEnvelopeForLane(mk(["U", "A", "A"]), "anthropic", "ses_run_4"),
        /envelope_malformed/);
    // responses: reserved prefix still rejected
    assert.throws(() => parseEnvelopeForLane(mk(["U", "acp_summary_x"]), "responses", "ses_run_5"),
        /envelope_malformed/);
});

// ── 2. legacy positional pin (the non-eg mechanism, #8804 item 3) ────────────

function harness(t: test.TestContext) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8732-seam-"));
    const prevEnv: Record<string, string | undefined> = {};
    for (const k of ["BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
        prevEnv[k] = process.env[k];
        process.env[k] = k.startsWith("XDG") ? dir : "1";
    }
    process.env.BILI_STORAGE_UNIFIED = "full";
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    _setStoreForTest({
        setSessionCommitListener() { /* the seam only needs the snap delegates */ },
        snapStage0: (sid: string, ids: string[], opts?: { seqs?: number[] | null }) => store.snapStage0(sid, ids, opts),
        snapConvBound: (sid: string) => store.snapConvBound(sid),
        snapMsgIdLiveIds: (sid: string) => store.snapMsgIdLiveIds(sid),
        snapPinLiveIds: (sid: string) => store.snapPinLiveIds(sid),
        snapR3Latched: (sid: string) => store.snapR3Latched(sid),
        egressOpLogStore: () => store,
    } as unknown as Parameters<typeof _setStoreForTest>[0]);
    t.after(() => {
        for (const [k, vv] of Object.entries(prevEnv)) {
            if (vv === undefined) delete process.env[k];
            else process.env[k] = vv;
        }
    });
    return { dir, store };
}

/** Seed a consistent egress ledger (state + flow I-twins) for `sid` from
 *  [msgid, partNum|null, role] rows in pos order. partNum null/0 = head row. */
function seedEgress(db: DbLike, sid: string, rows: [string, number | null, string?][]): void {
    const now = Date.now();
    const coreId = (msgid: string, partNum: number | null): string =>
        partNum === null || partNum === 0 ? msgid : `${msgid}#p${partNum}`;
    rows.forEach(([msgid, partNum, role], i) => {
        const r = role ?? "user";
        const rid = i + 1;
        const pos = i;
        const opSeq = i + 1;
        const id = coreId(msgid, partNum);
        const bytes = JSON.stringify({ id, role: r, content: `c-${id}` });
        db.prepare(
            "INSERT OR IGNORE INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, 10, 'message', 'req', ?, 0, NULL, ?, ?)",
        ).run(sid, rid, msgid, partNum, pos, opSeq, r, bytes, now);
        db.prepare(
            "INSERT OR IGNORE INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, direction, payload, bytes, created_at) VALUES (?, ?, 'I', ?, ?, ?, 'req', ?, ?, ?)",
        ).run(sid, opSeq, rid, msgid, partNum, bytes, bytes, now);
    });
}

function w(id: string, wireIndex: number, role: string = "user"): BiliMessage {
    return { id, role, contentType: role === "user" ? "text" : "text", text: `t-${id}`, wireIndex } as unknown as BiliMessage;
}

test("#8732 a run-free tail takes the byte-identical legacy positional path (#8804: the egress pin is removed)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-ctrl";
    seedEgress(db, sid, [["U", null, "user"], ["A1", null, "assistant"]]);
    const msgs = [w("U", 0), w("A1", 1, "assistant"), w("B1", 2, "assistant")];
    const r = tryIncrementalPin(sid, "responses", msgs, ["A1", "B1"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(r!.map((m) => m.id), ["U", "A1", "B1"], "no runs → legacy item-space pin, unchanged");
});

// ── 3. citation stamper (R5) — MOVED ─────────────────────────────────────────
// #8856: stampEgressCitations (the serve-time stamper these two tests pinned)
// is retired — the tag is minted at record time (stampEgressOpCitations) and
// pinned by tests/egress-acp-tag-8856.test.ts (req/res rows tagged with their
// own rid, idempotency, foreign-tag survival, the owner's two assertions).
