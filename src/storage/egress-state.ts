/**
 * Egress state log — the canonical history (flow) and the materialized live
 * view (state) of the outbound conversation.
 *
 * Visibility (owner ruling 2026-12-31): serving reads the materialized state
 * view, so the state table decides what the model knows and does not know — a
 * message that is not in the state table is invisible to the model. The flow is
 * the append-only ledger behind that view (durable history, the only safe source
 * of rid numbering, the source a damaged state copy is rebuilt from): the flow
 * recording a row is history, not visibility.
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
 * ONE TRANSACTION, TWO SHAPES: every turn's batch of I/U/D is appended to the
 * flow AND applied in place to the state, in ONE transaction — the two
 * tables are the same facts in two shapes. The state shape is the serving view
 * (it decides what the model sees); the flow shape is the append-only ledger
 * (history, rid numbering, rebuild source). There is no compaction and no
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
 * the flow anyway (materialized from the flow on every write; a serving
 * read never rebuilds it). Pre-existing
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
 * a failed check = the COPY is damaged: the error propagates to the
 * caller and the degrade ladder decides what to do — there is NO silent
 * rebuild (repairing the state from the flow is a separate, deliberate
 * operation; see egressStateRead). The write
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

import { randomInt } from "node:crypto";
import type { SqliteDatabase } from "./driver.js";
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

/** #9801 (owner ruling 2026-12-31): constant msgid of the CLIENT-TOOLS row —
 * the second head row beside the system row. The client's tool declarations
 * (responses input[].additional_tools; the top-level tools array on the other
 * three protocols) are stored verbatim and served from the authoritative
 * state, write-on-change via the system +U mechanism. Like the system row its
 * identity is the role, not the content; it lives OUTSIDE the citation space.
 * It takes the reserved negative sentinel rid -1 (the system row is 0; real
 * messages are >=1) so the (session_id, rid) state PK never collides and the
 * message-numbering frontier (rid >= 1) never counts it. */
export const EGRESS_TOOLS_MSGID = "egress-tools";

/** Reserved rid of the tools head row (#9801). Negative by construction: the
 * state PK is (session_id, rid), so it cannot share the system row's 0; every
 * message-numbering / frontier / D-range site keys on rid >= 1 and so skips it
 * exactly as it skips the system row. */
export const EGRESS_TOOLS_RID = -1;

/** #9801: a HEAD row is a non-message carrier keyed by role, not by hash —
 * the system row and the client-tools row. Both sit outside the citation
 * space, are matched positionally by msgid (never by liveRids / message
 * numbering), and survive re-anchor / fold untouched. Every site that used to
 * special-case EGRESS_SYSTEM_MSGID now asks this predicate. */
export function isEgressHeadRow(msgid: string): boolean {
  return msgid === EGRESS_SYSTEM_MSGID || msgid === EGRESS_TOOLS_MSGID;
}

/** #9801: the reserved rid a head row occupies — system 0, tools -1. */
export function egressHeadRowRid(msgid: string): number {
  return msgid === EGRESS_TOOLS_MSGID ? EGRESS_TOOLS_RID : 0;
}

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

/** 2026-12-23 (owner ruling — forcing function): loading a whole egress table
 * into memory is forbidden. Every path that used to throw THIS was removed — the
 * serving read pages egress_state, and the rebuild / walk-back recovery ladder was
 * lifted out pending a redesign — so nothing throws it anymore. The type and its
 * rethrow guards are kept (vestigial, harmless) until that redesign lands; a future
 * full-table load must throw THIS, not silently load the table. */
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

/** #9689 phase A: the nudge (pressure-state NudgeState) rides its own session_ext
 *  fast key, written EVERY turn — atomic with the flow rows inside
 *  egressAppendTurnBody. Separate from KSTATE_CONSTANTS_KEY ("kstate:constants")
 *  because the bounded constants are fold-only while the nudge changes every
 *  turn. The cold rebuild reads it from here; the egress_flow `nudge` column
 *  (stamped on every row) is the authoritative per-turn history. */
export const KSTATE_NUDGE_KEY = "kstate:nudge";

const INSERT_FLOW = `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, nudge, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_STATE_ROW = `INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

// #9127 (streaming rewrite): the serving read walks egress_state in pos
// order (the idx_egress_state_pos index) a page at a time — no full-table
// SELECT.
const EGRESS_STATE_PAGE = 512;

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
            if (!Number.isInteger(op.rid) || (isEgressHeadRow(op.msgid) ? op.rid !== egressHeadRowRid(op.msgid) : op.rid < 1)) {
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

/** #9298: the COMPRESS-FOLD retirement builder — the bind-based view diff that
 * retires covered cells and re-enters fresh rows. This is the former
 * `diffEgressView`, narrowed to its one remaining job after the owner ruling
 * (2026-12-25): the create/reanchor path no longer runs a structural diff (it
 * emits an explicit D+range via `buildCreateReanchorOps`), and the fork child's
 * first turn no longer re-anchors at all (the clone-time completeLog historian
 * sweep retires the dropped tail). Only the test-only `fold:true` view path and
 * any future caller that genuinely needs bind-based retirement use this.
 *
 * Deterministic diff between two consecutive views (owner design, 4 upper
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

export function buildFoldOps(prev: EgressViewRow[], next: EgressViewRow[], ridHighWater = 0, opts?: { reanchor?: boolean; matchCutoffRid?: number }): EgressOp[] {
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
        if (isEgressHeadRow(r.msgid)) {
            r.rid = egressHeadRowRid(r.msgid);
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
    // CREATE / REANCHOR SEMANTICS (#8774 point 3): a create turn's rows bind by
    // the rid their tags declare. A create WITH rid tags keeps those rows'
    // identity ("create 有 rid→更新 rid"); old rows it does not cite retire via
    // the D-run. A create/reanchor that declares NO row identities (no next row
    // carries a rid tag) binds nothing — every next row enters fresh (I) and
    // every prev row retires via the D-run (the create IS the new truth). The
    // system row is the carrier, never retired: it matches positionally below
    // and the D-run exempts it (#9275). The former separate force-retire branch
    // was removed as redundant — the rid-only pass yields the identical op set
    // (owner ruling 2026-12-25).
    const spinePrev = new Map<number, number>();
    const consumed = new Set<number>();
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
        if (isEgressHeadRow(r.msgid)) continue;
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
        // #9276: the bindById relaxation (ingressEgressRows / upsertEgressRows)
        // deliberately does NOT apply here. This guard's only live entries are
        // reanchor (envelope create — fenced on non-empty ledgers; an untagged
        // create binds nothing and enters fresh) and fold:true view-diff (no production
        // caller): the production fold is the id-space delta path
        // (buildFoldDeltaOps), which resolves updates by row id and never
        // consults direction. If a future caller revives the view-diff path,
        // untagged res tool-call rows (derived "req" vs ledger "res") would
        // churn there — relax at THAT call site, not here.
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
        if (!isEgressHeadRow(r.msgid) || spinePrev.has(j)) continue;
        for (let i = 0; i < prev.length; i++) {
            if (!consumed.has(i) && prev[i].msgid === r.msgid) {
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
    const matchedPrev = new Set<number>();
    for (const i of spinePrev.values()) matchedPrev.add(i);
    const ops: EgressOp[] = [];
    let runStart: EgressViewRow | null = null;
    let runEnd: EgressViewRow | null = null;
    for (let i = 0; i < prev.length; i++) {
        const r = prev[i];
        // #9275 / #9294: the system row (rid 0) is the carrier — NEVER retired.
        // A write-skip reanchor (next carries no system row) must not let the D-run
        // reach it; close any open run at the carrier and exempt the row itself.
        if (isEgressHeadRow(r.msgid)) {
            if (runStart !== null) {
                ops.push({ type: "D", start: runStart.rid!, end: runEnd!.rid! });
                runStart = runEnd = null;
            }
            continue;
        }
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
            const insRid = isEgressHeadRow(r.msgid) ? egressHeadRowRid(r.msgid) : ++rid;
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

/** #9298: the CREATE / REANCHOR retirement — explicit, no structural diff. A
 * create re-prepare is the client's fresh truth: the caller (recordCore) KNOWS
 * it retires the whole previous round, so it emits the retirement itself — one
 * D+range over the non-system prev rows (the system carrier rid 0 is never in
 * the span, #9275) — then enters the create's rows. The fresh rows are upserted
 * against a SYSTEM-ONLY prev so they chain within `next` (each `after` = the
 * preceding next row) instead of anchoring to a just-retired row (#9174's
 * prevFrontierRid would dangle off a deleted rid and wedge egressReplay).
 * Untagged creates bind nothing here by construction; a create that DOES carry
 * rid tags is handled by the upsert binding the system row + any tag hits. */
export function buildCreateReanchorOps(
    prev: EgressViewRow[],
    next: EgressViewRow[],
    ridHighWater = 0,
): EgressOp[] {
    const ops: EgressOp[] = [];
    // Allocate prev rids first so the D+range endpoints are real (a prev row
    // missing a rid — test shim — gets one from the same counter, mirroring
    // buildFoldOps/upsertEgressRows). The system row takes the sentinel rid 0.
    let rid = Math.max(ridHighWater, 0);
    for (const r of prev) {
        if (isEgressHeadRow(r.msgid)) {
            r.rid = egressHeadRowRid(r.msgid);
        } else if (typeof r.rid !== "number" || r.rid < 1) {
            rid += 1;
            r.rid = rid;
        } else if (r.rid > rid) {
            rid = r.rid;
        }
    }
    // One D+range over the non-system prev span. prev is the live view: the
    // system row (if any) sits at pos 0 and every message row is contiguous after
    // it, so [firstNonSystem.rid, last.rid] deletes by pos span exactly the
    // non-system rows and nothing else. Retired rids interleaved in the span are
    // already gone from the table and do not widen the deletion.
    const firstNonSystem = prev.find((r) => !isEgressHeadRow(r.msgid));
    const lastRow = prev.length > 0 ? prev[prev.length - 1] : undefined;
    if (firstNonSystem !== undefined && lastRow !== undefined
        && typeof firstNonSystem.rid === "number" && typeof lastRow.rid === "number") {
        ops.push({ type: "D", start: firstNonSystem.rid, end: lastRow.rid });
    }
    // Enter the create's rows against a system-only prev: the system row binds
    // positionally (U if its bytes changed, never retired); message rows enter
    // fresh (I) chained within `next`. matchCutoffRid is undefined — a create is
    // not a client ack bind, the fork cutoff does not apply.
    const prevSystemOnly = prev.filter((r) => isEgressHeadRow(r.msgid));
    // Pass the ALLOCATED frontier (rid), not the original high-water: the prior
    // round's rids were just retired by the D+range and are never re-issued, so
    // the fresh rows must start strictly above them (upsert re-walks the
    // system-only prev, whose max rid is 0, so rid is the only correct floor).
    ops.push(...upsertEgressRows(prevSystemOnly, next, rid, { matchCutoffRid: undefined }));
    return ops;
}

/** #9301: an explicit, caller-shaped retirement for a RECONCILE turn. When a reply's
 *  delivery was lost, the client's anchor (anchorRid) sits BEHIND the last anchor the
 *  server issued — the rows booked after it (the lost reply's rows) are ORPHANS the
 *  client never received. This turn is served from the client's anchor and the
 *  regenerated reply replaces the orphans: retire exactly the orphan band (the
 *  non-system rows AFTER the anchor) and keep the prefix (the system row + everything
 *  up to and including the anchor) the client still holds. Unlike
 *  buildCreateReanchorOps (a whole-round re-anchor that drops the prefix) or
 *  upsertEgressRows (emits no D, so the orphans would poison every future seed), this
 *  retires ONLY the orphans — the prefix survives and the regenerated tail chains
 *  after the anchor. The caller knows WHY this round retires rows (a lost delivery,
 *  not a client trim or a fold), which is exactly the #9298 principle: retirement is
 *  explicit and shaped by the caller's knowledge, not a positional diff. */
export function buildReconcileOps(
    prev: EgressViewRow[],
    next: EgressViewRow[],
    ridHighWater: number,
    anchorRid: number,
): EgressOp[] {
    const ops: EgressOp[] = [];
    // Allocate prev rids first so the D+range endpoints and the kept-prev frontier are
    // real (a prev row missing a rid — test shim — gets one from the same counter,
    // mirroring buildCreateReanchorOps). The system row takes the sentinel rid 0.
    let rid = Math.max(ridHighWater, 0);
    for (const r of prev) {
        if (isEgressHeadRow(r.msgid)) {
            r.rid = egressHeadRowRid(r.msgid);
        } else if (typeof r.rid !== "number" || r.rid < 1) {
            rid += 1;
            r.rid = rid;
        } else if (r.rid > rid) {
            rid = r.rid;
        }
    }
    // The anchor is the client's last-received row — a LIVE ledger row (the caller
    // validated it). If it is not here, the caller's premise is broken; refuse to
    // retire anything rather than guess a boundary (rule 0: fail loud, no silent
    // fallback).
    const anchorPos = prev.findIndex((r) => r.rid === anchorRid);
    if (anchorPos < 0) {
        throw new Error(`buildReconcileOps: anchor rid ${anchorRid} is not a live ledger row — cannot scope the retire`);
    }
    // The orphan band = the non-system rows AFTER the anchor (the view is op_seq ASC and
    // rids rise with it, so these all carry rid > anchorRid). One D+range over
    // [firstOrphan.rid, last.rid] retires exactly that span; the system row (rid 0) and
    // the prefix are outside it and survive. Retired rids interleaved in the span are
    // already gone and do not widen the deletion (mirrors buildCreateReanchorOps).
    const firstOrphan = prev.slice(anchorPos + 1).find((r) => !isEgressHeadRow(r.msgid));
    const lastRow = prev.length > 0 ? prev[prev.length - 1] : undefined;
    if (firstOrphan !== undefined && lastRow !== undefined
        && typeof firstOrphan.rid === "number" && typeof lastRow.rid === "number") {
        ops.push({ type: "D", start: firstOrphan.rid, end: lastRow.rid });
    }
    // keptPrev = the system row + the prefix up to and including the anchor. The
    // regenerated tail (next) enters fresh against it: upsert's prevFrontierRid is the
    // anchor's rid, so the first tail row chains AFTER the anchor (not after the system
    // header, #9174) and the rest chain within `next`. Fresh rids start strictly above
    // the allocated frontier — the retired orphans' rids are never re-issued.
    const keptPrev = prev.slice(0, anchorPos + 1);
    ops.push(...upsertEgressRows(keptPrev, next, rid, { matchCutoffRid: undefined }));
    return ops;
}

/** #8908: the record path's per-row upsert — REPLACES the former diffEgressView's full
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
 *  DB round-trip per row. The rid allocation + the binding guard (#8841
 *  direction) mirror diffEgressView exactly so the two paths can never
 *  diverge on WHICH row a rid binds. #9013 retired msgid agreement (the rid
 *  is the sole identity); #9350 retired the #8841 fork cutoff — inert for
 *  forks since #9302 made them membership-based, and its only live effect was
 *  rejecting a booked echo's re-entry on an anchor-less resend. */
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
        if (isEgressHeadRow(r.msgid)) {
            r.rid = egressHeadRowRid(r.msgid);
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
        if (!isEgressHeadRow(r.msgid) && typeof r.rid === "number" && r.rid > rid) rid = r.rid;
    }
    let prevSystem: EgressViewRow | undefined;
    let prevTools: EgressViewRow | undefined;
    // #9174: the ledger frontier — the last non-system prev row (prev is in pos
    // order). A tail-append records ONLY the increment (next = [system?, tail]),
    // so no bound row establishes an anchor between the system row and a fresh
    // tail row; without this, the fresh row anchors after the system (pos 1)
    // instead of after the ledger. Fresh rows with no bound-row anchor (last is
    // null/0) fall back to this frontier.
    let prevFrontierRid: number | undefined;
    for (const r of prev) {
        if (!isEgressHeadRow(r.msgid) && typeof r.rid === "number" && r.rid >= 1) prevFrontierRid = r.rid;
    }
    const prevByRid = new Map<number, EgressViewRow>();
    for (const r of prev) {
        if (r.msgid === EGRESS_SYSTEM_MSGID) {
            if (prevSystem === undefined) prevSystem = r;
        } else if (r.msgid === EGRESS_TOOLS_MSGID) {
            if (prevTools === undefined) prevTools = r;
        } else if (typeof r.rid === "number" && r.rid >= 1 && !prevByRid.has(r.rid)) {
            prevByRid.set(r.rid, r);
        }
    }
    const consumed = new Set<number>();
    const ops: EgressOp[] = [];
    let last: number | null = null;
    // #9350: the #8841/#9014 fork cutoff (matchCutoffRid) is REMOVED from this
    // bind leg — see the note in ingressEgressRows. #9302 made forks
    // membership-based (a child's egress_base_rid is NULL, so the gate was
    // inert there); on a normal session the gate rejected the res echo a raw
    // client replays and re-minted it every turn (#9350). Binding now relies on
    // dirOk plus the content-confirm and armed U-gate. `opts` is retained for
    // signature compatibility; matchCutoffRid is no longer read here.
    for (const r of next) {
        if (isEgressHeadRow(r.msgid)) {
            // Head row (system rid 0 / client-tools rid -1, #9801): the
            // positional carrier, never retired. A changed carrier emits its U
            // — the armed gate's only allowed U (both head rows are exempt).
            r.rid = egressHeadRowRid(r.msgid);
            const prevHead = r.msgid === EGRESS_TOOLS_MSGID ? prevTools : prevSystem;
            if (prevHead !== undefined) {
                if (prevHead.bytes !== r.bytes) {
                    const u: UpdateOp = { type: "U", rid: r.rid, bytes: r.bytes };
                    if (r.role !== undefined) u.role = r.role;
                    ops.push(u);
                }
            } else {
                const ins: InsertOp = { type: "I", rid: r.rid, msgid: r.msgid, after: last, tokens: r.tokens, typeTag: r.type, direction: r.direction ?? "req", bytes: r.bytes };
                if (r.role !== undefined) ins.role = r.role;
                ops.push(ins);
            }
            last = r.rid;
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
            // #8841: never bind across directions. The #8841 fork-cutoff guard is
            // GONE (#9350): #9302 made forks membership-based (a child's
            // egress_base_rid is NULL → the cutoff was already inert at fork
            // time) and its only live effect was rejecting a booked echo's
            // re-entry on an anchor-less resend.
            const pd = existing.direction;
            // #9276: a bind keyed by the server-issued r<rid> IS the row's
            // identity (#9013) — the derived direction (an untagged row
            // defaults to "req"; res tool-call rows are never tagged, #8856)
            // is a recording hint, not evidence, and must never reject the
            // row's explicit rid claim. Mirrors ingressEgressRows.
            const bindById = r.rid !== undefined;
            const dirOk = bindById || pd === undefined || r.direction === undefined || pd === r.direction;
            // #9350: the fork cutoff (cutOk) is gone — see the note above. A
            // direction-consistent bind takes the row's existing rid.
            if (dirOk) {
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
        // #9174: anchor a fresh row after the last anchored MESSAGE row; when none
        // was anchored in this pass (last is null — first row — or a head sentinel
        // <=0 — system rid 0 / tools rid -1 just processed) and the ledger already
        // has rows, anchor after the ledger frontier so a tail-append lands AFTER
        // the existing flow, not after a head row. #9801: a head sentinel must not
        // become the anchor (it would insert the new message before the history).
        const anchorRid: number | null = (last !== null && last > 0) ? last : (prevFrontierRid ?? last);
        const ins: InsertOp = { type: "I", rid: insRid, msgid: r.msgid, after: anchorRid, tokens: r.tokens, typeTag: r.type, direction: r.direction ?? "req", bytes: r.bytes };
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

function writeFlowRow(db: SqliteDatabase, sessionId: string, opSeq: number, rowType: EgressOpType, rid: number | null, msgid: string | null, partNum: number | null, type: string | null, direction: string | null, payload: string, bytes: string | null, nudgeJson: string | null, nowMs: number): void {
    db.prepare(INSERT_FLOW).run(sessionId, opSeq, rowType, rid, msgid, partNum, type, direction, payload, bytes, nudgeJson, nowMs);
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
function writeFlowOps(db: SqliteDatabase, sessionId: string, ops: EgressOp[], firstOpSeq: number, nowMs: number, nudgeJson: string | null): void {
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
            writeFlowRow(db, sessionId, opSeq, "I", op.rid, op.msgid, op.partNum ?? null, flowTypeOf(op, db, sessionId), op.direction ?? "req", insertOpPayload(op), op.bytes, nudgeJson, nowMs);
        } else if (op.type === "D") {
            // 2026-11-27: the range endpoints are RIDS (self-issued, never
            // re-issued) — the msgid never indexes the log again.
            // #8774: a D range may mix directions, so the delete op itself
            // carries NULL — the direction history lives on the I rows.
            writeFlowRow(db, sessionId, opSeq, "D", null, null, null, flowTypeOf(op, db, sessionId), null, JSON.stringify({ start: op.start, end: op.end }), null, nudgeJson, nowMs);
        } else {
            const payload: Record<string, unknown> = { role: op.role };
            if (op.sysIn !== undefined) payload["sysIn"] = op.sysIn;
            // U never changes a message's id and carries NO msgid (#9013 —
            // the rid is the sole address), so the msgid and part_num columns
            // are written only on I rows. #8774: a U also never changes a
            // row's direction — the flow U row records the live row's
            // direction so the flow stays self-describing.
            writeFlowRow(db, sessionId, opSeq, "U", op.rid, null, null, flowTypeOf(op, db, sessionId), storedFlowDirection(db, sessionId, op.rid), JSON.stringify(payload), op.bytes, nudgeJson, nowMs);
        }
    }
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

/** #9841: the point read of ONE state row by rid — the web UI's best-effort
 *  display read (the handoff list's click-to-open, the tree's leaves). Same
 *  columns and row shape as egressStateView, ONE indexed lookup instead of
 *  the whole table. Deliberately carries NO twin check: the structural
 *  validation (assertStateTwinOfFlow) belongs to the serving lane — a UI
 *  click must never turn a damaged state COPY into an error, and the
 *  model-facing path keeps the full validation. null = the rid is not in
 *  the state (folded away or never issued). */
export function egressStateRowByRid(db: SqliteDatabase, sessionId: string, rid: number): EgressViewRow | null {
    const r = db
        .prepare(
            `SELECT rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, bytes
               FROM egress_state
              WHERE session_id = ? AND rid = ?
              LIMIT 1`,
        )
        .get(sessionId, rid) as unknown as StateViewCols | undefined;
    if (!r) return null;
    const row: EgressViewRow = { rid: r.rid, msgid: r.msgid, tokens: r.tokens, type: r.type, bytes: r.bytes, direction: r.direction === "res" ? "res" : "req", opSeq: r.op_seq };
    if (r.part_num !== null) row.partNum = r.part_num;
    if (r.role !== null) row.role = r.role;
    if (r.ts !== null) row.ts = r.ts;
    return row;
}

/** #9841 (flow-log tab): ONE page of the append-only egress_flow record,
 *  KEYSET-paginated by op_seq — the PK's second column and, per session, a
 *  dense autoincrement (owner hint), so "op_seq > ?" is a PK-range walk with
 *  no OFFSET cost even at hundreds of thousands of rows. METADATA COLUMNS
 *  ONLY: payload / bytes / nudge never ride the list — nudge rides every
 *  row (the pressure-ledger snapshot) and bytes can be megabytes; the
 *  click-to-open point read (egressFlowOp) is where they live. */
export interface EgressFlowPage {
    rows: EgressFlowRow[];
    /** every flow row the session has (COUNT over the PK prefix) */
    total: number;
    /** op_seq just past this page's last row — feed back as "after" */
    nextAfter: number;
    hasMore: boolean;
}

export interface EgressFlowRow {
    opSeq: number;
    rowType: "I" | "D" | "U";
    rid: number | null;
    msgid: string | null;
    partNum: number | null;
    type: string | null;
    direction: string | null;
    createdAt: number;
    /** The op's stored bytes (null on DELETE rows) — read for the row's
     *  message identity, stripped before the wire. */
    bytes: string | null;
    /** #9841 (owner ask): true when the row's rid is no longer in the live
     *  view — the message was deleted (a D physically removes the state row)
     *  or folded out; rids are never re-issued, so absence is final. The UI
     *  renders such rows greyed with a deleted badge. */
    deleted: boolean;
    /** #9841 (owner ask): a D row's delete-range payload ({"start":rid,
     *  "end":rid}, inclusive) — null on every non-D row. The web layer
     *  renders it as the row's preview in m-ref language. */
    dPayload: string | null;
}

/** #9841: the click-to-open point read of ONE flow op — full metadata PLUS
 *  the payload (the op's birth record) and bytes (the message's stored
 *  representation). nudge stays out: it is the pressure-ledger snapshot, not
 *  part of what the log shows. */
export interface EgressFlowOp {
    opSeq: number;
    rowType: "I" | "D" | "U";
    rid: number | null;
    msgid: string | null;
    partNum: number | null;
    type: string | null;
    direction: string | null;
    createdAt: number;
    payload: string;
    bytes: string | null;
    /** #9841: the live-view verdict the point read computes too — the return
     *  spreads toEgressFlowRow, which carries it; declaring it keeps the
     *  type and the runtime shape in agreement. */
    deleted: boolean;
}

// #9841: bytes rides the list read too — the flow rows carry the SAME
// message identity as the handoff rows (role / contentType / preview,
// extracted by egressRowContent). The bytes NEVER ride the wire: the page
// lookup strips them before the rows leave the server.
// #9841 (owner ask): the page reads join the LIVE view so every row can say
// whether its message still exists — a D physically deletes the state row and
// rids are never re-issued, so "rid absent from egress_state" == deleted. The
// join is a PK probe per row (session_id, rid): only the page's rows pay it.
const FLOW_LIST_COLS_ALIASED = "e.op_seq, e.row_type, e.rid, e.msgid, e.part_num, e.type, e.direction, e.created_at, e.bytes";
const FLOW_DELETED_COL = ", CASE WHEN e.rid IS NOT NULL AND s.rid IS NULL THEN 1 ELSE 0 END AS deleted";
// #9841 (owner ask): the list pages also carry a DELETE row's range — the D
// payload {"start":rid,"end":rid} is tiny and only D rows carry it, so the
// metadata-only discipline holds. The point read already ships the full
// payload and does not need this column.
const FLOW_D_PAYLOAD_COL = ", CASE WHEN e.row_type = 'D' THEN e.payload END AS d_payload";
const FLOW_LIVE_JOIN = " FROM egress_flow e LEFT JOIN egress_state s ON s.session_id = e.session_id AND s.rid = e.rid";
const FLOW_PAGE_CAP = 1000;

function flowPageCap(limit: number): number {
    return Math.max(1, Math.min(Math.floor(limit) || 1, FLOW_PAGE_CAP));
}

interface EgressFlowRawRow {
    op_seq: number;
    row_type: "I" | "D" | "U";
    rid: number | null;
    msgid: string | null;
    part_num: number | null;
    type: string | null;
    direction: string | null;
    created_at: number;
    bytes: string | null;
    deleted: number;
    /** #9841: a D row's range JSON — only the list queries select it (the
     *  point read ships the full payload instead), hence optional. */
    d_payload?: string | null;
}

function toEgressFlowRow(r: EgressFlowRawRow): EgressFlowRow {
    return {
        opSeq: r.op_seq,
        rowType: r.row_type,
        rid: typeof r.rid === "number" ? r.rid : null,
        msgid: typeof r.msgid === "string" ? r.msgid : null,
        partNum: typeof r.part_num === "number" ? r.part_num : null,
        type: typeof r.type === "string" ? r.type : null,
        direction: typeof r.direction === "string" ? r.direction : null,
        createdAt: r.created_at,
        bytes: typeof r.bytes === "string" ? r.bytes : null,
        deleted: r.deleted === 1,
        dPayload: typeof r.d_payload === "string" ? r.d_payload : null,
    };
}

function egressFlowTotal(db: SqliteDatabase, sessionId: string): number {
    // #9841: MAX, not COUNT — op_seq is dense per session (the write txn
    // takes MAX+1, no holes, the only DELETE is whole-session, #7574), so
    // MAX(op_seq) IS the row count — at O(log n) on the PK instead of an
    // O(rows) index-range scan on EVERY page. The flow log is meant to be
    // paged at hundreds of thousands of rows.
    const row = db
        .prepare("SELECT MAX(op_seq) AS n FROM egress_flow WHERE session_id = ?")
        .get(sessionId) as unknown as { n: number | null };
    return row.n ?? 0;
}

/** #9841: forward keyset page — rows with op_seq > afterSeq, oldest first. */
export function egressFlowPage(db: SqliteDatabase, sessionId: string, afterSeq: number, limit: number): EgressFlowPage {
    const cap = flowPageCap(limit);
    const after = Number.isSafeInteger(afterSeq) && afterSeq > 0 ? afterSeq : 0;
    const raw = db
        .prepare("SELECT " + FLOW_LIST_COLS_ALIASED + FLOW_DELETED_COL + FLOW_D_PAYLOAD_COL + FLOW_LIVE_JOIN + " WHERE e.session_id = ? AND e.op_seq > ? ORDER BY e.op_seq ASC LIMIT ?")
        .all(sessionId, after, cap) as unknown as EgressFlowRawRow[];
    const total = egressFlowTotal(db, sessionId);
    const last = raw.length > 0 ? raw[raw.length - 1].op_seq : after;
    return { rows: raw.map(toEgressFlowRow), total, nextAfter: last, hasMore: last < total };
}

/** #9841: the NEWEST page (jump-to-end) — the same PK walked backwards,
 *  returned oldest-first so the viewer keeps one list. hasMore is false:
 *  this is the end of the log by construction. */
export function egressFlowLastPage(db: SqliteDatabase, sessionId: string, limit: number): EgressFlowPage {
    const cap = flowPageCap(limit);
    const raw = db
        .prepare("SELECT " + FLOW_LIST_COLS_ALIASED + FLOW_DELETED_COL + FLOW_D_PAYLOAD_COL + FLOW_LIVE_JOIN + " WHERE e.session_id = ? ORDER BY e.op_seq DESC LIMIT ?")
        .all(sessionId, cap) as unknown as EgressFlowRawRow[];
    raw.reverse();
    const total = egressFlowTotal(db, sessionId);
    const last = raw.length > 0 ? raw[raw.length - 1].op_seq : 0;
    return { rows: raw.map(toEgressFlowRow), total, nextAfter: last, hasMore: false };
}

/** #9841 (owner ask): the page BEFORE a given op — keyset backwards. Forward
 *  keyset can only walk one way, but the windows are aligned to the page
 *  size, so the PAGE rows immediately preceding a window are exactly
 *  `op_seq < windowStart DESC LIMIT cap`. hasMore here means "there are more
 *  rows BEFORE this window" — op_seq is dense per session (#7574), so "first
 *  returned row > 1" is the whole question. */
export function egressFlowPageBefore(db: SqliteDatabase, sessionId: string, beforeSeq: number, limit: number): EgressFlowPage {
    const cap = flowPageCap(limit);
    const before = Number.isSafeInteger(beforeSeq) && beforeSeq > 0 ? beforeSeq : 0;
    if (before === 0) return { rows: [], total: egressFlowTotal(db, sessionId), nextAfter: 0, hasMore: false };
    const raw = db
        .prepare("SELECT " + FLOW_LIST_COLS_ALIASED + FLOW_DELETED_COL + FLOW_D_PAYLOAD_COL + FLOW_LIVE_JOIN + " WHERE e.session_id = ? AND e.op_seq < ? ORDER BY e.op_seq DESC LIMIT ?")
        .all(sessionId, before, cap) as unknown as EgressFlowRawRow[];
    raw.reverse();
    const total = egressFlowTotal(db, sessionId);
    const rows = raw.map(toEgressFlowRow);
    const first = rows.length > 0 ? rows[0].opSeq : 0;
    const last = rows.length > 0 ? rows[rows.length - 1].opSeq : before;
    return { rows, total, nextAfter: last, hasMore: first > 1 };
}

/** #9841: historical message bytes by rid — the flow log's I rows.
 *  A fold PHYSICALLY deletes the message from the live view, so the
 *  cold-load ref ledger (rebuilt from the live rows only) can't name
 *  folded leaves; the I rows are the only remaining source for their
 *  identity. Chunked IN query (bun sqlite variable limit), first I row
 *  per rid wins (rids are never re-issued). */
export function egressFlowBytesByRids(db: SqliteDatabase, sessionId: string, rids: readonly number[]): Map<number, string> {
    const out = new Map<number, string>();
    const CHUNK = 400;
    for (let i = 0; i < rids.length; i += CHUNK) {
        const chunk = rids.slice(i, i + CHUNK);
        if (chunk.length === 0) continue;
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = db
            .prepare("SELECT rid, bytes FROM egress_flow WHERE session_id = ? AND row_type = 'I' AND bytes IS NOT NULL AND rid IN (" + placeholders + ")")
            .all(sessionId, ...chunk) as unknown as Array<{ rid: number | null; bytes: string | null }>;
        for (const r of rows) {
            if (r.rid !== null && typeof r.bytes === "string" && !out.has(r.rid)) out.set(r.rid, r.bytes);
        }
    }
    return out;
}

/** #9963 (治本): the FLOW-TABLE witness of one message number — the
 *  append-only record that knows every rid the session ever issued,
 *  including the ones a compress fold has since retired from the live
 *  state view.
 *
 *  The walk stays inside the flow's OWN alphabet (never the block ledger's
 *  declaration — #9120 coveredRanges is a kernel claim, the flow is the
 *  physical record):
 *    any row with the rid  the birth — the FIRST flow row carrying this rid,
 *                       of ANY row type (a U row can only follow the I row
 *                       it edits, so no type filter is needed or wanted);
 *                       #9013: the rid is the sole address, and a retired res
 *                       row may carry an empty msgid, so the msgid channel
 *                       cannot stand in;
 *    D{start,end}       the retirement — a fold deleted the rid's row;
 *    I(acp_summary_*)   the replacement — buildFoldDeltaOps emits the D-runs
 *                       FIRST (one D op per range, in range order) and the
 *                       fold's insertions (one carrier per block) after, in
 *                       the SAME order, inside ONE batch.
 *
 *  `runIndex` is the position of the retiring D op among the batch's
 *  contiguous D ops; the caller pairs it with the SAME-INDEXED carrier (a
 *  multi-range fold books several of each — flow order is the only binding).
 *
 *  Returns null when the rid was never issued, is still live (no D covers
 *  it), or was retired with no replacement booked AFTER it (a non-fold
 *  delete: the caller keeps its loud fault — rule 0, no silent re-anchor
 *  onto unrelated content). */
export function egressFlowFoldWitness(
    db: SqliteDatabase,
    sessionId: string,
    rid: number,
): { retireSeq: number; runIndex: number } | null {
    if (!Number.isSafeInteger(rid) || rid < 1) return null;
    const birth = db
        .prepare("SELECT op_seq FROM egress_flow WHERE session_id = ? AND rid = ? ORDER BY op_seq ASC LIMIT 1")
        .get(sessionId, rid) as { op_seq: number } | undefined;
    if (!birth) return null;
    const dels = db
        .prepare("SELECT op_seq, payload FROM egress_flow WHERE session_id = ? AND row_type = 'D' AND op_seq > ? ORDER BY op_seq ASC")
        .all(sessionId, birth.op_seq) as unknown as Array<{ op_seq: number; payload: string }>;
    let retireSeq = -1;
    for (const d of dels) {
        let range: { start?: unknown; end?: unknown };
        try {
            range = JSON.parse(d.payload) as { start?: unknown; end?: unknown };
        } catch {
            // An unparseable D payload cannot prove a retirement — skip it and
            // keep scanning; a genuinely retired rid with no covering D falls
            // through to null (loud upstream), never a guess.
            continue;
        }
        // The D payload is the run's ENDPOINTS and they are NOT always
        // ascending: a fold whose elements came out [11,10] books
        // {"start":11,"end":10}. Run membership is the closed interval after
        // normalizing the two ends.
        if (typeof range.start === "number" && typeof range.end === "number"
            && rid >= Math.min(range.start, range.end) && rid <= Math.max(range.start, range.end)) {
            retireSeq = d.op_seq;
            break;
        }
    }
    if (retireSeq < 0) return null;
    // Position of this D op inside its booking's contiguous D run. A session's
    // flow numbers its ops consecutively, so a gap means another booking (or
    // another turn) sits in between and this run is a batch of its own.
    const prior = db
        .prepare("SELECT op_seq FROM egress_flow WHERE session_id = ? AND row_type = 'D' AND op_seq <= ? ORDER BY op_seq DESC")
        .all(sessionId, retireSeq) as unknown as Array<{ op_seq: number }>;
    let runIndex = 0;
    let expected = retireSeq;
    for (const row of prior) {
        if (row.op_seq !== expected) break;
        expected -= 1;
        runIndex += 1;
    }
    return { retireSeq, runIndex: runIndex - 1 };
}

/** #9963 (治本): the carrier I rows of ONE fold booking, in op order —
 *  positions correspond to the booking's D ops (see egressFlowFoldWitness
 *  `runIndex`). The booking is contiguous in the flow, so the scan stops at
 *  the first op that is not part of it: never read another booking's (or a
 *  later turn's) carrier, and never guess a replacement for a retirement that
 *  booked none. */
export function egressFlowFoldCarriers(
    db: SqliteDatabase,
    sessionId: string,
    retireSeq: number,
): Array<{ carrierRid: number; carrierMsgid: string }> {
    const rows = db
        .prepare("SELECT op_seq, row_type, rid, msgid FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq ASC")
        .all(sessionId, retireSeq) as unknown as Array<{ op_seq: number; row_type: string; rid: number | null; msgid: string | null }>;
    const out: Array<{ carrierRid: number; carrierMsgid: string }> = [];
    let expected = retireSeq + 1;
    for (const row of rows) {
        if (row.op_seq !== expected) break;
        expected += 1;
        if (row.row_type === "D") continue; // the booking's other D runs
        if (row.row_type !== "I" || typeof row.msgid !== "string" || !row.msgid.startsWith("acp_summary_")) break;
        if (typeof row.rid !== "number" || row.rid < 1) break;
        out.push({ carrierRid: row.rid, carrierMsgid: row.msgid });
    }
    return out;
}

/** #9841: the point read of ONE flow op (session_id, op_seq is the PK).
 *  null = no such op (bad seq or unknown row). */
export function egressFlowOp(db: SqliteDatabase, sessionId: string, opSeq: number): EgressFlowOp | null {
    if (!Number.isSafeInteger(opSeq) || opSeq <= 0) return null;
    const row = db
        .prepare("SELECT " + FLOW_LIST_COLS_ALIASED + FLOW_DELETED_COL + ", e.payload" + FLOW_LIVE_JOIN + " WHERE e.session_id = ? AND e.op_seq = ?")
        .get(sessionId, opSeq) as unknown as (EgressFlowRawRow & { payload: string; bytes: string | null }) | undefined;
    if (!row) return null;
    return {
        ...toEgressFlowRow(row),
        payload: typeof row.payload === "string" ? row.payload : "",
        bytes: typeof row.bytes === "string" ? row.bytes : null,
    };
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

/** The serving read (7773): the materialized state DIRECT (ORDER BY pos,
 * no replay) plus the cheap structural twin check, in one read
 * transaction. When the check fails — the COPY is damaged — the error
 * propagates to the caller (the degrade ladder decides what to do; a derived
 * table can never cost a turn). No silent rebuild: repairing the state from
 * the flow is a separate, deliberate operation, not a serving-read fallback. */
export function egressStateRead(db: SqliteDatabase, sessionId: string): EgressViewRow[] {
    return db.readTransaction(() => {
        const v = egressStateView(db, sessionId);
        assertStateTwinOfFlow(db, sessionId);
        return v;
    });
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
    // full-view index loaded the whole live view per append).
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

/** #9302 fork standardization: convert a stored egress_flow row back into the
 *  op that produced it (the inverse of writeFlowOps). I: the payload carries
 *  {after,tokens,type,role,ts,sysIn?} and the row columns carry rid/msgid/
 *  part_num/type/direction/bytes. U: the payload carries {role,sysIn?} and
 *  bytes is the new content (no msgid — #9013, the rid is the sole address).
 *  D: the payload carries {start,end} (the retired rid range). */
function flowRowToOp(row: {
    row_type: "I" | "D" | "U";
    rid: number | null;
    msgid: string | null;
    part_num: number | null;
    type: string | null;
    direction: string | null;
    payload: string;
    bytes: string | null;
}): EgressOp {
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    if (row.row_type === "I") {
        return {
            type: "I",
            msgid: row.msgid as string,
            rid: row.rid as number,
            after: (payload["after"] as number | null) ?? null,
            tokens: Number(payload["tokens"]) || 0,
            typeTag: row.type as string,
            bytes: row.bytes as string,
            role: payload["role"] as string | undefined,
            partNum: row.part_num ?? undefined,
            ts: payload["ts"] as number | undefined,
            sysIn: payload["sysIn"] as string | undefined,
            direction: row.direction === "res" ? "res" : "req",
        };
    }
    if (row.row_type === "U") {
        return {
            type: "U",
            rid: row.rid as number,
            bytes: row.bytes as string,
            role: payload["role"] as string | undefined,
            sysIn: payload["sysIn"] as string | undefined,
        };
    }
    return { type: "D", start: Number(payload["start"]), end: Number(payload["end"]) };
}

/** #9302 fork standardization: regenerate a session's materialized egress_state
 *  by replaying its egress_flow from empty. The state table is a LIVE SNAPSHOT
 *  of the flow (one transaction, two shapes, 7773) — it is never copied or cut
 *  independently of the flow. A fork's point-cut copies the parent's flow
 *  prefix (a contiguous op_seq range, so every I anchor resolves) and then
 *  calls this to rebuild the child's state by I/U/D replay, so the child's
 *  state is by construction a faithful projection of the child's flow: the
 *  serving read (egressStateView) and the twin invariant (state.op_seq ==
 *  MAX(flow I/U op_seq per rid)) both hold without any special-casing.
 *
 *  For a fork the caller has copied the parent's flow prefix VERBATIM (the
 *  parent's op_seq values preserved, no renumbering). The density invariant
 *  (#7574: no gaps, no single-row deletes - the only DELETE FROM egress_flow is
 *  whole-session cleanup) guarantees the prefix is contiguous 1..W, so applying
 *  the ops with firstOpSeq=1 lands each state row back on the parent's op_seq of
 *  the I/U op that last wrote it. If the prefix ever had a gap, the child's twin
 *  check (assertStateTwinOfFlow) throws loudly on the next serving read - never
 *  silent (rule 0). The caller must have cleared the child's egress_state first
 *  (the fork DELETEs it); this builds it from nothing. */
export function rebuildEgressStateFromFlow(db: SqliteDatabase, sessionId: string, nowMs: number): void {
    const rows = db
        .prepare(
            `SELECT op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes
               FROM egress_flow
              WHERE session_id = ?
              ORDER BY op_seq ASC`,
        )
        .all(sessionId) as {
        row_type: "I" | "D" | "U";
        rid: number | null;
        msgid: string | null;
        part_num: number | null;
        type: string | null;
        direction: string | null;
        payload: string;
        bytes: string | null;
    }[];
    if (rows.length === 0) return;
    const ops: EgressOp[] = rows.map(flowRowToOp);
    // applyOpsToState applies the ops straight to egress_state (its `stamped`
    // argument is unused by the function — it applies, it does not read back).
    applyOpsToState(db, sessionId, ops, [], 1, nowMs);
}

/** #9355 op_seq fork: resolve the fork-point watermark (op_seq) from a
 *  client-supplied anchor {rid?, time?}. rid WINS when both are present
 *  (a rid is the ledger's exact one-shot identity; a timestamp only
 *  approximates a position). Returns the op_seq to fork at, or null when
 *  the anchor matches nothing (stale - the caller fails loud, never
 *  silently repositions).
 *
 *  rid -> the message's BIRTH I-op op_seq (the single I row that created
 *  it; a rid is immutable and is never renumbered, #9013). Birth - not the
 *  last write - is the correct watermark: a U edit on the anchor (reasoning
 *  reclaim, a system change) can land at an op_seq ABOVE later tail rows,
 *  so MAX(op_seq WHERE rid) would inflate the watermark past the tail and
 *  leak it into the child (the #9302 review-B1 shape). The birth op_seq is
 *  a clean historical point: flow <= birth reproduces the conversation as
 *  it stood when the anchor arrived, excluding the anchor's own later edits
 *  and everything after it. (To fork at a LATER state, pass a higher
 *  op_seq / time, or fork-to-now.)
 *  time -> MAX(op_seq) of flow rows with created_at <= time. */
export function egressResolveForkOpSeq(
    db: SqliteDatabase,
    sessionId: string,
    anchor: { rid?: number; time?: number },
): number | null {
    if (anchor.rid !== undefined) {
        // Birth I-op: each rid has exactly one I row (immutable, never
        // renumbered). ORDER BY op_seq LIMIT 1 is defensive; the I row is
        // unique per rid in a well-formed ledger.
        const row = db
            .prepare(
                `SELECT op_seq AS m FROM egress_flow
                  WHERE session_id = ? AND rid = ? AND row_type = 'I'
                  ORDER BY op_seq LIMIT 1`,
            )
            .get(sessionId, anchor.rid) as { m: number | null } | undefined;
        return row?.m ?? null;
    }
    if (anchor.time !== undefined) {
        const row = db
            .prepare(
                `SELECT MAX(op_seq) AS m FROM egress_flow
                  WHERE session_id = ? AND created_at <= ?`,
            )
            .get(sessionId, anchor.time) as { m: number | null } | undefined;
        return row?.m ?? null;
    }
    return null;
}

/** #9355 op_seq fork: replay the parent's flow PREFIX (op_seq <= watermark)
 *  into a view - the conversation as it stood at the fork point. Pure
 *  in-memory replay from an empty view (egressReplay); the contiguous prefix
 *  keeps every I's anchor resolvable. This is the IN-MEMORY source for the
 *  fork route's child construction; the DB-level child state is rebuilt
 *  separately by egressForkAtOpSeq. */
export function egressConversationAtOpSeq(
    db: SqliteDatabase,
    sessionId: string,
    watermark: number,
): EgressViewRow[] {
    const rows = db
        .prepare(
            `SELECT op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes
               FROM egress_flow
              WHERE session_id = ? AND op_seq <= ?
              ORDER BY op_seq ASC`,
        )
        .all(sessionId, watermark) as {
        row_type: "I" | "D" | "U";
        rid: number | null;
        msgid: string | null;
        part_num: number | null;
        type: string | null;
        direction: string | null;
        payload: string;
        bytes: string | null;
    }[];
    if (rows.length === 0) return [];
    const ops: EgressOp[] = rows.map(flowRowToOp);
    return egressReplay([], ops, sessionId);
}

/** Write nonce (owner request 2026-12-28, #9612 — the duplicate-write assertion aid).
 *  Every booked message row's bytes JSON carries ONE random number, minted at
 *  the write seam — egressAppendTurnBody stamps each op ONCE, BEFORE the batch
 *  is judged (#9656: stamp first, judge after), so the flow row and the state
 *  row of the same op book byte-identical bytes. Two effects, both aimed at
 *  full writes masked as incremental ones:
 *  - booked rows are never byte-identical: two rows with the same content
 *    still differ in their nonce, so "crafting identical rows" cannot pass
 *    for an incremental append;
 *  - the nonce is a WRITE-TIME identity marker, never content (#9656,
 *    replacing the old read-back tripwire): an incoming op that already
 *    carries one — ledger bytes read back and replayed, a fold source whose
 *    re-render leaked the booked nonce (#9647), or a forged payload — has the
 *    stale nonce FORCE-STRIPPED and a fresh one minted. A read-back write can
 *    therefore never book the nonce it read back: every write carries a fresh
 *    identity, and aligning to the DB's bytes buys the re-writer nothing.
 *    Intercepting booked-rid rewrites is NOT the nonce's job — the one-shot
 *    rid check (I) and the armed U-gate (U) in the record leg are; the stamp
 *    only keeps the identity marker honest.
 *  The nonce is part of the booked bytes and stays there: every read of the
 *  tables (egressStateView, egressConversationAtOpSeq) serves it as booked.
 *  The system row (rid 0) is raw text, not JSON — never stamped; a row whose
 *  bytes are not a JSON object is left as-is (the nonce is a key INSIDE the
 *  JSON, and production message rows always are one). */
// #9682: the write nonce is stamped on every booked row (stampEgressWriteNonce
// below) as an identity marker — a kernel re-render of a booked row comes back
// WITHOUT it, and a nonce-only asymmetry is server-managed metadata, never
// content. (The #8856 comparator that stripped it by name is retired with the
// fold U channel; the nonce stays as the write-side identity stamp.)
const EGRESS_WRITE_NONCE_KEY = "_wn";

function stampEgressWriteNonce(ops: EgressOp[]): void {
    for (const op of ops) {
        // D carries no bytes; head rows are exempt — system (rid 0) is raw
        // text, tools (rid -1, #9801) is verbatim client bytes that must never
        // carry a write nonce (byte fidelity: the served declaration is the
        // client's own, a nonce key would corrupt it).
        if (op.type === "D" || op.rid <= 0) continue;
        let rec: unknown;
        try {
            rec = JSON.parse(op.bytes);
        } catch {
            // Not JSON — there is no object to carry a nonce. Production message
            // rows are always JSON (buildEgressViewRows stringifies the record);
            // non-JSON ledger bytes are corruption, which the read layer already
            // fails loud on — the stamp does not second-guess it.
            continue;
        }
        if (rec === null || typeof rec !== "object" || Array.isArray(rec)) continue;
        const o = rec as Record<string, unknown>;
        // #9656: an incoming nonce is never content — it is a write marker
        // that leaked out of a read-back (a fold source re-rendering ledger
        // bytes, #9647, or a forged payload). Force-strip it and mint a fresh
        // one: the write books a NEW identity, and the nonce it read back
        // never rides along. Booked-rid rewrites are intercepted upstream
        // (the one-shot rid check for I, the armed U-gate for U) — not here.
        delete o[EGRESS_WRITE_NONCE_KEY];
        o[EGRESS_WRITE_NONCE_KEY] = randomInt(1, 2 ** 31);
        op.bytes = JSON.stringify(o);
    }
}

/** Record one turn: ONE transaction (BEGIN IMMEDIATE) that
 *   1. reads the log's cursors,
 *   2. refuses the batch when the log moved since the caller read its
 *      starting point (`guard.baseSeq` = the op_seq the caller's view was
 *      at) — EgressConcurrentWriteError, nothing written;
 *   3. stamps the write nonce — any stale one stripped, a fresh one minted
 *      (#9656: the stamp runs BEFORE the batch is judged),
 *   4. replays the batch on the live view as it is now (refuses a broken
 *      batch),
 *   5. appends the batch to the flow AND applies it in place to the state
 *      (one transaction, two shapes, 7773 — there is no compaction step; a D
 *      deletes its range physically and the flow keeps every row forever).
 * `ops` must be non-empty (the caller returns its own view for an empty
 * diff). Returns the replayed view — the stamped bytes the tables now hold
 * (the stamp precedes the replay, #9656, so the returned view and both
 * tables carry byte-identical bytes). */
export function egressAppendTurn(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressOp[],
    nowMs: number,
    guard: { baseSeq: number },
    nudgeJson?: string | null,
): EgressViewRow[] {
    return db.transaction(() => egressAppendTurnBody(db, sessionId, ops, nowMs, guard, nudgeJson));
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
    nudgeJson?: string | null,
): EgressViewRow[] {
    const seqs = nextSeqs(db, sessionId);
    if (seqs.opSeq - 1 !== guard.baseSeq) {
        throw new EgressConcurrentWriteError(sessionId, guard.baseSeq, seqs.opSeq - 1);
    }
    // #9656: stamp FIRST, judge after — the write nonce is minted (any stale
    // one stripped) BEFORE the one-shot rid check and the replay (the U
    // judgment) run, so both judge the bytes that will actually be booked
    // and no booked nonce can ride in on an incoming op.
    stampEgressWriteNonce(ops);
    const frontier = egressRowHighWater(db, sessionId);
    // #9886: the watermark is a CONSERVATIVE proxy for "already issued" that
    // only holds while rids are issued densely (no gaps). A mid-stream compress
    // fold breaks that: a turn that streamed its first text chunk before the
    // fold fired minted a speculative res rid onto the wire
    // (mintEarlyDeferred -> EgressPendingTurn.resRid); the fold's carrier then
    // YIELDS to that in-flight number (bookEgressCompressFold's inflightRidFloor)
    // and books ABOVE it. The res row must still land ON the cited rid at
    // save() — a number below the watermark that was RESERVED but NEVER ISSUED.
    // So for a rid at/below the watermark, consult the ACTUAL issued set:
    // egress_flow is append-only and holds every rid the session ever issued
    // (retired included — rids are one-shot). A reservation gap (never issued)
    // stands; a true re-issue (already in the flow) is still refused. NOTE
    // (#9886 review): if the turn that minted the reservation is INTERRUPTED
    // before save() books the res row (foldEarly / hard stream error), the gap
    // is PERMANENT — an interrupted turn books nothing by design (#8970). That
    // session then trips the TEST-ONLY "dense from 0" density assertion (#9756
    // assertFlowDense, tests/issue9756-rid-density.test.ts — no production gate
    // reads the flow's rid density) even though it keeps working (the next
    // turn's echo self-heals the tag). Expected for interrupted text-before-
    // compress turns; not a corruption to chase. The query only runs when a suspicious
    // (<= watermark) I op is present — the dense common case (new rids above the
    // watermark) stays a single MAX lookup.
    const suspicious = ops.some((op) => op.type === "I" && op.rid > 0 && op.rid <= frontier);
    if (suspicious) {
        const issued = new Set(
            (db
                .prepare("SELECT DISTINCT rid FROM egress_flow WHERE session_id = ? AND rid > 0")
                .all(sessionId) as { rid: number }[])
                .map((r) => Number(r.rid)),
        );
        for (const op of ops) {
            if (op.type === "I" && op.rid > 0 && op.rid <= frontier && issued.has(op.rid)) {
                throw new EgressStateCorruptError(
                    sessionId,
                    `duplicate row id ${op.rid} (msgid ${op.msgid}) — rids are one-shot; the flow has already issued it`,
                );
            }
        }
    }
    const stamped = egressReplay(egressStateView(db, sessionId), ops, sessionId);
    writeFlowOps(db, sessionId, ops, seqs.opSeq, nowMs, nudgeJson ?? null);
    // #9689 phase A: the nudge (pressure state) changes every turn — persist it
    // to the session_ext fast key in the SAME transaction (atomic with the flow
    // rows). Cold rebuild reads "kstate:nudge" from here; the egress_flow nudge
    // column (stamped on every row above) is the authoritative per-turn history.
    if (nudgeJson != null) {
        db.prepare(
            "INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT (session_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        ).run(sessionId, KSTATE_NUDGE_KEY, nudgeJson, nowMs);
    }
    applyOpsToState(db, sessionId, ops, stamped, seqs.opSeq, nowMs);
    const n = db
        .prepare("SELECT COUNT(*) AS c FROM egress_state WHERE session_id = ?")
        .get(sessionId) as { c: number };
    if (Number(n.c) !== stamped.length) {
        throw new EgressStateCorruptError(sessionId, `state apply diverged: ${Number(n.c)} rows but the stamped view has ${stamped.length}`);
    }
    return stamped;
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
            `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, nudge, created_at)
             SELECT ?, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, nudge, created_at FROM egress_flow WHERE session_id = ?`,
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
