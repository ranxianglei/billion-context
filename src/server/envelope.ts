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
 * (`x-bili-ack: <op_seq>,<element count>`).
 *
 * Two commands:
 *   create — entries = the FULL branch (session bootstrap or re-anchor
 *            recovery). No seq; the ledger converges to the client ids in
 *            one turn (legacy rows retire by diff).
 *   append — anchorId + entries = ONLY the elements since the last ack.
 *            The anchor is the id of the last-acked element — an id,
 *            NOT a re-sent element: the server already owns those rows in
 *            the egress ledger, so re-shipping their bytes every turn
 *            would be pure waste (owner ruling 2026-11-30). The server
 *            looks the anchor id up in the ledger to establish the
 *            position the new tail continues from (the 2×2 pin's overlap
 *            contract — a pure-new list carries no proof of the prefix and
 *            would not pin). Anchor not in the LIVE ledger (never
 *            recorded, or retired by a fold) → 400 `envelope_reanchor`;
 *            the client's recovery is one `create` (full branch), which
 *            converges the ledger in a single turn. If the WHOLE append is
 *            a replay (every entry id already in the ledger — lost ack /
 *            retry) it is the same 400; the client falls back to `create`
 *            after compaction/fork shrink the branch.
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

import { log as loggerLog } from "../logger.js";
import { validateMsgIds, wireElementIds } from "../msgid-pin.js";
import { egressPlaneGateOn } from "../knobs.js";
import { featureEnabled } from "../rollout.js";
import { getStore } from "../persist.js";

export const ENV_BODY_FIELD = "x_bili_env";
export const ENV_ACK_HEADER = "x-bili-ack";
export const ENV_FAULT_HEADER = "x-bili-env-fault";

type EnvelopeCmd = "create" | "append";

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
     *  re-sent). Missing from the live ledger → 400 envelope_reanchor. */
    anchorId?: string;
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
 *  a hard 400 (x-bili-env-fault: malformed|reanchor|egress_identity).
 *  `envelope_reanchor` recovery = one create; `envelope_malformed` recovery
 *  = the client permanently disables the session (legacy lane) — see the v5
 *  header. `egress_identity` (#8098: a content-derived id minted into a
 *  host-id session, or a wire id reused for a different message) recovery =
 *  forget the ack, next turn re-sends `create` — the ledger is untouched. */
export class EnvelopeRejectError extends Error {
    constructor(public sessionId: string, public fault: "envelope_reanchor" | "envelope_malformed" | "egress_identity", detail: string) {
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

function reject(sessionId: string, fault: "envelope_reanchor" | "envelope_malformed" | "egress_identity", detail: string): never {
    throw new EnvelopeRejectError(sessionId, fault, detail);
}

/** Strip the bili key from a NON-openai lane body and fail loud if it was
 *  present. The envelope rides ONLY the openai lane (v1 scope — the three
 *  other lanes render vendor families the envelope has no codec for, and a
 *  message-less minimal body relayed verbatim upstream is a 400 the client
 *  cannot distinguish from a model failure — the gate-e1416 field mode).
 *  The field is deleted UNCONDITIONALLY (upstream must never see the bili
 *  key) and a present field is a 400 in both gate states, mirroring the
 *  openai lane's drift semantics. */
export function envelopeLaneGuard(parsed: Record<string, unknown>, sessionId: string): void {
    const envPresent = ENV_BODY_FIELD in parsed;
    if (envPresent) delete parsed[ENV_BODY_FIELD];
    if (!envPresent) return;
    if (!envelopeGateOn(sessionId)) {
        reject(sessionId, "envelope_malformed", "x_bili_env present while the egress envelope gate is off — client/server rollout config drift");
    }
    reject(sessionId, "envelope_malformed", "x_bili_env is only accepted on the OpenAI lane (v1)");
}

/** Parse + validate the body field. Throws EnvelopeRejectError on any
 *  malformed shape (P1: malformed is a fault, not a degrade). */
export function parseEnvelope(raw: unknown, sessionId: string): Envelope {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) reject(sessionId, "envelope_malformed", "x_bili_env must be an object");
    const o = raw as Record<string, unknown>;
    if (o.v !== 1) reject(sessionId, "envelope_malformed", `unsupported envelope v=${String(o.v)}`);
    if (o.cmd !== "create" && o.cmd !== "append") reject(sessionId, "envelope_malformed", `unsupported cmd=${String(o.cmd)}`);
    if (!Array.isArray(o.entries)) reject(sessionId, "envelope_malformed", "entries must be an array");
    const entries = o.entries;
    if (entries.length === 0) reject(sessionId, "envelope_malformed", "entries must not be empty");
    if (entries.length > ENV_MAX_ENTRIES) reject(sessionId, "envelope_malformed", `entries exceed ${ENV_MAX_ENTRIES}`);
    // append carries the anchor id (id-only — the rows' bytes stay in the
    // server's ledger; owner ruling 2026-11-30: never re-send them).
    if (o.cmd === "append") {
        if (typeof o.anchorId !== "string" || o.anchorId.length === 0) reject(sessionId, "envelope_malformed", "append requires a non-empty anchorId");
    }
    const ids: string[] = [];
    const kept: EnvelopeEntry[] = [];
    for (let i = 0; i < entries.length; i++) {
        const e = entries[i] as Record<string, unknown> | null;
        if (typeof e !== "object" || e === null) reject(sessionId, "envelope_malformed", `entry ${i} is not an object`);
        const id = e.id;
        // P1: no content-hash fallback in this protocol — a missing/bad id
        // fails the turn instead of minting an h_ the client can never
        // align to.
        if (typeof id !== "string" || id.length === 0) reject(sessionId, "envelope_malformed", `entry ${i} has no id`);
        const msg = e.msg;
        if (typeof msg !== "object" || msg === null || Array.isArray(msg)) reject(sessionId, "envelope_malformed", `entry ${i}.msg is not an object`);
        assertWireEntry(msg as Record<string, unknown>, i, sessionId);
        ids.push(id);
        kept.push({ id, msg: msg as Record<string, unknown> });
    }
    if (!validateMsgIds(ids, ids.length).ok) reject(sessionId, "envelope_malformed", "entry ids failed validation (length/reserved prefix/control chars/duplicate)");
    return { cmd: o.cmd, anchorId: typeof o.anchorId === "string" ? o.anchorId : undefined, ids, entries: kept };
}

/** Anchor check (append): the anchor id must be a LIVE ledger row — the
 *  positional proof the new tail continues from. Id lookup, no byte
 *  reship (the server owns the rows). Not found (never recorded, or
 *  retired by a fold) → 400 envelope_reanchor: one `create` re-sends the
 *  full branch and the ledger converges in one turn. A corrupt/missing
 *  store is the same fault — never guess a position. */
export function checkAppendAnchor(env: Envelope, sessionId: string): void {
    if (env.cmd !== "append" || env.anchorId === undefined) return;
    const st = getStore()?.egressOpLogStore();
    if (!st) reject(sessionId, "envelope_reanchor", "no egress store — the envelope needs the egress plane");
    let view: readonly { msgid: string }[];
    try {
        view = st.egressStateView(sessionId);
    } catch {
        reject(sessionId, "envelope_reanchor", "ledger unreadable — re-anchor");
        return;
    }
    const live = new Set(view.map((r) => r.msgid));
    if (!live.has(env.anchorId)) {
        loggerLog("warn", `[envelope][${sessionId}] anchor ${env.anchorId} not in the live ledger (${view.length} rows) — 400, client re-creates`);
        reject(sessionId, "envelope_reanchor", `anchor id not in the live ledger`);
    }
}

/** append's replay fence (the client echoes nothing since the seq was
 *  dropped from the protocol, 2026-11-29): if EVERY entry id is already a
 *  live ledger row, the whole append is a replay (lost ack / retry) —
 *  400 envelope_reanchor, the client re-syncs (its next turn re-acks from
 *  the ledger count or re-creates). Partial drift passes: the content
 *  diff converges it in this turn. A missing store cannot serve the
 *  envelope at all -> the same fault (never guess). */
export function checkAppendReplay(env: Envelope, sessionId: string): void {
    if (env.cmd !== "append") return;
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
    if (known === env.ids.length) {
        loggerLog("warn", `[envelope][${sessionId}] replay: all ${env.ids.length} append id(s) already in the ledger — 400, client re-syncs`);
        reject(sessionId, "envelope_reanchor", `append replayed: every entry id is already recorded`);
    }
}

/** The ack the response carries: `<op_seq>,<non-system ELEMENT count>`.
 *  The count is the element-granular view size (Path A part-rows share one
 *  element msgid — wireElementIds collapses them) including the fold-
 *  summary carrier; the client aligns by ANCHOR ID, not by count (the
 *  current SDK reads only the seq — the count is a server observation). */
export function buildAck(sessionId: string): string | undefined {
    const st = getStore()?.egressOpLogStore();
    if (!st) return undefined;
    const seq = st.egressStateMaxSeq(sessionId);
    if (seq <= 0) return undefined;
    const view = st.egressStateView(sessionId);
    const rows = view.filter((r) => r.msgid !== "egress-system");
    return `${seq},${wireElementIds(rows.map((r) => r.msgid)).length}`;
}
