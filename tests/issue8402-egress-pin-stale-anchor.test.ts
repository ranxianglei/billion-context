/**
 * #8402 — the egress pin's `idFor` assumed the view and the ledger share ONE
 * element sequence end to end (`view element k ↔ ledgerEls[k]`), bounded only by
 * `k < ledgerEls.length`. That holds while the client's anchor is the ledger
 * frontier. But after a restart (or a lost ack) the ledger can sit AHEAD of the
 * client's anchor: the client's view mirrors the ledger only up to its (stale)
 * anchor, then carries fresh tail elements, while `ledgerEls` still contains the
 * past-anchor rows the client never saw.
 *
 * For a tail view element k with `k < ledgerEls.length`, the old bound stamped it
 * with `elHostId.get(ledgerEls[k])` — a PAST-anchor ledger id belonging to a
 * DIFFERENT message. The incident shape: a tool row's id landed on an assistant
 * text element, so the wire carried `{id:<tool-id>, role:"assistant"}` while the
 * ledger row was `tool/tool`. applyEgressFreeze (src/storage/egress-record.ts)
 * correctly refused to overwrite the live row → 400 `egress_identity` → the
 * client retried the same mislabeled view forever → the session bricked (136
 * rejects in one pi-lane run; the model stopped folding and the fold-count
 * assertion starved).
 *
 * Fix under test (src/snapshot/stage0.ts tryEgressPin idFor): take the ledger's
 * canonical id ONLY where the client's own list anchors the element to the
 * ledger — a list slot before the anchor (j=k+d < 0, the prefix the server
 * already knows) or a matched slot (the client re-sent that exact id). A slot
 * carrying a NEW (unmatched) id is a fresh increment and keeps the client's id
 * — EXCEPT when the view element ITSELF carries the ledger element's identity
 * (viewElem === ledgerEls[k]): ids are never reused within a session, so that
 * element IS the ledger's message even when the stale list skipped its slot.
 * Without that third clause the stale-skips direction (P5) fell through to the
 * list slot and re-stamped the ledger continuation with the NEXT list id —
 * the same misattribution class the fix exists to prevent (the c6-D shape).
 *
 * Scenarios:
 *   P1 the issue's shape — a stale anchor with the ledger AHEAD of it (a tool
 *      element past the anchor). The tail view element keeps its own id; pre-fix
 *      it took the past-anchor tool id (the brick).
 *   P2 control — a normal frontier anchor (ledger NOT ahead) pins byte-identically.
 *   P3 control — the full-list form (d=0, every ledger id re-sent) is unchanged.
 *   P4 control — no overlap (REANCHOR_NOW) is unchanged.
 *   P5 the stale-skips-ledger direction — the ledger grew an element the stale
 *      list never saw; the view element carrying that element's own id keeps
 *      the ledger id (pre-third-clause it took the next list slot's id).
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
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8402-pin-"));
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

/** Seed a consistent egress ledger (state + flow I-twins) for `sid` from a list
 *  of [msgid, partNum, role] rows in pos order (rid/pos/op_seq dense from 1).
 *  partNum null/0 = the head row (wire id == msgid); role defaults to "user". */
function seedEgress(db: DbLike, sid: string, rows: [string, number | null, string?][]): void {
    const now = Date.now();
    const coreId = (msgid: string, partNum: number | null): string =>
        partNum === null || partNum === 0 ? msgid : `${msgid}#p${partNum}`;
    rows.forEach(([msgid, partNum, role], i) => {
        const r = role ?? "user";
        const rid = i + 1;
        const pos = i;
        const opSeq = i + 1; // the row's I op; state.op_seq must equal it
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

const quietLog = (_level: string, _msg: string): void => { /* capture nothing */ };

// ---------------------------------------------------------------------------
// P1 — the issue's shape: a stale anchor with the ledger AHEAD of it.
// ---------------------------------------------------------------------------

test("#8402 P1: a stale anchor with the ledger AHEAD of it — a tail view element keeps its own id, NOT a past-anchor ledger id", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p1-sid";
    // Ledger: e0, e1 (user), then e2 — a TOOL element that sits PAST the
    // client's (stale) anchor. The client never saw e2.
    seedEgress(db, sid, [["e0", null, "user"], ["e1", null, "user"], ["e2", null, "tool"]]);
    // Client view: mirrors the ledger up to its stale anchor e1, then ONE new
    // assistant message (t1). No shared wireIndex → each core is its own element.
    const msgs = [v("v-e0", "user"), v("v-e1", "user"), v("v-t1", "assistant")];
    // Append form: anchor = e1 (stale) + the new core t1.
    const r = tryIncrementalPin(sid, "openai", msgs, ["e1", "t1"], quietLog);
    assert.notEqual(r, null, "the egress pin never returns null");
    assert.deepEqual(
        r!.map((m) => m.id),
        ["e0", "e1", "t1"],
        "the tail element keeps its own id (t1); pre-fix it took ledgerEls[2]=e2 — a TOOL row's id stamped onto an assistant text → the identity gate 400'd every retry (the #8402 brick)",
    );
    // The misassigned id must not appear anywhere in the view.
    assert.ok(!r!.some((m) => m.id === "e2"), "no view element carries the past-anchor tool id e2");
    // The assistant element keeps its role AND its own id (no role/id crossover).
    const t1 = r!.find((m) => m.id === "t1");
    assert.equal(t1?.role, "assistant", "the new element is still the assistant message it was");
});

// ---------------------------------------------------------------------------
// P2 — control: a normal frontier anchor is byte-identical.
// ---------------------------------------------------------------------------

test("#8402 P2: control — a normal frontier anchor (ledger NOT ahead of the client) pins byte-identically", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p2-sid";
    seedEgress(db, sid, [["e0", null, "user"], ["e1", null, "user"], ["e2", null, "user"]]);
    // Client knows the whole ledger; anchor = frontier e2 + one new core t1.
    const msgs = [v("v-e0", "user"), v("v-e1", "user"), v("v-e2", "user"), v("v-t1", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["e2", "t1"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(
        r!.map((m) => m.id),
        ["e0", "e1", "e2", "t1"],
        "the everyday append path is unchanged: the prefix keeps ledger ids, the new core keeps its declared id",
    );
});

// ---------------------------------------------------------------------------
// P3 — control: the full-list form (d=0) is unchanged.
// ---------------------------------------------------------------------------

test("#8402 P3: control — the full-list form (d=0, every ledger id re-sent) pins byte-identically", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p3-sid";
    seedEgress(db, sid, [["e0", null, "user"], ["e1", null, "user"], ["e2", null, "user"]]);
    const msgs = [v("v-e0", "user"), v("v-e1", "user"), v("v-e2", "user"), v("v-t1", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["e0", "e1", "e2", "t1"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(
        r!.map((m) => m.id),
        ["e0", "e1", "e2", "t1"],
        "the full-list form is unchanged: matched slots keep ledger ids, the fresh slot keeps its declared id",
    );
});

// ---------------------------------------------------------------------------
// P4 — control: no overlap (REANCHOR_NOW) is unchanged.
// ---------------------------------------------------------------------------

test("#8402 P4: control — no overlap (REANCHOR_NOW) is unchanged: every view element takes the client's declared id", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p4-sid";
    seedEgress(db, sid, [["e0", null, "user"], ["e1", null, "user"]]);
    // Client list shares NOTHING with the ledger → REANCHOR_NOW. (Ids must avoid
    // the reserved "x" SIBMARK namespace, which `valid` rejects by design.)
    const msgs = [v("v-f1", "user"), v("v-f2", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["f1", "f2"], quietLog);
    assert.notEqual(r, null);
    assert.deepEqual(
        r!.map((m) => m.id),
        ["f1", "f2"],
        "REANCHOR_NOW replaces the ledger's ids with the client's declared ids (unchanged by the fix)",
    );
});

// ---------------------------------------------------------------------------
// P5 — the stale-skips-ledger direction (the c6-D shape): the ledger grew an
// element the client's stale list never saw; the view element carrying that
// element's own id must keep the ledger id, NOT the next list slot's id.
// ---------------------------------------------------------------------------

test("#8402 P5: the stale-skips-ledger direction — a ledger continuation keeps the ledger id even when the stale list skips its slot", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "p5-sid";
    // Ledger grew to [e0, e1, z1]; the client's list was built before z1
    // existed, so it skips z1's slot: ["e1" (anchor), "u2" (fresh)].
    seedEgress(db, sid, [["e0", null, "user"], ["e1", null, "user"], ["z1", null, "user"]]);
    // The server-reconstructed view carries the ledger ids (z1 included) plus
    // the client's fresh element u2. Anchor e1 → d = 0 − 1 = −1; z1's slot
    // j=1 is unmatched — without the third clause it would fall through to
    // tailIds[1] = "u2" and stamp z1 with u2's id (the c6-D regression).
    const msgs = [v("e0", "user"), v("e1", "user"), v("z1", "user"), v("u2", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["e1", "u2"], quietLog);
    assert.notEqual(r, null);
    const ids = r!.map((m) => m.id);
    assert.deepEqual(
        ids,
        ["e0", "e1", "z1", "u2"],
        "the ledger continuation z1 keeps its canonical id; the fresh u2 keeps its declared id",
    );
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    assert.equal(dupes.length, 0, `no id may be stamped twice (pre-third-clause z1 and u2 both got "u2")`);
});

// ---------------------------------------------------------------------------
// Fold-retired anchor/id (the fold-retired-anchor t5a shape): a fold retires the client's
// anchor into a block, so the next incremental turn's tail list carries NO id
// the ledger knows (matched=0 → REANCHOR_NOW). The server-reconstructed view
// still holds the healthy ledger prefix (host ids) at rank 0..N. The hoisted
// identity-at-rank guard (stage0.ts idFor) must keep that prefix's ledger ids —
// NOT clobber them with the short client tail list — and only the genuinely new
// tail element takes the client's id. P4 above pins that a view whose elements
// are NOT the ledger's still re-anchors wholesale (the guard must not over-fire).
// ---------------------------------------------------------------------------

test("fold-retired-anchor hoist: a healthy post-fold prefix keeps its ledger ids under REANCHOR_NOW (matched=0)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "ir-cb-hoist";
    // Healthy ledger [m1, m2, m3] (host ids). A fold retired the client's tail.
    seedEgress(db, sid, [["m1", null, "user"], ["m2", null, "user"], ["m3", null, "user"]]);
    // The server view still carries the ledger prefix (m1,m2,m3) plus ONE new
    // element. The client's incremental tail is [retired-anchor, new1] — the
    // retired anchor is in NO ledger row, new1 is fresh → matched=0 → d=0 →
    // anchored=false → REANCHOR_NOW.
    const msgs = [v("m1", "user"), v("m2", "user"), v("m3", "user"), v("new1", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["retired-anchor", "new1"], quietLog);
    assert.notEqual(r, null);
    const ids = r!.map((m) => m.id);
    // The hoisted guard keeps the healthy prefix at its ledger ids; only the
    // genuinely new tail element (k >= ledgerEls.length) takes the client id.
    // WITHOUT the hoist, REANCHOR_NOW would stamp tailIds[0]="retired-anchor"
    // over m1, tailIds[1]="new1" over m2 — clobbering the healthy prefix.
    assert.deepEqual(ids, ["m1", "m2", "m3", "new1"], "the healthy post-fold prefix keeps its ledger ids; only the new tail takes the client id");
});

test("fold-retired-anchor hoist: an h_-poisoned view prefix is NOT preserved — REANCHOR_NOW still heals it", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "ir-cb-hoist-poison";
    // A genuinely h_-poisoned ledger (content-hash ids). The MINTED_ROW_RE guard
    // must keep the hoist from "preserving" h_===h_ — REANCHOR_NOW re-anchors to
    // the client's real ids (the治愈 path the hoist must not break).
    seedEgress(db, sid, [["h_1234567890abcdef", null, "user"], ["h_abcdef1234567890", null, "user"]]);
    const msgs = [v("h_1234567890abcdef", "user"), v("h_abcdef1234567890", "user"), v("new1", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["c1", "c2", "new1"], quietLog);
    assert.notEqual(r, null);
    const ids = r!.map((m) => m.id);
    // viewElem (h_) === ledgerEls[k] (h_) would match, but MINTED_ROW_RE.test
    // (h_) is true → the guard skips → REANCHOR_NOW stamps the client ids.
    assert.deepEqual(ids, ["c1", "c2", "new1"], "an h_-poisoned prefix is re-anchored to the client's ids, never preserved as h_");
});

// ---------------------------------------------------------------------------
// Fold-retired anchor + SHORT tail (the IR-CB envelope_reanchor shape, the
// end-alignment half): when a fold retires the client's anchor, the next
// incremental append's tail list is [retired-anchor, ...fresh] — matched=0 (the
// anchor is in NO ledger row) AND the list is SHORTER than the view (L<V, the
// tail form). The matched-based offset is unavailable; the OLD d=0 is only
// correct for the FULL form (L==V). For a short tail the fresh increments past
// the ledger read tailIds[k] with k>=L → undefined → the re-stamp kept the view
// element's placeholder id → the ledger recorded EMPTY msgids → the next turn
// anchored on an empty id → envelope_reanchor 400 bricked the session. The fix
// end-aligns the list to the view: d = L - V, so the last list id (the client's
// newest message) lands on the last view element. This test pins that alignment:
// the tail view element carries NO id of its own (the pin assigns it); with the
// fix it takes the client's fresh id, with d=0 it would stay empty.
// (The hoist-guard tests above pass under BOTH d=0 and d=L-V because their tail
// element's own id already equals the expected client id — this one makes the
// tail id distinct so it locks the end-alignment specifically.)
// ---------------------------------------------------------------------------

test("fold-retired anchor + short tail (L<V): d=L-V end-aligns so the fresh tail takes the client id, not an empty msgid (IR-CB envelope_reanchor)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const sid = "ir-cb-dalign";
    // Healthy ledger [m1, m2, m3] (host ids). A fold retired the client's anchor.
    seedEgress(db, sid, [["m1", null, "user"], ["m2", null, "user"], ["m3", null, "user"]]);
    // The server view carries the ledger prefix (m1,m2,m3) plus the fresh tail.
    // The tail view element has NO id of its own yet (the pin assigns it) — id "".
    // The client's incremental tail is [retired-anchor, client-new-id]: matched=0
    // (the anchor is in no ledger row, client-new-id is fresh) AND L(2) < V(4) →
    // the tail form, so d must be L-V = -2 (end-aligned), NOT 0.
    const msgs = [v("m1", "user"), v("m2", "user"), v("m3", "user"), v("", "assistant")];
    const r = tryIncrementalPin(sid, "openai", msgs, ["retired-anchor", "client-new-id"], quietLog);
    assert.notEqual(r, null);
    const ids = r!.map((m) => m.id);
    // The healthy prefix keeps its ledger ids (the hoist guard); the fresh tail
    // takes the client's id via END alignment (d=L-V → tailIds[L-V+3]=tailIds[1]
    // ="client-new-id"). With the old d=0 this read tailIds[3] (out of range) →
    // undefined → the tail kept its empty id → the empty-msgid brick the next
    // turn's anchor hit (envelope_reanchor).
    assert.deepEqual(ids, ["m1", "m2", "m3", "client-new-id"], "the short tail is end-aligned (d=L-V); the fresh element takes the client id, never stays empty");
});