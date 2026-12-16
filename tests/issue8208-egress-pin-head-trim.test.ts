/**
 * #8208 — the egress pin's ledger element sequence assumed that every element
 * carries its HEAD row (ordinal 0) in the live view. Part-trim retires
 * volatile rows (e.g. a long reasoning head) and can leave ONLY `#pN` part
 * rows for an element — the incident ledger kept `25669d71#p1` after its 14k
 * token reasoning head was trimmed, with no head row left.
 *
 * The old `ordinal !== 0` guard skipped those part-only rows, so the element
 * vanished from the ledger element sequence and every LATER rank shifted by
 * one. The anchor offset (d) was then computed one off, and the re-stamp gave
 * each downstream core its NEIGHBOR's ledger id — the assistant reply after a
 * compress (`38b2621f`) was stamped as a later element's id, so from the
 * D-gate's point of view that row "disappeared from the view with its whole
 * element". No exemption matched (not a fold, not a reanchor, not a fork, not
 * flanked by a carrier, not a compress exchange, not a summary carrier) → 500
 * egress_invariant_fault, and every retry re-derived the same mislabeled view
 * → a permanent deadlock.
 *
 * Fix under test (src/snapshot/stage0.ts tryEgressPin): register each element
 * at the rank of its FIRST live row, whatever ordinal that row is. Consecutive
 * part rows of one element still collapse to a single rank (parts are
 * contiguous in the ledger), and the element base (no `#pN`) is the render
 * host — so ordinal-0 heads behave byte-identically to before.
 *
 * Scenarios:
 *   P1 the issue's shape — a `#pN`-only (head-trimmed) element mid-ledger.
 *      Post-fix every later element keeps its true id; pre-fix the downstream
 *      elements are mis-stamped by one (the row after the trimmed element loses
 *      its id — the D-gate fault).
 *   P2 control — a normal 1:1 ledger (every element a single head core) pins
 *      byte-identically (no regression to the common path).
 *   P3 a head-trimmed element with TWO surviving part rows still collapses to
 *      a single rank (consecutive-dedupe holds when the head is gone).
 *   P4 a split element (head + `#p1` both live, a 2-core wire group) pins
 *      byte-identically — the fix must not disturb the common split path.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BiliMessage } from "acp-kernel/wire";
import { UnifiedStore } from "../src/storage/store.ts";
import { tryIncrementalPin } from "../src/snapshot/stage0.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { DbLike } from "../src/storage/snap.ts";

process.env.BILI_PERSIST_ZSTD = "0";
// KDD #25: force the full table set so UnifiedStore.open creates the egress
// tables regardless of the host's rollout.
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

// A minimal core for the pin — only `id` (and optionally `wireIndex`) is read;
// the rest is carried along verbatim by the re-stamp spread.
function v(id: string, role: string = "user"): BiliMessage {
    return { id, role, content: `c-${id}` } as unknown as BiliMessage;
}

function harness(t: test.TestContext) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8208-pin-"));
    const prevEnv: Record<string, string | undefined> = {};
    for (const k of ["BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
        prevEnv[k] = process.env[k];
        process.env[k] = k.startsWith("XDG") ? dir : "1";
    }
    process.env.BILI_STORAGE_UNIFIED = "full";
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    // runStage0/tryIncrementalPin reach the store through the SessionStore seam
    // — hand it the snap delegates (delegating to the real UnifiedStore) plus
    // the egress op-log store so isEgressPinLedger/snapPinLiveIds read the
    // seeded egress tables (the #B2 id-anchored pin branch).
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

/** Seed a consistent egress ledger (state + flow I-twins) for `sid` from a
 *  list of [msgid, partNum] rows in pos order (rid/pos/op_seq dense from 1).
 *  A partNum of null/0 = the head row (wire id == msgid); partNum N>0 = a
 *  `#pN` part row (wire id rendered as `<msgid>#pN`). */
function seedEgress(db: DbLike, sid: string, rows: [string, number | null][]): void {
    const now = Date.now();
    const coreId = (msgid: string, partNum: number | null): string =>
        partNum === null || partNum === 0 ? msgid : `${msgid}#p${partNum}`;
    rows.forEach(([msgid, partNum], i) => {
        const rid = i + 1;
        const pos = i;
        const opSeq = i + 1; // the row's I op; state.op_seq must equal it
        const id = coreId(msgid, partNum);
        const bytes = JSON.stringify({ id, role: "user", content: `c-${id}` });
        db.prepare(
            "INSERT OR IGNORE INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, 10, 'message', 'req', 'user', 0, NULL, ?, ?)",
        ).run(sid, rid, msgid, partNum, pos, opSeq, bytes, now);
        db.prepare(
            "INSERT OR IGNORE INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, direction, payload, bytes, created_at) VALUES (?, ?, 'I', ?, ?, ?, 'req', ?, ?, ?)",
        ).run(sid, opSeq, rid, msgid, partNum, bytes, bytes, now);
    });
}

const quietLog = (_level: string, _msg: string): void => { /* capture nothing */ };

// ---------------------------------------------------------------------------
// P1 — the issue's shape: a head-trimmed (#pN-only) element mid-ledger.
// ---------------------------------------------------------------------------

test("#8208 P1: a head-trimmed (#pN-only) element keeps its rank — downstream elements are NOT mis-stamped by one", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p1-sid";
    // Five ledger elements; "bt" is head-trimmed (only its #p1 row is live —
    // exactly the incident's 25669d71: reasoning head D'd, tool-call part kept).
    seedEgress(db, sid, [["a1", null], ["a2", null], ["bt", 1], ["c1", null], ["d1", null]]);
    // The client's view mirrors the ledger's element sequence + one new core.
    // No shared wireIndex → each core is its own element.
    const msgs = [v("v-a1"), v("v-a2"), v("v-bt"), v("v-c1"), v("v-d1"), v("n1", "assistant")];
    // Append form: anchor = the ledger frontier (d1) + the new core (n1).
    const r = tryIncrementalPin(sid, "openai", msgs, ["d1", "n1"], quietLog);
    assert.notEqual(r, null, "the egress pin never returns null (a mis-claim re-anchors, it is not a 500)");
    assert.deepEqual(
        r!.map((m) => m.id),
        ["a1", "a2", "bt", "c1", "d1", "n1"],
        "every element keeps its true id: the head-trimmed element occupies its rank, so the anchor offset stays uniform and no downstream core takes its neighbor's id (pre-fix: [a1,a2,c1,d1,n1,?] — c1→d1, d1→n1, i.e. d1 lost its id and the D-gate faulted on it)",
    );
});

// ---------------------------------------------------------------------------
// P2 — control: a normal ledger (heads present) is byte-identical.
// ---------------------------------------------------------------------------

test("#8208 P2: control — a normal 1:1 ledger (single head core per element) pins byte-identically (no regression)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p2-sid";
    // Four elements, each a single head core (no parts) — the everyday shape.
    seedEgress(db, sid, [["a1", null], ["a2", null], ["c1", null], ["d1", null]]);
    // View mirrors the ledger + one new core; no wireIndex → each core is its
    // own element (the 1:1 path).
    const msgs = [v("v-a1"), v("v-a2"), v("v-c1"), v("v-d1"), v("n1", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["d1", "n1"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(
        r!.map((m) => m.id),
        ["a1", "a2", "c1", "d1", "n1"],
        "the common 1:1 path is byte-identical: every head keeps its id, the new core takes its declared id",
    );
});

// ---------------------------------------------------------------------------
// P3 — a head-trimmed element with TWO surviving part rows.
// ---------------------------------------------------------------------------

test("#8208 P3: a head-trimmed element with two surviving part rows collapses to a single rank (consecutive-dedupe holds without the head)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p3-sid";
    // "bt" lost its head AND has two surviving part rows (#p1, #p2).
    seedEgress(db, sid, [["a1", null], ["bt", 1], ["bt", 2], ["d1", null]]);
    const msgs = [v("v-a1"), v("v-bt"), v("v-d1"), v("n1", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["d1", "n1"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(
        r!.map((m) => m.id),
        ["a1", "bt", "d1", "n1"],
        "the two part rows collapse to one ledger rank (consecutive dedupe); d1 keeps its true id",
    );
});

// ---------------------------------------------------------------------------
// P4 — a split element (head + #p1 both live): the common path is untouched.
// ---------------------------------------------------------------------------

test("#8208 P4: a split element (head + #p1 both live, a 2-core wire group) pins byte-identically", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p4-sid";
    // "a2" is legitimately split: head + #p1 part, BOTH live (the everyday
    // agentic assistant shape). Every core in the view carries a contiguous
    // wireIndex (the kernel stamps all cores), so wirePinGroups groups a2's
    // two cores into one element — matching the ledger's single a2 rank.
    seedEgress(db, sid, [["a1", null], ["a2", null], ["a2", 1], ["c1", null], ["d1", null]]);
    const msgs: BiliMessage[] = [
        { ...v("v-a1"), wireIndex: 0 },
        { ...v("v-a2h"), wireIndex: 1 },
        { ...v("v-a2p"), wireIndex: 1 },
        { ...v("v-c1"), wireIndex: 2 },
        { ...v("v-d1"), wireIndex: 3 },
        { ...v("n1", "assistant"), wireIndex: 4 },
    ];
    const r = tryIncrementalPin(sid, "openai", msgs, ["d1", "n1"], quietLog);
    assert.notEqual(r, null);
    // a2's head core keeps the element base, its #p1 sibling the derived id.
    assert.deepEqual(
        r!.map((m) => m.id),
        ["a1", "a2", "a2#p1", "c1", "d1", "n1"],
        "the common split path is unchanged: heads keep their id, split siblings take the derived #pN ids, the new core takes its declared id",
    );
});
