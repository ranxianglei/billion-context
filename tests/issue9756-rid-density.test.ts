/**
 * #9756: after a fold, the egress_flow rids must stay DENSE — the fold turn's
 * in-flight (stamped but unrecorded) ingress rids must LAND before the fold
 * booking advances the op-log seq. Otherwise the summary carrier (booked
 * above the in-flight floor per #9555) permanently skips those numbers (rids
 * are never reused) → holes in the flow's rid space → the density gate
 * (scripts/gate/eg-mode-assert.mjs check4 "ids dense from 0") fails.
 *
 * Mechanism (pre-fix): the fold turn's deferred req batch (buffered at
 * prepare time with the turn-start baseSeq) is CAS-refused at res-done (the
 * fold booking already advanced the seq) and dropped; the stamped rids never
 * land; the next turn's echo re-records them under FRESH numbers — the
 * original numbers stay holes forever.
 *
 * The fix: bookEgressCompressFold pre-flushes the deferred batch
 * (preFlushEgressPendingForFold) BEFORE recordEgressFoldDelta advances the
 * seq — the batch's baseSeq is still the turn-start one → the CAS guard
 * passes → the stamped rids land; the carrier books above them with no
 * skipped numbers. The res-done flush is then CAS-refused (the seq moved) —
 * the CAS is the double-write guard (the batch lands exactly once).
 *
 * Ground truth: drive the REAL booking (bookEgressCompressFold — the one
 * production chokepoint) with the REAL pending registry
 * (registerEgressPending/takeEgressPending) over the same harness shape as
 * tests/issue9555-carrier-rid-frontier.test.ts:
 * ingressEgressRows → processTurn → recordEgressTurn → egressOpLogSource →
 * applyCompression → bookEgressCompressFold. Density is asserted DIRECTLY on
 * the sqlite egress_flow table the same way the gate reads it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCore, defaultConfig, createInitialState, indexToRef } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { appendEgressTurnBatch, recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { EgressConcurrentWriteError } from "../src/storage/egress-state.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource, bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { registerEgressPending, takeEgressPending, type EgressPendingTurn } from "../src/server/egress-pending.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9756-rid-density-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): { st: EgressOpLogStore; dbPath: string } {
    // UNIQUE dir per store: SessionStore shares its index.db under dir — two
    // stores on one dir leak each other's flow rows (the 9232 harness note).
    const storeDir = path.join(dir, "sessions-" + ++storeSeq);
    const s = new SessionStore({ dir: storeDir, enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return { st, dbPath: path.join(storeDir, "index.db") };
}
test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

const kernel = createCore();
const SYSTEM = "SYS-9756";

function makeConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}

function buildMsgs(): Array<Record<string, unknown>> {
    const msgs: Array<Record<string, unknown>> = [];
    const push = (role: string, contentType: string, text: string) =>
        msgs.push({ id: "", role, contentType, text });
    push("user", "text", "u1 " + "A".repeat(400));
    push("assistant", "text", "a1 " + "B".repeat(400));
    push("user", "text", "u2 " + "D".repeat(400));
    push("assistant", "text", "a2 " + "E".repeat(400));
    push("user", "text", "u3 " + "F".repeat(400));
    push("assistant", "text", "a3 " + "G".repeat(400));
    push("user", "text", "u4 " + "H".repeat(400));
    push("assistant", "text", "a4 " + "I".repeat(400));
    push("user", "text", "u5 " + "J".repeat(400));
    push("assistant", "text", "a5 " + "K".repeat(400));
    return msgs;
}

/** The recorded conversation (r1..r10) + the session the fold books against.
 *  withInflight stamps three MORE rows through the real ingress leg (r11..
 *  r13 — the mints this turn's kernel pass already issued into the ref map).
 *  withPending additionally registers the turn's deferred batch through the
 *  REAL registry (the deferTo seam recordEgressTurn's defer branch drives in
 *  production) — the handle bookEgressCompressFold pre-flushes. Without
 *  withPending the in-flight rows stay buffered-but-unregistered (the #9555
 *  shape). */
function setup(withInflight: boolean, withPending: boolean) {
    const { st, dbPath } = openStore();
    const sid = "s-9756-" + (withInflight ? (withPending ? "pending" : "inflight") : "clean");
    const config = makeConfig();
    const msgs0 = buildMsgs();
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = kernel.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped as never,
        systemText: SYSTEM,
        nowMs: 1_000,
        armed: false,
    }));
    let turnState = t1.state;
    let turn2: Array<Record<string, unknown>> | undefined;
    let pending: EgressPendingTurn | undefined;
    if (withInflight) {
        const fresh = [
            { id: "", role: "user", contentType: "text", text: "u6 " + "L".repeat(400) },
            { id: "", role: "assistant", contentType: "text", text: "a6 " + "M".repeat(400) },
            { id: "", role: "user", contentType: "text", text: "u7 " + "N".repeat(400) },
        ];
        // The client echoes the tagged rows back (r<rid> ids bind to r1..r10);
        // the fresh rows mint r11..r13 above the store frontier.
        turn2 = ingressEgressRows(st as never, sid, [...stamped, ...fresh] as never, SYSTEM, {}) as never;
        const t2 = kernel.processTurn({ messages: turn2 as never, state: t1.state, config, tokenCount: 800 });
        turnState = t2.state;
        if (withPending) {
            // Register the turn's deferred batch exactly the way the production
            // defer seam does (recordEgressTurn's deferTo branch →
            // registerEgressPending). The batch is NOT recorded — the fold
            // fires mid-turn, before res-done.
            const plan2 = planEgressTurn({
                store: st,
                sessionId: sid,
                prev: st.egressStateView(sid),
                baseSeq: st.egressStateMaxSeq(sid),
                conversation: turn2 as never,
                systemText: SYSTEM,
                nowMs: 2_000,
                armed: false,
            });
            recordEgressTurn({ ...plan2, deferTo: (batch) => { pending = registerEgressPending(sid, batch, "turn:9756"); } });
        }
    }
    const session = {
        id: sid,
        metadata: { egressAuthority: true },
        state: turnState,
        stats: { lastInputTokensSource: "usage", lastInputTokens: 800 },
        blockContents: new Map(),
    } as unknown as Session;
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = kernel.applyCompression({
        messages: foldSrc as never,
        state: turnState,
        config,
        ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
        // #9635: hand the ledger view to applyCompression as the declaration
        // view; the fold delta is produced here and consumed by the booking.
        fold: { view: foldSrc as never, config },
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    session.state = res.state;
    return { st, dbPath, sid, config, session, foldSrc, fold: res.fold, pending, turn2 };
}

/** The FULL gate check4 predicate over the flow table — read DIRECTLY off the
 *  sqlite file exactly the way scripts/gate/eg-mode-assert.mjs does: I-row
 *  rids dense from the system sentinel 0 (no holes, no duplicates, no NULLs)
 *  AND op_seq dense from 1 over ALL row types. (egressFlowMsgidByRid cannot
 *  serve here: the record leg writes I rows with msgid "" for plain rows, and
 *  that helper maps empty msgid to null.) */
function assertFlowDense(dbPath: string, sid: string, maxRid: number) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        const rows = db.prepare(
            "SELECT row_type, rid, op_seq FROM egress_flow WHERE session_id = ? ORDER BY op_seq"
        ).all(sid) as Array<{ row_type: string; rid: number | null; op_seq: number }>;
        assert.ok(rows.length > 0, "the flow has rows");
        // op_seq dense from 1 over ALL row types (gate check4 opOk).
        assert.equal(rows[0]!.op_seq, 1, "op_seq starts at 1 (gate check4)");
        for (let i = 1; i < rows.length; i++) {
            assert.equal(rows[i]!.op_seq, rows[i - 1]!.op_seq + 1,
                "op_seq dense from 1 (gate check4): gap before op_seq " + rows[i]!.op_seq);
        }
        const flowI = rows.filter((r) => r.row_type === "I");
        assert.ok(flowI.length > 0, "the flow has I rows");
        const nullRidI = flowI.filter((r) => r.rid === null || r.rid === undefined).length;
        assert.equal(nullRidI, 0, "no NULL rid among I rows (gate check4 nullRidI)");
        const iRids = flowI.map((r) => r.rid).filter((x): x is number => x !== null && x !== undefined);
        const uniq = [...new Set(iRids)].sort((a, b) => a - b);
        assert.equal(uniq[0], 0, "system sentinel rid 0 recorded (gate check4)");
        const dupRids = [...new Set(iRids.filter((x, i) => iRids.indexOf(x) !== i))];
        assert.equal(dupRids.length, 0, "no duplicate I rids (gate check4 dupRids): " + dupRids.join(","));
        for (let i = 0; i < uniq.length; i++) {
            assert.equal(uniq[i], i, "rid space dense from 0: uniq[" + i + "]=" + uniq[i] + " — holes fail the gate (#9756 / check4)");
        }
        assert.ok(uniq[uniq.length - 1] >= maxRid, "max recorded rid " + uniq[uniq.length - 1] + " >= " + maxRid);
    } finally {
        db.close();
    }
}

test("#9756 positive: the fold pre-flushes the deferred batch — the in-flight rids land, the flow stays dense, the carrier skips nothing", { timeout: 60_000 }, () => {
    const { st, dbPath, sid, session, foldSrc, fold, pending } = setup(true, true);
    assert.ok(pending, "the deferred batch registered a pending turn");
    // Precondition: the in-flight mints are real (kernel refs) but UNRECORDED.
    assert.equal(session.state.messageRefs.byRaw["r11"], indexToRef(11));
    assert.equal(session.state.messageRefs.byRaw["r13"], indexToRef(13));
    assert.equal(st.egressStateMaxRid?.(sid), 10);
    assert.equal(st.egressFlowMsgidByRid?.(sid, 11), null, "precondition: r11 unrecorded");

    // Pre-fix this leaves r11..r13 as permanent holes (the res-done flush is
    // CAS-dropped after the booking advances the seq). Post-fix the pre-flush
    // lands them BEFORE the booking.
    const receipt = bookEgressCompressFold({
        session,
        foldSrc,
        fold,
        receiptText: "folded receipt ",
        egressPendingHandle: pending,
    });
    assert.ok(typeof receipt === "string" && receipt.length > 0, "the receipt comes back");

    // DENSITY: every rid 0..14 recorded — no holes (the gate check4 predicate).
    assertFlowDense(dbPath, sid, 14);
    // The carrier lands directly above the (now-recorded) in-flight frontier —
    // no skipped numbers between the mints and the carrier.
    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier, "the carrier row is booked into the op-log");
    assert.equal(carrier.rid, 14, "the carrier lands directly above r13 — no skipped numbers");
    // The in-flight rows survived the fold (it retired only r1..r5) and are
    // live in the post-fold view.
    for (const rid of [11, 12, 13]) {
        assert.ok(view.some((r) => r.rid === rid), "r" + rid + " live in the post-fold view");
    }
    // The record-time binding is intact (no collateral retirement).
    assert.equal(session.state.messageRefs.byRaw["r11"], indexToRef(11));
    assert.equal(session.state.messageRefs.byRef[indexToRef(11)], "r11");

    // res-done: the pending stays REGISTERED (the pre-flush flushes without
    // taking) — the res-done flush now hits the CAS guard (the seq moved by
    // the pre-flush AND the booking): the CAS is the double-write guard, the
    // batch landed exactly once (above).
    const taken = takeEgressPending(pending);
    assert.ok(taken, "the pending stays registered for res-done");
    assert.throws(() => appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: taken.ops,
        baseSeq: taken.baseSeq,
        nowMs: taken.nowMs,
        prev: taken.prev,
        ledger: taken.ledger,
        nudgeJson: taken.nudgeJson,
    }), EgressConcurrentWriteError, "the res-done flush is CAS-refused — no double write");
});

test("#9756 negative: nothing pending → the pre-flush is a no-op; the carrier takes frontier + 1 (nothing skipped — gate discipline, #3617)", { timeout: 60_000 }, () => {
    const { st, dbPath, sid, session, foldSrc, fold } = setup(false, false);
    assert.equal(st.egressStateMaxRid?.(sid), 10);
    assert.equal(session.state.messageRefs.byRaw["r10"], indexToRef(10));

    bookEgressCompressFold({ session, foldSrc, fold, receiptText: "folded receipt " });

    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier, "the carrier row is booked into the op-log");
    assert.equal(carrier.rid, 11, "no pending → the carrier takes frontier + 1 (no skipped numbers)");
    assertFlowDense(dbPath, sid, 11);
});

// NOTE (review): the density assertion below holds because the simulated
// concurrent writer re-records the INGRESS-STAMPED rows (turn2 carries the
// r<rid> ids the real ingress leg minted), so the rows re-bind to the SAME
// rids. A real race whose echo lacks the tags re-mints fresh rids and the
// original mints stay holes — that is the pre-existing self-heal path (#9061:
// the batch's CONTENT lands next turn; a skipped number can remain). The
// pre-flush cannot prevent it: the CAS refusal is the designed concurrent-
// writer signal, and the fold must proceed (the #9555 floor keeps the carrier
// clear of the stamped numbers).
test("#9756 CAS race: a concurrent writer moved the seq → the pre-flush warns and continues; the fold still books and the rows land exactly once (today's self-heal path, no regression)", { timeout: 60_000 }, () => {
    const { st, dbPath, sid, session, foldSrc, fold, pending, turn2 } = setup(true, true);
    assert.ok(pending, "the deferred batch registered a pending turn");
    // Simulate the concurrent re-record: the next turn's echo lands the same
    // rows — the seq moves past the pending's stale baseSeq.
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: turn2 as never,
        systemText: SYSTEM,
        nowMs: 3_000,
        armed: false,
    }));

    // The fold books with the (now stale) handle: the pre-flush is CAS-
    // refused (warn + continue — NO throw, rule-0-exempt: #9061 designed
    // benign signal); the fold proceeds and the carrier books above the
    // in-flight floor (#9555 — today's behavior preserved).
    bookEgressCompressFold({
        session,
        foldSrc,
        fold,
        receiptText: "folded receipt ",
        egressPendingHandle: pending,
    });

    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier && typeof carrier.rid === "number", "the carrier booked despite the CAS race");
    assert.equal(carrier.rid, 14, "the carrier still lands above the in-flight frontier");
    // r11..r13 landed EXACTLY ONCE (via the echo record — the pre-flush's
    // duplicate append was CAS-refused, never double-written).
    for (const rid of [11, 12, 13]) {
        assert.equal(view.filter((r) => r.rid === rid).length, 1, "r" + rid + " recorded exactly once");
    }
    assertFlowDense(dbPath, sid, 14);
    // Clean up the registry (the pre-flush left the pending registered).
    const taken = takeEgressPending(pending);
    assert.ok(taken, "the pending is still registered after the race");
    assert.throws(() => appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: taken.ops,
        baseSeq: taken.baseSeq,
        nowMs: taken.nowMs,
        prev: taken.prev,
        ledger: taken.ledger,
        nudgeJson: taken.nudgeJson,
    }), EgressConcurrentWriteError, "the stale batch can never double-write");
});

test("#9756 fallback: no handle (the tool-API/preflight paths build no reply) → the session-list fallback lands the registered batch; density holds, the carrier lands above the frontier", { timeout: 60_000 }, () => {
    const { st, dbPath, sid, session, foldSrc, fold, pending } = setup(true, true);
    assert.ok(pending, "the deferred batch registered a pending turn");

    // The plugin-channel tool handler (src/plugin.ts executeProxyToolAsync)
    // and the preflight path pass NO handle — the pre-flush falls back to
    // every pending registered for the session (newest first), which is the
    // issue's opencode-lane repro path.
    bookEgressCompressFold({ session, foldSrc, fold, receiptText: "folded receipt " });

    assertFlowDense(dbPath, sid, 14);
    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier, "the carrier row is booked into the op-log");
    assert.equal(carrier.rid, 14, "the carrier lands directly above r13 — the fallback landed the batch");
    for (const rid of [11, 12, 13]) {
        assert.ok(view.some((r) => r.rid === rid), "r" + rid + " live in the post-fold view");
    }
    // Single write: the fallback flushed WITHOUT taking — res-done still
    // finds the pending, and its flush is CAS-refused (the seq moved).
    const taken = takeEgressPending(pending);
    assert.ok(taken, "the pending stays registered for res-done");
    assert.throws(() => appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: taken.ops,
        baseSeq: taken.baseSeq,
        nowMs: taken.nowMs,
        prev: taken.prev,
        ledger: taken.ledger,
        nudgeJson: taken.nudgeJson,
    }), EgressConcurrentWriteError, "the res-done flush is CAS-refused — no double write");
});

test("#9756 × #9740: skipCarrierBooking (plugin channel) + the pre-flush — the in-flight rids still land, NO carrier row is booked, no rid is consumed for it (the flow stays dense; review B1's open question pinned)", { timeout: 60_000 }, () => {
    const { st, dbPath, sid, session, foldSrc, fold, pending } = setup(true, true);
    assert.ok(pending, "the deferred batch registered a pending turn");

    bookEgressCompressFold({
        session,
        foldSrc,
        fold,
        receiptText: "folded receipt ",
        skipCarrierBooking: true,
        egressPendingHandle: pending,
    });

    // The pre-flush runs regardless of the carrier filter: the in-flight rids
    // land BEFORE the booking advances the seq. The flow stays dense {0..13}.
    assertFlowDense(dbPath, sid, 13);
    const view = st.egressStateView(sid);
    // NO carrier row — the filter dropped the fold's only inserted op, so rid
    // 14 is never issued (the flow's frontier stays at 13; no hole is born).
    assert.equal(view.find((r) => r.msgid === "acp_summary_b1"), undefined,
        "skipCarrierBooking books no carrier row");
    // No write-back happened (syncCarrierRidsFromLedger found no carrier row):
    // the block's carrierRid stays undefined, so a later fold that DOES book
    // carriers takes the carrier fresh (#9010) — never colliding with a stale
    // rid, and the kernel never mints a carrier ref for an unbooked row (the
    // fold pipeline has no assignRefs pass; the ledgerSeq stamp comes from
    // block.carrierRid, which only exists once a carrier row was booked).
    const blocks = (session.state as unknown as { blocks: Array<{ carrierRid?: number }> }).blocks;
    assert.ok(blocks.length > 0, "the fold still birthed its block");
    assert.ok(blocks.every((b) => b.carrierRid === undefined),
        "no carrier rid write-back on the skip channel");
    // The in-flight rows survived the fold (the D-run retired only r1..r5).
    for (const rid of [11, 12, 13]) {
        assert.ok(view.some((r) => r.rid === rid), "r" + rid + " live in the post-fold view");
    }
    // Single write: the pending stays registered; res-done's flush is
    // CAS-refused (the pre-flush already landed the batch).
    const taken = takeEgressPending(pending);
    assert.ok(taken, "the pending stays registered for res-done");
    assert.throws(() => appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: taken.ops,
        baseSeq: taken.baseSeq,
        nowMs: taken.nowMs,
        prev: taken.prev,
        ledger: taken.ledger,
        nudgeJson: taken.nudgeJson,
    }), EgressConcurrentWriteError, "the res-done flush is CAS-refused — no double write");
});
