/**
 * Egress state log (proposal discussions/7398, #6785 perf work;
 * MATERIALIZED form per discussions/7773 owner ruling 2026-11-26):
 * the op-log outbound view. Tests pin the CONTRACT:
 *   - replay determinism: same op sequence → same view, always;
 *   - the three row types (+I tail/anchored, -D inclusive range, +U
 *     content/number — the 7773 letter alphabet is I/D/U; the B base row
 *     never existed in this form: not written, not read) and their payload
 *     shapes;
 *   - the hard-error paths (missing anchor / missing or inverted delete
 *     endpoints / update target missing / duplicate row id) throw, never
 *     degrade fuzzy — and addressing is by row id (2026-11-27): a msgid may
 *     collide or churn, the log's anchors never do;
 *   - egress_state is the MATERIALIZED live view: its row count == the
 *     live row count (ORDER BY pos serving read, no replay); egress_flow
 *     keeps every row forever (append-only, physically never deleted —
 *     growth optimization is the separate #7475 family);
 *   - rollback: ANY point (from 0) stays reconstructible from egress_flow;
 *   - a batch that would not replay is refused at append time (#7574);
 *   - a manually planted corrupt FLOW row does not break serving while the
 *     state view is intact (the read is a consistent snapshot) — it is
 *     surfaced by the full replay (egressStateAt) and blocks the walk-back,
 *     which is the degrade path.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressStateView,
    egressStateAt,
    egressFork,
    egressMaterializeState,
    egressFlowWalkBack,
    egressStateRead,
    egressRebuildState,
    EgressStateCorruptError,
    EGRESS_SYSTEM_MSGID,
    diffEgressView,
    egressReplay,
    type EgressOp,
    type EgressViewRow,
} from "../src/storage/egress-state.ts";


// egressStateAppend (the unguarded legacy append primitive) was deleted in the
// eg-ON dead-code sweep — the production write path is egressAppendTurn (the
// same body plus the baseSeq CAS guard). Test seeds recompute the guard value
// exactly like UnifiedStore.egressStateMaxSeq (MAX(op_seq) of the flow).
function seedAppend(db: SqliteDatabase, sid: string, ops: EgressOp[], nowMs: number): void {
    const mx = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number };
    egressAppendTurn(db, sid, ops, nowMs, { baseSeq: Number(mx.mx) || 0 });
}

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-state-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-state-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return { db, dir };
}

function close(h: Harness): void {
    h.db.close();
    try {
        fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* leaked temp dir on a Windows runner is harmless */ }
}

const h = (m: string) => `h_${m}`;

// The rid IS the message number (2026-11-28): db-backed tests assert the
// stamped rids explicitly; pure diff/replay fixtures stamp rids 1..n in
// view order (the `stamped` helper) and comparisons ignore rids (norm).
const norm = (rows: EgressViewRow[]) => rows.map(({ rid, opSeq, ...rest }) => rest);

// Pure diff/replay fixtures build views without rids — diff assigns them
// defensively from its counter, but a REPLAY resolves rid anchors against
// the prev view, so tests stamp rids 1..n in view order (the same shape a
// DB-backed log holds). `next` views need none: diff reads only their
// content, and fresh rows get their rids from the diff's counter.
const stamped = (rows: EgressViewRow[]): EgressViewRow[] => rows.map((r, i) => (typeof r.rid === "number" ? r : { ...r, rid: i + 1 }));


/** Total rows of a session in BOTH tables. */
function rows(h: Harness, S: string): number {
    const n = (table: string) => (h.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(S) as { n: number }).n;
    return n("egress_state") + n("egress_flow");
}

/** Live rows (materialized view) of a session. */
function stateRows(h: Harness, S: string): number {
    return (h.db.prepare(`SELECT COUNT(*) AS n FROM egress_state WHERE session_id = ?`).get(S) as { n: number }).n;
}

/** Flow rows (append-only record) of a session. */
function flowRows(h: Harness, S: string): number {
    return (h.db.prepare(`SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?`).get(S) as { n: number }).n;
}

/** Write one op row straight into the FLOW only, bypassing the append
 *  check (7773: egress_state is the materialized live view — a hand edit
 *  targets the record, and the read path must survive it while the view is
 *  intact). */
function plant(h: Harness, S: string, op: EgressOp, opSeq: number, nowMs: number): void {
    const written =
        op.type === "I"
            ? ["I", op.rid, op.msgid, JSON.stringify({ after: op.after, tokens: op.tokens, type: op.typeTag, role: op.role }), op.bytes]
            : op.type === "D"
                ? ["D", null, null, JSON.stringify({ start: op.start, end: op.end }), null]
                : ["U", op.rid, null, JSON.stringify({ role: op.role }), op.bytes];
    const [rowType, rid, msgid, payload, bytes] = written as [string, number | null, string | null, string, string | null];
    h.db.prepare(`INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, payload, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(S, opSeq, rowType, rid, msgid, payload, bytes, nowMs);
}

test("replay determinism: the five-op example from the proposal", () => {
    const H = open();
    try {
        const S = "sess-1";
        // `after: null` means "this is the FIRST row of the view"; an append
        // names the row it follows (#7574: the stored replay now agrees with
        // the diff on this — it used to put an unanchored row at the end)
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 3, typeTag: "text", bytes: "h_a1" },
            { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 4, typeTag: "text", bytes: "h_b1" },
            { type: "I", direction: "req", rid: 3, msgid: "c", after: 2, tokens: 9, typeTag: "summary", bytes: "h_c1" },
            { type: "D", start: 1, end: 2 },
            { type: "U", rid: 3, bytes: "h_c2" },
        ], 1_000);
        const view = egressStateView(H.db, S);
        assert.deepEqual(view.map((r) => r.msgid), ["c"]);
        assert.equal(view[0].bytes, h("c2"));
        // 2026-11-28: the rid IS the message number — c was the 3rd I op
        // (a=1, b=2, c=3); the -D and +U consumed no rids, so c keeps 3
        // even though 5 ops exist
        assert.equal(view[0].rid, 3);
        // tokens/type survive the content update untouched
        assert.equal(view[0].tokens, 9);
        assert.equal(view[0].type, "summary");
        // replay twice → byte-identical
        assert.deepEqual(egressStateView(H.db, S), view);
    } finally {
        close(H);
    }
});

test("#8949: the materialized state carries its birth-I payload verbatim — the snapshot drops nothing (the after anchor and every op key are recoverable), and a later U edits the typed columns, not the birth payload", () => {
    const H = open();
    try {
        const S = "sess-payload";
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 3, typeTag: "text", role: "user", bytes: "h_a" },
            { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 4, typeTag: "text", role: "assistant", bytes: "h_b" },
            // a later update to b: the typed column (bytes) moves, the BIRTH payload must not
            { type: "U", rid: 2, bytes: "h_b2" },
        ], 1_000);
        const statePayload = (rid: number): Record<string, unknown> | null => {
            const row = H.db.prepare(`SELECT payload FROM egress_state WHERE session_id = ? AND rid = ?`).get(S, rid) as { payload: string | null } | undefined;
            return row?.payload == null ? null : JSON.parse(row.payload) as Record<string, unknown>;
        };
        const flowPayload = (rid: number): string | null => {
            const row = H.db.prepare(`SELECT payload FROM egress_flow WHERE session_id = ? AND row_type = 'I' AND rid = ?`).get(S, rid) as { payload: string | null } | undefined;
            return row?.payload ?? null;
        };
        // every state row carries a payload — never NULL (the snapshot drops nothing)
        const nulls = (H.db.prepare(`SELECT COUNT(*) AS n FROM egress_state WHERE session_id = ? AND payload IS NULL`).get(S) as { n: number }).n;
        assert.equal(nulls, 0, "no state row may have a NULL payload");
        // a's payload is its birth-I payload, verbatim, and the after anchor is recoverable
        assert.deepEqual(statePayload(1), { after: null, tokens: 3, type: "text", role: "user" });
        // b's payload is ALSO its birth — the U below edited bytes, not the payload
        assert.deepEqual(statePayload(2), { after: 1, tokens: 4, type: "text", role: "assistant" });
        // the state payload is byte-identical to the flow's I payload (one writer, one helper)
        const st = H.db.prepare(`SELECT payload FROM egress_state WHERE session_id = ? AND rid = 2`).get(S) as { payload: string };
        assert.equal(st.payload, flowPayload(2), "state payload === flow I payload, verbatim");
        // and the U landed on the typed column, not the payload: b now serves h_b2
        assert.equal(egressStateView(H.db, S).find((r) => r.msgid === "b")!.bytes, h("b2"));
    } finally {
        close(H);
    }
});

test("+I anchored insert lands mid-history; an unanchored +I is the new first row; -D endpoints are msgids, not positions", () => {
    const H = open();
    try {
        const S = "sess-2";
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 1, typeTag: "text", bytes: "h_a" },
            { type: "I", direction: "req", rid: 2, msgid: "d", after: 1, tokens: 1, typeTag: "text", bytes: "h_d" },
            { type: "I", direction: "req", rid: 3, msgid: "e", after: 2, tokens: 1, typeTag: "text", bytes: "h_e" },
            // mid-history insert anchored at a (positions of d/e shift)
            { type: "I", direction: "req", rid: 4, msgid: "b", after: 1, tokens: 1, typeTag: "text", bytes: "h_b" },
            { type: "I", direction: "req", rid: 5, msgid: "c", after: 4, tokens: 1, typeTag: "text", bytes: "h_c" },
        ], 1_000);
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["a", "b", "c", "d", "e"]);
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.rid), [1, 4, 5, 2, 3], "the live view's rids follow the flow history, not the positions");
        // a system prompt that shows up in a later turn becomes the FIRST row
        // (what the diff asks for; what the lane then serves)
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 6, msgid: "sys", after: null, tokens: 0, typeTag: "system", bytes: "h_sys" },
        ], 1_500);
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["sys", "a", "b", "c", "d", "e"]);
        // a fold deletes b..d (rids 4,5,2 by position — b=4, c=5, d=2) —
        // sys, a and e survive in place
        seedAppend(H.db, S, [{ type: "D", start: 4, end: 2 }], 2_000);
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["sys", "a", "e"]);
        // single-row delete (start == end)
        seedAppend(H.db, S, [{ type: "D", start: 1, end: 1 }], 3_000);
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["sys", "e"]);
    } finally {
        close(H);
    }
});

test("hard errors: missing anchor / missing or inverted endpoints / update target missing / duplicate msgid (#3617 negative direction)", () => {
    const H = open();
    try {
        // each scenario gets a FRESH session: replay throws at the FIRST
        // violating op in seq order, so stacking bad ops in one session would
        // only ever surface the earliest one.
        const seed = (S: string) => {
            seedAppend(H.db, S, [
                { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 1, typeTag: "text", bytes: "h_a" },
                { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 1, typeTag: "text", bytes: "h_b" },
            ], 1_000);
        };
        const corrupt = (e: unknown, re: RegExp) => e instanceof EgressStateCorruptError && re.test(e.message);
        // #7574: a batch that would not replay is REFUSED when it is appended —
        // nothing is written and the session stays on its last healthy point.
        // (It used to be written first and to blow up on the next read.)
        const refused = (S: string, ops: EgressOp[], re: RegExp) => {
            seed(S);
            assert.throws(() => seedAppend(H.db, S, ops, 2_000), (e: unknown) => corrupt(e, re), `${S}: the append refuses the batch`);
            assert.equal(rows(H, S), 4, `${S}: nothing was written (the 2 seed rows in each table)`);
            assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["a", "b"], `${S}: still on the healthy point`);
        };
        refused("anchor-missing", [
            { type: "I", direction: "req", rid: 3, msgid: "x", after: 99, tokens: 1, typeTag: "text", bytes: "h_x" },
        ], /anchor rid 99 missing/);
        refused("endpoint-missing", [{ type: "D", start: 1, end: 99 }], /delete end rid 99 missing/);
        refused("start-missing", [{ type: "D", start: 99, end: 2 }], /delete start rid 99 missing/);
        refused("inverted", [{ type: "D", start: 2, end: 1 }], /inverted/);
        refused("update-missing", [{ type: "U", rid: 99, bytes: "h_g" }], /update target rid 99 missing/);
        refused("dup-rid", [
            { type: "I", direction: "req", rid: 1, msgid: "x", after: null, tokens: 1, typeTag: "text", bytes: "h_x" },
        ], /duplicate row id 1/);
        // 2026-11-27 (row ids): a COLLIDING msgid on a fresh row is legal at
        // the log layer — addressing is by rid, so the two rows stay
        // distinguishable (before/after an edit or a re-homing) where msgids
        // cannot be.
        seed("collide");
        seedAppend(H.db, "collide", [
            { type: "I", direction: "req", rid: 3, msgid: "a", after: 1, tokens: 1, typeTag: "text", bytes: "h_x" },
        ], 3_000);
        assert.deepEqual(egressStateView(H.db, "collide").map((r) => r.rid), [1, 3, 2], "same msgid, fresh rid: both rows live and distinct");
        // 7773: a bad row that got into the FLOW some other way (a library
        // edited by hand, a half-copied backup) must NOT break serving while
        // the materialized view is intact — the read is a consistent
        // snapshot — and the full replay (the rollback path) reports it, so
        // the degrade ladder (walk-back / truncate) can reach the damage.
        const planted = (S: string, op: EgressOp, re: RegExp) => {
            seed(S);
            plant(H, S, op, 3, 2_000);
            assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["a", "b"], `${S}: the intact view still serves`);
            assert.throws(() => egressStateAt(H.db, S, Number.MAX_SAFE_INTEGER), (e: unknown) => corrupt(e, re), `${S}: the full replay reports the planted bad row`);
        };
        planted("planted-anchor", { type: "I", direction: "req", rid: 3, msgid: "x", after: 99, tokens: 1, typeTag: "text", bytes: "h_x" }, /anchor rid 99 missing/);
        planted("planted-end", { type: "D", start: 1, end: 99 }, /delete end rid 99 missing/);
        planted("planted-dup", { type: "I", direction: "req", rid: 1, msgid: "a", after: 2, tokens: 1, typeTag: "text", bytes: "h_a2" }, /duplicate row id 1/);
        // and the healthy sessions in the same db still replay cleanly (no
        // cross-session leakage from the corrupt rows)
        seed("healthy");
        assert.deepEqual(egressStateView(H.db, "healthy").map((r) => r.msgid), ["a", "b"]);
        // a GOOD op after a BAD op must not be masked: drop the bad row, replay OK
        H.db.prepare("DELETE FROM egress_flow WHERE session_id = 'planted-anchor' AND op_seq = 3").run();
        assert.deepEqual(egressStateView(H.db, "planted-anchor").map((r) => r.msgid), ["a", "b"]);
        assert.deepEqual(egressStateAt(H.db, "planted-anchor", Number.MAX_SAFE_INTEGER).map((r) => r.msgid), ["a", "b"], "the full replay is healthy again once the bad row is gone");
    } finally {
        close(H);
    }
});

test("materialized view: state row count == live row count, flow keeps its full history, no B row (7773)", () => {
    const H = open();
    try {
        const S = "sess-4";
        // 10 tail appends, then a fold collapses 1..6 into one summary
        const ops: EgressOp[] = [];
        ops.push({ type: "I", direction: "req", rid: 1, msgid: "m1", after: null, tokens: 1, typeTag: "text", bytes: "h_m1" });
        for (let i = 2; i <= 10; i++) {
            ops.push({ type: "I", direction: "req", rid: i, msgid: `m${i}`, after: i - 1, tokens: i, typeTag: "text", bytes: `h_m${i}` });
        }
        ops.push({ type: "I", direction: "req", rid: 11, msgid: "fold", after: 6, tokens: 77, typeTag: "summary", bytes: "h_fold" });
        ops.push({ type: "D", start: 1, end: 6 });
        seedAppend(H.db, S, ops, 1_000);
        const before = egressStateView(H.db, S);
        assert.deepEqual(before.map((r) => r.msgid), ["fold", "m7", "m8", "m9", "m10"]);

        // state = the live view exactly: 5 rows for 5 live messages (the 6
        // deleted ones are physically gone — 7773: D deletes the rows, no
        // tombstones); flow = the full record: every one of the 12 ops.
        assert.equal(stateRows(H, S), 5);
        assert.equal(flowRows(H, S), 12);
        // the row alphabet is I/D/U — the B base letter never exists in this
        // form (not written, not read, not in the CHECK)
        const types = (H.db.prepare("SELECT DISTINCT row_type AS t FROM egress_flow WHERE session_id = ? ORDER BY t").all(S) as { t: string }[]).map((r) => r.t);
        assert.deepEqual(types, ["D", "I"]);

        assert.deepEqual(before.map((r) => r.rid), [11, 7, 8, 9, 10], "I rows numbered (by rid) in append order (fold=11);");
        // the state row's rid == its flow I twin's rid (same rid identifies
        // the row in both tables — 2026-11-28: there is no second number)
        const twin = H.db.prepare("SELECT rid FROM egress_state WHERE session_id = ? AND msgid = ?").get(S, "fold") as { rid: number };
        assert.equal(twin.rid, 11);

        // ops after the fold still apply on the live view, numbers continue
        // from the flow high-water (11)
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 12, msgid: "m11", after: 10, tokens: 11, typeTag: "text", bytes: "h_m11" },
        ], 3_000);
        const grown = egressStateView(H.db, S);
        assert.deepEqual(grown.map((r) => r.msgid), ["fold", "m7", "m8", "m9", "m10", "m11"]);
        assert.equal(grown.find((r) => r.msgid === "m11")!.rid, 12, "the next number continues the flow high-water");
        assert.equal(stateRows(H, S), 6, "state stays == the live count");
        assert.equal(flowRows(H, S), 13, "flow keeps every row");
        // the serving read is byte-stable across calls (no replay wobble)
        assert.deepEqual(egressStateView(H.db, S), grown);
    } finally {
        close(H);
    }
});

test("rollback: every point — from 0 up — stays reconstructible from egress_flow (no base concept, 7773)", () => {
    const H = open();
    try {
        const S = "sess-5";
        // snapshot the view at every seq 1..6
        const snapshots = new Map<number, EgressViewRow[]>();
        for (let i = 1; i <= 5; i++) {
            seedAppend(H.db, S, [
                { type: "I", direction: "req", rid: i, msgid: `m${i}`, after: i === 1 ? null : i - 1, tokens: i, typeTag: "text", bytes: `h_m${i}` },
            ], 1_000 + i);
            snapshots.set(i, egressStateView(H.db, S));
        }
        seedAppend(H.db, S, [{ type: "U", rid: 2, bytes: "h_m2-edit" }], 6_000);
        snapshots.set(6, egressStateView(H.db, S));
        assert.equal(snapshots.get(6)![1].rid, 2, "the +U did not change m2's number");
        // the materialized view serves the current point byte-identically to
        // the full replay (state == replay(flow) after every write)
        assert.deepEqual(egressStateView(H.db, S), egressStateAt(H.db, S, 6));
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 6, msgid: "m6", after: 5, tokens: 6, typeTag: "text", bytes: "h_m6" },
        ], 11_000);
        const later = egressStateView(H.db, S);
        assert.deepEqual(egressStateAt(H.db, S, 7), later, "a point after the last write");
        // seq 0 = empty view
        assert.deepEqual(egressStateAt(H.db, S, 0), []);
        // the flow is append-only and holds the WHOLE history: every earlier
        // point reconstructs byte-for-byte from it (no base floor to stop at)
        for (const seq of [1, 2, 3, 4, 5, 6, 7]) {
            assert.deepEqual(egressStateAt(H.db, S, seq), snapshots.has(seq) ? snapshots.get(seq) : later, `seq ${seq} reconstructs`);
        }
    } finally {
        close(H);
    }
});

// ---- diff engine (segment 2) ------------------------------------------

const V = (msgid: string, bytes = "h_" + msgid, tokens = 3, type = "text"): EgressViewRow =>
    ({ msgid, tokens, type, bytes, direction: "req" });


test("diff: case 1 — tail append emits exactly one +I anchored to the last row", () => {
    const prev = stamped([V("a"), V("b")]);
    const next = [...prev, V("c")];
    const ops = diffEgressView(prev, next);
    assert.deepEqual(ops, [{ type: "I", direction: "req", rid: 3, msgid: "c", after: 2, tokens: 3, typeTag: "text", bytes: "h_c" }]);
    assert.deepEqual(norm(egressReplay(prev, ops)), norm(next));
});

test("diff: cases 2+3 — nudge appears (+I) and vanishes (-D) without touching the prefix", () => {
    const base = stamped([V("a"), V("b")]);
    const nudged = stamped([...base, V("nudge", "h_n", 1, "nudge")]);
    assert.deepEqual(diffEgressView(base, nudged), [
        { type: "I", direction: "req", rid: 3, msgid: "nudge", after: 2, tokens: 1, typeTag: "nudge", bytes: "h_n" },
    ]);
    assert.deepEqual(norm(egressReplay(base, diffEgressView(base, nudged))), norm(nudged));
    assert.deepEqual(diffEgressView(nudged, base), [{ type: "D", start: 3, end: 3 }]);
    assert.deepEqual(norm(egressReplay(nudged, diffEgressView(nudged, base))), norm(base));
});

test("diff: case 4 — fold replaces a range with one summary row after the surviving anchor", () => {
    const prev = stamped([V("a"), V("b"), V("c"), V("d"), V("e"), V("f")]);
    // rid-only: survivors keep their rid (prev[0]=a rid1, prev[5]=f rid6); the
    // summary is new (no rid) -> fresh I; b..e (rid2..5) leave via D.
    const folded = [prev[0], V("sum", "h_sum", 42, "acp_summary"), prev[5]];
    assert.deepEqual(diffEgressView(prev, folded), [
        { type: "D", start: 2, end: 5 },
        { type: "I", direction: "req", rid: 7, msgid: "sum", after: 1, tokens: 42, typeTag: "acp_summary", bytes: "h_sum" },
    ]);
    assert.deepEqual(norm(egressReplay(prev, diffEgressView(prev, folded))), norm(folded));
});

test("diff: case U — content edit of an existing row is a +U, position and triple untouched", () => {
    const prev = stamped([V("a", "h_a1"), V("b")]);
    const next = [{ ...prev[0], bytes: "h_a2" }, prev[1]];
    assert.deepEqual(diffEgressView(prev, next), [{ type: "U", rid: 1, bytes: "h_a2" }]);
    const replayed = egressReplay(prev, diffEgressView(prev, next));
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed[0].tokens, 3, "+U must not touch tokens");
});

// #9014: the fork cutoff (egress_base_rid = the tail's rid) is evaluated BY VIEW
// POSITION in the diff leg too, mirroring upsertEgressRows. The tail deliberately
// skips higher-numbered mid-view rows — fold carriers, re-inserted rows — that sit
// EARLIER in the view, so a numeric `rid > cut` would reject them every turn.
test("diff: #9014 — the fork cutoff is evaluated BY VIEW POSITION: a mid-view row above the tail's rid binds, a genuinely post-fork row is still rejected", () => {
    // Scenario 1 — a mid-view row whose rid sits ABOVE the tail's binds by position.
    // View: [mid(rid5) @pos0, tail(rid4) @pos1]; the cutoff is the tail's rid 4 (the
    // last non-system row IN VIEW ORDER). mid sits earlier in the view (pos 0) but
    // carries a higher rid (5) than the tail — the fold-carrier / re-insert shape
    // #9014 describes. The numeric `rid > cut` guard rejects it (5 > 4); the
    // view-position guard binds it (pos 0 <= tail's pos 1).
    const prev1: EgressViewRow[] = [
        { msgid: "mid", tokens: 3, type: "text", bytes: "h_mid", direction: "req", rid: 5 },
        { msgid: "tail", tokens: 3, type: "text", bytes: "h_tail", direction: "req", rid: 4 },
    ];
    const ops1 = diffEgressView(prev1, [prev1[0], prev1[1]], 5, { matchCutoffRid: 4 });
    assert.deepEqual(ops1, [], `mid-view row (rid 5 > tail 4, pos 0 <= tail's pos 1) binds — got ${JSON.stringify(ops1)}`);
    assert.deepEqual(norm(egressReplay(prev1, ops1)), norm([prev1[0], prev1[1]]));

    // Scenario 2 — a genuinely post-fork row (view position AFTER the cutoff) is
    // still rejected: it re-enters fresh and its old occurrence retires. The
    // position guard narrows WHERE a rid binds; it never resurrects a post-fork row.
    // View: [u3@3 pos0, u4@4 pos1=tail, u6@6 pos2]; cutoff = 4 (pos 1).
    const prev2: EgressViewRow[] = [
        { msgid: "u3", tokens: 3, type: "text", bytes: "h_u3", direction: "req", rid: 3 },
        { msgid: "u4", tokens: 3, type: "text", bytes: "h_u4", direction: "req", rid: 4 },
        { msgid: "u6", tokens: 3, type: "text", bytes: "h_u6", direction: "req", rid: 6 },
    ];
    const ops2 = diffEgressView(prev2, [prev2[0], prev2[1], prev2[2]], 6, { matchCutoffRid: 4 });
    const d2 = ops2.filter((o) => o.type === "D");
    const i2 = ops2.filter((o) => o.type === "I");
    assert.equal(d2.length, 1, `the post-fork row's old occurrence (u6) retires — got ${JSON.stringify(ops2)}`);
    assert.equal(i2.length, 1, `the post-fork row (u6, pos 2 > cutoff pos 1) re-enters fresh — got ${JSON.stringify(ops2)}`);
});

// ---- collision pairs (same msgid, distinct rids — #7851) -----------------
// The host minted two rows with the SAME msgid (a collision). Addressing is
// by rid, so both stay live and distinct — but the DIFF must also be
// occurrence-aware: deleting one of the pair must D the right occurrence,
// not leave a ghost or write one row's bytes onto the other's rid.

test("diff: collision pair — deleting the second row is a pure -D, no ghost (issue repro case 1)", () => {
    // prev = [A(x,bytesA,rid1), B(x,bytesB,rid2)]; next = [A(x,bytesA)]
    const prev = stamped([V("x", "h_xA"), V("x", "h_xB")]);
    const next = [prev[0]];
    const ops = diffEgressView(prev, next);
    // The survivor keeps its OWN rid (bytes match the first occurrence) — a
    // pure -D of the deleted occurrence. The old first-wins spine marked both
    // rows "spine" (spine.has(msgid) was true for both), so it emitted NO D
    // and B stayed live (ghost).
    assert.deepEqual(ops, [{ type: "D", start: 2, end: 2 }]);
    const replayed = egressReplay(prev, ops);
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed.length, 1, "the deleted occurrence is gone — no ghost row");
    assert.equal(replayed[0].rid, 1, "the survivor keeps its own rid");
    assert.equal(replayed[0].bytes, "h_xA");
});

test("diff: collision pair — deleting the first row keeps the second's bytes on its own rid (issue repro case 2)", () => {
    // prev = [A(x,bytesA,rid1), B(x,bytesB,rid2)]; next = [B(x,bytesB)]
    const prev = stamped([V("x", "h_xA"), V("x", "h_xB")]);
    const next = [prev[1]];
    const ops = diffEgressView(prev, next);
    // The survivor (B) keeps its OWN rid (bytes match the second occurrence)
    // — a pure -D of A. The old first-wins code matched next to A (rid1) and
    // emitted U{rid1, bytesB}, leaving BOTH rows with B's bytes (mismatch)
    // with A still live (ghost).
    assert.deepEqual(ops, [{ type: "D", start: 1, end: 1 }]);
    const replayed = egressReplay(prev, ops);
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed.length, 1, "the deleted occurrence is gone — no ghost row");
    assert.equal(replayed[0].rid, 2, "the survivor keeps its own rid");
    assert.equal(replayed[0].bytes, "h_xB");
});

test("diff: collision pair — editing the surviving row is a +U on its own rid", () => {
    // prev = [A(x,bytesA,rid1), B(x,bytesB,rid2)]; next = [A(x,bytesA2)]
    // A survives with CHANGED bytes — the U must land on A's rid (1), not
    // silently target the first-wins row's bytes.
    const prev = stamped([V("x", "h_xA"), V("x", "h_xB")]);
    const next = [{ ...prev[0], bytes: "h_xA2" }];
    const ops = diffEgressView(prev, next);
    // D ops are emitted before U ops (the diff's fixed op order).
    assert.deepEqual(ops, [
        { type: "D", start: 2, end: 2 },
        { type: "U", rid: 1, bytes: "h_xA2" },
    ]);
    const replayed = egressReplay(prev, ops);
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].rid, 1, "the edited row keeps its own rid");
    assert.equal(replayed[0].bytes, "h_xA2");
});

// ---- rid-only binding (#9013, retires the 2026-12-18 msgid-agreement fix)
test("diff: a row binds by rid ALONE — a different msgid on the slot never blocks the bind", () => {
    // prev = [a(rid1,"h_a"), b(rid2,"h_b")]; a survives, the second slot is
    // re-rendered under msgid "x" (the fork case: the child's clean context
    // re-mints ids, or an idless client has none). rid is the SOLE identity:
    // the slot binds to rid 2, its bytes update, and the row keeps its birth
    // msgid "b" — the U carries no msgid, so no cross-check can contradict.
    const prev = stamped([V("a", "h_a"), V("b", "h_b")]);
    const next = [prev[0], { ...V("x", "h_x"), rid: 2 }];
    const ops = diffEgressView(prev, next);
    assert.deepEqual(ops, [{ type: "U", rid: 2, bytes: "h_x" }]);
    const replayed = egressReplay(prev, ops);
    assert.equal(replayed.length, 2);
    assert.equal(replayed[1].msgid, "b", "the bound row keeps its birth msgid — msgid is metadata, not identity");
    assert.equal(replayed[1].bytes, "h_x", "the re-rendered bytes landed on the bound rid");
});

// ---- Path A shape (discussions/7836): a message's parts are N rows sharing
// the element msgid (distinct rids, distinct bytes). The occurrence-aware diff
// must handle the general N case (not just #7851's 2-row adversarial pair).
test("diff: 3-part message (one element, N occurrences) — editing part 3 is a +U on its own rid (Path A shape)", () => {
    const prev = stamped([V("m1", "h_p0"), V("m1", "h_p1"), V("m1", "h_p2")]); // rids 1,2,3
    const next = [prev[0], prev[1], { ...prev[2], bytes: "h_p2x" }]; // part 3 (rid3) edited
    const ops = diffEgressView(prev, next);
    assert.deepEqual(ops, [{ type: "U", rid: 3, bytes: "h_p2x" }], "exactly one +U on the edited part's rid");
    const replayed = egressReplay(prev, ops);
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed.length, 3, "all three parts stay live");
});

test("diff: deleting the last part of a 3-part message is a clean -D of its rid (Path A shape)", () => {
    const prev = stamped([V("m1", "h_p0"), V("m1", "h_p1"), V("m1", "h_p2")]); // rids 1,2,3
    const next = [prev[0], prev[1]]; // part 3 (rid3) removed
    const ops = diffEgressView(prev, next);
    assert.deepEqual(ops, [{ type: "D", start: 3, end: 3 }], "a pure -D of the removed part, no ghost");
    const replayed = egressReplay(prev, ops);
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed.length, 2, "the removed part is gone");
});

// ---- rid lifecycle (2026-11-28 owner ruling, discussions/7903) ---------
// The rid IS the message number: one-shot, never re-issued. A D retires
// its rids forever; an I that tries to reuse a spent rid (live OR retired)
// is refused at append time. This is the exact class the old dual-number
// scheme got wrong (the 2026-11-28 incident): a fold re-citing a retired
// number onto a live row collided and corrupted the log permanently.

test("diff: fold — the summary takes a FRESH rid and never inherits a folded row's", () => {
    const prev = stamped([V("a"), V("b"), V("c"), V("d"), V("e")]); // rids 1..5
    const next = [prev[0], V("sum", "h_sum", 40, "acp_summary"), prev[4]];
    assert.deepEqual(diffEgressView(prev, next), [
        { type: "D", start: 2, end: 4 },
        { type: "I", direction: "req", rid: 6, msgid: "sum", after: 1, tokens: 40, typeTag: "acp_summary", bytes: "h_sum" },
    ]);
    const replayed = egressReplay(prev, diffEgressView(prev, next));
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed[1].rid, 6, "the summary is a NEW message with a NEW number — it never inherits a folded row's");
});

test("append: a retired rid is never re-issued — an I reusing it is refused and the log is intact (2026-11-28 incident class)", () => {
    const H = open();
    const S = "s-ridlifecycle";
    try {
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 1, typeTag: "text", bytes: "h_a" },
            { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 1, typeTag: "text", bytes: "h_b" },
            { type: "D", start: 1, end: 1 },
            { type: "I", direction: "req", rid: 3, msgid: "c", after: 2, tokens: 1, typeTag: "text", bytes: "h_c" },
        ], 1_000);
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["b", "c"]);
        // the old scheme's fatal shape: an I that REUSES retired rid 1 (the
        // row the fold deleted). With dual numbers this is how a fold
        // "re-homed" a retired citation onto a live row's number — here the
        // rid IS the number, so the append must refuse the batch outright
        // (and, crucially, write nothing).
        assert.throws(
            () => seedAppend(H.db, S, [
                { type: "I", direction: "req", rid: 1, msgid: "d", after: 3, tokens: 1, typeTag: "text", bytes: "h_d" },
            ], 2_000),
            (e: unknown) => e instanceof EgressStateCorruptError && /duplicate row id 1/.test(e.message),
            "the re-used retired rid is refused",
        );
        assert.deepEqual(egressStateView(H.db, S).map((r) => r.msgid), ["b", "c"], "nothing was written — the log stays on its last healthy point");
        // the NEXT fresh rid continues past every issued rid (1,2,3 — 1 is
        // spent forever, it is not a free slot)
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 4, msgid: "d", after: 3, tokens: 1, typeTag: "text", bytes: "h_d" },
        ], 3_000);
        const view = egressStateView(H.db, S);
        assert.deepEqual(view.map((r) => r.rid), [2, 3, 4], "numbering continues past the retired rid, never into it");
        // a +U never renumbers: editing the row keeps its rid (= number)
        seedAppend(H.db, S, [
            { type: "U", rid: 4, bytes: "h_d2" },
        ], 4_000);
        assert.equal(egressStateView(H.db, S).find((r) => r.msgid === "d")!.rid, 4, "+U does not change the number");
        // full replay stays in lock-step with the materialized view
        assert.deepEqual(egressStateAt(H.db, S, Number.MAX_SAFE_INTEGER), egressStateView(H.db, S));
    } finally {
        close(H);
    }
});

test("diff: rid-only — reordering rid-tagged rows is a no-op (rid is stable identity, no renumber)", () => {
    const prev = stamped([V("a"), V("b")]);
    const next = [prev[1], prev[0]]; // swap: b, a — both rows carry their own rid
    // rid is the row identity (ruling 2026-12-18): a row with the same rid IS
    // the same row, so a pure reorder binds both by rid and emits nothing. The
    // old "move = D+I (consumes a rid)" was composite-spine monotonicity-repair
    // fallback — removed; rows no longer renumber when their order changes.
    assert.deepEqual(diffEgressView(prev, next), []);
});

test("diff: mid-conversation insertion in an idless session keeps stable rids (server-issued identity C1)", () => {
    // idless rows (msgid="") share ONE structural key (`\0single\0ct:text` —
    // the "" msgid groups them; role is not part of the key). Before the
    // two-pass spine, a message first appearing mid-conversation shifted the
    // positional consumption and re-bound every rid after the insertion point
    // onto DIFFERENT content — silent permanent corruption (the damaged state
    // is self-consistent, and idless record-only turns are unarmed, so
    // assertEgressOpsInvariants never ran to catch it). The fix: pass 1 pins
    // bytes-equal occurrences positionally; pass 2 refuses to let a new/edited
    // row steal an occurrence whose bytes a stable row will claim. Stable rows
    // keep their rids; the inserted row takes a fresh one.
    const prev = stamped([V("", "u1"), V("", "a1"), V("", "u2")]); // rids 1, 2, 3
    const next = [prev[0], V("", "u_new"), prev[1], prev[2]];       // u1, u_new, a1, u2
    const ops = diffEgressView(prev, next);
    // exactly one insertion — no D, and crucially no U re-binding a stable rid
    assert.deepEqual(ops, [
        { type: "I", direction: "req", rid: 4, msgid: "", after: 1, tokens: 3, typeTag: "text", bytes: "u_new" },
    ]);
    const replayed = egressReplay(prev, ops);
    assert.deepEqual(norm(replayed), norm(next));
    assert.equal(replayed.find((r) => r.bytes === "u1")!.rid, 1, "u1 keeps rid 1");
    assert.equal(replayed.find((r) => r.bytes === "a1")!.rid, 2, "a1 keeps rid 2 — NOT re-bound to u_new's bytes");
    assert.equal(replayed.find((r) => r.bytes === "u2")!.rid, 3, "u2 keeps rid 3 — NOT deleted + re-inserted");
    assert.equal(replayed.find((r) => r.bytes === "u_new")!.rid, 4, "the inserted row takes a fresh rid");
});

test("diff: empty views and empty diff (both directions)", () => {
    assert.deepEqual(diffEgressView([], []), []);
    assert.deepEqual(diffEgressView(stamped([V("a"), V("b")]), stamped([V("a"), V("b")])), []);
    const fromEmpty = diffEgressView([], [V("a"), V("b")]);
    assert.deepEqual(fromEmpty, [
        { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 3, typeTag: "text", bytes: "h_a" },
        { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 3, typeTag: "text", bytes: "h_b" },
    ]);
    const toEmpty = diffEgressView(stamped([V("a"), V("b")]), []);
    assert.deepEqual(toEmpty, [{ type: "D", start: 1, end: 2 }]);
});

test("diff property: 300 random sparse mutations — replay(prev, diff) ≡ next, ops apply to the DB state too", () => {
    const H = open();
    try {
        let view: EgressViewRow[] = [];
        const rand = (n: number) => Math.floor(Math.random() * n);
        for (let iter = 0; iter < 300; iter++) {
            const op = rand(4);
            const prev = view;
            const next = [...view];
            if (op === 0 && next.length < 40) {
                next.push(V(`m${Math.random().toString(36).slice(2, 8)}`));
            } else if (op === 1 && next.length > 1) {
                next.splice(next.length - 1 - rand(2), 1);
            } else if (op === 2 && next.length > 2) {
                // fold: replace a run of 2..4 with one summary
                const at = rand(next.length - 2);
                const len = 2 + rand(3);
                next.splice(at, len, V(`sum${iter}`, `h_sum${iter}`, 40, "acp_summary"));
            } else if (op === 3 && next.length > 0) {
                const i = rand(next.length);
                next[i] = { ...next[i], bytes: "edited_" + i + "_" + iter };
            }
            // (the old "move a row to a new position" mutation is gone: under
            // rid-only a pure reorder emits no op and replay identity is
            // order-sensitive, so it no longer models a real transition.)
            const ops = diffEgressView(prev, next);
            assert.deepEqual(norm(egressReplay(prev, ops)), norm(next), `replay identity at iter ${iter}`);
            // carry the REPLAYED view forward (it carries the rids the next
            // iteration's diff/replay must resolve; norm-identity above
            // already proved it equals `next`)
            view = egressReplay(prev, ops);
        }
        // the final view also round-trips through the DB: rebuild from ops
        const S = "prop-db";
        const rebuild: EgressOp[] = [];
        let cur: EgressViewRow[] = [];
        for (let iter = 0; iter < 300; iter++) {
            // re-derive is expensive; instead verify the FINAL view through
            // a fresh log built from the final diff from empty
            void iter;
        }
        const fromEmpty = diffEgressView([], view);
        seedAppend(H.db, S, fromEmpty, 1_000);
        assert.deepEqual(norm(egressStateView(H.db, S)), norm(view), "DB log built from diff(empty, final) replays to the final view");
    } finally {
        close(H);
    }
});

test("fork: whole-table copy — the child inherits the parent number space and retired marks (ruling 7439)", () => {
    const H = open();
    try {
        const P = "parent";
        const C = "child";
        seedAppend(H.db, P, [
            { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 1, typeTag: "text", bytes: "h_a" },
            { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 1, typeTag: "text", bytes: "h_b" },
            { type: "I", direction: "req", rid: 3, msgid: "sum", after: 2, tokens: 5, typeTag: "summary", bytes: "h_sum" },
            { type: "D", start: 1, end: 2 },
        ], 1_000);
        // no compaction step exists (7773): the state IS the live view and
        // the flow keeps everything — the fork copies both tables as-is
        const parentView = egressStateView(H.db, P);

        const copied = egressFork(H.db, P, C);
        assert.ok(copied > 0, "rows copied");
        assert.deepEqual(egressStateView(H.db, C), parentView, "child view == parent view (incl. numbers)");

        // the child's NEXT number continues where the parent stopped (a=1,
        // b=2, sum=3 — b's deletion retired 2, it is never re-issued) AND
        // its next rid continues where the parent's flow stopped (1..3
        // spent, 2 twice-over by the D)
        seedAppend(H.db, C, [
            { type: "I", direction: "req", rid: 4, msgid: "c2", after: 3, tokens: 1, typeTag: "text", bytes: "h_c2" },
        ], 3_000);
        const childView = egressStateView(H.db, C);
        assert.equal(childView.find((r) => r.msgid === "c2")!.rid, 4, "child continues the parent high-water");
        // and the parent's own next number is UNTOUCHED by the fork
        seedAppend(H.db, P, [
            { type: "I", direction: "req", rid: 4, msgid: "p2", after: 3, tokens: 1, typeTag: "text", bytes: "h_p2" },
        ], 4_000);
        assert.equal(egressStateView(H.db, P).find((r) => r.msgid === "p2")!.rid, 4, "parent numbering independent of the fork");

        // #8774: the fork copies the direction column verbatim — a captured
        // 'res' row stays 'res' in the child, never re-derived from content;
        // the D range's NULL direction stays NULL.
        seedAppend(H.db, P, [
            { type: "I", direction: "res", rid: 5, msgid: "", after: 4, tokens: 1, typeTag: "text", bytes: "h_res" },
        ], 5_000);
        const C2 = "child2";
        egressFork(H.db, P, C2);
        const dirs2 = (H.db.prepare("SELECT rid, direction FROM egress_state WHERE session_id = ? ORDER BY rid").all(C2) as Array<{ rid: number; direction: string }>).map((r) => ({ rid: r.rid, direction: r.direction }));
        assert.deepEqual(dirs2, [
            { rid: 3, direction: "req" },
            { rid: 4, direction: "req" },
            { rid: 5, direction: "res" },
        ], "the second fork carries the captured 'res' direction verbatim");
        const flowDirs = H.db.prepare("SELECT row_type, direction FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(C) as Array<{ row_type: string; direction: string | null }>;
        // 4 copied ops (3 I + the D range) + the child's OWN append at rid 4
        assert.deepEqual(flowDirs.map((r) => r.direction), ["req", "req", "req", null, "req"], "the first child's flow carries birth directions; the D range stays NULL; the child's own append follows");

        // no-op without egress rows
        const none = egressFork(H.db, "stranger", C);
        assert.equal(none, 0, "fork from a session without egress rows is a no-op");
        assert.throws(() => egressFork(H.db, P, P), /conflicting fork lineage/);
    } finally {
        close(H);
    }
});

test("system row: rid 0 update replays and sys_in survives rebuild (#8057)", () => {
    const H = open();
    try {
        const S = "sess-sys";
        const sysInOf = (s: string) =>
            (H.db.prepare("SELECT sys_in FROM egress_state WHERE session_id = ? AND msgid = ?").get(s, EGRESS_SYSTEM_MSGID) as { sys_in: string | null }).sys_in;
        // the write path accepts a system U at the sentinel rid 0 and the
        // live projection carries the new raw input
        egressStateAppend(H.db, S, [
            { type: "I", rid: 0, msgid: EGRESS_SYSTEM_MSGID, after: null, tokens: 1, typeTag: "text", bytes: "assembled A", sysIn: "raw A" },
        ], 1_000);
        egressStateAppend(H.db, S, [
            { type: "U", rid: 0, bytes: "assembled B", sysIn: "raw B" },
        ], 2_000);
        assert.equal(sysInOf(S), "raw B", "live projection holds the latest raw input");
        // replay must accept the same rid 0 update (it used to throw
        // "update at op_seq=2 has no row id" and walk-back rolled the
        // healthy prefix back to seq 1)
        const at2 = egressStateAt(H.db, S, 2);
        assert.equal(at2[0].bytes, "assembled B");
        assert.equal(at2[0].sysIn, "raw B", "replay retains the supplied raw input");
        assert.equal(egressFlowWalkBack(H.db, S)?.seq, 2, "walk-back keeps the healthy prefix");
        // a U that omits sysIn preserves the prior raw input, and a full
        // rebuild from the flow keeps it too (materialize used to write
        // NULL, losing the raw input on recovery)
        egressStateAppend(H.db, S, [
            { type: "U", rid: 0, bytes: "assembled C" },
        ], 3_000);
        egressRebuildState(H.db, S);
        assert.equal(sysInOf(S), "raw B", "rebuild preserves the prior raw input when a U omits sysIn");
        assert.equal(egressStateView(H.db, S)[0].sysIn, "raw B");
        // insert-only history: rebuild keeps the insert's raw input
        const S2 = "sess-sys-insert-only";
        egressStateAppend(H.db, S2, [
            { type: "I", rid: 0, msgid: EGRESS_SYSTEM_MSGID, after: null, tokens: 1, typeTag: "text", bytes: "assembled A", sysIn: "raw A" },
        ], 1_000);
        egressRebuildState(H.db, S2);
        assert.equal(sysInOf(S2), "raw A", "rebuild after only the insert keeps sys_in");
        // a negative rid is still corruption (#9013: a U targets rid >= 0)
        const S3 = "sess-sys-bad";
        plant(H, S3, { type: "I", rid: 0, msgid: EGRESS_SYSTEM_MSGID, after: null, tokens: 1, typeTag: "text", bytes: "assembled A" }, 1, 1_000);
        plant(H, S3, { type: "U", rid: -1, bytes: "x" }, 2, 2_000);
        assert.throws(() => egressStateAt(H.db, S3, 2), /has no row id/);
    } finally {
        close(H);
    }
});

test("#8949: the fork copies the state snapshot's payload verbatim — the child never drops the birth metadata", () => {
    const H = open();
    try {
        const P = "fork-payload-p", C = "fork-payload-c";
        seedAppend(H.db, P, [
            { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 1, typeTag: "text", bytes: "h_a" },
            { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 1, typeTag: "text", bytes: "h_b" },
        ], 1_000);
        egressFork(H.db, P, C);
        const payloads = (sid: string) => (H.db.prepare("SELECT payload FROM egress_state WHERE session_id = ? ORDER BY rid").all(sid) as Array<{ payload: string | null }>).map((r) => r.payload);
        assert.ok(payloads(C).every((p) => p != null), "every child state row carries a payload (the fork copied it, never dropped)");
        assert.deepEqual(payloads(C), payloads(P), "child payloads == parent payloads, verbatim");
    } finally {
        close(H);
    }
});

test("#8949: the rebuild path (egressMaterializeState) carries the birth-I payload into the snapshot — recovery never drops the op metadata", () => {
    const H = open();
    try {
        const S = "sess-materialize";
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 1, msgid: "a", after: null, tokens: 3, typeTag: "text", role: "user", bytes: "h_a" },
            { type: "I", direction: "req", rid: 2, msgid: "b", after: 1, tokens: 4, typeTag: "text", role: "assistant", bytes: "h_b" },
        ], 1_000);
        // rebuild from the flow (delete + re-materialize), exactly as recovery does
        const maxOp = (H.db.prepare("SELECT MAX(op_seq) AS mx FROM egress_flow WHERE session_id = ?").get(S) as { mx: number }).mx;
        egressMaterializeState(H.db, S, egressStateAt(H.db, S, maxOp), 2_000);
        const nulls = (H.db.prepare("SELECT COUNT(*) AS n FROM egress_state WHERE session_id = ? AND payload IS NULL").get(S) as { n: number }).n;
        assert.equal(nulls, 0, "the rebuild never writes a NULL payload");
        const a = JSON.parse((H.db.prepare("SELECT payload FROM egress_state WHERE session_id = ? AND rid = 1").get(S) as { payload: string }).payload);
        assert.deepEqual(a, { after: null, tokens: 3, type: "text", role: "user" }, "the rebuilt row carries its birth-I payload, after anchor and all");
    } finally {
        close(H);
    }
});
