// #8732 opencode2 native review lane — the id-seam fix, end to end at the
// unit/integration level. Three mechanisms are under test here:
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
// 2. tryEgressPin MERGE MODE (src/snapshot/stage0.ts): the append path's tail
//    list carries runs; item-space matching cannot express that (every repeat
//    reads as a fresh element, the offset never stays uniform). Merge mode
//    run-merges the tail, merges consecutive view positions declaring the
//    same element, and matches/pins in element space.
//
// 3. REPLY-TIME recording (src/server/egress-lane-io.ts): host sessions skip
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
import {
    stampEgressCitations, handleEgressReplyIntent, recordEgressReplyWithIntent,
} from "../src/server/egress-lane-io.ts";
import { captureHandoffJson } from "../src/server/handoff-response.ts";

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

// ── 2. tryEgressPin MERGE MODE (element-space append pinning) ───────────────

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
            "INSERT OR IGNORE INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, role, ts, sys_in, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, 10, 'message', ?, 0, NULL, ?, ?)",
        ).run(sid, rid, msgid, partNum, pos, opSeq, r, bytes, now);
        db.prepare(
            "INSERT OR IGNORE INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'I', ?, ?, ?, ?, ?, ?)",
        ).run(sid, opSeq, rid, msgid, partNum, bytes, bytes, now);
    });
}

function w(id: string, wireIndex: number, role: string = "user"): BiliMessage {
    return { id, role, contentType: role === "user" ? "text" : "text", text: `t-${id}`, wireIndex } as unknown as BiliMessage;
}

test("#8732 merge mode turn 2: a run-declared tail pins to the ledger's element with CONTINUING part ordinals", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-t2";
    // Ledger after turn 1 + reply-time recording: U, then the assistant step's
    // three reply rows (message, fc, fc) as part rows of element A1.
    seedEgress(db, sid, [
        ["U", null, "user"],
        ["A1", 0, "assistant"],
        ["A1", 1, "assistant"],
        ["A1", 2, "assistant"],
    ]);
    // Turn-2 view: prefix = U (the anchor), tail = the resent step (msg, fc, fc,
    // fo, fo) — five items, ALL declaring A1 (the run). Contiguous wireIndex,
    // exactly what the append path restamps.
    const msgs = [
        w("U", 0),
        w("v1", 1, "assistant"), w("v2", 2, "assistant"), w("v3", 3, "assistant"),
        w("v4", 4, "tool"), w("v5", 5, "tool"),
    ];
    const r = tryIncrementalPin(sid, "responses", msgs, ["U", "A1", "A1", "A1", "A1", "A1"], quietLog);
    assert.notEqual(r, null, "the egress pin never returns null");
    // U keeps its ledger id; the whole A1 run merges into ONE element whose
    // part ordinals continue the reply-time rows (p3, p4 are the fresh fo rows).
    assert.deepEqual(r!.map((m) => m.id), ["U", "A1", "A1#p1", "A1#p2", "A1#p3", "A1#p4"],
        "item-space matching would misread every repeat as a fresh element; element-space merge pins one element with continuing ordinals");
    // R1 shape: the flow rows of this turn dedup to [U, A1] — one row set per
    // opencode message, "" free.
    const flowMsgids = [...new Set(r!.map((m) => m.id).map((id) => id.split("#p")[0]!))];
    assert.deepEqual(flowMsgids, ["U", "A1"]);
});

test("#8732 merge mode turn 3: prefix elements keep ledger ids across a merged tail; the fresh run pins itself", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-t3";
    // Ledger after turn 2: U + A1×5 part rows (p0 head + p1..p4).
    seedEgress(db, sid, [
        ["U", null, "user"],
        ["A1", 0, "assistant"], ["A1", 1, "assistant"], ["A1", 2, "assistant"],
        ["A1", 3, "assistant"], ["A1", 4, "assistant"],
    ]);
    // Turn-3 view: prefix rebuilt from the log (6 cores carrying ledger ids),
    // tail = the new assistant step A2's 7 items.
    const msgs = [
        w("U", 0),
        w("A1", 1, "assistant"), w("A1#p1", 2, "assistant"), w("A1#p2", 3, "assistant"),
        w("A1#p3", 4, "assistant"), w("A1#p4", 5, "assistant"),
        w("v1", 6, "assistant"), w("v2", 7, "assistant"), w("v3", 8, "assistant"),
        w("v4", 9, "assistant"), w("v5", 10, "tool"), w("v6", 11, "tool"), w("v7", 12, "tool"),
    ];
    const r = tryIncrementalPin(sid, "responses", msgs, ["A1", "A2", "A2", "A2", "A2", "A2", "A2", "A2"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(r!.map((m) => m.id), [
        "U", "A1", "A1#p1", "A1#p2", "A1#p3", "A1#p4",
        "A2", "A2#p1", "A2#p2", "A2#p3", "A2#p4", "A2#p5", "A2#p6",
    ], "prefix elements keep their ledger ids (identity-at-rank), the fresh run pins as one element");
});

test("#8732 merge mode is opt-in by runs: a run-free tail takes the byte-identical legacy path", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-ctrl";
    seedEgress(db, sid, [["U", null, "user"], ["A1", null, "assistant"]]);
    const msgs = [w("U", 0), w("A1", 1, "assistant"), w("B1", 2, "assistant")];
    const r = tryIncrementalPin(sid, "responses", msgs, ["A1", "B1"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(r!.map((m) => m.id), ["U", "A1", "B1"], "no runs → legacy item-space pin, unchanged");
});

// ── 3. citation stamper (R5) ────────────────────────────────────────────────

test("stampEgressCitations: tags reasoning/tool-call cores the kernel strategies skip; idless rows stay byte-identical", () => {
    const reasoning = { id: "A1", role: "assistant", contentType: "reasoning", text: "hmm…", ledgerSeq: 5 } as unknown as BiliMessage;
    const call = { id: "A1#p2", role: "assistant", contentType: "tool-call", text: '{"x":1}', toolCallId: "tc1", toolName: "read", ledgerSeq: 7 } as unknown as BiliMessage;
    const tagged = { id: "A1#p1", role: "assistant", contentType: "text", text: '<acp tokens="3" type="text">m00006</acp>\nanswer', ledgerSeq: 6 } as unknown as BiliMessage;
    const idless = { id: "", role: "tool", contentType: "tool-result", text: "out", ledgerSeq: 8 } as unknown as BiliMessage;
    const minted = { id: "h_0123456789abcdef", role: "assistant", contentType: "text", text: "x", ledgerSeq: 9 } as unknown as BiliMessage;
    const noSeq = { id: "A2", role: "assistant", contentType: "text", text: "y" } as unknown as BiliMessage;
    const out = stampEgressCitations([reasoning, call, tagged, idless, minted, noSeq]);
    // reasoning core: ref = m00005 (indexToRef(ledgerSeq)), type = contentType
    assert.match(out[0]!.text!, /^<acp tokens="\d+" type="reasoning">m00005<\/acp>\nhmm…$/);
    // tool-call core: type = toolName, ordinal-aware element keeps its own seq
    assert.match(out[1]!.text!, /^<acp tokens="\d+" type="read">m00007<\/acp>\n/);
    // already tagged with this row's ref → untouched (same object)
    assert.equal(out[2], tagged);
    // "" and h_ elements → untouched (idless/proxy lanes golden-pin bytes)
    assert.equal(out[3], idless);
    assert.equal(out[4], minted);
    // no ledgerSeq → untouched
    assert.equal(out[5], noSeq);
    // all-untouched input returns the SAME array (identity discipline)
    const untouched = [idless, noSeq];
    assert.equal(stampEgressCitations(untouched), untouched);
});

test("stampEgressCitations: a foreign leading tag does not hide the row's own ref (R5 takes the FIRST match)", () => {
    const core = { id: "A1", role: "assistant", contentType: "text", text: '<acp tokens="1" type="text">m00099</acp>\nhi', ledgerSeq: 2 } as unknown as BiliMessage;
    const out = stampEgressCitations([core])[0]!;
    assert.match(out.text!, /^<acp tokens="\d+" type="text">m00002<\/acp>\n<acp tokens="1" type="text">m00099<\/acp>\nhi$/);
});

// ── 4. reply-time recording (R6 + the per-turn reply check) ─────────────────

function recordedRows(db: DbLike, sid: string): { rid: number; msgid: string; partNum: number | null; bytes: string }[] {
    // The column is part_num; alias it so callers see the EgressViewRow field
    // name (the storage read path maps part_num → partNum at egress-state.ts:847).
    return db.prepare(
        "SELECT rid, msgid, part_num AS partNum, bytes FROM egress_flow WHERE session_id = ? AND row_type = 'I' ORDER BY op_seq",
    ).all(sid) as { rid: number; msgid: string; partNum: number | null; bytes: string }[];
}

test("#8732 reply-time: the step-started intent + capture record the reply under the HOST msgid with citation tags", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-reply";
    // Turn 1: record the request (system + U) through the real record path.
    recordEgressTurn({
        store, sessionId: sid,
        prev: undefined,
        baseSeq: 0,
        conversation: [{ id: "U", role: "user", contentType: "text", text: "review this" } as unknown as BiliMessage],
        systemText: "be terse",
        nowMs: Date.now(),
    });
    // The plugin observed session.step.started (the step's FIRST provider
    // event — the response is still generating) and reported the host id as
    // the reply intent.
    const intent = handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A9" });
    assert.equal(intent.status, 200, JSON.stringify(intent.body));
    // The response completed: captureHandoffJson records the reply cores
    // under the intent — inside the relay pipeline, before the response is
    // delivered, so the row exists without racing the CLI's exit.
    recordEgressReplyWithIntent(sid, [
        { id: "d1", role: "assistant", contentType: "reasoning", text: "think" },
        { id: "d2", role: "assistant", contentType: "text", text: "LGTM" },
    ] as unknown as BiliMessage[]);
    const rows = recordedRows(db, sid);
    // system + U + the two reply rows under A9.
    assert.deepEqual(rows.map((r) => r.msgid), ["egress-system", "U", "A9", "A9"]);
    assert.equal(rows[2]!.partNum ?? 0, 0);
    assert.equal(rows[3]!.partNum, 1, "the second core is part row 1 of the SAME element");
    const b2 = JSON.parse(rows[2]!.bytes);
    const b3 = JSON.parse(rows[3]!.bytes);
    assert.equal(b2.id, "A9");
    assert.equal(b3.id, "A9#p1");
    // R5: every row's bytes text carries its OWN ref tag (m+pad5(rid)).
    for (const row of rows.slice(2)) {
        const j = JSON.parse(row.bytes);
        assert.match(j.text, new RegExp(`^<acp tokens="\\d+" type="[^"]+">m${String(row.rid).padStart(5, "0")}</acp>\\n`),
            `row rid ${row.rid} bytes text`);
    }
    // wireIndex MUST be absent (a leftover would join the next prefix restamp
    // into a bogus group and 400 the session's next append).
    assert.equal(b2.wireIndex, undefined);
    assert.equal(b3.wireIndex, undefined);
    // R6 shape: the last host message id is findable in the flow with a rid.
    assert.ok(rows.some((r) => r.msgid === "A9" && r.rid > 0));
});

test("#8732 reply-time: intents overwrite, consumed captures skip, bad bodies 400, idless and empty ledgers skip", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-reply-2";
    recordEgressTurn({
        store, sessionId: sid, prev: undefined, baseSeq: 0,
        conversation: [{ id: "U", role: "user", contentType: "text", text: "go" } as unknown as BiliMessage],
        systemText: "s", nowMs: Date.now(),
    });
    // A step that registered an intent but never captured (the client died
    // mid-stream) leaves a stale intent; the NEXT step's start overwrites it.
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A1" }).status, 200);
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A2" }).status, 200);
    recordEgressReplyWithIntent(sid, [{ id: "d1", role: "assistant", contentType: "text", text: "hi" } as unknown as BiliMessage]);
    assert.equal(recordedRows(db, sid).filter((r) => r.msgid === "A2").length, 1, "the live step's intent wins");
    assert.equal(recordedRows(db, sid).filter((r) => r.msgid === "A1").length, 0, "the stale intent was overwritten");
    // The intent is consumed: a duplicate capture records nothing.
    recordEgressReplyWithIntent(sid, [{ id: "d2", role: "assistant", contentType: "text", text: "again" } as unknown as BiliMessage]);
    assert.equal(recordedRows(db, sid).filter((r) => r.msgid === "A2").length, 1);
    // An already-recorded element is never re-recorded, even with a fresh intent.
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A2" }).status, 200);
    recordEgressReplyWithIntent(sid, [{ id: "d3", role: "assistant", contentType: "text", text: "x" } as unknown as BiliMessage]);
    assert.equal(recordedRows(db, sid).filter((r) => r.msgid === "A2").length, 1);
    // Bad bodies.
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "" }).status, 400);
    assert.equal(handleEgressReplyIntent({ conversationId: "", assistantMessageId: "A4" }).status, 400);
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "a b" }).status, 400);
    // An IDLESS ledger keeps its response-time path — the capture skips it.
    const sid2 = "seam-reply-idless";
    seedEgress(db, sid2, [["", null, "user"]]);
    assert.equal(handleEgressReplyIntent({ conversationId: sid2, assistantMessageId: "A9" }).status, 200);
    recordEgressReplyWithIntent(sid2, [{ id: "d9", role: "assistant", contentType: "text", text: "hi" } as unknown as BiliMessage]);
    assert.equal(recordedRows(db, sid2).filter((r) => r.msgid === "A9").length, 0);
    // An empty ledger (nothing recorded yet) skips too.
    assert.equal(handleEgressReplyIntent({ conversationId: "seam-nothing", assistantMessageId: "A9" }).status, 200);
    recordEgressReplyWithIntent("seam-nothing", [{ id: "d9", role: "assistant", contentType: "text", text: "hi" } as unknown as BiliMessage]);
    assert.equal(recordedRows(db, "seam-nothing").length, 0);
});

test("#8732 reply-time convergence: the next request's resend pairs with the reply rows (no duplicate content)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-conv";
    recordEgressTurn({
        store, sessionId: sid, prev: undefined, baseSeq: 0,
        conversation: [{ id: "U", role: "user", contentType: "text", text: "go" } as unknown as BiliMessage],
        systemText: "s", nowMs: Date.now(),
    });
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A1" }).status, 200);
    recordEgressReplyWithIntent(sid, [
        { id: "d1", role: "assistant", contentType: "text", text: "answer" },
        { id: "d2", role: "assistant", contentType: "tool-call", text: "{}", toolCallId: "tc1", toolName: "f" },
    ] as unknown as BiliMessage[]);
    const afterReply = recordedRows(db, sid);
    // Turn 2: the host resends the conversation INCLUDING the reply (merged
    // element: message core + tool-call core under A1). The diff must pair
    // the reply rows by structural key — no new content rows, rids stable.
    recordEgressTurn({
        store, sessionId: sid,
        prev: afterReply.map((r) => ({ msgid: r.msgid, partNum: r.partNum ?? 0, rid: r.rid, bytes: r.bytes })) as never,
        baseSeq: store.egressStateMaxSeq?.(sid) ?? 0,
        conversation: [
            { id: "U", role: "user", contentType: "text", text: "go" },
            { id: "A1", role: "assistant", contentType: "text", text: "answer" },
            { id: "A1#p1", role: "assistant", contentType: "tool-call", text: "{}", toolCallId: "tc1", toolName: "f" },
        ] as unknown as BiliMessage[],
        systemText: "s", nowMs: Date.now(),
    });
    const afterResend = recordedRows(db, sid);
    // R1: deduped msgid sequence == [U, A1] (the reply element dedups to one).
    const dedup: string[] = [];
    for (const r of afterResend) if (r.msgid !== "egress-system" && !dedup.includes(r.msgid)) dedup.push(r.msgid);
    assert.deepEqual(dedup, ["U", "A1"]);
    // the reply content appears exactly once (pairing, not duplication)
    assert.equal(afterResend.filter((r) => r.msgid === "A1" && JSON.parse(r.bytes).contentType === "text").length, 1);
    assert.equal(afterResend.filter((r) => r.msgid === "A1" && JSON.parse(r.bytes).contentType === "tool-call").length, 1);
    // rids of the pre-existing rows are unchanged (the reply rows keep their rids)
    for (const before of afterReply) {
        const after = afterResend.find((r) => r.rid === before.rid);
        assert.ok(after, `rid ${before.rid} survives the resend diff`);
    }
});

test("#8732 reply-time: captureHandoffJson records the passthrough-path reply under the intent; error/incomplete responses never do", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "seam-capture";
    recordEgressTurn({
        store, sessionId: sid, prev: undefined, baseSeq: 0,
        conversation: [{ id: "U", role: "user", contentType: "text", text: "go" } as unknown as BiliMessage],
        systemText: "s", nowMs: Date.now(),
    });
    // The plugin's passthrough path (no handoff reply object) still records:
    // a completed responses-wire body with the real item shapes.
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A7" }).status, 200);
    captureHandoffJson(undefined, "responses", {
        id: "resp_1", status: "completed",
        output: [
            { type: "reasoning", id: "rs_1", summary: [] },
            { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "LGTM" }] },
        ],
    }, sid);
    const rows = recordedRows(db, sid);
    assert.deepEqual(rows.map((r) => r.msgid), ["egress-system", "U", "A7", "A7"],
        "the response's assistant cores recorded under the host id");
    // An error response never records (no partial row under its intent).
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A8" }).status, 200);
    captureHandoffJson(undefined, "responses", { id: "resp_2", status: "completed", error: { message: "boom" } }, sid);
    // An incomplete response never records either.
    assert.equal(handleEgressReplyIntent({ conversationId: sid, assistantMessageId: "A9" }).status, 200);
    captureHandoffJson(undefined, "responses", {
        id: "resp_3", status: "incomplete",
        output: [{ type: "message", id: "msg_3", role: "assistant", content: [{ type: "output_text", text: "partial" }] }],
    }, sid);
    const after = recordedRows(db, sid);
    assert.equal(after.length, rows.length, "error/incomplete responses add no rows");
    assert.equal(after.filter((r) => r.msgid === "A8" || r.msgid === "A9").length, 0);
});
