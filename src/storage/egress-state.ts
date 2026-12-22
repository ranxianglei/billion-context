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
 *   U  update-after    msgid NULL      {"role"?} + bytes column (the NEW
 *                                       bytes; detected by byte inequality);
 *                                       rid column = the target row's rid —
 *                                       the U's SOLE address (issue #9013:
 *                                       msgid retired from the log's identity;
 *                                       the msgid column keeps the row's I
 *                                       birth and is client-facing metadata).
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
 * ISSUE #9013 (2026-12-21) COMPLETES THE RETIREMENT: msgid is no longer an
 * IDENTITY field anywhere in the log. U ops carry no msgid (the flow column
 * is NULL; the state column keeps the I birth), the diff and the upsert bind
 * by rid ALONE (the msgid-agreement guards are gone — a fork child's
 * re-rendered rows and an idless client's rid-tagged echoes now bind instead
 * of re-entering fresh), the system row is the sentinel rid 0 in every
 * validation, and egressStructKeys (the msgid-keyed structural pairing) is
 * deleted. The msgid column survives as BIRTH METADATA only: the pin channel,
 * the envelope prefix fence, the block coords, the kernel ts overlay and the
 * export read it — none of them addresses a log row by it.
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

/** Constant msgid of the system row (no hash — identity is the role, not
 * the content; a system change is a +U carrying the new bytes). The system
 * row is canonical number 0 — outside the citation space, so it can never
 * claim m00001. Defined HERE (the low layer) so the replay validation can
 * name it without importing egress-record (which imports this module). */
export const EGRESS_SYSTEM_MSGID = "egress-system";

/** #8098 (owner ruling 2026-12-02): the kernel content-hash id shape
 * (deriveMessageId, kernel/src/wire/message-id.ts) — "h_" + 16 hex, plus the
 * ClusterCounter's optional _<N> suffix. 2026-12-09 owner ruling: with the
 * egress plane ON these ids are NEVER recordable — a self-minted h_ reaching
 * the egress_flow write fails the WHOLE request (see writeFlowOps). Defined
 * HERE (the low layer, the write chokepoint) so the flow writer can enforce
 * it without importing egress-record (which imports this module). */
export const EGRESS_H_ROOT_RE = /^h_[0-9a-f]{16}(?:_\d+)?$/;

/** #8781 (owner task — server-issued row identity): the SERVER-ISSUED row-id
 * shape the egress plane mints for a row with no client identity — "r" + the
 * flow message number (rid, >=1; the system row is 0 and never carries one).
 * stampEgressRids rewrites a kernel content-hash id (h_) to exactly this shape
 * (preserving any `#pN` part suffix) so the kernel never dispatches an h_ when
 * the plane is on; buildEgressViewRows then demotes it to the "" msgid
 * sentinel (it is a server identity, never a client one — the rid column is
 * the identity). Defined HERE (the low layer) beside EGRESS_H_ROOT_RE so the
 * write chokepoint can enforce the namespace without importing egress-record. */
export const EGRESS_R_ROOT_RE = /^r[1-9]\d*$/;

/** #8098 (owner ruling 2026-12-02): 400-class fault — the request's identity
 * contract is broken (a content-derived id minted into a host-id session, or
 * a wire id reused for a DIFFERENT message, or — 2026-12-09 ruling — ANY
 * self-generated h_ id reaching the egress_flow write). The lane catch maps
 * it to a hard 400 + x-bili-env-fault:egress_identity; the client keeps its
 * ack (#8738 removed the forget-ack self-heal) and re-anchors on a later turn
 * — a create on a live ledger is fenced (envelope_create_not_first,
 * 2026-12-15), so recovery is a re-append from the retained anchor, never a
 * silent re-create — recoverable, and NOTHING is recorded (the whole op batch
 * is rejected before the write).
 * Defined HERE (the low layer) because the flow write chokepoint throws it;
 * re-exported by egress-record.ts for the existing importers. */
export class EgressIdentityFaultError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressIdentityFaultError";
    }
}

/** 2026-12-10 (owner ruling — previous_response_id as identity anchor): 400-class
 *  fault — the responses lane declared a chain turn (non-empty
 *  previous_response_id) whose record diff would REWRITE or RETIRE existing
 *  ledger rows. No response-id registry exists server-side (upstream resp
 *  ids are never persisted), so the declared anchor is unverifiable — and
 *  materializing from an opaque chain id is exactly the B3 failure (#6181,
 *  removed on the eg-flip-green line by #8469): a delta frontier trusted
 *  without proof. The permissive (record-only) diff cannot tell "append a
 *  tail" from "my history is now only this tail", so a tail-only record
 *  against a full ledger corrupts it (U over old rows + D of the rest) —
 *  silently since the "" server-issued identity (#8514) removed the h_
 *  hard-fail that used to catch it. Refuse the turn BEFORE any write — the
 *  lane catch maps it to a hard 400 + x-bili-env-fault:chain_anchor_unresolved;
 *  recovery = resend the full input without previous_response_id (the WS
 *  lane's existing contract). A clean full resend (I-only diff) is
 *  unaffected. Defined HERE (the low layer) because recordEgressTurn throws
 *  it; re-exported by egress-record.ts for the lane importers. */
export class EgressChainAnchorError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressChainAnchorError";
    }
}

/** 2026-12-23 (owner ruling — forcing function): the egress_flow / egress_state
 * tables can reach tens of thousands of rows and hundreds of MB–GBs, so loading a
 * whole table into memory is forbidden. Every full-table-load path throws THIS until
 * it is rewritten to stream or page — an intentional, loud failure (the egress suite
 * and prod go red on purpose) so nothing silently keeps loading the table. Do not
 * "fix" the red by reverting; the fix is the streaming rewrite. */
export class EgressFullTableLoadError extends Error {
    constructor(readonly sessionId: string, readonly operation: string) {
        super(`egress full-table load forbidden (session=${sessionId}): ${operation} loaded an entire egress table into memory — stream or page it instead`);
        this.name = "EgressFullTableLoadError";
    }
}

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
    /** #9013: client-facing BIRTH metadata — the element id the row entered
     *  with ("" when the client has no identity). Never an addressing key;
     *  the rid is the identity. Survives from the I birth; U never touches
     *  it (the flow U row writes NULL). */
    msgid: string;
    /** 2026-11-29 (owner ruling — "clearly flagged p1 p2"): the part ordinal
     *  when this row is a #pN part of a multi-part element. INT, not a
     *  string (owner re-ruling 2026-12-02, #8098: it was the full "elem#pN"
     *  wire string, which is exactly the loose key the #pN boundary-parse
     *  bug matched against). The wire id is RENDERED at read time —
     *  renderCoreId(msgid, partNum) — and the kernel looks its ref map up by
     *  that rendered id, so the cold-load overlay must key it (a
     *  part-suffixed id missed the element key and re-minted its number on
     *  every restart — every restart became a byte-changing U). Absent for
     *  head rows and single-part messages (wire id == element id) and on
     *  in-memory diff inputs until buildEgressViewRows fills it. */
    partNum?: number;
    tokens: number;
    type: string;
    /** Final core JSON of the message (system row: the system text). */
    bytes: string;
    /** The kernel-space role (rebuild needs it; #9013: the diff binds by rid —
     *  a bound row's changed role rides its U). */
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
    /** #8774: the row's SOURCE DIRECTION, decided at record time — "req"
     *  (the client sent the row) or "res" (the server capture path generated
     *  it). Replaces the implicit reading of the msgid "" sentinel: the
     *  question "is this row a response?" is a column read, never a diff.
     *  Absent on in-memory diff inputs built before #8774 (writers default
     *  it to "req"); rows coming from the store always carry it. */
    direction?: "req" | "res";
    /** #8774: TRANSIENT (never persisted) — the rid the row's OWN leading
     *  acp tag declares (the tag stampEgressOpCitations mints from the row's
     *  rid at record time — #8759, #8856). diffEgressView's rid-first pass reads it: a declared rid
     *  that hits a live prev row IS that row (identity first, change
     *  detection second); a miss or the absence of a tag falls through to
     *  the structural match. Set by buildEgressViewRows; rows read from the
     *  store never need it (their rid IS their identity). */
    declaredRid?: number;
}

export type EgressDirection = "req" | "res";

type EgressOpType = "I" | "D" | "U";

interface FlowRow {
    op_seq: number;
    row_type: EgressOpType;
    rid: number | null;
    msgid: string | null;
    part_num: number | null;
    /** #8774: 'req'/'res' on I/U rows, NULL on D rows (a range may mix). */
    direction: string | null;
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
    part_num: number | null;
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
    /** #8774: the live row's source direction ('req'/'res', NOT NULL). */
    direction: string;
    role: string | null;
    ts: number | null;
    sysIn: string | null;
    /** #8949: the BIRTH (I) op's payload, verbatim — the snapshot keeps the
     *  flow's op metadata (see the egress_state.payload column). */
    payload: string;
    bytes: string;
}

const INSERT_FLOW = `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_STATE_ROW = `INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const SELECT_STATE_ROWS = `SELECT rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes FROM egress_state WHERE session_id = ? ORDER BY pos ASC`;

// #9127 (streaming rewrite): keyset page sizes for the paged readers — every
// full-table SELECT is gone: state is walked in pos order (the
// idx_egress_state_pos index), flow in op_seq order (the PK). The forcing
// assertions (EgressFullTableLoadError) stay red until a regression rewires
// a caller into a full-table load.
const EGRESS_STATE_PAGE = 512;
const EGRESS_FLOW_PAGE = 512;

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

export interface InsertOp {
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
    /** 2026-11-29 (owner ruling): the part ordinal when the row is a #pN
     *  part of the element (INT, not a string — owner re-ruling 2026-12-02,
     *  #8098); the rendered wire id (renderCoreId) is what the cold-load
     *  refs map keys. Carried on the I op; U never changes a message's id. */
    partNum?: number;
    /** First-observed wall clock (epoch ms) — stamped by recordEgressTurn
     *  (#7577 D3); the I row is the message's birth, so this is its ts. */
    ts?: number;
    /** System row only: the CLIENT RAW system text (input form A) — the
     *  flow row's bytes are the assembled outbound (A + server blocks);
     *  A gains its home inside the egress tables here (retires the
     *  session_ext inc:system copy). */
    sysIn?: string;
    /** #8774: the row's source direction — decided at record time by the
     *  row's ORIGIN (client-sent = "req", server capture path = "res"),
     *  never inferred from a later diff. Absent = "req" (the writer
     *  defaults it); diffEgressView always stamps it from the view row. */
    direction?: EgressDirection;
}
export interface DeleteOp {
    type: "D";
    start: number;
    end: number;
}
export interface UpdateOp {
    type: "U";
    /** The target row's self-issued id (2026-11-27: the addressing key). */
    rid: number;
    /** #9013: a U carries NO msgid — the rid is the sole address. The msgid
     *  column lives on the row's I birth (client-facing metadata); the flow
     *  U row writes NULL there. */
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
            // #9013 (rid authority): rid 0 IS the system sentinel — every
            // other insert needs a real number (the birth msgid stays as the
            // system-row marker; it is never an address).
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
            const entry: EgressViewRow = { rid: op.rid, msgid: op.msgid, tokens: op.tokens, type: op.typeTag, bytes: op.bytes, direction: op.direction ?? "req" };
            if (op.role !== undefined) entry.role = op.role;
            if (op.ts !== undefined) entry.ts = op.ts;
            // #8098 (found via the part-structure regression test): the
            // part id must ride the replayed entry — without it the stamped
            // view loses a fresh part row's identity (the DB state table
            // keeps part_num via applyOpsToState, but every in-memory consumer
            // of egressAppendTurn's return value saw a part-less row).
            if (op.partNum !== undefined) entry.partNum = op.partNum;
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
            // #9013 (rid authority): the rid IS the address — the U applies to
            // the row it resolves to. The old msgid cross-check is retired (a
            // U carries no msgid; the column lives on the row's I birth).
            view[i] = { ...row, bytes: op.bytes, ...(op.role !== undefined ? { role: op.role } : {}) };
        }
    }
    return view;
}

/** Deterministic diff between two consecutive views (owner design, 4 upper
 * cases: tail append / nudge appear+vanish / fold replace / content edit).
 * The diff keys on RID identity (the server-issued row number) + bytes.
 * Ruling 2026-12-18 (egress rid-only): rid IS the row identity. A next row
 * whose tag declares a rid binds to the prev row carrying that rid. #9013
 * (2026-12-21): the binding no longer agrees on msgid — the old guard kept a
 * U's msgid column consistent with its rid (egressReplay used to cross-check
 * them); a U carries no msgid now, so there is nothing to contradict, and a
 * fork child's re-rendered rows (client ids differ, rid tags carry over) bind
 * instead of re-entering fresh. Bytes differ → U; otherwise the row is
 * unchanged. Rows that do not
 * bind enter fresh (I); their prev counterparts retire (D-runs). The system
 * row (rid 0) is position-matched and never retired.
 *
 * Consequence of dropping the structural-key / occurrence / monotonicity
 * spines: the binding pass follows rid VALUE, not position. A next view that
 * REORDERS existing rid-tagged rows therefore binds to a non-monotonic spine —
 * a pure reorder emits no ops and the ledger keeps its canonical (prev) order,
 * so egressReplay(prev, diff) reproduces the LEDGER order, not the client's
 * reordered view. Real conversations append (monotonic), so reorder is an
 * accepted edge case under rid-only, not silently repaired.
 */
// #9013 (2026-12-21): egressStructKeys — the msgid-keyed STRUCTURAL pairing
// identity — is RETIRED. The diff side pairs by rid alone (the rid IS the
// identity); the swap layer's biliStructKeys (src/server/egress-lane-io.ts)
// is the only structural pairing left, for serving fresh client bytes onto
// rebuilt ledger rows. Its #8351 guarantees (toolCallId family split,
// single-vs-split shape) live on there.

export function diffEgressView(prev: EgressViewRow[], next: EgressViewRow[], ridHighWater = 0, opts?: { reanchor?: boolean; matchCutoffRid?: number }): EgressOp[] {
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
    // RID-ONLY IDENTITY (ruling 2026-12-18): rid IS the row identity. A next
    // row whose text carries the server-issued rid in its own leading acp tag
    // (the tag stampEgressCitations mints from the row's rid) IS the live prev
    // row with that rid — a rid hit means "same row, compare the bytes", never
    // "retire + re-insert". The occurrence-aware structural spine
    // (#7851/#8098/#8351), the bytes-equal pin and positional fallback (PASS
    // 1/2), the occurrence-rank guard, and the composite monotonicity repair
    // are all REMOVED: they were fallbacks that let a row bind WITHOUT a
    // declared rid and masked a missing identity. A row binds only by the rid
    // its tag declares (the binding pass below); a row that declares no rid
    // does not bind — it enters fresh (I) and its prev counterpart retires (D).
    // #9013: egressStructKeys is RETIRED — the diff side pairs by rid alone;
    // the swap layer's biliStructKeys (egress-lane-io.ts) is the only
    // structural pairing left, for serving fresh client bytes onto rebuilt
    // ledger rows.
    //
    // FORCE-RETIRE (create semantics, #8774 point 3): a create/reanchor turn
    // that declares NO row identities (no next row carries a rid tag) retires
    // every existing row — the create IS the new truth — and enters every
    // next row fresh (I). The system row is the carrier, never retired: it
    // still matches positionally (a changed system text emits its U, which
    // the armed gate allows for rid 0). A create WITH rid tags takes the
    // rid-first pass: tagged rows keep their identity ("create 有 rid→更新
    // rid"); old rows the create does not cite retire via the D-run.
    const forceRetire = opts?.reanchor === true
        && !next.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.declaredRid !== undefined);
    const spinePrev = new Map<number, number>();
    const consumed = new Set<number>();
    if (forceRetire) {
        for (let j = 0; j < next.length; j++) {
            if (next[j].msgid !== EGRESS_SYSTEM_MSGID) continue;
            for (let i = 0; i < prev.length; i++) {
                if (!consumed.has(i) && prev[i].msgid === EGRESS_SYSTEM_MSGID) {
                    spinePrev.set(j, i);
                    consumed.add(i);
                    break;
                }
            }
        }
    } else {
        const prevByRid = new Map<number, number>();
        for (let i = 0; i < prev.length; i++) {
            const r = prev[i];
            if (typeof r.rid === "number" && r.rid >= 1 && !prevByRid.has(r.rid)) prevByRid.set(r.rid, i);
        }
        // [rid-only ruling 2026-12-18] occurrence-rank maps removed with the
        // structural spine — rid is the identity, there is no rank to check.
        // RID-ONLY binding (ruling 2026-12-18): a declared rid binds the prev
        // row with that rid — rid IS the identity. The structural-key spine,
        // occurrence-rank guard and monotonicity repair are REMOVED: those were
        // fallbacks that let a row bind WITHOUT a declared rid and masked a
        // missing identity. A consumed row never binds twice (bijection).
        // Untagged rows (declaredRid undefined) do not bind here — they enter
        // fresh (I) below and their prev counterpart retires (D). The #8841
        // direction and fork-cutoff guards are KEPT: they prevent a WRONG bind
        // (cross-direction / post-fork-point), they are not identity fallbacks.
        // They narrow WHERE a declared rid may bind; they never create a bind.
        // #9014: the fork cutoff and its view position are loop-invariant —
        // hoist the lookup out of the per-candidate loop (mirrors upsertEgressRows).
        const cut = opts?.matchCutoffRid;
        const cutPos = cut !== undefined && cut > 0 ? prevByRid.get(cut) : undefined;
        for (let j = 0; j < next.length; j++) {
            const r = next[j];
            if (r.msgid === EGRESS_SYSTEM_MSGID) continue;
            const bindRid = r.declaredRid ?? r.rid;
            if (bindRid === undefined) continue;
            const i = prevByRid.get(bindRid);
            if (i === undefined || consumed.has(i)) continue;
            // #9013 (rid authority): the rid IS the identity — a tag whose rid
            // hits a live row binds it, full stop. The retired msgid-agreement
            // guard existed to keep a U's msgid column consistent with its rid
            // (egressReplay used to cross-check them and rejected the mismatch,
            // wedging the ledger); a U carries no msgid now, so there is
            // nothing to contradict.
            // #8841: never bind to an occurrence from a different direction.
            const pd = prev[i].direction;
            if (pd !== undefined && r.direction !== undefined && pd !== r.direction) continue;
            // #8841: a fork child never binds a fresh row onto a post-fork-point
            // occurrence (the parent's tail is not the child's lineage).
            // #9014: evaluated BY VIEW POSITION, not by numeric rid —
            // egress_base_rid (the tail) deliberately skips higher-numbered
            // mid-view rows (fold carriers, re-inserted rows) that sit EARLIER in
            // the view, so a numeric `prev[i].rid > cut` rejects them and
            // re-mints them every turn. cutPos = the cutoff row's view position;
            // a row at or before it binds. When the cutoff row is not in prev
            // (retired), the numeric compare is the fallback. Mirrors
            // upsertEgressRows' guard exactly.
            if (cut !== undefined && cut > 0 && typeof prev[i].rid === "number") {
                if (cutPos !== undefined ? i > cutPos : prev[i].rid! > cut) continue;
            }
            spinePrev.set(j, i);
            consumed.add(i);
        }
        // System row (rid 0): positional carrier match — it is never retired and
        // declares no rid, so the rid pass above skips it.
        for (let j = 0; j < next.length; j++) {
            const r = next[j];
            if (r.msgid !== EGRESS_SYSTEM_MSGID || spinePrev.has(j)) continue;
            for (let i = 0; i < prev.length; i++) {
                if (!consumed.has(i) && prev[i].msgid === EGRESS_SYSTEM_MSGID) {
                    spinePrev.set(j, i);
                    consumed.add(i);
                    break;
                }
            }
        }
        // [rid-only ruling 2026-12-18] TWO-PASS spine matching (bytes-equal pin +
        // positional fallback) REMOVED — a row binds only by its declared rid now.
        // [rid-only ruling 2026-12-18] composite-spine monotonicity repair REMOVED.
        // Binding follows rid VALUE, not position, so a reordered next view binds to
        // a non-monotonic spine and the ledger keeps its canonical order — reorder
        // is an accepted edge case under rid-only, not repaired (see module doc).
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
                const u: UpdateOp = { type: "U", rid: old.rid!, bytes: r.bytes };
                if (r.role !== undefined) u.role = r.role;
                ops.push(u);
            }
        }
    }
    let last: number | null = null;
    // Rows that came from `prev` must not be renumbered by the stamp below —
    // callers are allowed to pass the SAME row objects in both arrays (the
    // diff tests do: `next = [prev[1], prev[0]]`), and a move's I-copy would
    // otherwise clobber the prev row's rid (the D op then references a number
    // the state never issued). Production callers never alias: `prev` comes
    // from the DB view, `next` from buildEgressViewRows.
    const prevRows = new Set<EgressViewRow>(prev);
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
            // Stamp the fresh row itself: the match loop above promises callers
            // (the live stamp) can read EVERY row's number straight off the
            // diffed array — "new rows get theirs in the I loop below". Without
            // this the fresh rows come back unnumbered, stampEgressRids never
            // sets their ledgerSeq, and they record without citation refs.
            if (!prevRows.has(r)) r.rid = insRid;
            const ins: InsertOp = { type: "I", rid: insRid, msgid: r.msgid, after: last, tokens: r.tokens, typeTag: r.type, direction: r.direction ?? "req", bytes: r.bytes };
            if (r.role !== undefined) ins.role = r.role;
            if (r.partNum !== undefined) ins.partNum = r.partNum;
            ops.push(ins);
            last = insRid;
        }
    }
    return ops;
}

/** #8908: the record path's per-row upsert — REPLACES diffEgressView's full
 *  structural diff on the persistence leg. Each next row binds to its prev
 *  counterpart BY RID ALONE (the leading acp tag's declared rid first, else the
 *  server-issued r<rid> the ingress leg stamped onto the row): a bound row whose
 *  bytes changed emits U, an unbound row enters fresh (I) above the frontier.
 *
 *  NO D is ever emitted here. Retirement (D) is produced ONLY by the compress
 *  fold (#8896 — D-run + summary I in the same txn as the eg block ledger); a
 *  row the client trimmed simply leaves the next view and is never traversed,
 *  so the D-gate's "the client deleted history it was told to keep" fault
 *  (#8098) is retired with it (issue #8908 point 5). The old state is NOT
 *  scanned for vanished rows — only the new conversation's rows are processed.
 *
 *  Per-row upsert SEMANTICS, batched execution: the caller appends the whole
 *  op list in ONE transaction (egressAppendTurn / egressAppendFold), never one
 *  DB round-trip per row. The rid allocation + the two binding guards (#8841
 *  direction, #8841 fork cutoff) mirror diffEgressView exactly so the two
 *  paths can never diverge on WHICH row a rid binds. #9013 retired the third
 *  (msgid agreement) — the rid is the sole identity on both paths. */
export function upsertEgressRows(
    prev: EgressViewRow[],
    next: EgressViewRow[],
    ridHighWater = 0,
    opts?: { matchCutoffRid?: number },
): EgressOp[] {
    // Rid allocation over prev (identical frontier walk to diffEgressView):
    // prev rows keep their rids; the counter ends above every number ever
    // issued, so a fresh I never reuses a spent rid. System row = sentinel 0.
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
    // The ingress leg already stamped fresh request-row rids onto `next` (their
    // ledgerSeq / r<rid> id). Those numbers are above the store frontier but
    // not yet in the DB, so the reply-row allocation below must start above
    // them too — otherwise a reply I would reuse a request row's number.
    for (const r of next) {
        if (r.msgid !== EGRESS_SYSTEM_MSGID && typeof r.rid === "number" && r.rid > rid) rid = r.rid;
    }
    let prevSystem: EgressViewRow | undefined;
    const prevByRid = new Map<number, EgressViewRow>();
    // #9014: view position of each addressable prev row. The fork cutoff is
    // evaluated BY POSITION, not by numeric rid: egress_base_rid (the tail)
    // deliberately skips higher-numbered mid-view rows — fold carriers,
    // re-inserted rows — that sit EARLIER in the view, so a numeric
    // `existing.rid <= cut` rejects them and re-mints them every turn.
    const prevPosByRid = new Map<number, number>();
    for (const [pi, r] of prev.entries()) {
        if (r.msgid === EGRESS_SYSTEM_MSGID) {
            if (prevSystem === undefined) prevSystem = r;
        } else if (typeof r.rid === "number" && r.rid >= 1 && !prevByRid.has(r.rid)) {
            prevByRid.set(r.rid, r);
            prevPosByRid.set(r.rid, pi);
        }
    }
    const consumed = new Set<number>();
    const ops: EgressOp[] = [];
    let last: number | null = null;
    // #9014: the #8841 fork cutoff row's view position (undefined when the
    // cutoff row is not in prev — retired — and the numeric compare is the
    // fallback inside the bind guard).
    const cut = opts?.matchCutoffRid;
    const cutPos = cut !== undefined && cut >= 1 ? prevPosByRid.get(cut) : undefined;
    for (const r of next) {
        if (r.msgid === EGRESS_SYSTEM_MSGID) {
            // System row (rid 0): the positional carrier, never retired. A
            // changed system text emits its U — the armed gate's only allowed U.
            r.rid = 0;
            if (prevSystem !== undefined) {
                if (prevSystem.bytes !== r.bytes) {
                    const u: UpdateOp = { type: "U", rid: 0, bytes: r.bytes };
                    if (r.role !== undefined) u.role = r.role;
                    ops.push(u);
                }
            } else {
                const ins: InsertOp = { type: "I", rid: 0, msgid: r.msgid, after: last, tokens: r.tokens, typeTag: r.type, direction: r.direction ?? "req", bytes: r.bytes };
                if (r.role !== undefined) ins.role = r.role;
                ops.push(ins);
            }
            last = 0;
            continue;
        }
        // #9004: a rendered summary CARRIER (type "acp_summary") carries its own
        // rid now. The kernel stamps block.carrierRid onto the carrier as
        // ledgerSeq (prune renderSummary), and buildEgressViewRows turns that into
        // r.rid, so the carrier binds BY RID below like any other message — the
        // msgid-keyed lookup #9016 left for carriers is gone, and the carrier is a
        // first-class flow row visible to every rid-addressing path (citation,
        // replay, block-coordinate resolution). The `after` chain runs through the
        // carrier's rid (the bind below sets `last`). A carrier with NO rid — a
        // block booked before this change, or one the kernel has not stamped yet —
        // has no bind target and falls through to the fresh-I path: it mints one
        // number that the fold/record sync writes back to block.carrierRid, so the
        // NEXT turn carries it and binds. That is a one-time jitter on a legacy
        // carrier (it sits beside the old booked row until the next fold retires
        // that row), never an accumulation — the #9003 loop needs a re-MINT every
        // turn, and the sync backfill ends that after one turn.
        // Bind by rid: the SERVER-ISSUED r<rid> first (the rid IS the sole
        // numbering authority — #9030), the declared acp tag only as fallback
        // for id-less rows. Binding by the tag first lets a re-minted/divergent
        // tag (id r2 tagged m00003) bind the WRONG ledger row (#9021); the
        // server-stamped id is the row's real address.
        const bindRid = r.rid ?? r.declaredRid;
        const existing = bindRid !== undefined && bindRid >= 1 ? prevByRid.get(bindRid) : undefined;
        let bound = false;
        if (existing !== undefined && !consumed.has(existing.rid!)) {
            // #9013 (rid authority): the rid IS the identity — the retired
            // msgid-agreement wrapper existed to keep a U's msgid column
            // consistent with its rid; a U carries no msgid now. The #8841
            // guards below narrow WHERE a rid may bind — they never create
            // a bind.
            // #8841: never bind across directions; never bind a fresh row
            // onto a post-fork-point occurrence (the parent's tail is not
            // the child's lineage).
            const pd = existing.direction;
            const dirOk = pd === undefined || r.direction === undefined || pd === r.direction;
            // #9014: the #8841 fork cutoff is evaluated BY VIEW POSITION, not by
            // numeric rid. egress_base_rid (the tail) deliberately skips
            // higher-numbered mid-view rows — fold carriers, re-inserted rows —
            // that sit EARLIER in the view, so a numeric `existing.rid <= cut`
            // rejects them and re-mints them every turn. cutPos = the cutoff
            // row's view position; a row at or before it binds. When the cutoff
            // row is not in prev (retired), the numeric compare is the fallback.
            const existingPos = prevPosByRid.get(existing.rid!);
            const cutOk = cut === undefined || cut <= 0 || typeof existing.rid !== "number"
                || (cutPos !== undefined ? existingPos !== undefined && existingPos <= cutPos : existing.rid <= cut);
            if (dirOk && cutOk) {
                const boundRid = existing.rid!;
                r.rid = boundRid;
                consumed.add(boundRid);
                last = boundRid;
                if (existing.bytes !== r.bytes) {
                    const u: UpdateOp = { type: "U", rid: boundRid, bytes: r.bytes };
                    if (r.role !== undefined) u.role = r.role;
                    ops.push(u);
                }
                bound = true;
            }
        }
        if (bound) continue;
        // #9004: a carrier whose bind a guard REJECTED must NOT re-mint. The
        // reachable fault window: egress_base_rid (the cutoff) points at a row
        // that is no longer in the live view (retired — e.g. a fold retired the
        // acked tail and the reply failed before the next ack landed, or a
        // reanchor / fork-child window), so cutPos is undefined and the numeric
        // fallback rejects the carrier whose booked rid sits above that stale
        // base. Re-minting would re-open #9003's accumulation loop: the upsert
        // emits no D, so the old booked row stays in the ledger, the carrier's
        // ledgerSeq still points at it, the bind is rejected again, and the
        // carrier count grows by one every turn (the 266-carrier/0-D ledger →
        // prompt-cache death #9003 fixed). Fall back to #9003's skip semantics: the
        // carrier is already ledgered at its booked rid, and every rid-
        // addressing path (citation, replay, block-coordinate resolution)
        // reads the LEDGER, so #9004's goal — the carrier visible to rid
        // logic — holds. An UNBOOKED carrier (existing === undefined) is
        // untouched and mints fresh below (#9010: book once, never vanish).
        if (existing !== undefined && r.type === "acp_summary") {
            consumed.add(existing.rid!);
            last = existing.rid!;
            continue;
        }
        // Fresh row (unbound, or a bind a guard rejected): I above the frontier.
        // The prev counterpart is NOT retired — the upsert emits no D (#8908:
        // D comes only from the compress fold).
        //
        // If the ingress leg already stamped a rid onto this row AND no prev row
        // carries that number, the stamped number STANDS (ingress allocated it
        // from the store frontier, dense/monotonic/never-reused). A row whose
        // bind was attempted and rejected by a guard reallocates instead — its
        // stamped number would collide with the existing prev row it failed to
        // bind. A row with no rid at all (kernel output) allocates above the
        // frontier.
        let insRid: number;
        // #9021: the stamped rid STANDS only if NO live prev row and NO row already
        // bound this pass carries that number. The old check keyed on
        // `existing === undefined` where `existing` was looked up by bindRid
        // (the declared tag), so a row whose stamped rid collided with a DIFFERENT
        // live row stood the colliding number → egressReplay "duplicate row id" →
        // the whole req batch was soft-dropped (silent history loss). Reallocate
        // above the frontier instead.
        if (existing === undefined && typeof r.rid === "number" && r.rid >= 1
                && !prevByRid.has(r.rid) && !consumed.has(r.rid)) {
            insRid = r.rid;
            if (insRid > rid) rid = insRid;
        } else {
            insRid = ++rid;
        }
        r.rid = insRid;
        // #9021 (NIT-1): claim the number so a SECOND row stamped with the same
        // rid this pass cannot fresh-I it too (egressReplay would see a duplicate).
        consumed.add(insRid);
        const ins: InsertOp = { type: "I", rid: insRid, msgid: r.msgid, after: last, tokens: r.tokens, typeTag: r.type, direction: r.direction ?? "req", bytes: r.bytes };
        if (r.role !== undefined) ins.role = r.role;
        if (r.partNum !== undefined) ins.partNum = r.partNum;
        ops.push(ins);
        last = insRid;
    }
    return ops;
}

/** Write one FLOW row (the record). The state table is applied separately
 * (materialized, 7773) — there is no twin-pair copy anymore. */
function storedFlowType(db: SqliteDatabase, sessionId: string, rid: number | undefined): string | null {
    if (typeof rid !== "number") return null;
    const row = db.prepare("SELECT type FROM egress_state WHERE session_id = ? AND rid = ? LIMIT 1")
        .get(sessionId, rid) as { type?: unknown } | undefined;
    return typeof row?.type === "string" && row.type.length > 0 ? row.type : null;
}

function deletedFlowType(db: SqliteDatabase, sessionId: string, start: number, end: number): string | null {
    const rows = db.prepare(`SELECT DISTINCT type FROM egress_state
        WHERE session_id = ? AND rid >= ? AND rid <= ? LIMIT 2`)
        .all(sessionId, start, end) as Array<{ type?: unknown }>;
    return rows.length === 1 && typeof rows[0]?.type === "string" && rows[0].type.length > 0
        ? rows[0].type
        : null;
}

/** #8774: the direction of the live row with this rid ('req'/'res'), read
 *  from the materialized state (the I twin's birth direction — a U never
 *  changes it). */
function storedFlowDirection(db: SqliteDatabase, sessionId: string, rid: number | undefined): string | null {
    if (typeof rid !== "number") return null;
    const row = db.prepare("SELECT direction FROM egress_state WHERE session_id = ? AND rid = ? LIMIT 1")
        .get(sessionId, rid) as { direction?: unknown } | undefined;
    return typeof row?.direction === "string" && row.direction.length > 0 ? row.direction : null;
}

/** #8351: the egress_flow.type value for an op. Inserts carry their birth
 *  type; updates and deletes read the type from the pre-delete materialized
 *  state (a delete range may legitimately mix types, in which case it stays
 *  NULL rather than guessing one). Fresh in-memory ops without a state row
 *  retain the byte/role derivation as a narrow fallback. */
function flowTypeOf(op: EgressOp, db: SqliteDatabase, sessionId: string): string | null {
    if (op.type === "I") return op.typeTag || null;
    if (op.type === "U") {
        const stored = storedFlowType(db, sessionId, op.rid);
        if (stored !== null) return stored;
        try {
            const o: unknown = JSON.parse(op.bytes);
            if (o && typeof o === "object" && !Array.isArray(o)) {
                const rec = o as Record<string, unknown>;
                const id = typeof rec.id === "string" ? rec.id : "";
                const role = typeof rec.role === "string" ? rec.role : "";
                if (id.startsWith("acp_summary")) return "acp_summary";
                if (role === "tool") return "tool";
                return "text";
            }
        } catch {
            /* Unparseable payload has no reliable type. */
        }
        return null;
    }
    if (op.type === "D") return deletedFlowType(db, sessionId, op.start, op.end);
    return null;
}

function writeFlowRow(db: SqliteDatabase, sessionId: string, opSeq: number, rowType: EgressOpType, rid: number | null, msgid: string | null, partNum: number | null, type: string | null, direction: string | null, payload: string, bytes: string | null, nowMs: number): void {
    db.prepare(INSERT_FLOW).run(sessionId, opSeq, rowType, rid, msgid, partNum, type, direction, payload, bytes, nowMs);
}

/** #8949: the BIRTH (I) op's payload — the verbatim op metadata that BOTH
 *  the flow row and the state row's `payload` column carry. Shared so the
 *  two are byte-identical: the state snapshot copies the flow's op metadata
 *  unfiltered (it drops nothing — notably the `after` anchor). */
function insertOpPayload(op: Extract<EgressOp, { type: "I" }>): string {
    const payload: Record<string, unknown> = { after: op.after, tokens: op.tokens, type: op.typeTag, role: op.role, ts: op.ts };
    if (op.sysIn !== undefined) payload["sysIn"] = op.sysIn;
    return JSON.stringify(payload);
}

/** Write a batch of ops to the FLOW. Every op gets the next op_seq (the
 * flow's page number — operation order + the concurrent-write CAS;
 * messages are never numbered here any more, 2026-11-28). The caller has
 * already validated the batch against the log as it is. */
function writeFlowOps(db: SqliteDatabase, sessionId: string, ops: EgressOp[], firstOpSeq: number, nowMs: number): void {
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        // 2026-12-09 owner ruling + 2026-12-10 amendment (server-issued
        // identity): the egress_flow table records HOST/client ids or the
        // server-issued "" (no client identity — the rid IS the identity;
        // buildEgressViewRows maps kernel content-hash ids to ""). A
        // self-generated content-hash id (kernel deriveMessageId mint, "h_" +
        // 16 hex) reaching THIS write means an op was built around a
        // fingerprint instead of an identity — fail the WHOLE request here,
        // before anything is written. This is now the DEFENSE layer: the
        // record path (buildEgressViewRows + the recordEgressTurn pre-check)
        // maps or rejects h_ before ops exist, so a firing gate means a
        // future writer regressed. The lane catches map EgressIdentityFaultError
        // to a hard 400 + x-bili-env-fault (nothing is recorded; the client
        // reanchors next turn).
        // #9013: only I rows carry a msgid at all (a U structurally cannot —
        // the field is gone), so the identity defense checks I alone.
        if (op.type === "I" && EGRESS_H_ROOT_RE.test(op.msgid)) {
            throw new EgressIdentityFaultError(
                `self-generated content-hash id ${op.msgid} reached the egress_flow write (I op, session=${sessionId}) — a content-hash id is a fingerprint, not an identity; the request failed, nothing was recorded`,
            );
        }
        // #8781 (owner task — server-issued row identity): the server-issued
        // r<rid> namespace is the SAME defense from the other side. buildEgress-
        // ViewRows demotes an r<rid> element to the "" msgid sentinel (it is a
        // server identity, never a client one), so an r<rid> reaching the msgid
        // COLUMN means that demotion was skipped — a regression, not a legal
        // write. Fail the whole request here, before anything is written.
        if (op.type === "I" && EGRESS_R_ROOT_RE.test(op.msgid)) {
            throw new EgressIdentityFaultError(
                `server-issued row id ${op.msgid} reached the egress_flow msgid column (I op, session=${sessionId}) — an r<rid> is a server identity and must demote to the "" sentinel, never ride the msgid column; the request failed, nothing was recorded`,
            );
        }
        const opSeq = firstOpSeq + i;
        if (op.type === "I") {
            writeFlowRow(db, sessionId, opSeq, "I", op.rid, op.msgid, op.partNum ?? null, flowTypeOf(op, db, sessionId), op.direction ?? "req", insertOpPayload(op), op.bytes, nowMs);
        } else if (op.type === "D") {
            // 2026-11-27: the range endpoints are RIDS (self-issued, never
            // re-issued) — the msgid never indexes the log again.
            // #8774: a D range may mix directions, so the delete op itself
            // carries NULL — the direction history lives on the I rows.
            writeFlowRow(db, sessionId, opSeq, "D", null, null, null, flowTypeOf(op, db, sessionId), null, JSON.stringify({ start: op.start, end: op.end }), null, nowMs);
        } else {
            const payload: Record<string, unknown> = { role: op.role };
            if (op.sysIn !== undefined) payload["sysIn"] = op.sysIn;
            // U never changes a message's id and carries NO msgid (#9013 —
            // the rid is the sole address), so the msgid and part_num columns
            // are written only on I rows. #8774: a U also never changes a
            // row's direction — the flow U row records the live row's
            // direction so the flow stays self-describing.
            writeFlowRow(db, sessionId, opSeq, "U", op.rid, null, null, flowTypeOf(op, db, sessionId), storedFlowDirection(db, sessionId, op.rid), JSON.stringify(payload), op.bytes, nowMs);
        }
    }
}

/** Replace the session's materialized state with the given view: DELETE
 * every row, INSERT the view at pos 0..n-1. A view row with no I row in
 * the flow is a stray (the same condition the serving read's twin check
 * rejects) and throws. Runs inside the caller's transaction. Returns the
 * number of rows removed.
 *
 * 2026-12-23 owner ruling (#9130 — forcing function): ALWAYS throws
 * EgressFullTableLoadError until the streaming rewrite lands — the two
 * full egress_flow scans are forbidden. Original implementation preserved
 * below as egressMaterializeStateLegacy (unused). */
export function egressMaterializeState(db: SqliteDatabase, sessionId: string, view: EgressViewRow[], nowMs: number): number {
    // 2026-12-23 owner ruling (#9130 — forcing function): this materialization
    // needs TWO full scans of egress_flow (the I/U op_seq pass and the
    // I-payload pass — payload is the heavy column), loading the session's
    // whole flow into memory. Forbidden until the incremental/streaming
    // materialization rewrite lands — stream or page instead. The original
    // implementation is preserved below (unused) per #9127's "the old machinery
    // stays until it is replaced or deleted then". Do not "fix" the red by
    // reverting; the fix is the streaming rewrite.
    throw new EgressFullTableLoadError(sessionId, "egressMaterializeState (full egress_flow scan: I/U op_seq pass + I payload pass)");
}

/** Original implementation — unused pending the streaming rewrite (#9130).
 *  Never call this from the egress-on path; the public entry above is the
 *  only sanctioned one and it hard-fails. */
function egressMaterializeStateLegacy(db: SqliteDatabase, sessionId: string, view: EgressViewRow[], nowMs: number): number {
    const iRids = new Set<number>();
    // #8949: the BIRTH (I) payload per rid — the state snapshot copies it
    // verbatim into egress_state.payload (the flow's op metadata, unfiltered).
    const iPayloads = new Map<number, string>();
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
        .prepare("SELECT rid, payload FROM egress_flow WHERE session_id = ? AND row_type = 'I' ORDER BY op_seq ASC")
        .all(sessionId) as { rid: number | null; payload: string }[]) {
        if (typeof r.rid !== "number") throw new EgressStateCorruptError(sessionId, `I row has no rid`);
        if (iRids.has(r.rid)) throw new EgressStateCorruptError(sessionId, `duplicate I row for rid ${r.rid}`);
        iRids.add(r.rid);
        iPayloads.set(r.rid, r.payload);
    }
    const removed = db
        .prepare("DELETE FROM egress_state WHERE session_id = ?")
        .run(sessionId) as { changes: number };
    for (let i = 0; i < view.length; i++) {
        const r = view[i];
        // #9013 (rid authority): rid 0 IS the system sentinel — every row
        // needs a non-negative integer rid (rid 0 is the system row's sentinel;
        // a non-system entry must carry a real number).
        if (typeof r.rid !== "number" || !Number.isInteger(r.rid) || r.rid < 0 || (r.msgid !== EGRESS_SYSTEM_MSGID && r.rid < 1)) {
            throw new EgressStateCorruptError(sessionId, `materialized entry ${r.msgid} has no row id`);
        }
        if (!iRids.has(r.rid)) {
            throw new EgressStateCorruptError(sessionId, `materialized entry ${r.msgid} has no I twin in the flow (rid ${r.rid})`);
        }
        // #8949: the birth payload is guaranteed present (the I-twin check
        // above just passed, and the flow's payload column is NOT NULL).
        const birthPayload = iPayloads.get(r.rid);
        if (birthPayload === undefined) {
            throw new EgressStateCorruptError(sessionId, `state row rid ${r.rid} has no I payload in the flow`);
        }
        db.prepare(INSERT_STATE_ROW).run(
            sessionId, r.rid, r.msgid, r.partNum ?? null, i, lastOpSeqByRid.get(r.rid) ?? 0, r.tokens, r.type,
            r.direction === "res" ? "res" : "req",
            r.role ?? null, r.ts ?? null, null, birthPayload, r.bytes, nowMs,
        );
    }
    return Number(removed.changes);
}

/** #9127 (streaming rewrite): the bounded replacement for
 * egressMaterializeState — NO full egress_flow scan. For each LIVE view row
 * the two facts the materialization needs are POINT queries on the (session_id,
 * rid) index of the flow: the BIRTH (I) row payload and the latest I/U op_seq
 * of the rid. The heavy payload column is read one live row at a time and
 * only the payloads of live rows are ever held. Validation is per live row
 * with the same errors as the old materialization for every live rid (the
 * twin check only ever inspected live rows too). The old global I-scan also
 * flagged a duplicate I row on a DEAD rid; a bounded per-row check cannot see
 * those, but they are corrupt-data-only (rids are one-shot) and never reach
 * the materialized view. */
export function egressMaterializeStatePaged(db: SqliteDatabase, sessionId: string, view: EgressViewRow[], nowMs: number): number {
    const selBirth = db.prepare("SELECT rid, payload FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I'");
    const selLastOp = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS o FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type IN ('I', 'U')");
    const removed = db
        .prepare("DELETE FROM egress_state WHERE session_id = ?")
        .run(sessionId) as { changes: number };
    for (let i = 0; i < view.length; i++) {
        const r = view[i];
        // #9013 (rid authority): rid 0 IS the system sentinel — every row
        // needs a non-negative integer rid (rid 0 is the system row sentinel;
        // a non-system entry must carry a real number).
        if (typeof r.rid !== "number" || !Number.isInteger(r.rid) || r.rid < 0 || (r.msgid !== EGRESS_SYSTEM_MSGID && r.rid < 1)) {
            throw new EgressStateCorruptError(sessionId, `materialized entry ${r.msgid} has no row id`);
        }
        const births = selBirth.all(sessionId, r.rid) as { rid: number; payload: string }[];
        if (births.length === 0) {
            throw new EgressStateCorruptError(sessionId, `materialized entry ${r.msgid} has no I twin in the flow (rid ${r.rid})`);
        }
        if (births.length > 1) {
            throw new EgressStateCorruptError(sessionId, `duplicate I row for rid ${r.rid}`);
        }
        // #8949: the birth payload is guaranteed present (the I-twin check
        // above just passed, and the payload column of the flow is NOT NULL).
        const birthPayload = births[0].payload;
        if (birthPayload === undefined || birthPayload === null) {
            throw new EgressStateCorruptError(sessionId, `state row rid ${r.rid} has no I payload in the flow`);
        }
        // 2026-11-29: the op_seq of the LAST op that produced the current
        // content of the row (its I, or the latest U applied to it).
        const last = selLastOp.get(sessionId, r.rid) as { o: number };
        db.prepare(INSERT_STATE_ROW).run(
            sessionId, r.rid, r.msgid, r.partNum ?? null, i, Number(last?.o) || 0, r.tokens, r.type,
            r.direction === "res" ? "res" : "req",
            r.role ?? null, r.ts ?? null, null, birthPayload, r.bytes, nowMs,
        );
    }
    return Number(removed.changes);
}

/** The session's materialized state rows (the live view in pos order). */
function readStateRows(db: SqliteDatabase, sessionId: string): StateRow[] {
    // 2026-12-23 owner ruling (forcing function): the full egress_state scan is
    // forbidden — stream/paginate instead. (Original SELECT_STATE_ROWS query now
    // unused; preserved in git history for the streaming rewrite.)
    throw new EgressFullTableLoadError(sessionId, "readStateRows (full egress_state scan)");
}

/** The view projection of egress_state — the row shape of the paged
 * serving read (sys_in/payload excluded: the view mapping never reads
 * them, so a page never carries the heavy columns). */
interface StateViewCols {
    rid: number;
    msgid: string;
    part_num: number | null;
    pos: number;
    op_seq: number;
    tokens: number;
    type: string;
    direction: string;
    role: string | null;
    ts: number | null;
    bytes: string;
}

/** Direct read of the materialized live view (the serving fast path — no
 * replay). Throws EgressStateCorruptError on shape violations (a gap or
 * negative in the pos sequence).
 *
 * #9127 (streaming rewrite): keyset-paged in pos order (idx_egress_state_pos)
 * — the working set is walked a page at a time instead of one full-table
 * SELECT; the projection carries the view columns only. The density check is
 * unchanged: pos must be dense from 0. */
export function egressStateView(db: SqliteDatabase, sessionId: string): EgressViewRow[] {
    const view: EgressViewRow[] = [];
    let cursor = -1;
    for (;;) {
        const rows = db
            .prepare(
                `SELECT rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, bytes
                   FROM egress_state
                  WHERE session_id = ? AND pos > ?
                  ORDER BY pos ASC
                  LIMIT ?`,
            )
            .all(sessionId, cursor, EGRESS_STATE_PAGE) as unknown as StateViewCols[];
        if (rows.length === 0) break;
        for (const r of rows) {
            if (r.pos !== view.length) {
                throw new EgressStateCorruptError(sessionId, `state pos jumps from ${view.length} to ${r.pos} (msgid ${r.msgid})`);
            }
            const row: EgressViewRow = { rid: r.rid, msgid: r.msgid, tokens: r.tokens, type: r.type, bytes: r.bytes, direction: r.direction === "res" ? "res" : "req", opSeq: r.op_seq };
            if (r.part_num !== null) row.partNum = r.part_num;
            if (r.role !== null) row.role = r.role;
            if (r.ts !== null) row.ts = r.ts;
            view.push(row);
        }
        cursor = rows[rows.length - 1].pos;
        if (rows.length < EGRESS_STATE_PAGE) break;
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
        // #9127 (streaming rewrite): the paged replay + the per-live-row
        // point-query materialization — no full egress_flow scan anywhere.
        const view = egressStateAtPaged(db, sessionId, Number.MAX_SAFE_INTEGER);
        egressMaterializeStatePaged(db, sessionId, view, Date.now());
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


/** Apply a VALIDATED op batch to the materialized state (7773: the state
 * takes the same ops the flow just took, in place — I inserts at the
 * anchor's pos with a suffix shift, U edits the row in place, D physically
 * deletes the range with a suffix shift — "D 时后续行 shift，fold O(尾长)").
 * The batch has already replayed cleanly against egressStateView of exactly
 * these rows (same transaction, same snapshot), so every anchor/target
 * resolves; a failure here is a programming error and throws. Runs inside
 * the caller's write transaction. */
function applyOpsToState(db: SqliteDatabase, sessionId: string, ops: EgressOp[], stamped: EgressViewRow[], firstOpSeq: number, nowMs: number): void {
    // #9127 (streaming rewrite): rid → pos by PK point lookup, fetched lazily
    // per op — NO full egress_state scan to build the batch index (the old
    // posIndex(readStateRows(...)) loaded the whole live view per append).
    // The map caches only the rows this batch touches; every shift loop below
    // keeps it consistent after each op (a row first fetched AFTER a shift
    // reads its post-shift pos straight from the table).
    const posOf = new Map<number, number>();
    const posOfRid = (rid: number): number | undefined => {
        if (!posOf.has(rid)) {
            const row = db
                .prepare("SELECT pos FROM egress_state WHERE session_id = ? AND rid = ?")
                .get(sessionId, rid) as { pos: number } | undefined;
            if (row !== undefined) posOf.set(rid, Number(row.pos));
        }
        return posOf.get(rid);
    };
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        // 2026-11-29: state rows carry the op_seq that produced their
        // current content — the ops of this batch are written starting at
        // firstOpSeq, dense.
        const opSeq = firstOpSeq + i;
        if (op.type === "I") {
            if (posOfRid(op.rid) !== undefined) throw new EgressStateCorruptError(sessionId, `state apply: insert rid ${op.rid} already present`);
            const at = op.after === null ? -1 : posOfRid(op.after);
            if (at === undefined && op.after !== null) throw new EgressStateCorruptError(sessionId, `state apply: insert anchor rid ${op.after} missing`);
            const pos = (at ?? -1) + 1;
            db.prepare("UPDATE egress_state SET pos = pos + 1 WHERE session_id = ? AND pos >= ?").run(sessionId, pos);
            db.prepare(INSERT_STATE_ROW).run(
                sessionId, op.rid, op.msgid, op.partNum ?? null, pos, opSeq, op.tokens, op.typeTag,
                op.direction ?? "req",
                op.role ?? null, op.ts ?? null, op.sysIn ?? null, insertOpPayload(op), op.bytes, nowMs,
            );
            for (const [k, p] of posOf) if (p >= pos) posOf.set(k, p + 1);
            posOf.set(op.rid, pos);
        } else if (op.type === "D") {
            const s = posOfRid(op.start);
            const e = posOfRid(op.end);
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
            const pos = posOfRid(op.rid);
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
    return db.transaction(() => egressAppendTurnBody(db, sessionId, ops, nowMs, guard));
}

/** The message-plane half of egressAppendTurn WITHOUT its own transaction —
 *  for the fold write (egressAppendFoldTurn, discussions/8312) which needs
 *  the message-plane batch and the block-plane batch in ONE transaction.
 *  Callers hold the transaction. Unlike egressAppendTurn, `ops` may be empty
 *  here (a block-only fold turn): the call then only runs the moved-log guard
 *  and returns the live view. */
export function egressAppendTurnBody(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressOp[],
    nowMs: number,
    guard: { baseSeq: number },
): EgressViewRow[] {
    const seqs = nextSeqs(db, sessionId);
    if (seqs.opSeq - 1 !== guard.baseSeq) {
        throw new EgressConcurrentWriteError(sessionId, guard.baseSeq, seqs.opSeq - 1);
    }
    const frontier = egressRowHighWater(db, sessionId);
    for (const op of ops) {
        if (op.type === "I" && op.rid !== 0 && op.rid <= frontier) {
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
}

/** Replay the FLOW table up to (and including) op_seq x — the rollback /
 * reconstruction point read (7773: any flow prefix, full history from 0 —
 * there is no base row to start from).
 *
 * 2026-12-23 owner ruling (forcing function): the full egress_flow replay is
 * forbidden — stream/paginate instead. Original implementation removed (git
 * history); applyOps below is now unused pending the streaming rewrite. */
export function egressStateAt(db: SqliteDatabase, sessionId: string, x: number): EgressViewRow[] {
    throw new EgressFullTableLoadError(sessionId, `egressStateAt (full egress_flow replay up to op_seq ${x})`);
}

/** #9127 (streaming rewrite): the paged replacement for egressStateAt —
 * the flow is walked with an op_seq keyset cursor (the PK) a page at a time,
 * through the SAME applyRow the bulk replay used, with the SAME density
 * invariant (#7574: op_seq dense from 1 — a jump throws). Memory is the
 * replayed VIEW (the working set), not the table. Returns the view at op_seq
 * x (x = MAX_SAFE_INTEGER: the whole flow). Throws EgressStateCorruptError
 * exactly like the old replay. */
export function egressStateAtPaged(db: SqliteDatabase, sessionId: string, x: number): EgressViewRow[] {
    let view: EgressViewRow[] = [];
    let prevSeq: number | null = null;
    let cursor = 0;
    for (;;) {
        const rows = db
            .prepare(
                "SELECT op_seq, row_type, rid, msgid, part_num, payload, bytes, direction FROM egress_flow WHERE session_id = ? AND op_seq > ? AND op_seq <= ? ORDER BY op_seq ASC LIMIT ?",
            )
            .all(sessionId, cursor, x, EGRESS_FLOW_PAGE) as unknown as FlowRow[];
        if (rows.length === 0) break;
        for (const row of rows) {
            if (typeof row.op_seq !== "number" || (prevSeq !== null && row.op_seq !== prevSeq + 1)) {
                throw new EgressStateCorruptError(sessionId, `op_seq jumps from ${String(prevSeq)} to ${String(row.op_seq)}`);
            }
            prevSeq = row.op_seq;
            view = applyRow(sessionId, view, row);
        }
        cursor = rows[rows.length - 1].op_seq;
        if (rows.length < EGRESS_FLOW_PAGE) break;
    }
    return view;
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
            `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at)
             SELECT ?, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at FROM egress_flow WHERE session_id = ?`,
        ).run(toSessionId, fromSessionId);
        db.prepare(
            `INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at)
             SELECT ?, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at FROM egress_state WHERE session_id = ?`,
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
        // #9013 (rid authority): rid 0 IS the system sentinel; a non-system
        // insert needs a real number (the birth msgid is the system marker).
        if (typeof row.rid !== "number" || !Number.isInteger(row.rid) || row.rid < 0 || (row.msgid !== EGRESS_SYSTEM_MSGID && row.rid < 1)) throw new EgressStateCorruptError(sessionId, `insert at op_seq=${row.op_seq} has no row id`);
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
            // #8774: the flow I row's birth direction (NULL on pre-#8774
            // rows reads as 'req' — the only direction that existed).
            direction: row.direction === "res" ? "res" : "req",
            opSeq: row.op_seq,
        };
        if (row.part_num !== null) entry.partNum = row.part_num;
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
        // #9013 (rid authority): a U targets any rid >= 0 — rid 0 IS the
        // system sentinel (the old `< 1` check rejected the system row's U on
        // flow replay, contradicting the rid-0 sentinel). The U flow row
        // carries NO msgid (NULL column); only bytes are required.
        if (typeof row.rid !== "number" || !Number.isInteger(row.rid) || row.rid < 0) {
            throw new EgressStateCorruptError(sessionId, `update at op_seq=${row.op_seq} has no row id`);
        }
        if (typeof row.bytes !== "string") {
            throw new EgressStateCorruptError(sessionId, `update at op_seq=${row.op_seq} has a malformed payload or missing bytes`);
        }
        const i = idxOf(row.rid);
        if (i < 0) throw new EgressStateCorruptError(sessionId, `update target rid ${row.rid} missing at op_seq=${row.op_seq}`);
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
    // 2026-12-23 owner ruling (forcing function): the full egress_flow walk-back is
    // forbidden — stream/paginate instead. Original walk removed (git history);
    // applyRow below is now unused pending the streaming rewrite.
    throw new EgressFullTableLoadError(sessionId, "egressFlowWalkBack (full egress_flow walk)");
}

/** #9127 (streaming rewrite): the paged walk-back — same single pass, same
 * answer, but the flow is read with an op_seq keyset cursor a page at a time
 * instead of one full-table SELECT. The FIRST row that does not apply ends
 * the healthy prefix (the row before it): applyRow validates before it
 * mutates, so the view at the catch is exactly the view of the healthy
 * prefix. Returns the newest healthy NON-EMPTY prefix (seq + view), or null
 * when no non-empty healthy prefix exists. Non-corruption errors are
 * rethrown (the consumer of this ladder DELETES rows — it must never run on
 * a guess). */
export function egressFlowWalkBackPaged(db: SqliteDatabase, sessionId: string): { seq: number; view: EgressViewRow[] } | null {
    let view: EgressViewRow[] = [];
    let prevSeq: number | null = null;
    let lastGoodSeq = 0;
    let cursor = 0;
    for (;;) {
        const rows = db
            .prepare(
                "SELECT op_seq, row_type, rid, msgid, part_num, payload, bytes, direction FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq ASC LIMIT ?",
            )
            .all(sessionId, cursor, EGRESS_FLOW_PAGE) as unknown as FlowRow[];
        if (rows.length === 0) break;
        for (const row of rows) {
            try {
                if (typeof row.op_seq !== "number" || (prevSeq !== null && row.op_seq !== prevSeq + 1)) {
                    throw new EgressStateCorruptError(sessionId, `op_seq jumps from ${String(prevSeq)} to ${String(row.op_seq)}`);
                }
                prevSeq = row.op_seq;
                view = applyRow(sessionId, view, row);
                lastGoodSeq = row.op_seq;
            } catch (err) {
                if (!(err instanceof EgressStateCorruptError)) throw err;
                // The row does not apply: the newest healthy prefix ends at
                // the row before it (lastGoodSeq = 0 → nothing applied yet).
                if (lastGoodSeq > 0 && view.length > 0) {
                    return { seq: lastGoodSeq, view };
                }
                return null;
            }
        }
        cursor = rows[rows.length - 1].op_seq;
        if (rows.length < EGRESS_FLOW_PAGE) break;
    }
    return view.length > 0 ? { seq: lastGoodSeq, view } : null;
}
