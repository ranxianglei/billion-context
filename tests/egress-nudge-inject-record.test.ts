/**
 * #10288: the nudge-INJECTION record — what the nudge recommended at the
 * moment it was injected — recorded on the egress_flow nudge column.
 * Pinned contract (owner ask, issue #10288):
 *   - NO injection → every row carries the plain NudgeState snapshot, no
 *     injectRecord key (the negative direction — the column stays a snapshot);
 *   - an injection queued at the seam rides the FIRST flow row WRITTEN after
 *     the injection as {...NudgeState, injectRecord} (the next-row rule — the
 *     injection lands in the gap after the turn's batch is booked and has no
 *     row of its own; on the normal deferred arm that is the injecting turn's
 *     own req batch, on the passive arm the next turn's batch); every other
 *     row of the batch stays plain;
 *   - the appendFold leg (the production write path since #8312) stamps +
 *     consumes ONLY on a plain turn (foldPlan === null); a real fold's first
 *     row is a deletion, not a message, so it neither stamps nor consumes;
 *   - the queue shifts ONLY after the write lands: a CAS refusal leaves the
 *     record for the next append; an empty batch does not consume it;
 *   - FIFO order across appends; the per-session queue is capped (oldest drops
 *     with a loud warn — a session that injects but never appends again);
 *   - the kstate:nudge cold-rebuild key stays the RAW snapshot (never the
 *     merged shape — the cold rebuild reads it as NudgeState).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressFlowOp, egressStateRead, EgressConcurrentWriteError, EGRESS_SYSTEM_MSGID, type EgressOp, type InsertOp } from "../src/storage/egress-state.ts";
import { appendEgressTurnBatch, peekNudgeInject, pushNudgeInject, takeNudgeInject, type EgressOpLogStore, type NudgeInjectRecord } from "../src/storage/egress-record.ts";
import { type EgressBlockLedgerInput, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nudge-inject-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nudge-inject-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs, nudgeJson, nudgeRow0Json) =>
            egressAppendTurn(db, sid, ops, nowMs, { baseSeq }, nudgeJson, nudgeRow0Json),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
    };
    return { db, store, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

/** A NudgeState-shaped snapshot (flat kernel ledger — no injectRecord). */
const STATE = {
    lastPerMessageNudgeTokens: 0,
    lastNudgeShownTokens: 4200,
    baselineTokens: 1000,
    anchors: {},
    lastShownByTier: { 1: 7 },
};

function rec(overrides: Partial<NudgeInjectRecord> = {}): NudgeInjectRecord {
    return {
        ranges: [{ startRef: "m00002", endRef: "m00005", count: 4, tokens: 1200 }],
        target: { startRef: "m00002", endRef: "m00005" },
        tier: 1,
        kind: "directive",
        at: 12345,
        protocol: "openai",
        ...overrides,
    };
}

let ridCursor = 0;
function insOps(n: number, after: number | null): EgressOp[] {
    const ops: EgressOp[] = [];
    for (let i = 0; i < n; i++) {
        ridCursor += 1;
        ops.push({ type: "I", msgid: "m" + ridCursor, rid: ridCursor, after, tokens: 10, typeTag: "message", bytes: JSON.stringify({ role: "user", content: "x" + ridCursor }) });
        after = ridCursor;
    }
    return ops;
}

function flowRows(H: Harness, sid: string): { op_seq: number; nudge: string | null }[] {
    return H.db.prepare(`SELECT op_seq, nudge FROM egress_flow WHERE session_id = ? ORDER BY op_seq`).all(sid) as { op_seq: number; nudge: string | null }[];
}

function kstateNudge(H: Harness, sid: string): string | null {
    const row = H.db.prepare(`SELECT value_json FROM session_ext WHERE session_id = ? AND key = 'kstate:nudge'`).get(sid) as { value_json: string } | undefined;
    return row?.value_json ?? null;
}

test("#10288: NO injection → every row is the plain snapshot, no injectRecord (negative direction)", () => {
    const H = open();
    try {
        const S = "sess-noinject";
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(2, null), baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const rows = flowRows(H, S);
        assert.equal(rows.length, 2);
        for (const r of rows) {
            assert.notEqual(r.nudge, null);
            const p = JSON.parse(r.nudge!) as Record<string, unknown>;
            assert.equal(p.injectRecord, undefined, "no injection → no injectRecord on any row");
            assert.equal(p.lastNudgeShownTokens, STATE.lastNudgeShownTokens);
        }
        assert.equal(peekNudgeInject(S), undefined);
        // the cold-rebuild key carries the raw snapshot too
        assert.equal(JSON.parse(kstateNudge(H, S)!).injectRecord, undefined);
    } finally {
        close(H);
    }
});

test("#10288: injection → the NEXT append's FIRST row carries {...state, injectRecord}; the rest stay plain; queue drains", () => {
    const H = open();
    try {
        const S = "sess-inject";
        const r = rec();
        pushNudgeInject(S, r);
        assert.deepEqual(peekNudgeInject(S), r);
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(2, null), baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const rows = flowRows(H, S);
        assert.equal(rows.length, 2);
        const first = JSON.parse(rows[0].nudge!) as Record<string, unknown>;
        assert.deepEqual(first.injectRecord, r, "row 0 carries the injection record");
        assert.equal(first.lastNudgeShownTokens, STATE.lastNudgeShownTokens, "row 0 keeps the snapshot fields");
        const second = JSON.parse(rows[1].nudge!) as Record<string, unknown>;
        assert.equal(second.injectRecord, undefined, "row 1 stays the plain snapshot");
        // the write landed → the queue drained
        assert.equal(peekNudgeInject(S), undefined);
        assert.equal(takeNudgeInject(S), undefined);
        // kstate:nudge stays the RAW snapshot (cold rebuild reads it as NudgeState)
        const kv = JSON.parse(kstateNudge(H, S)!) as Record<string, unknown>;
        assert.equal(kv.injectRecord, undefined, "kstate:nudge never carries injectRecord");
        assert.equal(kv.lastNudgeShownTokens, STATE.lastNudgeShownTokens);
    } finally {
        close(H);
    }
});

test("#10288: a CAS refusal leaves the record queued; the retry stamps it", () => {
    const H = open();
    try {
        const S = "sess-cas";
        const r = rec({ at: 999 });
        pushNudgeInject(S, r);
        // stale baseSeq → the guarded append throws, nothing writes
        assert.throws(
            () => appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(1, null), baseSeq: 99, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) }),
            EgressConcurrentWriteError,
        );
        assert.deepEqual(peekNudgeInject(S), r, "CAS refusal must NOT consume the record");
        assert.equal(flowRows(H, S).length, 0, "nothing was written");
        // the retry (real guard) stamps it
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(1, null), baseSeq: undefined, nowMs: 2000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const rows = flowRows(H, S);
        assert.equal(rows.length, 1);
        assert.deepEqual((JSON.parse(rows[0].nudge!) as Record<string, unknown>).injectRecord, r);
        assert.equal(peekNudgeInject(S), undefined);
    } finally {
        close(H);
    }
});

test("#10288: an empty batch does not consume the record", () => {
    const H = open();
    try {
        const S = "sess-empty";
        const r = rec();
        pushNudgeInject(S, r);
        const view = appendEgressTurnBatch({ store: H.store, sessionId: S, ops: [], baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        assert.equal(view.length, 0);
        assert.deepEqual(peekNudgeInject(S), r, "empty batch → no write → record stays");
        assert.equal(flowRows(H, S).length, 0);
    } finally {
        close(H);
    }
});

test("#10288: FIFO across appends + the per-session cap drops the oldest with a warn", () => {
    const H = open();
    try {
        const S = "sess-fifo";
        const r1 = rec({ at: 1, kind: "fallback" });
        const r2 = rec({ at: 2, kind: "advisory" });
        pushNudgeInject(S, r1);
        pushNudgeInject(S, r2);
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(1, null), baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        assert.deepEqual((JSON.parse(flowRows(H, S)[0].nudge!) as Record<string, unknown>).injectRecord, r1, "first append takes the FIRST record");
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(1, null), baseSeq: undefined, nowMs: 2000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const rows = flowRows(H, S);
        assert.deepEqual((JSON.parse(rows[1].nudge!) as Record<string, unknown>).injectRecord, r2, "second append takes the SECOND record");
        // cap: 65 pushes → 64 kept, the OLDEST dropped (loud warn in the seam)
        const S2 = "sess-cap";
        for (let i = 0; i < 65; i++) pushNudgeInject(S2, rec({ at: i }));
        assert.equal(peekNudgeInject(S2)!.at, 1, "cap drops the oldest (record at=0)");
        assert.equal(takeNudgeInject(S2)!.at, 1);
        assert.equal(peekNudgeInject(S2)!.at, 2);
    } finally {
        close(H);
    }
});

test("#10288: merge with no snapshot → the row-0 column is {injectRecord} alone", () => {
    const H = open();
    try {
        const S = "sess-nostate";
        const r: NudgeInjectRecord = { ranges: [{ startRef: "m00002", endRef: "m00005", count: 4, tokens: 1200 }], tier: 1, kind: "passive", at: 12345, protocol: "openai" };
        pushNudgeInject(S, r);
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(1, null), baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: undefined });
        const rows = flowRows(H, S);
        assert.equal(rows.length, 1);
        assert.deepEqual(JSON.parse(rows[0].nudge!), { injectRecord: r });
        assert.equal(peekNudgeInject(S), undefined);
    } finally {
        close(H);
    }
});

test("#10288: production shape (#8312 block-plane store) — the appendFold leg stamps row 0 + consumes on a plain turn; a real fold does neither", () => {
    const H = open();
    try {
        // The production store shape since #8312: fold methods present + a
        // defined ledger → appendEgressTurnBatch lands on the appendFold leg
        // (the single write path). The block plane itself is stubbed — this
        // test pins the ROW-0 stamp + queue consumption, not the block diff.
        const prodStore: EgressOpLogStore = {
            ...H.store,
            egressBlockView: () => new Map<string, EgressBlockSnapshot>(),
            egressBlockAppendOps: () => [],
            egressAppendFold: (sid, ops, baseSeq, nowMs, _block, nudgeJson, nudgeRow0Json) =>
                H.store.egressAppendTurn(sid, ops, baseSeq, nowMs, nudgeJson, nudgeRow0Json),
        };
        const plainLedger: EgressBlockLedgerInput = { state: { blocks: [] } as unknown as EgressBlockLedgerInput["state"], blockContents: new Map() };
        // (a) plain turn (foldPlan === null): row 0 carries the record, the
        // rest stay plain, the queue drains, kstate stays raw.
        const S = "sess-prodshape";
        const r1 = rec({ at: 111 });
        pushNudgeInject(S, r1);
        appendEgressTurnBatch({ store: prodStore, sessionId: S, ops: insOps(2, null), baseSeq: undefined, nowMs: 1000, prev: [], ledger: plainLedger, nudgeJson: JSON.stringify(STATE) });
        const rows = flowRows(H, S);
        assert.equal(rows.length, 2);
        assert.deepEqual((JSON.parse(rows[0].nudge!) as Record<string, unknown>).injectRecord, r1, "the appendFold leg stamps row 0 on a plain turn");
        assert.equal((JSON.parse(rows[1].nudge!) as Record<string, unknown>).injectRecord, undefined, "row 1 stays plain");
        assert.equal(peekNudgeInject(S), undefined, "the appendFold leg consumes the record");
        assert.equal(JSON.parse(kstateNudge(H, S)!).injectRecord, undefined, "kstate:nudge stays the raw snapshot on the fold leg too");
        // (b) real fold (block diff non-empty → foldPlan !== null): its first
        // row is a deletion turn, not a message — no stamp, no consumption.
        const S2 = "sess-prodshape-fold";
        const foldLedger: EgressBlockLedgerInput = {
            state: { blocks: [{ blockId: "b1", tier: 1, active: true, coveredRanges: [], effectiveMessageIds: [], directMessageIds: [] }] } as unknown as EgressBlockLedgerInput["state"],
            blockContents: new Map(),
        };
        const r2 = rec({ at: 222 });
        pushNudgeInject(S2, r2);
        appendEgressTurnBatch({ store: prodStore, sessionId: S2, ops: insOps(1, null), baseSeq: undefined, nowMs: 1000, prev: [], ledger: foldLedger, nudgeJson: JSON.stringify(STATE) });
        const rows2 = flowRows(H, S2);
        assert.equal(rows2.length, 1);
        assert.equal((JSON.parse(rows2[0].nudge!) as Record<string, unknown>).injectRecord, undefined, "a real fold's first row is a deletion — no stamp");
        assert.deepEqual(peekNudgeInject(S2), r2, "a real fold does not consume — the record rides the next turn's batch");
    } finally {
        close(H);
    }
});

test("#10288: D-first batch (reconcile/re-anchor shape) — row 0 is a deletion, so neither stamp nor consume (review round 2)", () => {
    const H = open();
    try {
        const S = "sess-dfirst";
        const ops1 = insOps(2, null);
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: ops1, baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const r1 = rec({ at: 444 });
        pushNudgeInject(S, r1);
        // buildReconcileOps puts the orphan-band DELETION first; the block
        // plan is null (no block change) but row 0 is a deletion, not a
        // message row — the op-type gate refuses to stamp it.
        const firstRid = (ops1[0] as InsertOp).rid;
        const ops2: EgressOp[] = [{ type: "D", start: firstRid, end: firstRid }, ...insOps(1, (ops1[1] as InsertOp).rid)];
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: ops2, baseSeq: undefined, nowMs: 2000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const rows = flowRows(H, S);
        assert.equal(rows.length, 4, "turn 1 (2 message rows) + turn 2 (D + I)");
        for (const r of rows) {
            assert.equal((JSON.parse(r.nudge!) as Record<string, unknown>).injectRecord, undefined, "no row carries the record — the D-first batch refused to stamp");
        }
        assert.deepEqual(peekNudgeInject(S), r1, "the D-first batch does NOT consume — the record rides the next message batch");
    } finally {
        close(H);
    }
});

test("#10288: a head-row insert (system sentinel rid 0) leading a batch is NOT a message row — no stamp, no consume (review round 3)", () => {
    const H = open();
    try {
        const S = "sess-headrow";
        const ops1 = insOps(2, null);
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: ops1, baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const r1 = rec({ at: 777 });
        pushNudgeInject(S, r1);
        // The system/tools head rows carry sentinel rids (system = 0, tools =
        // -1, egressHeadRowRid); a message row is an insert with rid >= 1. A
        // batch whose first op is a head-row INSERT passes the op-type gate
        // but the rid gate refuses it — the record waits for a message batch.
        const headOp: EgressOp = { type: "I", msgid: EGRESS_SYSTEM_MSGID, rid: 0, after: null, tokens: 5, typeTag: "system", bytes: JSON.stringify({ role: "system", content: "sys" }) };
        const tail = insOps(1, (ops1[1] as InsertOp).rid);
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: [headOp, ...tail], baseSeq: undefined, nowMs: 2000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        let rows = flowRows(H, S);
        assert.equal(rows.length, 4, "turn 1 (2 message rows) + turn 2 (head-row insert + message row)");
        for (const r of rows) {
            assert.equal((JSON.parse(r.nudge!) as Record<string, unknown>).injectRecord, undefined, "no row carries the record — the head-row insert refused to stamp");
        }
        assert.deepEqual(peekNudgeInject(S), r1, "the head-row batch does NOT consume — the record rides the next MESSAGE batch");
        // a subsequent message batch (row 0 rid >= 1) stamps + consumes
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(1, (tail[0] as InsertOp).rid), baseSeq: undefined, nowMs: 3000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        rows = flowRows(H, S);
        assert.equal(rows.length, 5);
        assert.deepEqual((JSON.parse(rows[4].nudge!) as Record<string, unknown>).injectRecord, r1, "the message batch stamps its row 0");
        assert.equal(peekNudgeInject(S), undefined, "queue drained");
    } finally {
        close(H);
    }
});

test("#10288: REAL UnifiedStore — the nudgeRow0Json threading survives the production write chain (review round 2)", async () => {
    // The stub prod-shape test pins the appendFold LEG's branch logic, but
    // the real store forwards nudgeRow0Json through several hops — exactly
    // the chain commit b09369d24 had to fix (v1 shipped inert in production
    // because a hop dropped it). This test builds the REAL store so a future
    // refactor that drops a forwarding hop fails HERE, not in production.
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nudge-inject-realstore-"));
    const { SessionStore, _setStoreForTest } = await import("../src/persist.ts");
    const { egressBlockLedgerFor } = await import("../src/server/egress-lane-io.ts");
    const { createInitialState } = await import("acp-kernel");
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "store replicas ready");
    try {
        const ustore = store.egressOpLogStore();
        assert.ok(ustore !== null, "egressOpLogStore present (block plane)");
        const sid = "sess-realstore";
        const session = {
            id: sid,
            meta: { protocol: "openai" },
            stats: {},
            metadata: { egressAuthority: true } as Record<string, unknown>,
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        } as never;
        const ledger = egressBlockLedgerFor(session);
        assert.ok(ledger !== undefined, "ledger defined — the appendFold leg");
        const ops1 = insOps(2, null);
        appendEgressTurnBatch({ store: ustore as never, sessionId: sid, ops: ops1, baseSeq: undefined, nowMs: 1000, prev: [], ledger, nudgeJson: JSON.stringify(STATE) });
        const r1 = rec({ at: 555 });
        pushNudgeInject(sid, r1);
        appendEgressTurnBatch({ store: ustore as never, sessionId: sid, ops: insOps(2, (ops1[1] as InsertOp).rid), baseSeq: undefined, nowMs: 2000, prev: [], ledger, nudgeJson: JSON.stringify(STATE) });
        const db = (ustore as unknown as { db: { prepare(q: string): { all(...a: unknown[]): unknown[] } } }).db;
        const rows = db.prepare("SELECT op_seq, nudge FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as { op_seq: number; nudge: string | null }[];
        assert.equal(rows.length, 4, "two turns × two message rows");
        assert.equal((JSON.parse(rows[0].nudge!) as Record<string, unknown>).injectRecord, undefined, "turn 1 rows stay plain");
        assert.equal((JSON.parse(rows[1].nudge!) as Record<string, unknown>).injectRecord, undefined, "turn 1 rows stay plain");
        assert.deepEqual((JSON.parse(rows[2].nudge!) as Record<string, unknown>).injectRecord, r1, "the REAL write chain stamps turn 2 row 0");
        assert.equal((JSON.parse(rows[3].nudge!) as Record<string, unknown>).injectRecord, undefined, "turn 2 row 1 stays plain");
        assert.equal(peekNudgeInject(sid), undefined, "queue drained through the real chain");
        const kv = db.prepare("SELECT value_json FROM session_ext WHERE session_id = ? AND key = 'kstate:nudge'").all(sid) as { value_json: string }[];
        assert.ok(kv.length > 0, "kstate:nudge written");
        assert.equal((JSON.parse(kv[0].value_json) as Record<string, unknown>).injectRecord, undefined, "kstate:nudge stays the raw snapshot through the real chain");
    } finally {
        await store.closeQuietlyAsync();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("#10288 follow-up: the point read (egressFlowOp) — what the flow-log expansion fetches — returns the nudge column with the injectRecord on the stamped row and without it on the rest (the web range-render data path)", () => {
    const H = open();
    try {
        const S = "sess-point-read";
        const r = rec({ at: 999 });
        pushNudgeInject(S, r);
        appendEgressTurnBatch({ store: H.store, sessionId: S, ops: insOps(2, null), baseSeq: undefined, nowMs: 1000, prev: [], ledger: undefined, nudgeJson: JSON.stringify(STATE) });
        const rows = flowRows(H, S);
        assert.equal(rows.length, 2);
        // the stamped (first) row: the point read carries the injectRecord + ranges
        const stamped = egressFlowOp(H.db, S, rows[0].op_seq);
        assert.ok(stamped && stamped.nudge, "the stamped row's point read returns the nudge column");
        const sp = JSON.parse(stamped.nudge);
        assert.ok(sp.injectRecord, "the stamped row carries the injectRecord");
        assert.deepEqual(sp.injectRecord.ranges, r.ranges, "the recommended ranges survive the point read");
        assert.equal(sp.injectRecord.at, 999);
        // the second row stays plain on the point read too
        const plain = egressFlowOp(H.db, S, rows[1].op_seq);
        assert.ok(plain && plain.nudge, "the plain row's point read returns the nudge column");
        assert.equal(JSON.parse(plain.nudge).injectRecord, undefined, "the non-first row stays plain on the point read");
    } finally {
        close(H);
    }
});
