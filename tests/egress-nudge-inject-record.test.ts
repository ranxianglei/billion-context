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
import { egressAppendTurn, egressStateRead, EgressConcurrentWriteError, type EgressOp } from "../src/storage/egress-state.ts";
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
