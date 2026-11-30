/**
 * The plugin envelope (proposal discussions/7978) — the single id protocol.
 *
 * The plugin client sends its canonical session history IN THE BODY under a
 * bili-owned field (`x_bili_env`): entries are the client's native session
 * messages (core-shaped, the kernel's own message model) each carrying its
 * stable source id. The server is the ALIGNS-AND-AUTHORIZES side: the
 * entries replace the wire `messages` for the kernel/ledger, the stage-0 pin
 * algebra positions the ids against the egress ledger (anchored / re-anchor
 * append), and the response carries the ack (`x-bili-ack: <op_seq>,<count>`)
 * the client echoes on the next append.
 *
 * Two commands:
 *   create — entries = the FULL branch (session bootstrap or re-anchor
 *            recovery). No seq; the ledger converges to the client ids in
 *            one turn (legacy rows retire by diff).
 *   append — anchorId + entries = ONLY the entries since the last ack.
 *            The anchor is the id of the last-acked entry — an id,
 *            NOT a re-sent row: the server already owns that row in the
 *            egress ledger, so re-shipping its bytes every turn would be
 *            pure waste (owner ruling 2026-11-30). The server looks the
 *            anchor id up in the ledger to establish the position the new
 *            tail continues from (the 2×2 pin's overlap contract — a
 *            pure-new list carries no proof of the prefix and would not
 *            pin). Anchor not in the LIVE ledger (never recorded, or
 *            retired by a fold) → 400 `envelope_reanchor`; the client's
 *            recovery is one `create` (full branch), which converges the
 *            ledger in a single turn. If the WHOLE append is a replay
 *            (every entry id already in the ledger — lost ack / retry)
 *            it is the same 400; the client falls back to `create` after
 *            compaction/fork shrink the branch.
 *
 * Rulings this file exists to enforce:
 *   P1 (owner 2026-11-29): a stamped session never silently degrades to
 *      content-hash ids. An envelope turn whose entries lack a usable id
 *      FAILS the turn (400) — there is no h_ fallback in this protocol.
 *   Ruling 7439-5: the envelope rides the SAME authority seam as the
 *      pinned 2x2 lanes (egressPlane gate + stage-0 pin + op-log record).
 *      It is a transport, not a third identity system — the ledger stores
 *      the client ids exactly as the pinned lanes do today.
 *
 * GATE: egressPlane AND the `pluginEnvelope` rollout (default 0 — the
 * envelope only exists once the egress plane is on; a gate-off server
 * strips the field and runs the legacy path, the client then simply never
 * receives an ack and stays in create mode — harmless).
 */

import { log as loggerLog } from "../logger.js";
import { validateMsgIds } from "../msgid-pin.js";
import { egressPlaneGateOn } from "../knobs.js";
import { featureEnabled } from "../rollout.js";
import { getStore } from "../persist.js";

export const ENV_BODY_FIELD = "x_bili_env";
export const ENV_ACK_HEADER = "x-bili-ack";
export const ENV_FAULT_HEADER = "x-bili-env-fault";

type EnvelopeCmd = "create" | "append";

/** One entry: the client's stable id + its native (core-shaped) message. */
interface EnvelopeEntry {
    id: string;
    msg: { id: string; [k: string]: unknown };
}

export interface Envelope {
    cmd: EnvelopeCmd;
    /** append only: the id of the last-acked entry — the server looks it
     *  up in its own ledger (id, not bytes: the anchor row is never
     *  re-sent). Missing from the live ledger → 400 envelope_reanchor. */
    anchorId?: string;
    ids: string[];
    /** Core-shaped messages with the entry id installed — ready for the
     *  kernel (BiliMessage is CoreMessage + optional sidecars). */
    cores: { id: string; [k: string]: unknown }[];
}

const ENV_CORE_ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
const ENV_MAX_ENTRIES = 8192;

/** Canonicalize an entry message to the lane-neutral core shape (the
 *  kernel's renderText/record bytes use `text: string | text-part[]`, not
 *  the client's raw `content`): a plain string content and a single
 *  text-part array collapse to the same bytes — otherwise the same entry
 *  recorded via create (`content`) and via the append wire (`text`) would
 *  differ byte-wise and every re-send churned the row (D+I).
 *
 *  `contentType: "text"` marks the row as an acp-kernel BiliMessage (the
 *  shape openaiToCore produces): WITHOUT it, coreToOpenai silently drops
 *  the row on any ledger→wire round trip (assistant rows read
 *  m.contentType, user rows fall back to m.text) — the minimal-body
 *  append splice AND egress-serve's rebuildOutboundFromLog both invert
 *  ledger rows through coreToOpenai, so the stored bytes must carry it.
 *  Non-text part arrays are REJECTED: the ledger stores one row per entry
 *  id, the wire codecs split multi-part messages into part rows with their
 *  own ids — such an entry can never round-trip back to its id. Text
 *  entries are the protocol scope (discussions/7978).
 */
function canonicalEntryMsg(m: Record<string, unknown>, sessionId: string): Record<string, unknown> {
    const c = m.content;
    const rest = { ...m };
    delete rest.content; // the canonical text is the record — keep one copy
    if (typeof c === "string") return { ...rest, contentType: "text", text: c };
    if (Array.isArray(c) && c.length === 1 && c[0] !== null && typeof c[0] === "object" && (c[0] as { type?: unknown }).type === "text" && typeof (c[0] as { text?: unknown }).text === "string") {
        return { ...rest, contentType: "text", text: (c[0] as { text: string }).text };
    }
    // Non-text parts (image/tool_call arrays): the ledger stores ONE row per
    // entry id, and the wire codecs (openaiToCore/coreToOpenai) split such a
    // message into PART rows — a round trip would reshuffle ids. Reject
    // instead of recording an un-invertible row (P1: fail the turn, never
    // write what the ledger cannot serve back).
    // Non-text part arrays (image/tool parts): the ledger stores ONE row per
    // entry id, but the wire codecs (openaiToCore/coreToOpenai) split such a
    // message into PART rows with their own ids — the entry id could never
    // come back through a round trip. Reject instead of recording a row the
    // ledger cannot serve back (P1: fail the turn, never write un-invertible
    // bytes). Text entries are the protocol scope (discussions/7978).
    if (Array.isArray(c)) reject(sessionId, "envelope_malformed", "entry content must be a string or a single text part (image/tool part arrays are not supported by the envelope)");
    // Non-text part arrays (image/tool parts): the ledger stores ONE row per
    // entry id, but the wire codecs (openaiToCore/coreToOpenai) split such a
    // message into PART rows with their own ids — a round trip would
    // reshuffle ids and the entry id could never come back. Reject instead
    // of recording an un-invertible row (P1: fail the turn, never write what
    // the ledger cannot serve back). Text entries are the protocol scope.
    if (Array.isArray(c)) reject(sessionId, "envelope_malformed", "entry content with non-text parts is not supported (image/tool part arrays) — text entries only");
    return { ...rest, contentType: "text", text: "" };
}

/** The reject class the lane catch rethrows and the server funnel maps to
 *  a hard 400 (x-bili-env-fault: reanchor) — the client's only recovery is
 *  a `create` re-send. Never degrades to the legacy path: a half-aligned
 *  ledger is worse than a one-turn 400. */
export class EnvelopeRejectError extends Error {
    constructor(public sessionId: string, public fault: "envelope_reanchor" | "envelope_malformed", detail: string) {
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

function reject(sessionId: string, fault: "envelope_reanchor" | "envelope_malformed", detail: string): never {
    throw new EnvelopeRejectError(sessionId, fault, detail);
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
    // append carries the anchor id (id-only — the row's bytes stay in the
    // server's ledger; owner ruling 2026-11-30: never re-send it).
    if (o.cmd === "append") {
        if (typeof o.anchorId !== "string" || o.anchorId.length === 0) reject(sessionId, "envelope_malformed", "append requires a non-empty anchorId");
    }
    const ids: string[] = [];
    const cores: EnvelopeEntry["msg"][] = [];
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
        const m = msg as Record<string, unknown>;
        if (typeof m.role !== "string" || !ENV_CORE_ROLES.has(m.role)) reject(sessionId, "envelope_malformed", `entry ${i}.msg.role is not a core role`);
        // System/developer blocks are host runtime state the ledger never
        // stores as a row — they ride the body field `x_bili_system`, never
        // the entries (owner ruling 2026-11-30: entries = conversation rows).
        if (m.role === "system" || m.role === "developer") reject(sessionId, "envelope_malformed", `entry ${i}: system rides x_bili_system, not entries`);
        ids.push(id);
        // The entry id IS the message identity — install it on the core so
        // the kernel, the pin and the op-log all see one id; the shape is
        // canonicalized (see canonicalEntryMsg) so re-sends are byte-stable.
        cores.push(Object.assign({}, canonicalEntryMsg(m, sessionId), { id }));
    }
    if (!validateMsgIds(ids, ids.length).ok) reject(sessionId, "envelope_malformed", "entry ids failed validation (length/reserved prefix/control chars/duplicate)");
    return { cmd: o.cmd, anchorId: typeof o.anchorId === "string" ? o.anchorId : undefined, ids, cores };
}

/** Anchor check (append): the anchor id must be a LIVE ledger row — the
 *  positional proof the new tail continues from. Id lookup, no byte
 *  reship (the server owns the row). Not found (never recorded, or
 *  retired by a fold) → 400 envelope_reanchor: one `create` re-sends the
 *  full branch and the ledger converges in one turn. A corrupt/missing
 *  store is the same fault — never guess a position. */
export function checkAppendAnchor(env: Envelope, sessionId: string): void {
    if (env.cmd !== "append" || env.anchorId === undefined) return;
    const st = getStore()?.egressOpLogStore();
    if (!st) reject(sessionId, "envelope_reanchor", "no egress store — the envelope needs the egress plane");    let view: readonly { msgid: string }[];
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

/** The ack the response carries: `<op_seq>,<non-system row count>`. The
 *  count is the client's branch offset for the next append (slice from
 *  it); the seq is a server observation for logs/dbg tables (the client
 *  does not echo it). */
export function buildAck(sessionId: string): string | undefined {
    const st = getStore()?.egressOpLogStore();
    if (!st) return undefined;
    const seq = st.egressStateMaxSeq(sessionId);
    if (seq <= 0) return undefined;
    const view = st.egressStateView(sessionId);
    let count = 0;
    for (const r of view) if (r.msgid !== "egress-system") count++;
    return `${seq},${count}`;
}
