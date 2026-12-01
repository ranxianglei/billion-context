/**
 * Egress state log — the canonical history (flow) and the materialized live
 * view (state) of the outbound conversation.
 *
 * Proposal: discussions/7398, revised design discussions/7439, and the
 * 2026-11-26 RE-ADJUDICATION discussions/7773 (owner ruling — the row
 * alphabet is I/U/D; the B base row never existed in the ruling and is
 * removed everywhere: not written, not read, no letter, no DDL CHECK).
 *
 * THE ROW ALPHABET (7773 §2, addressing re-ruled 2026-11-27; numbering
 * re-ruled 2026-11-28 — the rid IS the message number, see RID BELOW):
 *   I  insert          msgid required  {"after": rid|null, tokens,
 *                                       type, role?} + bytes column;
 *                                       rid column = the self-issued row id
 *                                       — and since 2026-11-28 also THE
 *                                       session's message number (the model
 *                                       sees "m" + rid, derived at render
 *                                       time, never stored)
 *   U  update-after    msgid required  {"role"?} + bytes column (the NEW
 *                                       bytes; detected by byte inequality);
 *                                       rid column = the target row's rid.
 *                                       U NEVER carries a number — the rid
 *                                       is one-shot, nothing renumbers it.
 *   D  delete-range    msgid NULL      {"start": rid, "end": rid}
 *                                       inclusive view-order range
 * There is no -U letter: the flow is never pruned, so a before-image is
 * always derivable from the rid's earlier I/U rows.
 *
 * RID — THE SOLE MESSAGE NUMBER (owner ruling 2026-11-28, proposal
 * discussions/7903): every log address is the self-issued `rid`, NEVER the
 * msgid, and the rid IS the message's number. The msgid is the CLIENT-
 * facing identity (pin channel, kernel refs) — a content-hash mint on the
 * proxy side, collidable in principle, and ambiguous across D/I churn. The
 * rid is dense per session (1, 2, 3, …), issued at I from the flow's
 * MAX(rid) + 1 (the flow is append-only and physically never deleted, so
 * the frontier always sees every rid ever issued), and NEVER re-issued:
 * a D retires the rid forever, an I takes a fresh one. There is no second
 * number axis: the old `num` / `log_seq` citation machinery (a kernel
 * ledger could re-cite a row to a different number, which collided with a
 * live row's number and deadlocked the whole op log — the 2026-11-28
 * incident, two real sessions) is GONE. The model-visible tag is derived:
 * "m" + rid at render time, and the kernel's refs ledger is rebuilt from
 * the flow (rebuildEgressKstateOverlay), so every consumer lines up on
 * the rid by construction. `op_seq` survives ONLY as the flow's page
 * cursor (op ordering + the concurrent-write CAS) — it numbers operations,
 * never messages, and the model never sees it.
 *
 * THE TWO TABLES (7773 §2):
 *   egress_flow  — the record: EVERY I/U/D op in order, append-only,
 *                  physically NEVER deleted. Growth optimization is a
 *                  separate, deferred project (#7475 family) — nothing
 *                  here ever prunes it.
 *   egress_state — the MATERIALIZED live view: one row per live message
 *                  (PK (session_id, rid); msgid kept as an indexed column —
 *                  the client-facing identity, read by the pin channel),
 *                  pos = the row's position in the current view. I inserts
 *                  (suffix shifts), U edits in place, D physically deletes
 *                  the range (suffix shifts). Serving reads are `ORDER BY
 *                  pos` DIRECT reads — no replay, no compaction, no base
 *                  concept.
 *
 * SINGLE SOURCE OF TRUTH: every turn's batch of I/U/D is appended to the
 * flow AND applied in place to the state, in ONE transaction — the two
 * tables are the same facts in two shapes. There is no compaction and no
 * second copy of the view anywhere.
 *
 * SELF-CONTAINED BYTES (ruling 7439 裁定 1, still in force): every I/U row
 * carries the message's FINAL core JSON in its own `bytes` column — no
 * hash references, no content table. Content identity is judged by DIRECT
 * BYTE EQUALITY; a replay of the flow needs nothing but the flow table.
 *
 * THE STATE ROW (2026-11-28): egress_state carries NO number columns at
 * all — the rid IS the number (its primary key, next to session_id), the
 * model-visible tag is "m" + rid derived at render, and the row's
 * position anchor (the "after" rid of its I op) lives in the flow's
 * payload, where the replay reads it from. What the state keeps: msgid
 * (client-facing identity, pin channel), pos (view order), and the row
 * content (tokens/type/role/ts/sys_in/bytes).
 *
 * NO MIGRATION (owner ruling 2026-11-28): the old columns (state.num /
 * state.ref / state.log_seq / flow.log_seq) and the old payload keys
 * (num, ref) simply stop being written or read — the tables are addressed
 * by explicit column lists only, and the state is a materialized view of
 * the flow anyway (a stale state rebuilds from the flow). Pre-existing
 * number space is retired: model-visible tags of old sessions re-derive
 * from their rids, conversation content is untouched.
 *
 * INTEGRITY (ruling 7439 裁定 5 ladder, re-pointed at 7773's data sources):
 * after materialization state and flow are no longer byte twins row-for-
 * row (a U edits the state in place), so the serving read checks
 * STRUCTURAL invariants, cheaply:
 *   - the state's pos sequence is dense 0..n-1;
 *   - every state row has its I twin in the flow (same rid — rids are
 *     one-shot, so rid alone identifies the I row; 2026-11-28);
 * a failed check = rebuild the state by replaying the flow's FULL
 * history (rare path — #7475 measured ~2.6s at 100k rows, one-shot,
 * acceptable); a flow that does not replay is corruption (the caller
 * degrades per the degrade ladder — never to client bytes). The write
 * path enforces the strong invariant at every turn: the batch is
 * validated against the current view (egressReplay), both tables take
 * the same ops in one transaction, and the state's row count is asserted
 * to equal the stamped view's length after the apply.
 *
 * Anchors are RIDS, never display positions — positions shift under
 * other ops, rids do not (self-issued, one-shot, never re-issued; the
 * msgid is the client-facing identity and stays out of the log's
 * addressing — owner ruling 2026-11-27). Any anchor/endpoint violation,
 * missing update target, or duplicate rid is a HARD ERROR
 * (EgressStateCorruptError) — no fuzzy guessing, same discipline as every
 * other lane's "any doubt, fall back whole-turn" rule.
 */

import type { SqliteDatabase } from "./driver.js";
import { log as loggerLog } from "../logger.js";
import { egressUsageForkCopy } from "./egress-usage.js";

export class EgressStateCorruptError extends Error {
    constructor(readonly sessionId: string, readonly reason: string) {
        super(`egress-state corrupt (session=${sessionId}): ${reason}`);
        this.name = "EgressStateCorruptError";
    }
}

/** The session's op log moved AFTER the point this turn started from —
 * another request on the same session (possibly from another bili process
 * sharing the index) recorded first. Nothing was written. The caller skips
 * this turn; the next turn starts from the log as it is now. (#7574: two
 * turns built on the same starting point used to interleave their ops —
 * one of them against anchors that were already gone.) */
export class EgressConcurrentWriteError extends Error {
    constructor(readonly sessionId: string, readonly baseSeq: number, readonly currentSeq: number) {
        super(`egress op log moved during the turn (session=${sessionId}: turn started at op_seq ${baseSeq}, the log is at ${currentSeq})`);
        this.name = "EgressConcurrentWriteError";
    }
}

/** H+UD invariant refusal (owner ruling 2026-12-01, #7955 follow-up — the
 * disconnect stamp-loss kill chain). In a STAMPED session (one whose live
 * view holds client-owned ids), a batch that re-mints kernel h_ ids means
 * the client's msgids were lost on some request (the classic disconnect
 * re-send landing un-stamped): the msgid-keyed diff would then retire the
 * ENTIRE stamped history and rewrite it in h_ — silent, permanent
 * destruction. The batch is refused BEFORE anything is written, so the
 * history survives and the turn fails loudly (the caller rethrows → 5xx;
 * the client sees the error instead of receiving a re-boned session).
 * `rule` is "H" (an I op carries an h_-minted msgid — permanent, no
 * exception) or "UD" (U ops outside a compaction window — a U is only
 * legal as the aftermath of a fold/compaction, which the D batch opens via
 * egress:pendingFold and a clean all-I append closes). */
export class EgressInvariantError extends Error {
    constructor(readonly sessionId: string, readonly rule: "H" | "UD", readonly detail: string) {
        super(`EGRESS-INVARIANT ${rule} (session=${sessionId}): ${detail}`);
        this.name = "EgressInvariantError";
    }
}

/** Constant msgid of the system row (no hash — identity is the role, not
 * the content; a system change is a +U carrying the new bytes). The system
 * row is canonical number 0 — outside the citation space, so it can never
 * claim m00001. Defined HERE (the low layer) so the replay validation can
 * name it without importing egress-record (which imports this module). */
export const EGRESS_SYSTEM_MSGID = "egress-system";

/** One row of the current view. The rid IS the message number (2026-11-28
 * owner ruling — see module header): the model-visible tag is "m" + rid,
 * derived at render time and never stored. `bytes` is the message's FINAL
 * core JSON (post reasoning-drop / image-rescale, pre outbound convert);
 * for the system row it is the system text itself. The row is
 * self-contained: replay + serve need nothing beyond the flow table. */
export interface EgressViewRow {
    /** Self-issued row id — and THE message number (dense per session,
     *  one-shot, never re-issued; the log's addressing key AND the kernel
     *  citation space, 2026-11-28 owner ruling). The SYSTEM row takes the
     *  sentinel rid 0 (it is not an addressable message — the kernel never
     *  mints it a citation) so message numbers start at 1 and the LIVE
     *  kernel numbering (dense over addressable messages) and the COLD
     *  rebuild (m + rid) are the SAME space from the very first turn
     *  (2026-11-29 owner ruling — the off-by-one between the two spaces
     *  re-tagged every message on the first restart). Absent only on
     *  client-built diff inputs (buildEgressViewRows) — diffEgressView
     *  allocates it for every row that enters the log. */
    rid?: number;
    msgid: string;
    /** 2026-11-29 (owner ruling — "clearly flagged p1 p2"): the WIRE (kernel)
     *  message id when it differs from the element msgid — the #pN part
     *  suffix. The kernel looks its ref map up by THIS id, so the cold-load
     *  overlay must key it (a part-suffixed id missed the element key and
     *  re-minted its number on every restart — every restart became a
     *  byte-changing U). Absent for single-part messages (wire id ==
     *  element id) and on in-memory diff inputs until buildEgressViewRows
     *  fills it. */
    partId?: string;
    tokens: number;
    type: string;
    /** Final core JSON of the message (system row: the system text). */
    bytes: string;
    /** The kernel-space role (rebuild needs it; the diff keys on msgid so a
     *  role-only drift is impossible — kernel ids are one-shot). */
    role?: string;
    /** First-observed wall clock (epoch ms) — stamped on the message's I row
     *  (#7577 D3). A msgid is inserted exactly once (kernel ids are one-shot),
     *  so the I row IS the first observation; spine rows inherit it. */
    ts?: number;
    /** 2026-11-29 (owner ruling): the op_seq of the flow op that produced
     *  this row's current content at this point in history (its I, or the
     *  latest U applied to it). Present on rows coming from the store
     *  (state table / flow replay); absent on in-memory diff inputs. */
    opSeq?: number;
}

type EgressOpType = "I" | "D" | "U";

interface FlowRow {
    op_seq: number;
    row_type: EgressOpType;
    rid: number | null;
    msgid: string | null;
    part_id: string | null;
    payload: string;
    bytes: string | null;
}

/** One row of the materialized live view (egress_state). NO number
 * columns (2026-11-28): the rid IS the number, and the I-time anchor
 * ("after") lives in the flow payload, where the replay reads it from.
 * `sysIn` is the system row only: the CLIENT RAW system text (input form
 * A) — the flow row's bytes are the assembled outbound (A + server
 * blocks); A's home inside the egress tables (retires the session_ext
 * inc:system copy). */
interface StateRow {
    rid: number;
    msgid: string;
    /** 2026-11-29 (owner ruling): the wire id for #pN-part messages (the
     *  cold-load refs map keys it); NULL when wire id == element msgid.
     *  Fixed at the I row (kernel ids are one-shot — a U never changes a
     *  message's id) and copied down by the materialization. */
    part_id: string | null;
    pos: number;
    /** 2026-11-29 (owner ruling): the op_seq of the flow op that PRODUCED
     *  this row's current content (its I, or the latest U applied to it).
     *  Direct pointer: "which op wrote what I am serving" is an index
     *  lookup, not a scan over the rid's op history. A future checkpoint
     *  table may point at any historical flow op; this column is the
     *  live-row's own. */
    op_seq: number;
    tokens: number;
    type: string;
    role: string | null;
    ts: number | null;
    sysIn: string | null;
    bytes: string;
}

const INSERT_FLOW = `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_STATE_ROW = `INSERT INTO egress_state (session_id, rid, msgid, part_id, pos, op_seq, tokens, type, role, ts, sys_in, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const SELECT_STATE_ROWS = `SELECT rid, msgid, part_id, pos, op_seq, tokens, type, role, ts, sys_in, bytes FROM egress_state WHERE session_id = ? ORDER BY pos ASC`;

/** The canonical message frontier: the highest message number ever ISSUED
 * (retired messages included — I rows only advance it, D/U never do).
 * Since 2026-11-28 the rid IS the message number, so this is the flow's
 * MAX(rid) — same shape as egressRowHighWater (kept as an alias: the flow
 * is append-only, so it always sees every rid ever issued). */
export function egressMessageHighWater(db: SqliteDatabase, sessionId: string): number {
    return egressRowHighWater(db, sessionId);
}

/** The row-id frontier (2026-11-27): the highest rid ever ISSUED (retired
 * rows included — rids are never re-issued, and the flow is append-only /
 * never deleted, so MAX(rid) always sees every rid the session has used).
 * U rows carry their target's rid (never a new one), D rows carry NULL, so
 * the plain MAX over the table is the MAX over the I rows. diffEgressView
 * allocates new rids strictly above it. */
export function egressRowHighWater(db: SqliteDatabase, sessionId: string): number {
    const row = db
        .prepare("SELECT COALESCE(MAX(rid), 0) AS n FROM egress_flow WHERE session_id = ?")
        .get(sessionId) as { n: number } | undefined;
    return Number(row?.n) || 0;
}

function nextSeqs(db: SqliteDatabase, sessionId: string): { opSeq: number } {
    // egress_flow is the record and a superset of egress_state after every
    // turn, so the flow's MAX(op_seq) IS the session's page cursor: op_seq
    // orders the operations (I/D/U each take a page) and feeds the
    // concurrent-write CAS. 2026-11-28: the message-number cursor is GONE
    // — the rid is issued by diffEgressView from the flow's MAX(rid)
    // frontier and no write path numbers messages any more.
    // #7577 (owner ruling 2026-11-24): DUAL CLOCKS — the block lifecycle log
    // numbers itself (egress_block_flow.op_seq dense within its own table,
    // see egress-block.ts); its rows carry flow_op_seq as a POINTER to this
    // clock (flow's MAX at write time) for cross-table alignment at point
    // forks. The flow table keeps its exclusive number pool: the op_seq
    // cursor is egress_flow-only, and its density invariant (#7574) stays
    // intact regardless of what the block table does.
    //
    // #7574: must be read INSIDE the append transaction, never before it.
    const row = db
        .prepare("SELECT COALESCE(MAX(op_seq), 0) AS o FROM egress_flow WHERE session_id = ?")
        .get(sessionId) as { o: number } | undefined;
    const head = Number(row?.o) || 0;
    return { opSeq: head + 1 };
}

interface InsertOp {
    type: "I";
    msgid: string;
    /** The row's self-issued id — allocated by diffEgressView (dense, above
     *  the flow's rid frontier), REQUIRED (replay/apply hard-fail without
     *  it). 2026-11-27: the log's addressing key; 2026-11-28: AND the
     *  message's number (the model sees "m" + rid). */
    rid: number;
    /** Anchor: the rid of the preceding row of the new view (null = the
     *  row goes to the FRONT — a replaced system prompt). */
    after: number | null;
    tokens: number;
    typeTag: string;
    bytes: string;
    role?: string;
    /** 2026-11-29 (owner ruling): the wire id when it differs from the
     *  element msgid (#pN part suffix) — the cold-load refs map must key
     *  it. Carried on the I op; U never changes a message's id. */
    partId?: string;
    /** First-observed wall clock (epoch ms) — stamped by recordEgressTurn
     *  (#7577 D3); the I row is the message's birth, so this is its ts. */
    ts?: number;
    /** System row only: the CLIENT RAW system text (input form A) — the
     *  flow row's bytes are the assembled outbound (A + server blocks);
     *  A gains its home inside the egress tables here (retires the
     *  session_ext inc:system copy). */
    sysIn?: string;
}
interface DeleteOp {
    type: "D";
    start: number;
    end: number;
}
interface UpdateOp {
    type: "U";
    /** The target row's self-issued id (2026-11-27: the addressing key). */
    rid: number;
    msgid: string;
    bytes: string;
    role?: string;
    /** System row only: the new client raw system text (see InsertOp). */
    sysIn?: string;
    /** 2026-11-28: U NEVER carries a number — the rid is one-shot. */
}
export type EgressOp = InsertOp | DeleteOp | UpdateOp;

/** Pure replay: apply ops (in op order) on top of an existing view.
 * Shared by the db-backed replays and the diff engine's own verification.
 * 2026-11-28: no number machinery — the rid IS the message number and is
 * one-shot (allocated by diffEgressView from the flow's MAX(rid) frontier
 * at I time); nothing here can renumber anything, which is exactly what
 * made the old cited-number collision (and its permanent record
 * deadlock) impossible.
 */
export function egressReplay(prev: EgressViewRow[], ops: EgressOp[], sessionId = "diff"): EgressViewRow[] {
    const view: EgressViewRow[] = prev.map((r) => ({ ...r }));
    const idxOf = (rid: number): number => view.findIndex((r) => r.rid === rid);
    // Row ids (2026-11-27; 2026-11-28: = the message numbers): unique among
    // LIVE rows — a D retires its rids forever (the flow keeps them spent),
    // an I reuses none of them.
    const liveRids = new Set<number>();
    for (const r of view) if (typeof r.rid === "number") liveRids.add(r.rid);
    for (const op of ops) {
        if (op.type === "I") {
            if (!Number.isInteger(op.rid) || op.rid < 0 || (op.msgid !== EGRESS_SYSTEM_MSGID && op.rid < 1)) {
                throw new EgressStateCorruptError(sessionId, `insert ${op.msgid} has no row id`);
            }
            if (liveRids.has(op.rid)) throw new EgressStateCorruptError(sessionId, `duplicate row id ${op.rid} (msgid ${op.msgid})`);
            // `after: null` = the first row of the new view → the front.
            // #7574: idxOf answers -1 for a missing anchor, so the old
            // `at < -1` test could never fire and a missing anchor inserted
            // the row at index 0 in silence. (after: 0 = the sentinel system
            // row — a live anchor like any other, 2026-11-29.)
            const at = op.after === null ? -1 : idxOf(op.after);
            if (at === -1 && op.after !== null) throw new EgressStateCorruptError(sessionId, `insert anchor rid ${op.after} missing`);
            liveRids.add(op.rid);
            const entry: EgressViewRow = { rid: op.rid, msgid: op.msgid, tokens: op.tokens, type: op.typeTag, bytes: op.bytes };
            if (op.role !== undefined) entry.role = op.role;
            if (op.ts !== undefined) entry.ts = op.ts;
            view.splice(at + 1, 0, entry);
        } else if (op.type === "D") {
            const s = idxOf(op.start);
            const e = idxOf(op.end);
            if (s < 0) throw new EgressStateCorruptError(sessionId, `delete start rid ${op.start} missing`);
            if (e < 0) throw new EgressStateCorruptError(sessionId, `delete end rid ${op.end} missing`);
            if (s > e) throw new EgressStateCorruptError(sessionId, "delete range inverted");
            for (let i = s; i <= e; i++) {
                const r = view[i];
                if (r !== undefined && typeof r.rid === "number") liveRids.delete(r.rid);
            }
            view.splice(s, e - s + 1);
        } else {
            const i = idxOf(op.rid);
            if (i < 0) throw new EgressStateCorruptError(sessionId, `update target rid ${op.rid} missing`);
            const row = view[i];
            // Cross-check: the flow row's msgid column must name the same
            // row the rid resolves to — a stale column is corruption.
            if (row.msgid !== op.msgid) throw new EgressStateCorruptError(sessionId, `update rid ${op.rid} points at msgid ${row.msgid}, not ${op.msgid}`);
            view[i] = { ...row, bytes: op.bytes, ...(op.role !== undefined ? { role: op.role } : {}) };
        }
    }
    return view;
}

/** Deterministic diff between two consecutive views (owner design, 4 upper
 * cases: tail append / nudge appear+vanish / fold replace / content edit).
 * The diff keys on msgid OCCURRENCE + bytes.
 *
 * Spine = a monotonically increasing subsequence of `next` matched to
 * SPECIFIC prev occurrences (greedy pointer scan, O(n+m); any monotone
 * sub-spine replays equivalently, the greedy one is what this implementation
 * picks). Matching is OCCURRENCE-AWARE, not first-wins on msgid (#7851): a
 * collision pair (two prev rows, same msgid, distinct rids) is addressed per
 * occurrence — a next row prefers the occurrence whose bytes agree (the
 * survivor keeps its own rid, a pure -D), else the first occurrence after
 * the pointer (msgid-only, so a content edit still emits a U). No-collision
 * views have one occurrence per msgid, so the match is identical to the old
 * first-wins key there.
 * Spine rows with CHANGED BYTES (direct inequality — no hash) emit +U;
 * everything else emits -D (maximal contiguous runs in PREV order) plus +I
 * in NEXT order with the preceding row as anchor. egressReplay(prev, diff)
 * always reproduces `next` exactly.
 *
 * Moves (same msgid, new position) are deliberately expressed as D+I — there
 * is no M op; the msgid stays the identity through both ops, and the NEW
 * rid the D+I takes is the message's number from then on (the old rid stays
 * retired — never re-issued).
 */
export function diffEgressView(prev: EgressViewRow[], next: EgressViewRow[], ridHighWater = 0): EgressOp[] {
    // RID ALLOCATION (2026-11-27; 2026-11-28: = message numbers; 2026-11-29:
    // the system row takes the sentinel rid 0). Every row that ENTERS the
    // log gets a fresh rid — dense from 1 over ADDRESSABLE messages, strictly
    // above max(the flow's rid frontier, the max rid of prev), in `next`
    // order. The system row is not an addressable message (the kernel never
    // mints it a citation): it always takes rid 0 and consumes NOTHING, so
    // the live kernel numbering (dense over messages) and the cold rebuild
    // (m + rid) are one space. `ridHighWater` is the FLOW's MAX(rid)
    // (includes retired rows — rids are never re-issued); prev rows keep
    // their rids. Defensive: a prev row missing a rid (test shims) gets one
    // from the same counter before it can anchor anything.
    let rid = Math.max(ridHighWater, 0);
    for (const r of prev) {
        if (r.msgid === EGRESS_SYSTEM_MSGID) {
            r.rid = 0;
        } else if (typeof r.rid !== "number" || r.rid < 1) {
            rid += 1;
            r.rid = rid;
        } else if (r.rid > rid) {
            rid = r.rid;
        }
    }
    // OCCURRENCE-AWARE SPINE (2026-11-27, #7851): a msgid can appear MORE
    // THAN ONCE in prev when the host minted a collision pair (same msgid,
    // distinct rids). Keying the spine on msgid (first-wins) made the two
    // rows indistinguishable — deleting one of the pair left the survivor
    // "spine" for BOTH, so the D-run never fired (ghost row) and the U wrote
    // to the first row's rid with the second's bytes (content mismatch).
    // Match each next row to a SPECIFIC prev occurrence instead: prefer the
    // occurrence whose bytes agree (the survivor keeps its own rid — a pure
    // -D, no spurious U), else the first occurrence after the pointer
    // (msgid-only, so a content edit still emits a U). No-collision views
    // have at most one occurrence per msgid, so this is a no-op there.
    const prevOcc = new Map<string, number[]>();
    prev.forEach((r, i) => {
        const occs = prevOcc.get(r.msgid);
        if (occs) occs.push(i);
        else prevOcc.set(r.msgid, [i]);
    });
    const spinePrev = new Map<number, number>();
    let p = -1;
    for (let j = 0; j < next.length; j++) {
        const r = next[j];
        const occs = prevOcc.get(r.msgid);
        if (!occs) continue;
        let match = -1;
        for (const i of occs) {
            if (i > p && prev[i].bytes === r.bytes) { match = i; break; }
        }
        if (match === -1) {
            for (const i of occs) {
                if (i > p) { match = i; break; }
            }
        }
        if (match !== -1) {
            spinePrev.set(j, match);
            p = match;
        }
    }
    const matchedPrev = new Set<number>();
    for (const i of spinePrev.values()) matchedPrev.add(i);
    const ops: EgressOp[] = [];
    let runStart: EgressViewRow | null = null;
    let runEnd: EgressViewRow | null = null;
    for (let i = 0; i < prev.length; i++) {
        const r = prev[i];
        if (!matchedPrev.has(i)) {
            if (runStart === null) runStart = r;
            runEnd = r;
        } else if (runStart !== null) {
            ops.push({ type: "D", start: runStart.rid!, end: runEnd!.rid! });
            runStart = runEnd = null;
        }
    }
    if (runStart !== null) ops.push({ type: "D", start: runStart.rid!, end: runEnd!.rid! });
    for (let j = 0; j < next.length; j++) {
        const r = next[j];
        const pi = spinePrev.get(j);
        if (pi !== undefined) {
            // Stamp the matched next row with its row's rid (kept from prev)
            // so callers (the live stamp) can read every row's number
            // straight off the diffed array — new rows get theirs in the I
            // loop below.
            r.rid = prev[pi].rid;
            const old = prev[pi];
            if (old.bytes !== r.bytes) {
                const u: UpdateOp = { type: "U", rid: old.rid!, msgid: r.msgid, bytes: r.bytes };
                if (r.role !== undefined) u.role = r.role;
                ops.push(u);
            }
        }
    }
    let last: number | null = null;
    for (let j = 0; j < next.length; j++) {
        const r = next[j];
        const pi = spinePrev.get(j);
        if (pi !== undefined) {
            last = prev[pi].rid!;
        } else {
            // The system row takes the sentinel rid 0 (not an addressable
            // message — it consumes no number, 2026-11-29); everything else
            // gets the next free rid.
            const insRid = r.msgid === EGRESS_SYSTEM_MSGID ? 0 : ++rid;
            const ins: InsertOp = { type: "I", rid: insRid, msgid: r.msgid, after: last, tokens: r.tokens, typeTag: r.type, bytes: r.bytes };
            if (r.role !== undefined) ins.role = r.role;
            if (r.partId !== undefined) ins.partId = r.partId;
            ops.push(ins);
            last = insRid;
        }
    }
    return ops;
}

/** Write one FLOW row (the record). The state table is applied separately
 * (materialized, 7773) — there is no twin-pair copy anymore. */
function writeFlowRow(db: SqliteDatabase, sessionId: string, opSeq: number, rowType: EgressOpType, rid: number | null, msgid: string | null, partId: string | null, payload: string, bytes: string | null, nowMs: number): void {
    db.prepare(INSERT_FLOW).run(sessionId, opSeq, rowType, rid, msgid, partId, payload, bytes, nowMs);
}

/** Write a batch of ops to the FLOW. Every op gets the next op_seq (the
 * flow's page number — operation order + the concurrent-write CAS;
 * messages are never numbered here any more, 2026-11-28). The caller has
 * already validated the batch against the log as it is. */
function writeFlowOps(db: SqliteDatabase, sessionId: string, ops: EgressOp[], firstOpSeq: number, nowMs: number): void {
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const opSeq = firstOpSeq + i;
        if (op.type === "I") {
            const payload: Record<string, unknown> = { after: op.after, tokens: op.tokens, type: op.typeTag, role: op.role, ts: op.ts };
            if (op.sysIn !== undefined) payload["sysIn"] = op.sysIn;
            writeFlowRow(db, sessionId, opSeq, "I", op.rid, op.msgid, op.partId ?? null, JSON.stringify(payload), op.bytes, nowMs);
        } else if (op.type === "D") {
            // 2026-11-27: the range endpoints are RIDS (self-issued, never
            // re-issued) — the msgid never indexes the log again.
            writeFlowRow(db, sessionId, opSeq, "D", null, null, null, JSON.stringify({ start: op.start, end: op.end }), null, nowMs);
        } else {
            const payload: Record<string, unknown> = { role: op.role };
            if (op.sysIn !== undefined) payload["sysIn"] = op.sysIn;
            // U never changes a message's id (kernel ids are one-shot), so
            // the part_id column is written only on I rows.
            writeFlowRow(db, sessionId, opSeq, "U", op.rid, op.msgid, null, JSON.stringify(payload), op.bytes, nowMs);
        }
    }
}

/** Replace the session's materialized state with the given view: DELETE
 * every row, INSERT the view at pos 0..n-1. A view row with no I row in
 * the flow is a stray (the same condition the serving read's twin check
 * rejects) and throws. Runs inside the caller's transaction. Returns the
 * number of rows removed. */
export function egressMaterializeState(db: SqliteDatabase, sessionId: string, view: EgressViewRow[], nowMs: number): number {
    const iRids = new Set<number>();
    // 2026-11-29: the op_seq of the LAST op that produced each row's
    // current content (its I, or the latest U applied to it) — ascending
    // op_seq order means later ops overwrite earlier ones.
    const lastOpSeqByRid = new Map<number, number>();
    for (const r of db
        .prepare("SELECT op_seq, rid FROM egress_flow WHERE session_id = ? AND row_type IN ('I', 'U') ORDER BY op_seq ASC")
        .all(sessionId) as unknown as { op_seq: number; rid: number | null }[]) {
        if (typeof r.rid !== "number") continue;
        lastOpSeqByRid.set(r.rid, r.op_seq);
    }
    for (const r of db
        .prepare("SELECT rid FROM egress_flow WHERE session_id = ? AND row_type = 'I' ORDER BY op_seq ASC")
        .all(sessionId) as { rid: number | null }[]) {
        if (typeof r.rid !== "number") throw new EgressStateCorruptError(sessionId, `I row has no rid`);
        if (iRids.has(r.rid)) throw new EgressStateCorruptError(sessionId, `duplicate I row for rid ${r.rid}`);
        iRids.add(r.rid);
    }
    const removed = db
        .prepare("DELETE FROM egress_state WHERE session_id = ?")
        .run(sessionId) as { changes: number };
    for (let i = 0; i < view.length; i++) {
        const r = view[i];
        if (typeof r.rid !== "number" || r.rid < 0 || (r.msgid !== EGRESS_SYSTEM_MSGID && r.rid < 1)) {
            throw new EgressStateCorruptError(sessionId, `materialized entry ${r.msgid} has no row id`);
        }
        if (!iRids.has(r.rid)) {
            throw new EgressStateCorruptError(sessionId, `materialized entry ${r.msgid} has no I twin in the flow (rid ${r.rid})`);
        }
        db.prepare(INSERT_STATE_ROW).run(
            sessionId, r.rid, r.msgid, r.partId ?? null, i, lastOpSeqByRid.get(r.rid) ?? 0, r.tokens, r.type,
            r.role ?? null, r.ts ?? null, null, r.bytes, nowMs,
        );
    }
    return Number(removed.changes);
}

/** The session's materialized state rows (the live view in pos order). */
function readStateRows(db: SqliteDatabase, sessionId: string): StateRow[] {
    return db
        .prepare(SELECT_STATE_ROWS)
        .all(sessionId) as unknown as StateRow[];
}

/** Direct read of the materialized live view (the serving fast path — no
 * replay). Throws EgressStateCorruptError on shape violations (a gap or
 * negative in the pos sequence). */
export function egressStateView(db: SqliteDatabase, sessionId: string): EgressViewRow[] {
    const rows = readStateRows(db, sessionId);
    const view: EgressViewRow[] = [];
    for (const r of rows) {
        if (r.pos !== view.length) {
            throw new EgressStateCorruptError(sessionId, `state pos jumps from ${view.length} to ${r.pos} (msgid ${r.msgid})`);
        }
        const row: EgressViewRow = { rid: r.rid, msgid: r.msgid, tokens: r.tokens, type: r.type, bytes: r.bytes, opSeq: r.op_seq };
        if (r.part_id !== null) row.partId = r.part_id;
        if (r.role !== null) row.role = r.role;
        if (r.ts !== null) row.ts = r.ts;
        view.push(row);
    }
    return view;
}

/** The STRUCTURAL integrity check (7773): state and flow are no longer
 * byte twins row-for-row (a U edits the state in place), so the check is
 * (a) every state row has its I twin in the flow — same rid (rids are
 * one-shot, 2026-11-27/28, so rid alone identifies the I row); (b) no
 * state row exists for a session whose flow has no rows. Cheap (index
 * join), runs inside the caller's read transaction. Throws
 * EgressStateCorruptError on any stray row. */
function assertStateTwinOfFlow(db: SqliteDatabase, sessionId: string): void {
    const stray = db
        .prepare(
            `SELECT COUNT(*) AS c FROM egress_state s
               LEFT JOIN egress_flow f ON f.session_id = s.session_id AND f.rid = s.rid AND f.row_type = 'I'
              WHERE s.session_id = ? AND f.op_seq IS NULL`,
        )
        .get(sessionId) as { c: number };
    if (Number(stray.c) > 0) {
        throw new EgressStateCorruptError(sessionId, `${Number(stray.c)} state row(s) have no I twin in the flow`);
    }
    // 2026-11-29: the producing-op pointer must agree — each state row's
    // op_seq IS the op_seq of its latest I/U op in the flow (its I, or the
    // newest U applied to it). (Correlated subquery on purpose: a bare
    // aggregate over the join would emit one NULL-rid "empty aggregate"
    // row for a session with NO rows — a phantom the old check tripped on.)
    const seqPairs = db
        .prepare(
            `SELECT s.rid, s.op_seq AS so,
                    COALESCE((SELECT MAX(f2.op_seq) FROM egress_flow f2
                               WHERE f2.session_id = s.session_id AND f2.rid = s.rid AND f2.row_type IN ('I','U')), 0) AS fo
               FROM egress_state s
              WHERE s.session_id = ?`,
        )
        .all(sessionId) as unknown as { rid: number; so: number; fo: number }[];
    for (const p of seqPairs) {
        if (p.so !== p.fo) {
            throw new EgressStateCorruptError(sessionId, `state row rid ${p.rid} points at op_seq ${p.so} but the flow says its producing op is ${p.fo}`);
        }
    }
    const counts = db
        .prepare(
            `SELECT (SELECT COUNT(*) FROM egress_state WHERE session_id = ?) AS s,
                    (SELECT COUNT(*) FROM egress_flow WHERE session_id = ?) AS f`,
        )
        .get(sessionId, sessionId) as { s: number; f: number };
    if (Number(counts.s) > 0 && Number(counts.f) === 0) {
        throw new EgressStateCorruptError(sessionId, "state has rows but the flow is empty");
    }
    if (Number(counts.s) === 0 && Number(counts.f) > 0) {
        // the inverse divergence: a session whose flow has rows but whose
        // state is empty would read as a fresh bootstrap while the flow's
        // numbers stay spent — the next turn would re-issue them
        throw new EgressStateCorruptError(sessionId, "the flow has rows but the state is empty");
    }
}

/** Replace the session's materialized state with a full-history REPLAY of
 * its flow (the rebuild, degrade ladder step 2). ONE transaction; the flow
 * is replayed FIRST, so a flow that does not replay throws
 * EgressStateCorruptError before anything is written (this repairs a
 * damaged COPY, it cannot repair the record). Returns the view. */
export function egressRebuildState(db: SqliteDatabase, sessionId: string): EgressViewRow[] {
    return db.transaction(() => {
        const view = egressStateAt(db, sessionId, Number.MAX_SAFE_INTEGER);
        egressMaterializeState(db, sessionId, view, Date.now());
        return view;
    });
}

/** The serving read (7773): the materialized state DIRECT (ORDER BY pos,
 * no replay) plus the cheap structural twin check, in one read
 * transaction. When the check fails — the COPY is damaged — it is rebuilt
 * from the flow's full history and the view is served normally: a derived
 * table can never cost a turn. Only a flow that does not replay throws
 * EgressStateCorruptError (the caller degrades per the degrade ladder). */
export function egressStateRead(db: SqliteDatabase, sessionId: string): EgressViewRow[] {
    let damage: EgressStateCorruptError | null = null;
    const view = db.readTransaction(() => {
        try {
            const v = egressStateView(db, sessionId);
            assertStateTwinOfFlow(db, sessionId);
            return v;
        } catch (err) {
            if (!(err instanceof EgressStateCorruptError)) throw err;
            damage = err;
            return null;
        }
    });
    if (view !== null) return view;
    const rebuilt = egressRebuildState(db, sessionId);
    loggerLog("warn", `[storage] egress session=${sessionId}: the live view did not match the log (${damage!.reason}) — rebuilt from the full flow history (${rebuilt.length} rows)`);
    return rebuilt;
}

/** rid → pos over the session's materialized rows (the batch apply's
 * working index; a direct read replaces it after every transaction). */
function posIndex(rows: StateRow[]): Map<number, number> {
    const posOf = new Map<number, number>();
    for (const r of rows) posOf.set(r.rid, r.pos);
    return posOf;
}

/** Apply a VALIDATED op batch to the materialized state (7773: the state
 * takes the same ops the flow just took, in place — I inserts at the
 * anchor's pos with a suffix shift, U edits the row in place, D physically
 * deletes the range with a suffix shift — "D 时后续行 shift，fold O(尾长)").
 * The batch has already replayed cleanly against egressStateView of exactly
 * these rows (same transaction, same snapshot), so every anchor/target
 * resolves; a failure here is a programming error and throws. Runs inside
 * the caller's write transaction. */
function applyOpsToState(db: SqliteDatabase, sessionId: string, ops: EgressOp[], stamped: EgressViewRow[], firstOpSeq: number, nowMs: number): void {
    const posOf = posIndex(readStateRows(db, sessionId));
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        // 2026-11-29: state rows carry the op_seq that produced their
        // current content — the ops of this batch are written starting at
        // firstOpSeq, dense.
        const opSeq = firstOpSeq + i;
        if (op.type === "I") {
            if (posOf.has(op.rid)) throw new EgressStateCorruptError(sessionId, `state apply: insert rid ${op.rid} already present`);
            const at = op.after === null ? -1 : posOf.get(op.after);
            if (at === undefined && op.after !== null) throw new EgressStateCorruptError(sessionId, `state apply: insert anchor rid ${op.after} missing`);
            const pos = (at ?? -1) + 1;
            db.prepare("UPDATE egress_state SET pos = pos + 1 WHERE session_id = ? AND pos >= ?").run(sessionId, pos);
            db.prepare(INSERT_STATE_ROW).run(
                sessionId, op.rid, op.msgid, op.partId ?? null, pos, opSeq, op.tokens, op.typeTag,
                op.role ?? null, op.ts ?? null, op.sysIn ?? null, op.bytes, nowMs,
            );
            for (const [k, p] of posOf) if (p >= pos) posOf.set(k, p + 1);
            posOf.set(op.rid, pos);
        } else if (op.type === "D") {
            const s = posOf.get(op.start);
            const e = posOf.get(op.end);
            if (s === undefined) throw new EgressStateCorruptError(sessionId, `state apply: delete start rid ${op.start} missing`);
            if (e === undefined) throw new EgressStateCorruptError(sessionId, `state apply: delete end rid ${op.end} missing`);
            if (s > e) throw new EgressStateCorruptError(sessionId, "state apply: delete range inverted");
            const span = e - s + 1;
            db.prepare("DELETE FROM egress_state WHERE session_id = ? AND pos BETWEEN ? AND ?").run(sessionId, s, e);
            db.prepare("UPDATE egress_state SET pos = pos - ? WHERE session_id = ? AND pos > ?").run(span, sessionId, e);
            for (const [k, p] of posOf) {
                if (p >= s && p <= e) posOf.delete(k);
                else if (p > e) posOf.set(k, p - span);
            }
        } else {
            const pos = posOf.get(op.rid);
            if (pos === undefined) throw new EgressStateCorruptError(sessionId, `state apply: update target rid ${op.rid} missing`);
            const sets = ["bytes = ?", "created_at = ?", "op_seq = ?"];
            const params: unknown[] = [op.bytes, nowMs, opSeq];
            if (op.role !== undefined) {
                sets.push("role = ?");
                params.push(op.role);
            }
            if (op.sysIn !== undefined) {
                sets.push("sys_in = ?");
                params.push(op.sysIn);
            }
            db.prepare(`UPDATE egress_state SET ${sets.join(", ")} WHERE session_id = ? AND rid = ?`).run(...params, sessionId, op.rid);
        }
    }
}

/** Append a batch of ops to BOTH planes (flow append + state apply) in ONE
 * transaction. #7574: the batch is replayed against the live view as it is
 * inside that transaction BEFORE anything is written — an op whose anchor
 * or target is not there is refused (EgressStateCorruptError) instead of
 * being stored as the row that breaks every later read. After the apply,
 * the state's row count is asserted to equal the stamped view's length
 * (7773 §6 invariant 2, enforced at every write). Returns the assigned
 * op_seqs in input order.
 *
 * 2026-11-28 owner ruling (discussions/7903): rids are ONE-SHOT. Besides
 * the replay's live-duplicate check, this boundary refuses an I whose rid
 * sits at or below the flow's rid frontier — the flow is append-only and
 * never deletes, so MAX(rid) over it sees every rid the session has ever
 * issued, retired rows included. Re-using a spent number (the 2026-11-28
 * incident class) is a hard error here, nothing written. */
/** H+UD write-time invariants (#8098 items 3-4, owner ruling 2026-12-01 —
 * the disconnect kill chain: upstream drops mid-turn → the in-flight
 * request dies un-acked → the client resends the same content UN-STAMPED
 * (no x_bili_env) → the kernel mints h_ ids for everything → the
 * msgid-keyed diff retires the ENTIRE stamped history and rewrites it in
 * h_. Silent, permanent, unrecoverable — and "heals" on the next turn, so
 * the only chance to stop it is at write time.
 *
 * STAMPED scope: a session whose live view holds at least one
 * client-owned row (not h_*, not acp_summary_*, not the system row). A
 * never-stamped session is h_-by-design (the legacy lane) and stays
 * exempt — the guard protects stamped history, it does not retro-forbid
 * the legacy lane's own ids.
 *
 * RULE H — no h_-minted id may enter a stamped session, EXCEPT the
 * kernel's own fold-compressed rows: every row the compaction writes
 * carries a non-empty summaryOfBlockId (it IS the block's summary), while
 * a re-mint of live client content (deriveCanonicalMessageId) never
 * does. The exemption is CONTENT-checked on the op's bytes, never
 * path-checked (a fold and the kill chain land through the same
 * recordEgressTurn call site).
 *
 * RULE UD — a U (in-place byte change of an existing CLIENT row) in a
 * stamped session is only legal as the aftermath of a compaction: a D
 * batch must be in this batch itself or sit in the flow after the last
 * recorded U (the compaction re-bases the rows; the re-sent prefix
 * converges in the following turn(s)). Steady-state U means client and
 * ledger re-derive different bytes for the SAME client id — the drift
 * class #7884's dead loop was born of. Refused instead of converging.
 * The SYSTEM row is exempt (it is not a client-owned id): a system-prompt
 * change is a legitimate U, not drift — counting it would 502 a
 * never-compacted stamped session the moment its system prompt moves.
 *
 * Both refusals throw BEFORE anything is written (the caller invokes
 * this at the top of its transaction, ahead of the flow append): the
 * stamped history survives intact and the turn fails loudly — the
 * caller rethrows into the 502 funnel, so the client sees the error
 * instead of receiving a re-boned session. */
function assertEgressInvariants(db: SqliteDatabase, sessionId: string, ops: EgressOp[]): void {
    if (ops.length === 0) return;
    const view = egressStateView(db, sessionId);
    const stamped = view.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && !r.msgid.startsWith("h_") && !r.msgid.startsWith("acp_summary_"));
    if (!stamped) return;
    for (const op of ops) {
        if (op.type === "D") continue;
        if (op.msgid === EGRESS_SYSTEM_MSGID || !op.msgid.startsWith("h_")) continue;
        let foldRow = false;
        try {
            const core = JSON.parse(op.bytes) as { summaryOfBlockId?: unknown };
            foldRow = typeof core.summaryOfBlockId === "string" && core.summaryOfBlockId !== "";
        } catch {
            foldRow = false; // unparseable bytes are not a fold row — refuse
        }
        if (!foldRow) {
            throw new EgressInvariantError(
                sessionId,
                "H",
                `an h_-minted ${op.type} row (msgid ${op.msgid}) into a stamped session — the client's ids were lost on some request (disconnected in-flight or an un-stamped resend); the batch is refused so the stamped history survives intact instead of being silently rewritten in h_`,
            );
        }
    }
    // The system row is NOT a client-owned id: its byte change (the client
    // changed its system prompt) is a legitimate operation, not the #7884
    // steady-state drift RULE UD refuses. RULE H already skips it; RULE UD
    // must too — otherwise a system-prompt change in a never-compacted
    // stamped session is refused (lastD/lastU both null → 0 > 0 false).
    if (ops.some((op) => op.type === "U" && op.msgid !== EGRESS_SYSTEM_MSGID) && !ops.some((op) => op.type === "D")) {
        const lastD = (db
            .prepare("SELECT MAX(op_seq) AS s FROM egress_flow WHERE session_id = ? AND row_type = 'D'")
            .get(sessionId) as { s: number | null } | undefined)?.s ?? null;
        const lastU = (db
            .prepare("SELECT MAX(op_seq) AS s FROM egress_flow WHERE session_id = ? AND row_type = 'U' AND msgid IS NOT NULL AND msgid <> ?")
            .get(sessionId, EGRESS_SYSTEM_MSGID) as { s: number | null } | undefined)?.s ?? null;
        if (!(Number(lastD ?? 0) > Number(lastU ?? 0))) {
            throw new EgressInvariantError(
                sessionId,
                "UD",
                `a U batch with no compaction on record (last D @ op_seq ${lastD ?? "never"}, last U @ op_seq ${lastU ?? "never"}) — steady-state byte drift on client-owned ids; refused instead of converging on server bytes`,
            );
        }
    }
}

export function egressStateAppend(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressOp[],
    nowMs: number,
): number[] {
    if (ops.length === 0) return [];
    return db.transaction(() => {
        // NOTE: the #8098 H/UD invariants are deliberately NOT checked here.
        // This is the GENERIC store primitive (replay/rollback math, fold
        // mechanics, unit tests exercise U/D directly); the stamped-session
        // contract belongs to the egress PLANE, where client-owned ids enter
        // (egressAppendTurn → recordEgressTurn). Checking it here would
        // refuse legitimate store-level operations the plane never performs
        // on its own (the sess-r3/sess-5 test semantics) and would make the
        // primitive unusable for the replay math it exists for.
        const seqs = nextSeqs(db, sessionId);
        const frontier = egressRowHighWater(db, sessionId);
        for (const op of ops) {
            if (op.type === "I" && op.msgid !== EGRESS_SYSTEM_MSGID && op.rid <= frontier) {
                throw new EgressStateCorruptError(
                    sessionId,
                    `duplicate row id ${op.rid} (msgid ${op.msgid}) — rids are one-shot; the flow has already issued up to ${frontier}`,
                );
            }
        }
        const stamped = egressReplay(egressStateView(db, sessionId), ops, sessionId);
        writeFlowOps(db, sessionId, ops, seqs.opSeq, nowMs);
        applyOpsToState(db, sessionId, ops, stamped, seqs.opSeq, nowMs);
        const n = db
            .prepare("SELECT COUNT(*) AS c FROM egress_state WHERE session_id = ?")
            .get(sessionId) as { c: number };
        if (Number(n.c) !== stamped.length) {
            throw new EgressStateCorruptError(sessionId, `state apply diverged: ${Number(n.c)} rows but the stamped view has ${stamped.length}`);
        }
        return Array.from({ length: ops.length }, (_, i) => seqs.opSeq + i);
    });
}

/** Record one turn: ONE transaction (BEGIN IMMEDIATE) that
 *   1. reads the log's cursors,
 *   2. refuses the batch when the log moved since the caller read its
 *      starting point (`guard.baseSeq` = the op_seq the caller's view was
 *      at) — EgressConcurrentWriteError, nothing written;
 *   3. replays the batch on the live view as it is now (refuses a broken
 *      batch),
 *   4. appends the batch to the flow AND applies it in place to the state
 *      (single source of truth, 7773 — there is no compaction step; a D
 *      deletes its range physically and the flow keeps every row forever).
 * `ops` must be non-empty (the caller returns its own view for an empty
 * diff). Returns the stamped view the tables now hold. */
export function egressAppendTurn(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressOp[],
    nowMs: number,
    guard: { baseSeq: number },
): EgressViewRow[] {
    return db.transaction(() => {
        const seqs = nextSeqs(db, sessionId);
        if (seqs.opSeq - 1 !== guard.baseSeq) {
            throw new EgressConcurrentWriteError(sessionId, guard.baseSeq, seqs.opSeq - 1);
        }
        // #8098 H+UD invariants — checked against the view as it is NOW
        // (inside the transaction, ahead of the flow append): a batch that
        // would re-mint a stamped session's history in h_ (the disconnect
        // kill chain) or drift client-owned ids in steady state is refused
        // before anything is written.
        assertEgressInvariants(db, sessionId, ops);
        const frontier = egressRowHighWater(db, sessionId);
        for (const op of ops) {
            if (op.type === "I" && op.msgid !== EGRESS_SYSTEM_MSGID && op.rid <= frontier) {
                throw new EgressStateCorruptError(
                    sessionId,
                    `duplicate row id ${op.rid} (msgid ${op.msgid}) — rids are one-shot; the flow has already issued up to ${frontier}`,
                );
            }
        }
        const stamped = egressReplay(egressStateView(db, sessionId), ops, sessionId);
        writeFlowOps(db, sessionId, ops, seqs.opSeq, nowMs);
        applyOpsToState(db, sessionId, ops, stamped, seqs.opSeq, nowMs);
        const n = db
            .prepare("SELECT COUNT(*) AS c FROM egress_state WHERE session_id = ?")
            .get(sessionId) as { c: number };
        if (Number(n.c) !== stamped.length) {
            throw new EgressStateCorruptError(sessionId, `state apply diverged: ${Number(n.c)} rows but the stamped view has ${stamped.length}`);
        }
        return stamped;
    });
}

/** Replay the FLOW table up to (and including) op_seq x — the rollback /
 * reconstruction point read (7773: any flow prefix, full history from 0 —
 * there is no base row to start from). Throws like egressStateView. */
export function egressStateAt(db: SqliteDatabase, sessionId: string, x: number): EgressViewRow[] {
    const rows = db
        .prepare(
            "SELECT op_seq, row_type, rid, msgid, part_id, payload, bytes FROM egress_flow WHERE session_id = ? AND op_seq <= ? ORDER BY op_seq ASC",
        )
        .all(sessionId, x) as unknown as FlowRow[];
    return applyOps(sessionId, rows);
}

/** Fork (ruling 7439 裁定 B, 7773 shape): copy the parent's ENTIRE flow —
 * every row (append-only, nothing is ever pruned) — AND its materialized
 * state (direct copy: both are already the parent's exact facts) to the
 * child session_id inside ONE transaction. op_seq/pos are
 * preserved verbatim, so the child inherits the parent's full rid space
 * (message numbers, 2026-11-28): its next rid continues where the
 * parent stopped, nothing is ever re-issued across the fork, and no other
 * logic changes. Pre-existing child rows are replaced (an idempotent
 * re-fork of the same parent pair). Returns the number of flow rows
 * copied. */
export function egressFork(db: SqliteDatabase, fromSessionId: string, toSessionId: string): number {
    if (fromSessionId === toSessionId) throw new Error("egressFork: conflicting fork lineage (child equals parent)");
    return db.transaction(() => {
        const n = db
            .prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?")
            .get(fromSessionId) as { c: number };
        if (Number(n.c) === 0) return 0; // no egress rows — nothing to copy
        db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(toSessionId);
        db.prepare("DELETE FROM egress_flow WHERE session_id = ?").run(toSessionId);
        db.prepare(
            `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at)
             SELECT ?, op_seq, row_type, rid, msgid, part_id, payload, bytes, created_at FROM egress_flow WHERE session_id = ?`,
        ).run(toSessionId, fromSessionId);
        db.prepare(
            `INSERT INTO egress_state (session_id, rid, msgid, part_id, pos, op_seq, tokens, type, role, ts, sys_in, bytes, created_at)
             SELECT ?, rid, msgid, part_id, pos, op_seq, tokens, type, role, ts, sys_in, bytes, created_at FROM egress_state WHERE session_id = ?`,
        ).run(toSessionId, fromSessionId);
        // The usage event stream rides with the whole copy (owner ruling:
        // one usage stream per session) — idempotent re-fork: replace.
        egressUsageForkCopy(db, fromSessionId, toSessionId);
        return Number(n.c);
    });
}

/** Apply ONE flow row to a view (pure; throws EgressStateCorruptError on
 * any violation). Shared by the bulk replay (applyOps) and the walk-back
 * scan (egressFlowWalkBack). The caller owns the density check for bulk
 * replays (it spans rows); here it is the caller's loop that passes
 * `prevSeq`. */
function applyRow(sessionId: string, view: EgressViewRow[], row: FlowRow): EgressViewRow[] {
    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
        throw new EgressStateCorruptError(sessionId, `payload at op_seq=${row.op_seq} is not an object`);
    }
    const p: Record<string, unknown> = parsed;
    const idxOf = (rid: number): number => view.findIndex((e) => e.rid === rid);
    if (row.row_type === "I") {
        if (typeof row.msgid !== "string") throw new EgressStateCorruptError(sessionId, `insert at op_seq=${row.op_seq} has no msgid`);
        if (typeof row.rid !== "number" || row.rid < 0 || (row.msgid !== EGRESS_SYSTEM_MSGID && row.rid < 1)) throw new EgressStateCorruptError(sessionId, `insert at op_seq=${row.op_seq} has no row id`);
        if (idxOf(row.rid) >= 0) throw new EgressStateCorruptError(sessionId, `duplicate row id ${row.rid} at op_seq=${row.op_seq}`);
        // 2026-11-28: the rid IS the message number (one-shot); the old
        // log_seq/ref/num machinery is gone from the flow rows. `after` is
        // the I-time anchor (the preceding row's rid) — kept in the
        // payload, never duplicated into a state column.
        if (typeof p.tokens !== "number" || typeof p.type !== "string" || typeof row.bytes !== "string") {
            throw new EgressStateCorruptError(sessionId, `insert at op_seq=${row.op_seq} has a malformed payload or missing bytes`);
        }
        const entry: EgressViewRow = {
            rid: row.rid,
            msgid: row.msgid,
            tokens: p.tokens as number,
            type: p.type as string,
            bytes: row.bytes,
            opSeq: row.op_seq,
        };
        if (row.part_id !== null) entry.partId = row.part_id;
        if (p.role !== undefined) entry.role = p.role as string;
        if (typeof p.ts === "number") entry.ts = p.ts;
        // `after: null` = the row goes to the FRONT — it was the first
        // row of the view the diff described (a replaced system prompt).
        // 2026-11-27: the anchor is a rid (never a msgid).
        const at = p.after == null ? -1 : typeof p.after === "number" ? idxOf(p.after) : -2;
        if (at === -2) throw new EgressStateCorruptError(sessionId, `insert at op_seq=${row.op_seq} has a malformed anchor`);
        if (at < 0 && p.after != null) throw new EgressStateCorruptError(sessionId, `insert anchor rid ${String(p.after)} missing at op_seq=${row.op_seq}`);
        view.splice(at + 1, 0, entry);
    } else if (row.row_type === "D") {
        if (typeof p.start !== "number" || typeof p.end !== "number") {
            throw new EgressStateCorruptError(sessionId, `delete at op_seq=${row.op_seq} has a malformed payload`);
        }
        const s = idxOf(p.start);
        const e = idxOf(p.end);
        if (s < 0) throw new EgressStateCorruptError(sessionId, `delete start rid ${p.start} missing at op_seq=${row.op_seq}`);
        if (e < 0) throw new EgressStateCorruptError(sessionId, `delete end rid ${p.end} missing at op_seq=${row.op_seq}`);
        if (s > e) throw new EgressStateCorruptError(sessionId, `delete range inverted (start after end) at op_seq=${row.op_seq}`);
        view.splice(s, e - s + 1);
    } else if (row.row_type === "U") {
        if (typeof row.rid !== "number" || row.rid < 1) {
            throw new EgressStateCorruptError(sessionId, `update at op_seq=${row.op_seq} has no row id`);
        }
        if (typeof row.msgid !== "string" || typeof row.bytes !== "string") {
            throw new EgressStateCorruptError(sessionId, `update at op_seq=${row.op_seq} has a malformed payload or missing bytes`);
        }
        const i = idxOf(row.rid);
        if (i < 0) throw new EgressStateCorruptError(sessionId, `update target rid ${row.rid} missing at op_seq=${row.op_seq}`);
        if (view[i].msgid !== row.msgid) throw new EgressStateCorruptError(sessionId, `update at op_seq=${row.op_seq}: rid ${row.rid} points at msgid ${view[i].msgid}, not ${row.msgid}`);
        view[i] = {
            ...view[i],
            bytes: row.bytes,
            // 2026-11-29: the row's producing op moves to this U (the
            // state table's op_seq column mirrors this when materialized).
            opSeq: row.op_seq,
            ...(p.role !== undefined ? { role: p.role as string } : {}),
        };
    } else {
        throw new EgressStateCorruptError(sessionId, `unknown row_type ${String(row.row_type)} at op_seq=${row.op_seq}`);
    }
    return view;
}

/** Full-history replay of the flow (op_seq dense from 1 — a jump means a
 * row was lost or removed between two survivors, and every later anchor
 * would refer to a view that never existed). Throws
 * EgressStateCorruptError on any anchor/endpoint/id violation. */
function applyOps(sessionId: string, rows: FlowRow[]): EgressViewRow[] {
    let view: EgressViewRow[] = [];
    let prevSeq: number | null = null;
    for (const row of rows) {
        if (typeof row.op_seq !== "number" || (prevSeq !== null && row.op_seq !== prevSeq + 1)) {
            throw new EgressStateCorruptError(sessionId, `op_seq jumps from ${String(prevSeq)} to ${String(row.op_seq)}`);
        }
        prevSeq = row.op_seq;
        view = applyRow(sessionId, view, row);
    }
    return view;
}

/** The walk-back reconstruction (7773 §2: "walk-back 恢复 = 全史单趟扫找
 * 最后健康前缀"): one pass over the flow's FULL history, row by row,
 * tracking the view — the FIRST row that does not apply is the answer:
 * the healthy prefix is everything before it (a prefix that includes a
 * bad row can never replay, so the healthy points are exactly 0..k-1 for
 * a failure at row k). Equivalent to replaying every candidate prefix
 * (O(n²)) in a single O(n) pass. Returns the newest healthy NON-EMPTY
 * prefix (seq + view), or null when no non-empty healthy prefix exists
 * (corruption reaching the floor — the caller hard-fails the turn; the
 * only legitimate empty flow is a row-less session, which the try path
 * never walks back from). Non-corruption errors are rethrown (this
 * ladder's consumer DELETES rows — it must never run on a guess). */
export function egressFlowWalkBack(db: SqliteDatabase, sessionId: string): { seq: number; view: EgressViewRow[] } | null {
    const rows = db
        .prepare(
            "SELECT op_seq, row_type, rid, msgid, part_id, payload, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq ASC",
        )
        .all(sessionId) as unknown as FlowRow[];
    let view: EgressViewRow[] = [];
    let prevSeq: number | null = null;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        try {
            if (typeof row.op_seq !== "number" || (prevSeq !== null && row.op_seq !== prevSeq + 1)) {
                throw new EgressStateCorruptError(sessionId, `op_seq jumps from ${String(prevSeq)} to ${String(row.op_seq)}`);
            }
            prevSeq = row.op_seq;
            view = applyRow(sessionId, view, row);
        } catch (err) {
            if (!(err instanceof EgressStateCorruptError)) throw err;
            // Row i does not apply: the newest healthy prefix ends at i-1.
            if (i > 0 && view.length > 0) {
                return { seq: rows[i - 1].op_seq, view };
            }
            return null;
        }
    }
    return view.length > 0 ? { seq: rows[rows.length - 1].op_seq, view } : null;
}
