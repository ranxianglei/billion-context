/**
 * The plugin envelope (proposal discussions/7978) — the single id protocol.
 *
 * v5 (2026-11-30, owner critique: text-only entries made every REAL agent
 * session 400 — tool_call/tool messages are the norm for pi/dsh/opencode,
 * the 400 looped forever because the client had no legacy fallback).
 * Entries are now OPENAI WIRE messages: the exact element the client would
 * have shipped in `messages` (string content / parts arrays / tool_calls /
 * tool_call_id / reasoning_content), each carrying its client-stable
 * ELEMENT id. The id granularity is the wire element, not the core row —
 * the kernel splits an element into N core rows and the stage-0 pin
 * algebra derives the sibling `#pN` ids (applyWireMsgIdPin / tryEgressPin —
 * the same scheme the legacy pinned lanes already use, so the server stores
 * what openaiToCore canonicalizes and the client bytes never enter the
 * ledger; the row bytes are server-owned and byte-stable across turns).
 *
 * The server is the ALIGNS-AND-AUTHORIZES side: on a minimal body the
 * conversation is spliced into the wire (create = the entries themselves;
 * append = the ledger's OWN rows up to and including the anchor, rebuilt
 * byte-exact, + the new tail), then flows through the normal openaiToCore
 * + stage-0 pin path. The response carries the ack
 * (`x-bili-ack: <base_rid>`).
 *
 * Two commands:
 *   create — entries = the FULL branch, and ONLY as the session's FIRST
 *            message (owner ruling 2026-12-15 "封死"): the server fences a
 *            create whose session ledger is already non-empty with 400
 *            `envelope_create_not_first` — there is no re-seed of a live
 *            ledger, so a session whose envelope state diverges is spent
 *            (recovery = a new sid), never silently re-converged. No seq;
 *            on the first message the ledger converges to the client ids
 *            (legacy rows retire by diff).
 *   append — anchorId + entries = ONLY the elements since the last ack.
 *            The anchor is the id of the last-acked element — an id,
 *            NOT a re-sent element: the server already owns those rows in
 *            the egress ledger, so re-shipping their bytes every turn
 *            would be pure waste (owner ruling 2026-11-30). The server
 *            looks the anchor id up in the ledger to establish the
 *            position the new tail continues from (the 2×2 pin's overlap
 *            contract — a pure-new list carries no proof of the prefix and
 *            would not pin). Anchor not in the LIVE ledger (never
 *            recorded, or retired by a fold) → 400 `envelope_reanchor`.
 *            If the WHOLE append is a replay (every entry id already in
 *            the ledger — lost ack / retry) it is the same 400. A
 *            diverged session has no create-recovery anymore (2026-12-15
 *            ruling above) — the fault surfaces every turn until the host
 *            mints a new sid.
 *
 * Rulings this file exists to enforce:
 *   P1 (owner 2026-11-29): a stamped session never silently degrades to
 *      content-hash ids. An envelope turn whose entries lack a usable id
 *      FAILS the turn (400) — there is no h_ fallback in this protocol.
 *      (The client-side escape hatch is different: a 400
 *      `envelope_malformed` PERMANENTLY disables the session in the
 *      client's state machine, which then runs the legacy full-resend
 *      lane — an explicit one-way degrade, never a silent h_.)
 *   Ruling 7439-5: the envelope rides the SAME authority seam as the
 *      pinned 2x2 lanes (egressPlane gate + stage-0 pin + op-log record).
 *      It is a transport, not a third identity system — the ledger stores
 *      the client ids exactly as the pinned lanes do today.
 *
 * GATE: egressPlane AND the `pluginEnvelope` rollout (default 0 — the
 * envelope only exists once the egress plane is on; a gate-off server
 * 400s loud on a present field so a drifting client resets to the legacy
 * lane instead of leaking a message-less body upstream).
 */

import type { BiliMessage } from "acp-kernel/wire";
import { log as loggerLog } from "../logger.js";
import { runsOfIds, validateMsgIds, validateRunIds, wirePinGroups } from "../msgid-pin.js";
import { egressPlaneGateOn } from "../knobs.js";
import { featureEnabled } from "../rollout.js";
import { getStore } from "../persist.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import type { EgressBlockSnapshot } from "../storage/egress-block.js";

const ENV_BODY_FIELD = "x_bili_env";
export const ENV_ACK_HEADER = "x-bili-ack";
export const ENV_FAULT_HEADER = "x-bili-env-fault";

type EnvelopeCmd = "create" | "append" | "base";

/** The envelope AFTER parse-time normalization: a "base" handshake (#8753 ③)
 *  is resolved into the create/append it stands for, so everything downstream
 *  (splices, fences, debug) never sees "base". */
type ResolvedEnvelope = Omit<Envelope, "cmd"> & { cmd: "create" | "append" };

/** One entry: the client's stable ELEMENT id + the OpenAI WIRE message
 *  (verbatim — the server never stores client bytes; openaiToCore
 *  canonicalizes downstream and the ledger rows are server-owned). */
interface EnvelopeEntry {
    id: string;
    msg: Record<string, unknown>;
}

export interface Envelope {
    cmd: EnvelopeCmd;
    /** append only: the id of the last-acked element — the server looks it
     *  up in its own ledger (id, not bytes: the anchor rows are never
     *  re-sent). Missing from the live ledger → 400 envelope_reanchor.
     *  Kept for the stage-0 pin handoff (incremental pin is msgid-anchored)
     *  and for a not-yet-upgraded client; the RECONCILIATION anchor is
     *  `anchorRid` (#8716), which every client can echo from the ack. */
    anchorId?: string;
    /** append only (preferred anchor, #8716): the SERVER-ISSUED message
     *  number (rid) of the last-acked element, echoed from the ack's first
     *  field. The ledger reconciliation (anchor check + prefix rebuild)
     *  resolves THIS — universal, because rid is server-dispatched and a
     *  client with no msgid of its own can still anchor. Takes precedence
     *  over `anchorId` when present. */
    anchorRid?: number;
    /** The client's echoed base (owner ruling 2026-12-16 m02371): the base
     *  (last-acked rid) the client saved from a previous response. The server
     *  compares it against its own current base (currentBaseRid); a mismatch
     *  means the client restarted or forked the session → 400
     *  `envelope_base_mismatch` (the session is spent, mint a new sid). Absent
     *  from a not-yet-upgraded client → the check is skipped (additive). */
    base?: number;
    ids: string[];
    /** The wire messages verbatim (element order = branch order). */
    entries: EnvelopeEntry[];
}

const ENV_WIRE_ROLES = new Set(["user", "assistant", "tool"]);
const ENV_MAX_ENTRIES = 8192;

/** Validate an entry as an OpenAI WIRE message (v5). Loud on anything
 *  uncarrable (P1: fail the turn, never record what the ledger cannot
 *  serve back). A v4 core-shaped entry (no `content`) is a
 *  client/server version skew → 400 malformed → the client disables the
 *  session and the legacy lane takes over (self-healing skew). */
function assertWireEntry(m: Record<string, unknown>, i: number, sessionId: string): void {
    const role = m.role;
    if (role === "system" || role === "developer") {
        // System/developer blocks are host runtime state the ledger never
        // stores as a row — they ride the body field `x_bili_system`, never
        // the entries (owner ruling 2026-11-30: entries = conversation rows).
        reject(sessionId, "envelope_malformed", `entry ${i}: system rides x_bili_system, not entries`);
    }
    if (typeof role !== "string" || !ENV_WIRE_ROLES.has(role)) {
        reject(sessionId, "envelope_malformed", `entry ${i}.msg.role is not an OpenAI wire role (user/assistant/tool)`);
    }
    const c = m.content;
    const hasContent = typeof c === "string" || Array.isArray(c);
    // An assistant element may carry ONLY tool_calls (content null/absent);
    // every other element needs its content (string or parts array).
    if (!hasContent && !(role === "assistant" && Array.isArray(m.tool_calls))) {
        reject(sessionId, "envelope_malformed", `entry ${i}: msg must be an OpenAI wire message (content string/parts, or assistant tool_calls) — a core-shaped entry means a client/server version skew`);
    }
}

/** The reject class the lane catch rethrows and the server funnel maps to
 *  a hard 400 (x-bili-env-fault: malformed|reanchor|egress_identity|
 *  chain_anchor_unresolved|create_not_first|required).
 *  `envelope_reanchor` recovery = one create ONLY while the session ledger
 *  is still empty (2026-12-15 ruling: create is the first-message bootstrap
 *  — a diverged session with a non-empty ledger has no recovery, it is
 *  spent); `envelope_malformed` recovery
 *  = the client keeps its ack (#8738) and the fault recurs visibly via
 *  `lastError` — no disable, no legacy lane (retired 2026-12-04). `egress_identity` (#8098: a content-derived id minted into a
 *  host-id session, or a wire id reused for a different message) recovery =
 *  the client keeps its ack (#8738 — no longer forgotten) and re-anchors on a
 *  later turn; nothing is recorded so the ledger is untouched, but a mid-session
 *  `create` is fenced (envelope_create_not_first, 2026-12-15 ruling), so a
 *  non-empty session is spent — only the first message can bootstrap.
 *  `chain_anchor_unresolved` (2026-12-10 owner ruling — previous_response_id
 *  as identity anchor: a declared chain turn whose record would rewrite or
 *  retire ledger rows) recovery = resend the full input without
 *  previous_response_id — the ledger is untouched.
 *  `envelope_required` (#8552): a recordable plugin-mode turn reached the
 *  egress record with NEITHER an x_bili_env envelope NOR the legacy biliMsgIds
 *  carrier — the host id seam bailed and the kernel fell back to a content
 *  hash. This is the CLEAR form of an egress_identity fault whose cause is a
 *  missing id channel (vs. an id that was sent and lost). recovery = the
 *  client must attach an id channel (envelope or biliMsgIds); the ledger is
 *  untouched.
 *  `envelope_create_not_first` (owner ruling 2026-12-15 "封死"): a `create`
 *  arrived for a session whose egress ledger is already non-empty — create
 *  is the FIRST-MESSAGE bootstrap only, and a create on a live ledger would
 *  silently re-seed the conversation source (every retry/fallback path that
 *  fires create after turn 1 lands here). No recovery exists by design: the
 *  session is spent, the host mints a new sid. The ledger is untouched. */
export class EnvelopeRejectError extends Error {
    constructor(public sessionId: string, public fault: "envelope_reanchor" | "envelope_malformed" | "egress_identity" | "chain_anchor_unresolved" | "envelope_required" | "envelope_create_not_first" | "envelope_base_mismatch", detail: string) {
        super(`${sessionId}: ${fault} — ${detail}`);
        this.name = "EnvelopeRejectError";
    }
}

/** The rollout gate: egress plane on AND the pluginEnvelope feature (by
 *  sessionId — one cohort either speaks the envelope or it doesn't). */
export function envelopeGateOn(sessionId: string): boolean {
    void sessionId;
    return egressPlaneGateOn() && featureEnabled("pluginEnvelope");
}

function reject(sessionId: string, fault: "envelope_reanchor" | "envelope_malformed" | "egress_identity" | "chain_anchor_unresolved" | "envelope_required" | "envelope_create_not_first" | "envelope_base_mismatch", detail: string): never {
    throw new EnvelopeRejectError(sessionId, fault, detail);
}

/** #8552 (owner ruling 2026-12-14, "开工"): the egress record's identity
 *  assertion. When a turn FAULTS the host-id gate (EgressIdentityFaultError →
 *  the lane catch maps it to x-bili-env-fault:egress_identity), the fault has
 *  two very different causes and the client's recovery differs:
 *
 *   (a) the turn carried NO client id channel at all — neither an x_bili_env
 *       envelope nor the legacy biliMsgIds carrier. The host id seam bailed and
 *       the kernel fell back to a content hash. This is a MISSING-CHANNEL
 *       problem → 400 `envelope_required` (the clear, actionable form: attach
 *       an id channel). This is the "逼迫出来" forcing function — a client that
 *       silently drops its ids gets a loud, specific fault instead of a generic
 *       identity one.
 *   (b) the turn DID offer a channel (envelope or biliMsgIds) but the id still
 *       did not land → keep `egress_identity` (the harder root-cause case: the
 *       id was lost between client and storage, #8552's open investigation).
 *
 *  The exemption key is "has a client id channel" (envelope OR biliMsgIds), NOT
 *  "must have envelope": the incremental lane re-entry (the server self-stamps
 *  biliMsgIds, src/incremental-lane.ts) and envelope-bail fallback turns (dsh/pi
 *  legacy) therefore keep recording — and keep the egress_identity fault — and
 *  are never 400'd by this assertion. proxy mode (pluginMode:false) is exempt:
 *  an idless proxy client is the legitimate #8514 target (it records under the
 *  server-issued rid), not a contract violation. gate off is exempt: no envelope
 *  contract exists.
 *
 *  Returns silently when the turn is exempt (any channel present, proxy mode,
 *  or gate off) — the caller then throws its original egress_identity fault.
 *  Throws EnvelopeRejectError("envelope_required") ONLY for the missing-channel
 *  plugin-mode case. */
export function assertEnvelopeRequiredForRecord(
    sessionId: string,
    s: { gateOn: boolean; pluginMode: boolean; hasEnvelope: boolean; hasMsgIds: boolean },
    originalDetail: string,
): void {
    if (!s.gateOn) return;
    if (!s.pluginMode) return;
    if (s.hasEnvelope) return;
    if (s.hasMsgIds) return;
    loggerLog("warn", `[envelope][${sessionId}] recordable plugin-mode turn carried NO id channel (no x_bili_env, no biliMsgIds) — 400 envelope_required (host id seam bailed; original egress fault: ${originalDetail})`);
    reject(sessionId, "envelope_required", `recordable plugin-mode turn carried no client id channel (no x_bili_env envelope, no biliMsgIds) — the host id seam bailed and the kernel fell back to a content hash; attach an id channel (original egress fault: ${originalDetail})`);
}

/** Parse + validate the body field. Throws EnvelopeRejectError on any
 *  malformed shape (P1: malformed is a fault, not a degrade). */
export function parseEnvelope(raw: unknown, sessionId: string): ResolvedEnvelope {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) reject(sessionId, "envelope_malformed", "x_bili_env must be an object");
    const o = raw as Record<string, unknown>;
    if (o.v !== 1) reject(sessionId, "envelope_malformed", `unsupported envelope v=${String(o.v)}`);
    if (o.cmd !== "create" && o.cmd !== "append" && o.cmd !== "base") reject(sessionId, "envelope_malformed", `unsupported cmd=${String(o.cmd)}`);
    if (!Array.isArray(o.entries)) reject(sessionId, "envelope_malformed", "entries must be an array");
    const entries = o.entries;
    // An EMPTY tail is an append-only no-op re-ask (2026-12-15 create fence —
    // the client's no-growth retry ships entries:[]; the server rebuilds the
    // acked prefix, records nothing, re-acks). `create` must still carry the branch.
    if (entries.length === 0 && (o.cmd === "create" || o.cmd === "base")) reject(sessionId, "envelope_malformed", `${String(o.cmd)} entries must not be empty`);
    if (entries.length > ENV_MAX_ENTRIES) reject(sessionId, "envelope_malformed", `entries exceed ${ENV_MAX_ENTRIES}`);
    // append carries the anchor (#8716): preferred `anchorRid` — the
    // SERVER-ISSUED message number of the last-acked element, echoed from the
    // ack (universal: works for a client that has no msgid of its own). The
    // legacy `anchorId` (client msgid) is still accepted (stage-0 pin handoff,
    // not-yet-upgraded client). The rows' bytes stay in the server's ledger
    // (owner ruling 2026-11-30: never re-send them).
    if (o.cmd === "append") {
        const hasRid = typeof o.anchorRid === "number" && Number.isInteger(o.anchorRid) && o.anchorRid > 0;
        const hasId = typeof o.anchorId === "string" && o.anchorId.length > 0;
        if (!hasRid && !hasId) reject(sessionId, "envelope_malformed", "append requires anchorRid (server message number) or a non-empty anchorId");
    }
    const ids: string[] = [];
    const kept: EnvelopeEntry[] = [];
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i] as Record<string, unknown> | null;
        if (typeof e !== "object" || e === null) reject(sessionId, "envelope_malformed", `entry ${i} is not an object`);
        const id = e.id;
        // §14 (docs/egress-plane.md:232): msgid is OPTIONAL — an entry the host
        // never gave an id to (opencode V2 tool-result) rides as "" and the server
        // records it under its dispatched rid. A missing/non-string id is still
        // malformed; an EMPTY id is allowed (only this lane opts in).
        if (typeof id !== "string") reject(sessionId, "envelope_malformed", `entry ${i} has no id`);
        const msg = e.msg;
        if (typeof msg !== "object" || msg === null || Array.isArray(msg)) reject(sessionId, "envelope_malformed", `entry ${i}.msg is not an object`);
        assertWireEntry(msg as Record<string, unknown>, i, sessionId);
        ids.push(id);
        kept.push({ id, msg: msg as Record<string, unknown> });
    }
    if (!validateMsgIds(ids, ids.length, true).ok) reject(sessionId, "envelope_malformed", "entry ids failed validation (length/reserved prefix/control chars/duplicate)");
    if (o.base !== undefined && (typeof o.base !== "number" || !Number.isInteger(o.base) || o.base < 0)) reject(sessionId, "envelope_malformed", "base must be a non-negative integer");
    return resolveBaseEnvelope(
        {
            cmd: o.cmd,
            anchorId: typeof o.anchorId === "string" ? o.anchorId : undefined,
            anchorRid: typeof o.anchorRid === "number" && Number.isInteger(o.anchorRid) && o.anchorRid > 0 ? o.anchorRid : undefined,
            base: typeof o.base === "number" && Number.isInteger(o.base) && o.base >= 0 ? o.base : undefined,
            ids,
            entries: kept,
        },
        sessionId,
    );
}

/** Resolve an append anchor to its position in the live view. The anchor is
 *  normally a live ledger row; but a fold may have retired it — preflight
 *  compression relaxes the soft recent-zone under context pressure (#1841/#330)
 *  and can fold the last-acked element into a block. The block's summary
 *  carrier (`acp_summary_<blockId>`) then sits at the fold point and IS the
 *  anchor's new position: the append's tail continues from there (the client's
 *  tail is unchanged). Returns the view index (the anchor row, or its fold
 *  summary), or -1 when the anchor is genuinely absent (never recorded / branch
 *  divergence) — the caller faults `envelope_reanchor`. A corrupt/unavailable
 *  block view degrades to the direct answer; never a false resolution. */
function resolveAnchorIndex(
    st: { egressBlockView?: (sessionId: string) => Map<string, EgressBlockSnapshot> } | null | undefined,
    sessionId: string,
    view: readonly { msgid: string }[],
    anchorId: string,
): number {
    let idx = -1;
    for (let i = 0; i < view.length; i++) if (view[i]!.msgid === anchorId) idx = i;
    if (idx >= 0) return idx;
    // Not a live row: it may have been folded into a block. Resolve the anchor
    // to that block's summary carrier position in the live view.
    if (!st || typeof st.egressBlockView !== "function") return idx;
    let blocks: Map<string, EgressBlockSnapshot>;
    try {
        blocks = st.egressBlockView(sessionId);
    } catch {
        return idx;
    }
    for (const [blockId, snap] of blocks) {
        if (snap.effectiveMessageIds?.includes(anchorId)) {
            const summaryId = `acp_summary_${blockId}`;
            for (let i = view.length - 1; i >= 0; i--) {
                if (view[i]!.msgid === summaryId) return i;
            }
        }
    }
    return idx;
}

/** #8716: resolve an append anchor by its SERVER-ISSUED message number (rid).
 *  A live row carries the rid directly; a fold may have retired it, in which
 *  case the append-only flow log still holds the rid→msgid I-row, and that
 *  msgid resolves to the block's summary carrier exactly like the msgid path.
 *  Returns the view index, or -1 when genuinely absent (caller faults
 *  envelope_reanchor). A store without the rid lookup degrades to the direct
 *  answer — never a false resolution. */
function resolveAnchorIndexByRid(
    st: { egressBlockView?: (sessionId: string) => Map<string, EgressBlockSnapshot>; egressFlowMsgidByRid?: (sessionId: string, rid: number) => string | null } | null | undefined,
    sessionId: string,
    view: readonly { msgid: string; rid?: number }[],
    baseRid: number,
): number {
    let idx = -1;
    for (let i = 0; i < view.length; i++) if (view[i]!.rid === baseRid) idx = i;
    if (idx >= 0) return idx;
    // Not a live row: a fold may have retired it into a block. The flow log is
    // append-only (retired rows' I-ops persist), so the rid→msgid mapping is
    // durable; then reuse the msgid resolver's fold→carrier logic.
    if (!st || typeof st.egressFlowMsgidByRid !== "function") return idx;
    let msgid: string | null;
    try {
        msgid = st.egressFlowMsgidByRid(sessionId, baseRid);
    } catch {
        return idx;
    }
    if (msgid === null || msgid.length === 0) return idx;
    return resolveAnchorIndex(st, sessionId, view, msgid);
}

/** Create fence (owner ruling 2026-12-15 "封死"): `create` is the
 *  FIRST-MESSAGE bootstrap ONLY. A create on a session whose egress ledger
 *  is already non-empty is a re-seed of a live conversation source — the
 *  silent-divergence failure mode every retry/fallback path that fires
 *  create after turn 1 would cause (lost ack → full-branch create → the
 *  ledger quietly converges to the client's branch, dropping whatever the
 *  server had). Hard 400 `envelope_create_not_first`, ledger untouched.
 *  No recovery exists by design: a session that needs one is spent — the
 *  host mints a new sid. Emptiness = the live view has no rows (the
 *  first-message turn has not been recorded yet); an unreadable ledger
 *  cannot prove first-message status and faults the same way (P1: never
 *  guess). The internal re-prepare (#8452) skips this fence exactly like
 *  the replay fence — the turn's FIRST prepare already recorded it. */
export function checkCreateNotFirst(env: Envelope, sessionId: string): void {
    if (env.cmd !== "create") return;
    const st = getStore()?.egressOpLogStore();
    if (!st) reject(sessionId, "envelope_create_not_first", "no egress store — the envelope needs the egress plane");
    let view: readonly { msgid: string }[];
    try {
        view = st.egressStateView(sessionId);
    } catch {
        reject(sessionId, "envelope_create_not_first", "ledger unreadable — first-message status cannot be proven");
        return;
    }
    // The first-message test uses the SAME criterion as buildAck: the egress-
    // system carrier row (rid 0) is NOT conversation — a ledger holding only
    // that row has never carried a message, so a create is still the bootstrap
    // (and buildAck returns undefined for such a view, leaving the client no
    // boundary but `create`). Filtering it keeps fence and ack in lockstep.
    const conversationRows = view.filter((r) => r.msgid !== "egress-system");
    if (conversationRows.length === 0) return; // the session's first message: the bootstrap create
    loggerLog("warn", `[envelope][${sessionId}] create on a non-empty ledger (${conversationRows.length} conversation rows) — 400: create is the first-message bootstrap only, no re-seed of a live ledger`);
    reject(sessionId, "envelope_create_not_first", `create sent after the session's first message: the ledger already holds ${conversationRows.length} conversation row(s) — create is the first-message bootstrap only; the session is spent, mint a new sid`);
}

/** Anchor check (append): the anchor id must be a LIVE ledger row — the
 *  positional proof the new tail continues from. Id lookup, no byte
 *  reship (the server owns the rows). A fold may have retired the anchor into
 *  a block; resolveAnchorIndex then maps it to that block's summary carrier, so
 *  the append continues from the fold point instead of faulting (the
 *  fold-retired-anchor case: a fold retires the message a client anchors to).
 *  Genuinely absent (never recorded / branch divergence) → 400
 *  envelope_reanchor. The client keeps its acked boundary (#8738) and
 *  re-appends — there is no mid-session `create` fallback any more (it is
 *  fenced as `envelope_create_not_first`), so a genuinely diverged branch
 *  stays visibly stuck rather than silently re-seeding. A corrupt/missing
 *  store is the same fault — never guess a position. */
export function checkAppendAnchor(env: Envelope, sessionId: string): void {
    if (env.cmd !== "append" || (env.anchorRid === undefined && env.anchorId === undefined)) return;
    const st = getStore()?.egressOpLogStore();
    if (!st) reject(sessionId, "envelope_reanchor", "no egress store — the envelope needs the egress plane");
    let view: readonly { msgid: string; rid?: number }[];
    try {
        view = st.egressStateView(sessionId);
    } catch {
        reject(sessionId, "envelope_reanchor", "ledger unreadable — re-anchor");
        return;
    }
    // #8716: the rid anchor (echoed from the ack) is authoritative; the legacy
    // msgid anchor is the fallback for a not-yet-upgraded client.
    const resolved = env.anchorRid !== undefined
        ? resolveAnchorIndexByRid(st, sessionId, view, env.anchorRid)
        : resolveAnchorIndex(st, sessionId, view, env.anchorId!);
    if (resolved < 0) {
        const anchorDesc = env.anchorRid !== undefined ? `rid ${env.anchorRid}` : `id ${env.anchorId}`;
        loggerLog("warn", `[envelope][${sessionId}] anchor ${anchorDesc} not in the live ledger (${view.length} rows) — 400, the session is spent (create is fenced)`);
        reject(sessionId, "envelope_reanchor", `anchor not in the live ledger`);
    }
}

/** append's replay fence (the client echoes nothing since the seq was
 *  dropped from the protocol, 2026-11-29; count-granular since #8732): if
 *  EVERY entry id is a live ledger row AND every tail entry count fits the
 *  element's ledger row count, the whole append is a replay (lost ack /
 *  retry) — 400 envelope_reanchor, the client re-syncs by keeping its acked
 *  boundary and re-appending only the new tail (or an empty tail when there
 *  is no growth) — a `create` is fenced on a live ledger, never a silent
 *  re-create. A tail that EXTENDS a live element (more entries than ledger
 *  part rows — e.g. the fn_output items following a reply-time-recorded tool
 *  step) is a new append and passes. Partial drift passes: the content
 *  diff converges it in this turn. A missing store cannot serve the
 *  envelope at all -> the same fault (never guess). */
export function checkAppendReplay(env: Envelope, sessionId: string): void {
    if (env.cmd !== "append") return;
    // An EMPTY tail is a no-op re-ask, not a replay (2026-12-15 create fence —
    // the client's no-growth retry ships entries:[] and records nothing). There
    // is nothing to fence here; the anchor check below still proves the anchor.
    if (env.ids.length === 0) return;
    const st = getStore()?.egressOpLogStore();
    if (!st) reject(sessionId, "envelope_reanchor", "no egress store — the envelope needs the egress plane");
    let view: readonly { msgid: string }[];
    try {
        view = st.egressStateView(sessionId);
    } catch {
        return; // corrupt view — the authority seam hard-fails downstream
    }
    if (view.length === 0) return;
    const live = new Set(view.map((r) => r.msgid));
    let known = 0;
    for (const id of env.ids) if (live.has(id)) known++;
    if (known !== env.ids.length) return; // partial drift — the content diff converges it
    // Every id live is NOT by itself a replay proof once reply-time recording
    // exists (#8732): the reply of a tool step is recorded under the host id
    // while the response completes, so the FOLLOW-UP request's tail re-lists
    // that reply element (its fn_output items ride the same element id) — every
    // id live, yet the tail carries the element's next part rows. The count
    // check is the proof: an element's ledger rows ARE its part ordinals, and
    // the tail's entries take part ordinals 0..tailCount-1, so the tail EXTENDS
    // the element iff tailCount(id) > ledgerRows(id) for some id. When every
    // count fits, the tail adds no part row — a true replay (a lost ack resends
    // the identical tail) — and the fence holds. Fold-retired rows shrink the
    // ledger counts, so a re-append after compaction still extends and passes.
    const tailCounts = new Map<string, number>();
    for (const id of env.ids) tailCounts.set(id, (tailCounts.get(id) ?? 0) + 1);
    const ledgerCounts = new Map<string, number>();
    for (const r of view) ledgerCounts.set(r.msgid, (ledgerCounts.get(r.msgid) ?? 0) + 1);
    for (const [id, tailCount] of tailCounts) {
        if (tailCount > (ledgerCounts.get(id) ?? 0)) return; // extends a live element — a new append
    }
    loggerLog("warn", `[envelope][${sessionId}] replay: all ${env.ids.length} append id(s) already in the ledger with no new part rows — 400, client re-syncs`);
    reject(sessionId, "envelope_reanchor", `append replayed: every entry id is already recorded`);
}

/** The server's CURRENT base for a session: the rid of the LAST non-system
 *  view element IN VIEW ORDER — the same value buildAck returns as the ack's
 *  first field, so the base a client echoes back and the base the server
 *  checks against can never drift apart (one definition). 0 when the ledger
 *  is empty/unreadable (no conversation row carries a rid yet). NOT the max
 *  rid: a fold's summary carrier holds a max rid but sits at the FRONT of the
 *  view (#8718), so the max can belong to a row that is not last. */
export function currentBaseRid(sessionId: string): number {
    const st = getStore()?.egressOpLogStore();
    if (!st) return 0;
    let view: readonly { msgid: string; rid?: number }[];
    try { view = st.egressStateView(sessionId); } catch { return 0; }
    const rows = view.filter((r) => r.msgid !== "egress-system");
    let baseRid = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (typeof r.rid === "number" && r.rid > 0) { baseRid = r.rid; break; }
    }
    return baseRid;
}

/** #8753 ①: read the session's STORED egress base (sessions.egress_base_rid,
 *  written on every ack by buildAck). NULL = never acked (pre-upgrade session,
 *  or no envelope ack yet) — the base-echo check skips on NULL, which is NOT a
 *  fallback: there is simply no stored base to compare against. Reading the
 *  STORED value (not re-deriving from egress_state) is the whole point: a
 *  future retract re-points the base at an earlier message, and the stored
 *  column is the single source of truth. */
function readEgressBase(sessionId: string): number | null {
    const st = getStore()?.egressOpLogStore();
    if (!st) return null;
    try { return st.getEgressBaseRid(sessionId); } catch { return null; }
}

/** Base-echo consistency fence (owner ruling 2026-12-16 m02371: "服务端判断
 *  客户端的base和当前的base不同则400,防止重启复用会话或者fork会话"). The client
 *  saves the base from each response and echoes it on its next request; the
 *  server compares it against the STORED base (sessions.egress_base_rid, #8753
 *  ①). A mismatch means the client's ledger view diverged from the server's —
 *  it restarted with a stale base, or forked the session — so the turn is a
 *  hard 400 `envelope_base_mismatch` and the session is spent (mint a new
 *  sid), never silently re-converged. A client that has not echoed a base yet
 *  (undefined, pre-upgrade) skips the check — the field is additive. A session
 *  with no stored base yet (NULL) also skips — nothing to compare against. */
export function checkBaseMatches(env: Envelope, sessionId: string): void {
    if (env.base === undefined) return;
    const stored = readEgressBase(sessionId);
    if (stored === null) return;
    if (env.base !== stored) {
        loggerLog("warn", `[envelope][${sessionId}] client echoed base ${env.base} but the stored base is ${stored} — 400: the client restarted or forked this session`);
        reject(sessionId, "envelope_base_mismatch", `client base ${env.base} does not match the stored base ${stored} — the session was restarted or forked; the ledger cannot be safely continued, mint a new sid`);
    }
}

/** #8753 ③ — the "base" handshake. A client with NO ack (a fresh process
 *  whose in-memory ack map is empty — first contact after a restart, or a
 *  brand-new attach) cannot shape an append: it has neither a base rid nor a
 *  tail boundary. Instead of minting a create — fenced dead on a non-empty
 *  ledger since 2026-12-15, the exact restart-kills-the-session failure
 *  #8753 removes — it sends its ENTIRE branch as cmd "base" and lets the
 *  server resolve the continuation point IN THE SAME REQUEST (no second
 *  round-trip):
 *    1. empty ledger (no conversation row ever recorded) → this IS the
 *       session's create: rewrite to cmd create, the fence and record path
 *       see a plain create.
 *    2. otherwise the session's base = the STORED base (sessions.
 *       egress_base_rid, #8753 ①); NULL (acked before the column existed)
 *       falls back to the live ledger walk — currentBaseRid, the same
 *       definition buildAck acks with. No base at all on a non-empty ledger
 *       → never guess → 400.
 *    3. the base rid anchors a ROW of the append-only flow
 *       (egressFlowRowsUpToRid — every 'req' row up to the anchor row's
 *       op_seq, fold CARRIER rows excluded by GLOB: the flow never
 *       physically deletes, so retired elements stay in the prefix — they
 *       are positional members of the client's raw (unfolded) branch — but
 *       the server-minted carrier would desync the alignment; review
 *       #8753 F1). The rows group into ELEMENTS: a head row (partNum null)
 *       opens one, its #p part rows append to it — a fan-out element is a
 *       head + its parts, exactly what one host message records.
 *       #8796: the client's branch aligns to those elements through RUNS of
 *       equal ids (runsOfIds): one host message fanned out into N wire items
 *       sharing the step's id (#8732 responses encoding) is ONE run = ONE
 *       element — the old positional scan compared the run's second item
 *       against the next element and 400'd ("diverges at element 2"), the
 *       gate's restart-kills-the-session failure. Each element consumes
 *       min(runLen, rowCount) entries: a run longer than its rows on the
 *       LAST element is the extension form (items that arrived after the
 *       element was recorded ride the tail); a single entry spanning an
 *       element (the multi-block split: 1 entry -> M rows) consumes exactly
 *       that entry. A recorded "" msgid is the idless/orphan/h_-degraded
 *       slot — it matches ANY run id, because those slots carry no
 *       client-observable identity to compare (§14: msgid OPTIONAL).
 *       #8815: alignment is a SUBSEQUENCE, not a positional zip. Host history
 *       is not append-only — plugin injections are superseded and dropped
 *       from the model-visible branch by design — so a recorded element whose
 *       id appears nowhere in the remaining runs was dropped by the host: it
 *       is retired (D rows, below) and the walk resyncs on a later element.
 *       Only a survivor that still exists later in the branch while the
 *       current run differs (insertion/reorder) is divergence.
 *    4. rewrite to a plain append over the remainder (anchorRid = the last
 *       CONSUMED element's last row rid — the base rid unless trailing
 *       elements were dropped, #8815; ids/entries sliced past the cut —
 *       entry-granular, exactly what the client's own shape() would have
 *       sent had it held the ack). The downstream append path — anchor
 *       resolution, replay fence, pin handoff, record, ack — is untouched.
 *       The rewrite carries NO base field: the echo check correctly skips
 *       (the client never had a base to echo).
 *  Never guesses (P1): unreadable ledger, unknown base rid, insertion or
 *  reorder against the recorded prefix, NO recorded element surviving in the
 *  branch, items dropped inside an element, or a middle element running long
 *  (the branch skipped items the ledger moved past) → 400
 *  envelope_base_mismatch; the session is spent, mint a new sid. A dropped
 *  element with a later resync is convergence (#8815): it is retired and the
 *  handshake resolves. A branch ending inside the recorded prefix (trailing
 *  deletions, no resync) still fences — that shape is indistinguishable from
 *  a forked suffix. Anything the host inserted or reordered fails the same
 *  way.
 *  Re-prepare safety (#8452 re-injects the ORIGINAL x_bili_env): the first
 *  prepare's record advanced the stored base to the branch end, so the second
 *  normalization resolves prefix = the WHOLE branch → an empty-tail append →
 *  the replay fence's empty-tail exemption → the full prefix is rebuilt and
 *  re-stamped; the record diff converges to empty and the ack repeats. */
export function resolveBaseEnvelope(env: Envelope, sessionId: string): ResolvedEnvelope {
    if (env.cmd === "create" || env.cmd === "append") return { ...env, cmd: env.cmd };
    const st = getStore()?.egressOpLogStore();
    if (!st) reject(sessionId, "envelope_base_mismatch", "no egress store — cannot resolve the base handshake");
    let view: readonly { msgid: string; rid?: number }[];
    try { view = st.egressStateView(sessionId); } catch { reject(sessionId, "envelope_base_mismatch", "egress ledger unreadable — cannot resolve the base handshake"); }
    const rows = view.filter((r) => r.msgid !== "egress-system");
    if (rows.length === 0) {
        // Empty ledger: nothing was ever recorded — the "base" handshake IS
        // the session's create (first contact). Rewrite so the create fence
        // and the record path see a plain create.
        return { cmd: "create", anchorId: undefined, anchorRid: undefined, base: undefined, ids: env.ids, entries: env.entries };
    }
    // Stored base first (single source of truth, #8753 ①); the live walk is
    // the deploy-transition path for sessions acked before the column
    // existed (NULL). 0 → never guess.
    const baseRid = readEgressBase(sessionId) ?? currentBaseRid(sessionId);
    if (baseRid <= 0) reject(sessionId, "envelope_base_mismatch", "no resolvable base — the ledger has rows but no acked element carries a rid");
    // Same guard-as-neighbors discipline: an unreadable/absent store here is a
    // base_mismatch 400, never a raw TypeError 500 (review #8753 finding 2).
    let prefixRows: { msgid: string; partNum: number | null; rid: number }[] | null;
    try {
        prefixRows = st.egressFlowRowsUpToRid(sessionId, baseRid);
    } catch {
        reject(sessionId, "envelope_base_mismatch", `the recorded prefix up to base rid ${baseRid} could not be read`);
    }
    if (prefixRows === null) reject(sessionId, "envelope_base_mismatch", `base rid ${baseRid} was never recorded in the flow`);
    // Group the recorded rows into elements: a head row (partNum null) opens
    // one; part rows append to the element they belong to. An orphan part row
    // (no head before it in the prefix) defensively opens its own. Each element
    // carries its rid range (#8815: the resolution anchor is the last CONSUMED
    // element's last row, and dropped elements retire by rid range).
    const elements: { msgid: string; rows: number; firstRid: number; lastRid: number }[] = [];
    for (const row of prefixRows) {
        if (row.partNum === null || elements.length === 0) elements.push({ msgid: row.msgid, rows: 1, firstRid: row.rid, lastRid: row.rid });
        else {
            const last = elements[elements.length - 1]!;
            last.rows += 1;
            last.lastRid = row.rid;
        }
    }
    // The anchor-row lookup carries no direction filter (store.ts
    // egressFlowRowsUpToRid), so a rid on a 'res' capture row still resolves
    // to the REQ rows BEFORE it — the prefix groups exactly as it does for a
    // req anchor. elements.length can only be 0 when the anchor rid has no
    // req rows before it at all; that defensive case keeps the whole branch
    // as the tail, anchored on "".
    const runs = runsOfIds(env.ids);
    // #8815: SUBSEQUENCE alignment. Host history is not append-only — plugin
    // injections (mnemonic snapshots, time/ptc notices) are superseded and
    // dropped from the model-visible branch by design, while the flow prefix
    // keeps every recorded row. A recorded element whose id appears NOWHERE
    // in the remaining runs was dropped by the host: retire it (D rows below)
    // and resync on a later element — deletion WITH resync is convergence.
    // A drop with no later resync (the branch ends inside the recorded
    // prefix — truncation/substituted suffix, fork-shaped) still fences.
    // An element
    // that still exists later in the branch while the current run differs is
    // insertion/reorder — divergence, hard 400 as before. The anchor moves to
    // the last CONSUMED element's last row (#8815): anchoring on the base rid
    // would resurrect a dropped trailing element through the append rebuild.
    const runIdCounts = new Map<string, number>();
    for (const r of runs) runIdCounts.set(r.id, (runIdCounts.get(r.id) ?? 0) + 1);
    const elIdCounts = new Map<string, number>();
    for (const e of elements) elIdCounts.set(e.msgid, (elIdCounts.get(e.msgid) ?? 0) + 1);
    const decCount = (m: Map<string, number>, k: string): void => {
        const v = (m.get(k) ?? 0) - 1;
        if (v <= 0) m.delete(k);
        else m.set(k, v);
    };
    let cut = 0;
    let j = 0;
    let consumed = 0;
    let trailingDropped = false;
    let anchorRid = baseRid;
    let anchorId = "";
    const dropped: { start: number; end: number }[] = [];
    for (let i = 0; i < elements.length; i++) {
        const el = elements[i]!;
        decCount(elIdCounts, el.msgid);
        const run: { id: string; from: number; to: number } | undefined = j < runs.length ? runs[j]! : undefined;
        if (el.msgid !== "" && (run === undefined || run.id !== el.msgid)) {
            if (runIdCounts.has(el.msgid)) {
                reject(sessionId, "envelope_base_mismatch", `branch diverges from the recorded prefix at element ${i} (client ${JSON.stringify(run?.id ?? null)} vs server ${JSON.stringify(el.msgid)}) — the session was restarted, forked, or compacted; mint a new sid`);
            }
            dropped.push({ start: el.firstRid, end: el.lastRid });
            trailingDropped = true;
            continue;
        }
        // Recorded "" is the idless/degraded slot: it wildcards any run id
        // (§14 msgid OPTIONAL — the client never guesses an id it lacks) —
        // UNLESS the run belongs to a later recorded element, in which case
        // the "" slot is the dropped one and the run must resync (#8815).
        if (el.msgid === "" && run !== undefined && elIdCounts.has(run.id)) {
            dropped.push({ start: el.firstRid, end: el.lastRid });
            trailingDropped = true;
            continue;
        }
        if (run === undefined) {
            dropped.push({ start: el.firstRid, end: el.lastRid });
            trailingDropped = true;
            continue;
        }
        const runLen = run.to - run.from + 1;
        if (runLen > el.rows) {
            // More entries than recorded rows. On the LAST element this is the
            // extension form (#8732: items arrived after the element was
            // recorded — they ride the tail under the anchor's id). In the
            // MIDDLE it means the branch skipped items the ledger has already
            // moved past: surface it, never silently re-converge.
            if (i < elements.length - 1) {
                reject(sessionId, "envelope_base_mismatch", `element ${i} carries ${runLen} entries but only ${el.rows} were recorded and the branch continues — items were dropped or the branch was tampered with`);
            }
            cut = run.from + el.rows;
        } else if (runLen < el.rows) {
            // Fewer entries than recorded rows. A single entry spanning the
            // element (the multi-block split: 1 entry -> M rows, every lane)
            // is legitimate and consumes exactly that entry. A longer run
            // missing rows means the client dropped items mid-element.
            if (runLen > 1) {
                reject(sessionId, "envelope_base_mismatch", `element ${i} carries ${runLen} entries but ${el.rows} were recorded — items were dropped inside the element`);
            }
            cut = run.from + 1;
        } else {
            cut = run.to + 1;
        }
        consumed += 1;
        trailingDropped = false;
        anchorRid = el.lastRid;
        anchorId = el.msgid;
        decCount(runIdCounts, run.id);
        j += 1;
    }
    if (elements.length > 0 && consumed === 0) {
        // The branch shares NOTHING with the recorded prefix — a forked or
        // foreign session on this sid, never a resolvable handshake (#8815).
        reject(sessionId, "envelope_base_mismatch", `no element of the recorded prefix survives in the branch — the client restarted or forked this session; mint a new sid`);
    }
    if (trailingDropped) {
        // The walk resynced after every tolerated drop EXCEPT trailing ones:
        // the branch ends inside the recorded prefix (truncation, or a
        // substituted suffix — indistinguishable from a fork). Deletion is
        // convergence only WITH a later resync (#8815 boundary); the tail
        // shape keeps the hard fence. Nothing is retired on this path.
        reject(sessionId, "envelope_base_mismatch", `the branch ends inside the recorded prefix at element ${elements.length - 1} — the client restarted or forked this session; mint a new sid`);
    }
    if (dropped.length > 0) {
        // Retire the host-dropped elements through the normal op machinery so
        // the serving prefix and the client's branch agree again (#8815).
        // Only ranges still LIVE in the view are written: a re-prepare of this
        // same request (or a concurrent fold) may already have retired them,
        // and re-issuing a D whose start rid is gone throws — not idempotent.
        // The flow prefix keeps the I rows either way, so a later handshake
        // re-derives the same skips positionally. anchorId keeps "" when the
        // last consumed element is idless (do NOT collapse it to undefined):
        // every pin consumer skips "" (stage0 valid(), anthropic pin path).
        const liveRids = new Set<number>();
        for (const r of view) if (r.rid !== undefined) liveRids.add(r.rid);
        const ops = dropped
            .filter((d) => liveRids.has(d.start) && liveRids.has(d.end))
            .map((d) => ({ type: "D" as const, start: d.start, end: d.end }));
        if (ops.length > 0) {
            try {
                st.egressAppendTurn(sessionId, ops, st.egressStateMaxSeq(sessionId), Date.now());
            } catch {
                reject(sessionId, "envelope_base_mismatch", `the branch dropped ${dropped.length} recorded prefix element(s) but retiring them failed — cannot resolve the base handshake`);
            }
        }
        loggerLog("info", `[envelope][${sessionId}] base handshake: branch dropped ${dropped.length} recorded prefix element(s) — retired ${ops.length} rid range(s) (#8815)`);
    }
    loggerLog("info", `[envelope][${sessionId}] base handshake resolved: base rid ${baseRid}, prefix elements ${elements.length}, recorded rows ${prefixRows.length}, cut ${cut}, tail ${env.entries.length - cut}, dropped ${dropped.length}`);
    return {
        cmd: "append",
        anchorId,
        anchorRid,
        base: undefined,
        ids: env.ids.slice(cut),
        entries: env.entries.slice(cut),
    };
}

/** The ack the response carries: the bare `<base_rid>` (#8753 ④ — the
 *  element-count field is GONE: it was a server observation of the server's
 *  (possibly folded) view that the client only format-validated and never
 *  consumed; the client's tail boundary is its own branch length (#8718), and
 *  #8756's rid-tag rendering supersedes element counting altogether).
 *  base_rid (#8716) is the SERVER-ISSUED message number (rid) of the LAST
 *  non-system view element IN VIEW ORDER — the universal anchor a client echoes
 *  back on its next append (a client with no msgid of its own can still anchor;
 *  rid is dispatched once and never re-issued, so it survives every fold). This
 *  must NOT be the max rid: a fold's summary carrier is a fresh I row (so it
 *  carries a max rid) but lands where the retired run was — usually at the FRONT
 *  of the view — so the max rid can belong to a row that is not last, and
 *  anchoring there would truncate the append's rebuilt prefix to the carrier
 *  alone, silently dropping every live row after it (#8718). */
export function buildAck(sessionId: string): string | undefined {
    const st = getStore()?.egressOpLogStore();
    if (!st) return undefined;
    const view = st.egressStateView(sessionId);
    const rows = view.filter((r) => r.msgid !== "egress-system");
    if (rows.length === 0) return undefined;
    // The anchor is the rid of the LAST element IN VIEW ORDER (so the next
    // append's rebuilt prefix spans the whole view) — currentBaseRid is the
    // single definition (NOT the max rid; a fold carrier can hold the max while
    // sitting at the front of the view, see its doc comment).
    const baseRid = currentBaseRid(sessionId);
    if (baseRid <= 0) return undefined;
    // #8753 ①: persist the base on every successful ack — the client echoes
    // this back on its next request and checkBaseMatches compares against the
    // STORED value (sessions.egress_base_rid), not a re-derived one.
    // The store demonstrably exists here (rows came from it), so a throw is a
    // real write failure — surface it, never swallow silently (review #8753
    // finding 3). Correctness holds either way, never silently wrong: while
    // the stored base is still NULL the echo check skips and the handshake
    // falls back to the live view walk; after a FAILED write on a session
    // that already had one, the echo check compares the client's fresh echo
    // against the stale stored value and 400s envelope_base_mismatch
    // (visible) — the client drops its ack on that fault (review F2) and
    // the next `base` handshake re-aligns from the recorded prefix. A
    // persistently failing write therefore degrades the session to visible
    // fault loops, never to a silent wrong base.
    try {
        st.setEgressBaseRid(sessionId, baseRid);
    } catch (err) {
        loggerLog("warn", `[envelope][${sessionId}] persisting the acked base rid ${baseRid} failed: ${err instanceof Error ? err.message : String(err)} — the echo check will fall back to the live view walk until it succeeds`);
    }
    return `${baseRid}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4-LANE EXTENSION (2026-12-04, owner ruling: 四个协议都接入 — the envelope is
// the single id protocol and it rides ALL FOUR wire lanes, not only openai
// v1; 接入就是接入 — a gate-on session never falls back to the legacy stamp,
// there is no per-turn protocol mixing).
//
// The v5 codec is wire-agnostic by construction: the ledger stores
// server-canonicalized CORES, ids are client-stable element ids, and each
// lane re-canonicalizes its own wire elements through ITS converter
// (openaiToCore / anthropicToCore / googleToCore / responsesToCore). What
// was lane-specific in v1 is only (a) the entry shape check, (b) the
// minimal-body splice, and (c) the pin handoff form — all shared here.
// ─────────────────────────────────────────────────────────────────────────────

export type EnvelopeLane = "openai" | "anthropic" | "google" | "responses";

const ENV_LANE_ROLES: Record<"anthropic" | "google" | "responses", ReadonlySet<string>> = {
    anthropic: new Set(["user", "assistant"]),
    google: new Set(["user", "model"]),
    responses: new Set(["user", "assistant", "system", "developer"]),
};

function isBlockArray(c: unknown): boolean {
    return Array.isArray(c) && c.every((b) => typeof b === "object" && b !== null);
}

/** Lane-aware entry shape validation. openai = the v5 rules (assertWireEntry).
 *  anthropic = the lane's wire message (role user/assistant, content string
 *  OR content-block array — tool_use/thinking blocks ride inside content).
 *  google = a contents item (role user/model, parts array). responses = an
 *  input item — a role message (content string/null/block-array) or a
 *  type-tagged item (function_call / function_call_output / ...); typed
 *  items are accepted leniently because the responsesToCore conversion is
 *  the real screen, and the element-COUNT check (below) is the drop safety
 *  net — an entry that produces no cores 400s as malformed. System/
 *  developer blocks ride `x_bili_system` on EVERY lane, never entries
 *  (entries are conversation rows, owner ruling 2026-11-30). */
function assertLaneWireEntry(m: Record<string, unknown>, lane: EnvelopeLane, i: number, sessionId: string): void {
    if (lane === "openai") {
        assertWireEntry(m, i, sessionId);
        return;
    }
    const role = m.role;
    if (role === "system" || role === "developer") {
        reject(sessionId, "envelope_malformed", `entry ${i}: system rides x_bili_system, not entries`);
    }
    if (lane === "anthropic") {
        if (typeof role !== "string" || !ENV_LANE_ROLES.anthropic.has(role)) {
            reject(sessionId, "envelope_malformed", `entry ${i}.msg.role is not an Anthropic wire role (user/assistant)`);
        }
        const c = m.content;
        if (!(typeof c === "string" || typeof c === "object" || isBlockArray(c))) {
            reject(sessionId, "envelope_malformed", `entry ${i}: msg.content must be a string or a content-block array (Anthropic wire)`);
        }
        return;
    }
    if (lane === "google") {
        if (typeof role !== "string" || !ENV_LANE_ROLES.google.has(role)) {
            reject(sessionId, "envelope_malformed", `entry ${i}.msg.role is not a Google contents role (user/model)`);
        }
        if (!Array.isArray(m.parts)) {
            reject(sessionId, "envelope_malformed", `entry ${i}: msg.parts must be an array (a Google contents item)`);
        }
        return;
    }
    // responses
    const typed = m.type;
    if (typeof role === "string" && ENV_LANE_ROLES.responses.has(role)) {
        const c = m.content;
        if (!(typeof c === "string" || c === null || isBlockArray(c))) {
            reject(sessionId, "envelope_malformed", `entry ${i}: role ${String(role)} items need string/null/block-array content (Responses wire)`);
        }
        return;
    }
    if (typeof typed === "string" && typed.length > 0 && typeof role !== "string") {
        if (typed === "function_call" && typeof m.name !== "string") {
            reject(sessionId, "envelope_malformed", `entry ${i}: a function_call item needs a string name`);
        }
        if (typed === "function_call_output" && typeof m.call_id !== "string") {
            reject(sessionId, "envelope_malformed", `entry ${i}: a function_call_output item needs a string call_id`);
        }
        return; // other typed items pass — the count check is the drop guard
    }
    reject(sessionId, "envelope_malformed", `entry ${i} is not a recognizable Responses input item (role=${String(role)} type=${String(typed)})`);
}

/** Parse + validate on a SPECIFIC lane (the openai overload keeps the v5
 *  behavior; the other three lanes 400'd "OpenAI lane only" in v1 — that
 *  guard is gone, each lane now accepts its own wire's entries). */
export function parseEnvelopeForLane(raw: unknown, lane: EnvelopeLane, sessionId: string): ResolvedEnvelope {
    if (lane === "openai") return parseEnvelope(raw, sessionId);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) reject(sessionId, "envelope_malformed", "x_bili_env must be an object");
    const o = raw as Record<string, unknown>;
    if (o.v !== 1) reject(sessionId, "envelope_malformed", `unsupported envelope v=${String(o.v)}`);
    if (o.cmd !== "create" && o.cmd !== "append" && o.cmd !== "base") reject(sessionId, "envelope_malformed", `unsupported cmd=${String(o.cmd)}`);
    if (!Array.isArray(o.entries)) reject(sessionId, "envelope_malformed", "entries must be an array");
    const entries = o.entries;
    // An EMPTY tail is an append-only no-op re-ask (2026-12-15 create fence —
    // the client's no-growth retry ships entries:[]; the server rebuilds the
    // acked prefix, records nothing, re-acks). `create` must still carry the branch.
    if (entries.length === 0 && (o.cmd === "create" || o.cmd === "base")) reject(sessionId, "envelope_malformed", `${String(o.cmd)} entries must not be empty`);
    if (entries.length > ENV_MAX_ENTRIES) reject(sessionId, "envelope_malformed", `entries exceed ${ENV_MAX_ENTRIES}`);
    if (o.cmd === "append") {
        const hasRid = typeof o.anchorRid === "number" && Number.isInteger(o.anchorRid) && o.anchorRid > 0;
        const hasId = typeof o.anchorId === "string" && o.anchorId.length > 0;
        if (!hasRid && !hasId) reject(sessionId, "envelope_malformed", "append requires anchorRid (server message number) or a non-empty anchorId");
    }
    const ids: string[] = [];
    const kept: EnvelopeEntry[] = [];
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i] as Record<string, unknown> | null;
        if (typeof e !== "object" || e === null) reject(sessionId, "envelope_malformed", `entry ${i} is not an object`);
        const id = e.id;
        if (typeof id !== "string") reject(sessionId, "envelope_malformed", `entry ${i} has no id`);
        const msg = e.msg;
        if (typeof msg !== "object" || msg === null || Array.isArray(msg)) reject(sessionId, "envelope_malformed", `entry ${i}.msg is not an object`);
        assertLaneWireEntry(msg as Record<string, unknown>, lane, i, sessionId);
        ids.push(id);
        kept.push({ id, msg: msg as Record<string, unknown> });
    }
    // #8732: the responses lane declares elements as RUNS of adjacent equal
    // ids — one host message fans out into several wire items (reasoning /
    // message / function_call×N / function_call_output×M all carry the
    // assistant step's id). Per-entry format rules stand; uniqueness applies
    // per DISTINCT run. Other lanes stay 1:1 per item — strict duplicate
    // rejection unchanged.
    if (!(lane === "responses" ? validateRunIds(ids, true) : validateMsgIds(ids, ids.length, true)).ok) {
        reject(sessionId, "envelope_malformed", "entry ids failed validation (length/reserved prefix/control chars/duplicate)");
    }
    if (o.base !== undefined && (typeof o.base !== "number" || !Number.isInteger(o.base) || o.base < 0)) reject(sessionId, "envelope_malformed", "base must be a non-negative integer");
    return resolveBaseEnvelope(
        {
            cmd: o.cmd,
            anchorId: typeof o.anchorId === "string" ? o.anchorId : undefined,
            anchorRid: typeof o.anchorRid === "number" && Number.isInteger(o.anchorRid) && o.anchorRid > 0 ? o.anchorRid : undefined,
            base: typeof o.base === "number" && Number.isInteger(o.base) && o.base >= 0 ? o.base : undefined,
            ids,
            entries: kept,
        },
        sessionId,
    );
}

/** Strip BOTH bili keys from ANY lane body (4-lane): `x_bili_env` is
 *  deleted UNCONDITIONALLY (upstream must never see the bili key — even the
 *  passthrough lanes forward the body verbatim) and a PRESENT field with
 *  the gate off is the same 400 drift fault as the openai lane (a gate-off
 *  install never engages the envelope client, so a present field means
 *  client/server config skew). `x_bili_system` is stripped unconditionally
 *  as well — it is a bili-owned key on any lane in any body shape. Returns
 *  the raw envelope (undefined = absent) + the system text (undefined =
 *  absent/empty). */
export function stripEnvelopeField(parsed: Record<string, unknown>, sessionId: string): { envRaw: unknown; sysText: string | undefined } {
    const present = ENV_BODY_FIELD in parsed;
    const raw = present ? parsed[ENV_BODY_FIELD] : undefined;
    delete parsed[ENV_BODY_FIELD];
    const sysRaw = parsed["x_bili_system"];
    const sysText = typeof sysRaw === "string" && sysRaw.length > 0 ? sysRaw : undefined;
    delete parsed["x_bili_system"];
    if (present && !envelopeGateOn(sessionId)) {
        reject(sessionId, "envelope_malformed", "x_bili_env present while the egress envelope gate is off for this session — the client must not send the envelope here (client/server rollout config drift); retry next turn without the envelope");
    }
    return { envRaw: raw, sysText };
}

/** Append's ledger prefix (the openai splice logic, extracted verbatim —
 *  one source of truth for all four lanes): the anchor ELEMENT's rows are
 *  CONSECUTIVE and share the element msgid (Path A part-rows), so the
 *  prefix spans to its LAST occurrence; rebuild the cores byte-exact; a
 *  folded + converged ledger may carry a non-clean wireIndex range
 *  (converge-inserted summary carrier without index, one-round gap) so
 *  re-stamp contiguously per element. Anchor missing / prefix not
 *  byte-exact → 400 envelope_reanchor — with create now fenced on a
 *  non-empty ledger this is terminal (the session is spent; a new sid is
 *  needed), not the old "one create re-sends the branch" recovery. */
export function rebuildAppendPrefix(sessionId: string, anchorRid: number | undefined, anchorId: string | undefined): { prefix: BiliMessage[]; prefixEls: number } {
    const st = getStore()?.egressOpLogStore();
    const view = st?.egressStateView(sessionId);
    let anchorLast = -1;
    if (view !== undefined) {
        // #8716: the rid anchor (echoed from the ack) is authoritative; the
        // legacy msgid anchor is the fallback for a not-yet-upgraded client.
        anchorLast = anchorRid !== undefined
            ? resolveAnchorIndexByRid(st, sessionId, view, anchorRid)
            : resolveAnchorIndex(st, sessionId, view, anchorId!);
    }
    if (view === undefined || anchorLast < 0) {
        reject(sessionId, "envelope_reanchor", "minimal-body append: anchor not found in the live ledger — the session's envelope is spent (create is fenced on a non-empty ledger); a new sid is needed");
    }
    let prefix = rebuildCoreFromLog(view.slice(0, anchorLast + 1));
    if (prefix === null) {
        reject(sessionId, "envelope_reanchor", "minimal-body append: ledger prefix not byte-exact — the session's envelope is spent (create is fenced on a non-empty ledger); a new sid is needed");
    }
    if (wirePinGroups(prefix) === null) {
        const restampedPrefix: BiliMessage[] = [];
        let idx = 0;
        let prevKey: string | null = null;
        let noneSeq = 0;
        for (const m of prefix) {
            const key = typeof m.wireIndex === "number" ? `w${m.wireIndex}` : `n${++noneSeq}`;
            if (key !== prevKey) {
                idx += 1;
                prevKey = key;
            }
            restampedPrefix.push({ ...m, wireIndex: idx });
        }
        prefix = restampedPrefix;
    }
    const pg = wirePinGroups(prefix);
    return { prefix, prefixEls: pg !== null ? pg.size : prefix.length };
}

/** Re-stamp a tail's wireIndex CONTIGUOUSLY starting at `base`, per ELEMENT
 *  (the lane converter shares one wireIndex across a split element's
 *  sibling cores — per-core stamping would fan one agentic entry out into
 *  separate elements and break the tail count). Mutates + returns. */
export function restampTailCores(tail: BiliMessage[], base: number): BiliMessage[] {
    const restamped = new Map<number, number>();
    for (const m of tail) {
        const wi = typeof m.wireIndex === "number" ? m.wireIndex : 0;
        if (!restamped.has(wi)) restamped.set(wi, base + restamped.size);
        m.wireIndex = restamped.get(wi);
    }
    return tail;
}

/** Element-granular count of a core view (the openai check's rule:
 *  wirePinGroups when the view has split elements, raw length otherwise). */
function envelopeElementCount(msgs: readonly BiliMessage[]): number {
    const g = wirePinGroups(msgs as BiliMessage[]);
    return g !== null ? g.size : msgs.length;
}

/** Count checks + the stage-0 pin handoff for the runStage0 lanes (openai /
 *  responses): create → full list; append → [anchor, ...tail].
 *  prefixEls defined = minimal-body append (the tail count must match
 *  EXACTLY — a mismatch is the branch/ledger structural divergence → 400
 *  reanchor; with create fenced on a non-empty ledger this is terminal,
 *  the session is spent). prefixEls undefined =
 *  full-body append (compat client, tail-ids align by id → ceiling). */
export function envelopePinHandoff(
    env: Envelope,
    msgs: readonly BiliMessage[],
    sessionId: string,
    prefixEls?: number,
): { incomingMsgIds?: string[]; incomingTailIds?: string[] } {
    const elCount = envelopeElementCount(msgs);
    if (env.cmd === "create") {
        if (env.ids.length !== elCount) {
            reject(sessionId, "envelope_malformed", `create: ${env.ids.length} entr(y/ies) != ${elCount} wire element(s) — an entry produced no cores`);
        }
        return { incomingMsgIds: env.ids };
    }
    if (prefixEls !== undefined) {
        const tailEls = elCount - prefixEls;
        if (env.ids.length !== tailEls) {
            reject(sessionId, "envelope_reanchor", `append: ${env.ids.length} entr(y/ies) != ${tailEls} tail element(s) — branch/ledger element structure diverged; the session's envelope is spent (create is fenced on a non-empty ledger), a new sid is needed`);
        }
    } else if (env.ids.length > elCount) {
        reject(sessionId, "envelope_malformed", `append: ${env.ids.length} entr(y/ies) > ${elCount} wire element(s)`);
    }
    return { incomingTailIds: [env.anchorId!, ...env.ids] };
}

// ─────────────────────────────────────────────────────────────────────────────
