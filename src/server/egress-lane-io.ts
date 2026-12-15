// #7398 all-lanes (ruling 7439-4) + 7439-5: the egress plane's authority
// seam — ONE implementation shared by all four lanes. This replaced two
// tracks: the OpenAI lane carried the full mechanism inline in
// prepare-openai.ts while the other wires got a reduced
// `authorityLaneTurn` (no probe, no latch). Both are gone; every lane now
// calls resolveEgressAuthority + a record step below.
//
// Ruling 7439-5: for egress-on sessions the server flow is the SOLE
// content authority. The client's resend is — after turn 1 — an
// identity/order channel (the probe) and the byte source for NEW
// messages only.
//
// #8312 (the table-as-input-domain flip): ALL FOUR LANES now resolve
// PRE-kernel — the kernel's INPUT is the flow's bytes for existing rows
// plus the client's fresh tail (the swap below), and the kernel's OUTPUT
// is what gets recorded. Anthropic/Responses/Google used to sit
// post-kernel (the kernel ate client bytes and the swap only shaped the
// outbound); that asymmetry is gone.
//
// Two phases:
//   1. resolveEgressAuthority — pre-kernel in every lane. Sets the
//      `egressAuthority` latch (KDD#23 benefit chain), hard-fails
//      (EgressAuthorityRejectError + `egressFlowUnreadable` latch) when
//      there is NO healthy flow point, and classifies the turn:
//        bootstrapping — empty flow (turn-1 cold start): client bytes are
//                        the content source EXACTLY ONCE;
//        swapped       — existing rows carry flow bytes, fresh rows stay
//                        client bytes;
//        legacy        — probe failed (client did not echo the server
//                        conversation) or the view did not rebuild: the
//                        flow is NOT advanced this turn, client bytes
//                        ride outbound, re-attempt next turn.
//   2. record — recordEgressTurnSafely for the four lanes (records the
//      kernel's OUTPUT, returns the stamped view for serve-from-log;
//      ORDER MATTERS: record BEFORE any serve-from-log — the served view
//      must contain THIS turn's row; serving before recording hands back
//      last turn's view and the flow freezes on a zero-op diff, review
//      7439-deviations P1-1). recordAuthorityTurn stays for the
//      record-only callers (the responses fast path in handle.ts: never
//      swaps, only lands the fresh tail, armed=false). legacy skips the
//      record entirely (never advance the flow with untrusted bytes).
//
// The system row lives INSIDE the recorded view (type "system") but is
// excluded from the served core — each lane builds its own system block
// live (prefix-cache anchor), exactly like the OpenAI lane. Callers pass
// the lane's OUTBOUND system text (post-injection), so system drift is
// visible as a +U op on that row.
//
// Rollout gate (egressPlane, default 0 — opt-in per owner ruling 2026-11-24) and each lane's arming condition
// are owned by the caller.

import { recoverEgressBase, recordEgressTurn, EgressAuthorityRejectError, EGRESS_SYSTEM_MSGID, sanitizeEgressIdentityMetadata, buildEgressViewRows, EgressIdentityFaultError, EgressChainAnchorError, EgressInvariantFaultError, type EgressIdentityInput, type EgressOpLogStore } from "../storage/egress-record.js";
import type { EgressBlockLedgerInput } from "../storage/egress-block.js";
import { EgressConcurrentWriteError, diffEgressView, EGRESS_H_ROOT_RE } from "../storage/egress-state.js";
import { assertEnvelopeRequiredForRecord, EnvelopeRejectError } from "./envelope.js";
import { egressPlaneGateOn } from "../knobs.js";
import { log as loggerLog } from "../logger.js";
import { outputBudgetField, readOutputBudget } from "./budget.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { getStore } from "../persist.js";
import type { EgressViewRow } from "../storage/egress-state.js";
import type { BiliMessage } from "acp-kernel/wire";
import { acpTag, classifyType, defaultCountTokens, indexToRef, thinkingTokenValue } from "acp-kernel";
import { elementOfCore, renderCoreId } from "../msgid-pin.js";
import type { Session } from "../session.js";

type LaneLog = (level: string, msg: string) => void;

/** Ruling 7439-5 identity/order channel + divergence sampler.
 *
 * Part 1 ORDER: every client id that exists in the server view must appear
 * in server-view order (append-only + client-side folding contract; a
 * reorder means the client is not echoing the server's conversation → the
 * turn degrades to legacy). Part 2 DIVERGENCE: up to 8 sampled rows compare
 * contentType + text length + (short, ≤32KB) exact text. A mismatch does NOT
 * fail the probe — the seam keeps server bytes regardless of what the client
 * sent; sampling only LOGS the divergence event (ruling: 记日志 + 警告,
 * 内容跟服务端, 出站自然收敛). */
export function egressAuthorityProbe(
    base: readonly BiliMessage[],
    client: readonly BiliMessage[],
    sessionId: string,
    log: (level: string, msg: string) => void,
): boolean {
    // id -> every base index carrying it, in order. A server-issued identity lane
    // (#8514/#8716) records tool results and idless conversations with the
    // placeholder id "" — several rows legitimately share one id, so a single
    // first-index map cannot key them (opencodeeg 2026-12-15).
    const basePositions = new Map<string, number[]>();
    base.forEach((m, i) => {
        const positions = basePositions.get(m.id);
        if (positions) positions.push(i);
        else basePositions.set(m.id, [i]);
    });
    // Part 1 ORDER: all client ids that exist in the server view must appear in
    // server-view order (append-only + client-side fold contract; reordering
    // means the client is not echoing the server's conversation → that turn
    // degrades to legacy). Match the Nth client row of an id against the Nth base
    // row of that id (occurrence-aware, like the #8351 structural pass below): a
    // first-wins index collapses every "" row onto the FIRST base index, so an
    // in-order echo of two "" rows matches the same index twice and reads as a
    // reorder (i <= cursor) — the probe fails and the flow freezes forever. A
    // client row beyond the base's occurrence count for that id is fresh content,
    // not an echo, and passes through unchecked.
    const nextOccurrence = new Map<string, number>();
    let cursor = -1;
    for (const c of client) {
        const positions = basePositions.get(c.id);
        if (!positions) continue;
        const occurrence = nextOccurrence.get(c.id) ?? 0;
        if (occurrence >= positions.length) continue;
        const i = positions[occurrence];
        if (i <= cursor) return false;
        nextOccurrence.set(c.id, occurrence + 1);
        cursor = i;
    }
    let diverged = 0;
    const step = Math.max(1, Math.floor(client.length / 8));
    for (let i = 0; i < client.length; i += step) {
        const c = client[i];
        const positions = basePositions.get(c.id);
        if (!positions) continue;
        const b = base[positions[0]];
        const ct = typeof c.text === "string" ? c.text : "";
        const bt = typeof b.text === "string" ? b.text : "";
        if (c.contentType !== b.contentType || ct.length !== bt.length || (ct.length <= 32768 && ct !== bt)) diverged++;
        if (diverged >= 4) break;
    }
    if (diverged > 0) {
        log("warn", `[${sessionId}] egress-authority divergence: ${diverged} sampled row(s) differ client-vs-server — server bytes win (client edits do not stick until the egress update API exists; discussions/7439 ruling 5)`);
    }
    return true;
}

export interface EgressAuthorityOutcome {
    /** This turn's flow point (possibly empty = bootstrap) — passed to
     * recordAuthorityTurn as the diff `prev`. */
    base: EgressViewRow[];
    /** op_seq the base was read at. recordEgressTurn refuses to append when
     * the log has moved past it since (two requests on one session). */
    baseSeq: number;
    /** Empty flow (turn-1 cold start): client bytes are the content source
     * exactly once. */
    bootstrapping: boolean;
    /** Flow-swapped core the lane must serve, or null = the lane keeps its
     * own core. */
    swappedCore: BiliMessage[] | null;
    /** The core recordAuthorityTurn writes this turn, or null = the flow is
     * NOT advanced (legacy turn, or a record-only turn whose log is
     * unreadable). */
    recordCore: BiliMessage[] | null;
}

/** #7574: the ONE arming rule of the authority seam. The server log may
 * replace the conversation only when (a) the plane is on for this install,
 * (b) the request is a plugin-lane turn, (c) that lane's msgid pin
 * succeeded (ids are stable, so "same id = same row" holds) and (d) the
 * request is not a side request (title generation and the other small
 * utility calls share the session's history but are not the conversation).
 * The OpenAI lane always used this rule; the anthropic / responses /
 * google lanes armed on (a) alone, so an unpinned turn or a plain-proxy
 * session could have its conversation replaced by the log. A turn that is
 * not armed is still recorded (the log doubles as the pin ledger). */
export function egressAuthorityArmed(input: { pluginMode: boolean; pinned: boolean; sideRequest: boolean }): boolean {
    return egressPlaneGateOn() && input.pluginMode && input.pinned && !input.sideRequest;
}

/** #8351: structural identity key for a WIRE message (BiliMessage). Positional
 *  wire ids (`m2#p1`) are a display detail: dropping a volatile reasoning part
 *  re-numbers its siblings and made the old id map bind a text row to a tool
 *  row. Tool rows use their unique toolCallId; non-tool rows use the element,
 *  whether it is currently split into parts, and its contentType. Rows in one
 *  group pair by arrival order, preferring a byte-identical row in the diff.
 *  A removed reasoning part therefore leaves every text and tool key unchanged,
 *  while a single row becoming parts changes shape and remains D+I as required
 *  by #8098-13. Split means an explicit `#pN` marker, not merely multiple rows
 *  colliding on one element id. */
function biliStructKeys(msgs: readonly BiliMessage[]): string[] {
    const elements = new Map<string, BiliMessage[]>();
    for (const message of msgs) {
        const element = elementOfCore(message.id).element;
        const existing = elements.get(element);
        if (existing) existing.push(message);
        else elements.set(element, [message]);
    }
    const shapeByElement = new Map<string, string>();
    for (const [element, messages] of elements) {
        shapeByElement.set(element, messages.some((message) => elementOfCore(message.id).ordinal > 0) ? "split" : "single");
    }
    return msgs.map((message) => {
        const element = elementOfCore(message.id).element;
        const toolCallId = typeof message.toolCallId === "string" && message.toolCallId.length > 0
            ? message.toolCallId
            : null;
        if (toolCallId !== null) return `${element}\u0000tool\u0000tc:${toolCallId}`;
        const contentType = message.contentType ?? "text";
        const shape = shapeByElement.get(element) ?? "single";
        return `${element}\u0000${shape}\u0000ct:${contentType}`;
    });
}

/** The side-request signal the seam understands on every wire: an output
 * budget of at most 200 tokens (the same line isSideRequest and the OpenAI
 * lane's isTitleGen use). */
export function egressTinyBudget(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const field = outputBudgetField(parsed);
    if (field === null) return false;
    const value = readOutputBudget(parsed as Record<string, unknown>, field);
    return typeof value === "number" && value > 0 && value <= 200;
}

/** #7664 (PR-A): the in-memory kernel block set for the egress block ledger.
 *  The lane passes it to recordAuthorityTurn / the inline recordEgressTurn
 *  call so the block tables get their per-turn diff (the unified-leg recorder
 *  never runs for these sessions).
 *
 *  #8453: record-only egress sessions — proxy-mode clients with no pluginMode
 *  (e.g. codex), never armed, never latched — fold too, and their fold state
 *  must survive a cold resume. Pre-#8452 the gate was OFF by default and the
 *  legacy `blocks` table carried those folds; #8452 (gate ON) dropped that
 *  table (KDD #25) while this ledger stayed latch-gated, so a record-only
 *  fold was persisted NOWHERE → cold resume replayed raw (#3573, "0 block(s)")
 *  and the folded summary vanished from the wire (e2e-codex-persona launcher
 *  mode). Recording AND the block-ledger consumption inside recordEgressTurn
 *  are already gated on egressPlaneGateOn(), so widening this to every
 *  egress-on install is safe: the armed-only freeze/invariant gates live
 *  inside recordEgressTurn keyed on args.armed (#8098 — record-only turns keep
 *  the permissive diff), not here. The cold-load read path rebuilds blocks for
 *  ANY session with flow rows (shadow.ts egressOn = latch || egressStateMaxSeq
 *  > 0) — it simply found an empty ledger before. */
export function egressBlockLedgerFor(session: Session): EgressBlockLedgerInput | undefined {
    return session.metadata?.["egressAuthority"] === true || egressPlaneGateOn()
        ? { state: session.state, blockContents: session.blockContents }
        : undefined;
}

/** #B3: the EgressIdentityInput the lane seam derives from the live Session
 *  (KDD #25). Extracted so the title-refresh re-upsert after deriveTitle
 *  (prepare-openai.ts) rebuilds the row with the freshly derived title instead
 *  of the pre-derive null that resolveEgressAuthority stored on a fresh
 *  session. The mapping must not drift from the ingest session-row mapping
 *  (src/storage/ingest.ts:627-655). */
export function buildEgressIdentityInput(session: Session): EgressIdentityInput {
    return {
        sessionId: session.id,
        parentSessionId:
            typeof session.metadata["derivedFromSessionId"] === "string" && session.metadata["derivedFromSessionId"] !== ""
                ? session.metadata["derivedFromSessionId"] as string : null,
        protocol: session.meta?.protocol ?? null,
        label: session.meta?.label ?? null,
        title: session.meta?.title ?? null,
        hostTitle: session.meta?.hostTitle ?? null,
        namespace:
            typeof session.metadata["pluginAgent"] === "string" && session.metadata["pluginAgent"] !== ""
                ? session.metadata["pluginAgent"] as string : "proxy",
        origin: session.meta?.upstreamOrigin ?? null,
        createdAt: session.createdAt,
        updatedAt: session.lastSeen,
        // KDD #25: identity keys only — NEVER the raw session.meta bag
        // (it carries handle.ts's runtime keys: summaryInstructions = the
        // full multi-KB compress prompt, activePack, …). The typed fields
        // ride their own columns; verifyProjections cross-checks exactly
        // these four against meta_json.
        metaJson: JSON.stringify({
            protocol: session.meta?.protocol ?? null,
            label: session.meta?.label ?? null,
            title: session.meta?.title ?? null,
            hostTitle: session.meta?.hostTitle ?? null,
        }),
        // KDD #25: NEVER the full runtime bag — it can carry the #6947
        // turn-final reply stashes (handoffReply/handoffResponse, up to
        // 1.5 MB each of chat content). Identity keys only.
        metadataJson: JSON.stringify(sanitizeEgressIdentityMetadata(session.metadata)),
    };
}

/** The single authority decision (ruling 7439-5): latch, recover,
 * hard-fail, classify (bootstrap / swapped / legacy). Lane-neutral —
 * OpenAI feeds the result as kernel input, the post-kernel lanes as the
 * outbound core. Throws EgressAuthorityRejectError when an ARMED turn has
 * no healthy flow point (never degrade to client bytes); latches
 * metadata.egressFlowUnreadable so operator recovery is required and
 * retries hit the same error. A turn that only records never fails: its
 * log is not the session's content authority, so an unreadable log just
 * means "not recorded" until an operator resets it.
 *
 * Operator recovery (#7574): `GET /__bili/egress/latches` lists the latched
 * sessions, `POST /__bili/egress/reset { sessionId }` drops the damaged
 * log — the next turn bootstraps a fresh one from the client. */
export function resolveEgressAuthority(args: {
    session: Session;
    st: EgressOpLogStore;
    sessionId: string;
    core: BiliMessage[];
    log: LaneLog;
    armed: boolean;
}): EgressAuthorityOutcome {
    const { session, st, sessionId, core, log, armed } = args;
    // #7574: a session latched as unreadable stays failed until an operator
    // resets its log (admin route). Retrying the 17 replay scans on every
    // request would add seconds to each attempt and still end here.
    if (session.metadata["egressFlowUnreadable"] === true) {
        // The operator's reset (POST /__bili/egress/reset) deletes the rows of
        // the log. A latched session always HAS rows, so "latched + no rows"
        // means "was reset": the latch goes and this turn rebuilds the log
        // from what the client sends. (The latch is saved with the session, so
        // this also covers a session that was reset while it was not loaded.)
        const wasReset = st.egressStateMaxSeq(sessionId) === 0;
        if (wasReset) {
            delete session.metadata["egressFlowUnreadable"];
            log("info", `[${sessionId}] egress: the op log was reset — latch cleared, the log is rebuilt from this turn`);
        } else if (armed) {
            log("error", `[${sessionId}] egress-authority: session is latched egressFlowUnreadable — refusing to run on client bytes (ruling 7439-5); reset the log to recover`);
            throw new EgressAuthorityRejectError(`egress-authority: session ${sessionId} has no healthy op-log point (details in the server log)`);
        } else {
            log("warn", `[${sessionId}] egress: session is latched egressFlowUnreadable — turn not recorded (the log is not this session's authority); reset the log to record again`);
        }
        if (!wasReset) return { base: [], baseSeq: 0, bootstrapping: false, swappedCore: null, recordCore: null };
        // wasReset: fall through — the (now empty) log bootstraps from this turn.
    }
    // The walk-back (and the truncation it performs) is for authority
    // sessions only — a mirror log is never repaired by deleting rows.
    const base0 = recoverEgressBase(st, sessionId, { walk: armed });
    if (base0 === null) {
        if (!armed) {
            log("error", `[${sessionId}] egress: the op log is damaged — turn not recorded (the log is not this session's authority; POST /__bili/egress/reset { sessionId } drops it)`);
            return { base: [], baseSeq: 0, bootstrapping: false, swappedCore: null, recordCore: null };
        }
        log("error", `[${sessionId}] egress-authority: no healthy flow point — refusing to run on client bytes (ruling 7439-5); latching egressFlowUnreadable, session-level recovery required`);
        session.metadata["egressFlowUnreadable"] = true;
        throw new EgressAuthorityRejectError(`egress-authority: session ${sessionId} has no healthy op-log point (details in the server log)`);
    }
    // Ruling 7439: from this turn the op log is the content source of
    // truth for the session, so the unified-storage verifier must not
    // compare client-resend bytes against the canonical rows (that
    // compare diverges BY DESIGN once the server serves canonical
    // bytes the client never saw verbatim). The marker persists in
    // session metadata (meta_json) so it survives restarts and covers
    // every later turn, not just this one.
    //
    // The latch is claimed BEFORE the identity upsert (the upsert's
    // metadata_json is what makes the latch survive a restart — load
    // restores session.metadata from the sessions row's metadata_json).
    if (armed) session.metadata["egressAuthority"] = true;
    // KDD #25 (discussions/7735): persist the MINIMAL identity row on EVERY
    // egress-on turn — ARMED or LATCHED-RECORD-ONLY — never rely on the first
    // ingest (egressProjection Frozen freezes it for armed sessions, so the
    // row would never land and the session was invisible to list/GC/load
    // after a restart). The latch is what makes a session egress-on, not the
    // arm verdict of the current turn: a latched session whose pin FAILED
    // this turn (host did not declare ids — e.g. the pi+reasoning wire made
    // the full-resend resolver bail, every later turn record-only) degrades
    // to record-only turns, and an armed-only upsert would then stop
    // refreshing the row forever: title/origin/label never land or go stale
    // (the field report: a pi thinking session whose title stayed NULL while
    // its flow rows accumulated). Idempotent upsert = self-healing +
    // updated_at keeps the sessions row fresh. Best-effort: a failure
    // degrades to the existing fallback (isEgressOnSession probes
    // egress_flow directly) — it never fails the request.
    if (armed || session.metadata["egressAuthority"] === true) {
        try {
        st.ensureEgressIdentity?.(buildEgressIdentityInput(session));
        } catch (err) {
            log("warn", `[${sessionId}] egress: identity row upsert failed (best-effort; the egress_flow probe still covers identity): ${String((err as { message?: unknown })?.message ?? err).slice(0, 200)}`);
        }
    }
    if (!armed) {
        // Record-only turn: the lane's own core is written as-is and served
        // as-is.
        return { base: base0.view, baseSeq: base0.seq, bootstrapping: false, swappedCore: null, recordCore: core };
    }
    if (base0.view.length === 0) {
        // Turn-1 cold start (ruling 7439-5): the client bytes are the
        // content source EXACTLY ONCE — recordAuthorityTurn puts them in
        // the flow; from turn 2 this branch never runs again for a
        // healthy session.
        log("info", `[${sessionId}] egress-authority: bootstrap — empty flow, client bytes recorded once (turn 1 of the op-log)`);
        return { base: base0.view, baseSeq: base0.seq, bootstrapping: true, swappedCore: null, recordCore: core };
    }
    const base = rebuildCoreFromLog(base0.view) ?? [];
    if (base.length === 0 || !egressAuthorityProbe(base, core, sessionId, log)) {
        if (base.length > 0) {
            log("warn", `[${sessionId}] egress-authority: probe failed — flow NOT advanced this turn; legacy bytes served (re-attempts next turn)`);
        }
        return { base: base0.view, baseSeq: base0.seq, bootstrapping: false, swappedCore: null, recordCore: null };
    }
    // #8351: match on STRUCTURAL identity, not the positional wire id. Key both
    // sides on toolCallId / element shape + contentType and serve the op-log
    // bytes by that; an unmatched client row keeps its bytes. The diff below uses
    // the same identity definition in egress-state.ts.
    // Rows in one group share a key (a split element's head + #pN siblings are
    // the same structural identity) — pair them by ARRIVAL ORDER within the
    // group, not first-wins: first-wins collapsed every sibling onto the
    // group's first base row, so the record view carried the same wire id at
    // ordinal 0 twice (part structure lost) and the next append turn died on
    // the egress identity check — a bricked session (gate 2026-12-07,
    // dsh-anthropic: every append 400'd on a two-text-part element).
    const baseKeys = biliStructKeys(base);
    const coreKeys = biliStructKeys(core);
    const baseByKey = new Map<string, BiliMessage[]>();
    for (let i = 0; i < base.length; i++) {
        const k = baseKeys[i];
        const group = baseByKey.get(k);
        if (group) group.push(base[i]);
        else baseByKey.set(k, [base[i]]);
    }
    const baseCursor = new Map<string, number>();
    const swapped = core.map((c, i) => {
        const k = coreKeys[i];
        const group = baseByKey.get(k);
        if (!group) return c;
        const occ = baseCursor.get(k) ?? 0;
        if (occ >= group.length) return c;
        baseCursor.set(k, occ + 1);
        return group[occ]!;
    });
    log("info", `[${sessionId}] egress-authority: ${base.length} existing row(s) served from the op-log, ${Math.max(0, core.length - base.length)} fresh from the client${base0.degraded ? ` (recovered to op_seq=${base0.seq}, truncated ${base0.truncated} row(s))` : ""}`);
    return { base: base0.view, baseSeq: base0.seq, bootstrapping: false, swappedCore: swapped, recordCore: swapped };
}

/** Record THIS turn per the outcome (see the ORDER MATTERS note above):
 * swapped → the swapped core (flow bytes + new client rows),
 * bootstrapping → the client core exactly once, legacy / unreadable
 * record-only turn → skip (the flow must not advance with untrusted or
 * unverifiable bytes). A corrupt log point or a concurrent writer skips
 * this turn (warn); the next turn re-derives from the stored view. Returns
 * the core the lane should serve (the swapped core, or the client core on a
 * bootstrap turn), or null = keep the lane's own core. */
export function recordAuthorityTurn(
    st: EgressOpLogStore,
    sessionId: string,
    outcome: EgressAuthorityOutcome,
    systemText: string,
    log: LaneLog,
    blockLedger?: EgressBlockLedgerInput,
    armed = false,
    // #8349 review (Finding A): the envelope `create` command is the
    // client's fresh truth — the D gate's designed reanchor exemption
    // (assertEgressOpsInvariants' `if (reanchor) return`). The openai lane
    // passes `reanchor: envDebug?.cmd === "create"` on its two direct
    // recordEgressTurn calls; without the same passthrough here, an armed
    // anthropic/google/responses session whose create view structurally
    // diverges from the ledger (rows retiring with no fold carrier) hits
    // EgressInvariantFaultError → 500 WITHOUT x-bili-env-fault → the client
    // drops its ack → the next create replays the SAME diff → a permanent,
    // deterministic 500 loop on exactly the recovery path the protocol
    // exists for. (Since the 2026-12-15 create fence a mid-session create
    // never reaches the recorder at all — this passthrough is defense in
    // depth for the first-message create and for concurrent-create races.)
    // The identity-twin check still runs (it precedes the
    // reanchor return), so 400-class identity faults are unaffected.
    reanchor = false,
    // #8514 defense (capability tier): the caller's pluginMode — a client
    // that declares msgid capability is held to real ids from its first turn
    // (the host-id guard fires on an h_ turn even before any msgid row exists).
    capabilityDeclared = false,
): BiliMessage[] | null {
    if (outcome.recordCore === null) return null;
    try {
        recordEgressTurn({
            store: st,
            sessionId,
            prev: outcome.base.length > 0 ? outcome.base : undefined,
            baseSeq: outcome.baseSeq,
            conversation: outcome.recordCore,
            systemText,
            nowMs: Date.now(),
            blockLedger,
            armed,
            reanchor,
            capabilityDeclared,
        });
    } catch (err) {
        // #8098: the hard-assertion faults must NOT be swallowed. An identity
        // fault is the client's fault (it lost its ids) → 400 + x-bili-env-fault
        // so the envelope client keeps its ack and the fault recurs visibly
        // (#8738 — no silent re-anchor; a create on a live ledger is fenced). An
        // invariant fault is a server-side regression → loud 500.
        if (err instanceof EgressIdentityFaultError) {
            throw new EnvelopeRejectError(sessionId, "egress_identity", err.message);
        }
        if (err instanceof EgressInvariantFaultError) {
            throw err;
        }
        if (err instanceof EgressConcurrentWriteError) {
            log("warn", `[${sessionId}] egress op-log recording skipped this turn (another request on this session recorded first): ${String(err)}`);
        } else {
            log("warn", `[${sessionId}] egress op-log recording skipped this turn (record failed — the log will not advance until the corruption is resolved; this turn serves the memory-swapped core from the last healthy base, NOT the raw client resend): ${String(err)}`);
        }
    }
    if (outcome.bootstrapping) return outcome.recordCore;
    return outcome.swappedCore;
}

/** #8312 (the table-as-input-domain flip): the RECORD half of the seam in
 *  its post-flip shape. The flipped lanes swap PRE-kernel (resolveEgress
 * Authority above), so what gets recorded is the KERNEL'S OUTPUT — and the
 * return is the stamped view the tables now hold (the lane serves it back
 * through rebuildCoreFromLog), not a core. Same ladder as recordAuthority
 * Turn: identity fault → 400 envelope reject (the client lost its ids);
 * invariant fault → loud 500 (server-side regression); concurrent write /
 * corrupt point → warn + skip this turn (null = the lane keeps its own
 * core; the flow does not advance). ORDER MATTERS: record BEFORE any
 * serve-from-log — the served view must contain THIS turn's row.
 *
 *  recordAuthorityTurn stays for the record-only callers (the responses
 *  fast path in handle.ts, which never swaps and only lands the fresh
 *  tail) and its tests. */
export function recordEgressTurnSafely(
    st: EgressOpLogStore,
    sessionId: string,
    args: {
        /** The pre-kernel resolve's base view; empty flow = undefined
          *  (recordEgressTurn then reads the cursor itself). */
        prev: EgressViewRow[] | undefined;
        /** The op_seq `prev` was read at (moved-log guard). */
        baseSeq: number;
        /** The kernel's OUTPUT this turn (post-rescale, post-inject). */
        conversation: readonly BiliMessage[];
        systemText: string;
        log: LaneLog;
        blockLedger?: EgressBlockLedgerInput;
        armed?: boolean;
        /** #8349 review (Finding A): envelope cmd=create is the client's fresh
          *  truth — forward it so the D gate's reanchor exemption applies (the
          *  openai lane passes the same; recordAuthorityTurn forwards it too). */
        reanchor?: boolean;
        /** #8514 defense (capability tier): the caller's pluginMode — held to
          *  real ids from the first turn (see recordEgressTurn capabilityDeclared). */
        capabilityDeclared?: boolean;
        /** 2026-12-10 (owner ruling — previous_response_id as identity anchor): the
          *  caller's chain declaration (the responses lane passes it when the body
          *  carries a non-empty previous_response_id) — see recordEgressTurn
          *  chainDeclared. An unverifiable chain declaration whose record would
          *  rewrite or retire ledger rows faults 400 + chain_anchor_unresolved. */
        chainDeclared?: boolean;
        /** #8552 (owner ruling 2026-12-14): the client-identity channel state of
          *  THIS turn, so the record catch can refine an egress_identity fault to
          *  the clear `envelope_required` when the turn carried NO id channel
          *  (no x_bili_env envelope, no biliMsgIds). `pluginMode` is the lane's
          *  plugin flag (proxy mode is exempt); hasEnvelope/hasMsgIds are computed
          *  by the lane from its envRaw/incomingMsgIds. Undefined = the caller did
          *  not provide it → keep egress_identity (backward compatible). */
        idChannel?: { pluginMode: boolean; hasEnvelope: boolean; hasMsgIds: boolean };
    },
): EgressViewRow[] | null {
    try {
        return recordEgressTurn({
            store: st,
            sessionId,
            prev: args.prev,
            baseSeq: args.baseSeq,
            conversation: args.conversation,
            systemText: args.systemText,
            nowMs: Date.now(),
            blockLedger: args.blockLedger,
            armed: args.armed,
            reanchor: args.reanchor,
            capabilityDeclared: args.capabilityDeclared,
            chainDeclared: args.chainDeclared,
        });
    } catch (err) {
        // #8098: the hard-assertion faults must NOT be swallowed. An identity
        // fault is the client's fault (it lost its ids) → 400 + x-bili-env-fault
        // so the envelope client keeps its ack and the fault recurs visibly
        // (#8738 — no silent re-anchor; a create on a live ledger is fenced). An
        // invariant fault is a server-side regression → loud 500.
        if (err instanceof EgressIdentityFaultError) {
            // #8552: refine to envelope_required when this turn carried NO client
            // id channel (no envelope, no biliMsgIds) — the host id seam bailed. A
            // turn that offered a channel keeps egress_identity (id lost, not absent).
            if (args.idChannel) {
                assertEnvelopeRequiredForRecord(sessionId, { gateOn: egressPlaneGateOn(), pluginMode: args.idChannel.pluginMode, hasEnvelope: args.idChannel.hasEnvelope, hasMsgIds: args.idChannel.hasMsgIds }, err.message);
            }
            throw new EnvelopeRejectError(sessionId, "egress_identity", err.message);
        }
        // 2026-12-10 (owner ruling — previous_response_id as anchor): the chain
        // declaration the server cannot verify + a ledger-rewriting diff → 400 +
        // x-bili-env-fault:chain_anchor_unresolved (recovery = resend the full
        // input without the id — the WS lane's existing contract). Nothing is
        // recorded; the fault is the client's to recover, never a silent skip.
        if (err instanceof EgressChainAnchorError) {
            throw new EnvelopeRejectError(sessionId, "chain_anchor_unresolved", err.message);
        }
        if (err instanceof EgressInvariantFaultError) {
            throw err;
        }
        if (err instanceof EgressConcurrentWriteError) {
            args.log("warn", `[${sessionId}] egress op-log recording skipped this turn (another request on this session recorded first): ${String(err)}`);
        } else {
            args.log("warn", `[${sessionId}] egress op-log recording skipped this turn (record failed — the log will not advance until the corruption is resolved; this turn keeps the lane's own outbound): ${String(err)}`);
        }
        return null;
    }
}

/**
 * #7439 follow-up (C6): egress-on sequence authority. For a session the
 * op log records, the FLOW is the transcript: each core carries its
 * canonical message number — 2026-11-28 (discussions/7903): that number
 * IS the row's rid (one-shot, dense per session, the model-visible tag is
 * "m" + rid) — as `ledgerSeq`, the same display space the kernel's
 * refs/prune/sync/compress consume (CoreMessage .ledgerSeq, refs #4316 L3).
 * Block coordinates resolved from the same flow (ingestSession) live in
 * the identical space, so seq coverage, block pruning and the ref ledger
 * all line up without any conversion.
 *
 * A core not yet in the flow (fresh this turn) is left un-stamped — its
 * number exists only after recordEgressTurn assigns it, and the id path
 * stays authoritative for it until then. Never fails: an absent store, the
 * flag off, an empty/corrupt view returns the input untouched (the id path
 * keeps working — a sequence stamp is an optimization, not an authority).
 */
export function stampEgressSeqs(
    st: EgressOpLogStore | undefined | null,
    sessionId: string,
    msgs: readonly BiliMessage[],
): BiliMessage[] {
    if (st === null || st === undefined || !egressPlaneGateOn()) return msgs as BiliMessage[];
    let view: EgressViewRow[];
    try {
        view = st.egressStateView(sessionId);
    } catch {
        return msgs as BiliMessage[];
    }
    if (view.length === 0) return msgs as BiliMessage[];
    const byId = new Map<string, number>();
    for (const row of view) {
        if (row.msgid !== EGRESS_SYSTEM_MSGID && typeof row.rid === "number" && row.rid > 0) {
            if (row.msgid !== "") {
                byId.set(row.msgid, row.rid);
                continue;
            }
            // 2026-12-10 (server-issued identity): a "" row carries no client
            // id — the core id recorded in its BYTES is the only handle the
            // compress face has (deterministic content hash; a resend matches
            // byte-for-byte). First-wins: duplicate-content rows share one
            // hash (ClusterCounter gives the _N variants distinct hashes), so
            // the map stays injective; the live lane stamps positionally.
            try {
                const parsed = JSON.parse(row.bytes) as { id?: unknown };
                if (typeof parsed.id === "string" && parsed.id.length > 0 && !byId.has(parsed.id)) byId.set(parsed.id, row.rid);
            } catch { /* not core JSON — the row stays unkeyed here */ }
        }
    }
    if (byId.size === 0) return msgs as BiliMessage[];
    let touched = false;
    const out = msgs.map((m) => {
        const n = byId.get(m.id);
        if (n === undefined || m.ledgerSeq === n) return m;
        touched = true;
        return { ...m, ledgerSeq: n };
    });
    // The SAME reference is returned whenever nothing was stamped, so the
    // lanes' reference-inequality discriminators (snapshot-view replacement)
    // keep their exact meaning; a stamped view is a genuine replacement.
    return touched ? out : (msgs as BiliMessage[]);
}

/** Live-rid stamping (2026-11-29 owner ruling; supersedes the msgid→rid
 * lookup in stampEgressSeqs for the prepare lanes — that one stays for the
 * kernel compress face, which stamps from the existing view only).
 *
 * WHY: the kernel mints `mNNNNN` from a per-process in-memory counter for
 * messages that arrive UNstamped, and a message that already has a ref is
 * never corrected (kernel/src/refs.ts: assignRefs `continue`s past it).
 * So the numbers a LIVE session hands the model were "first-come" counter
 * space — while the egress log allocates rids in its own space. The two
 * spaces differ by the system row's number: the live counter never numbers
 * the system message (it is not client-visible), the allocator once did —
 * so after any proxy restart, cold loading (m + rid) re-tagged every
 * message with a shifted number and the model's saved citations pointed at
 * the wrong messages. The stamp below removes the divergence at the root:
 * every outgoing message carries the EXACT number the log will give its
 * row, minted live, so the log can never correct a number after the fact.
 *
 * MECHANISM: build the prospective view of THIS turn's conversation and run
 * the real diff against the materialized view — the same function and the
 * same inputs (same view, same ridHighWater = the flow frontier) that
 * recordEgressTurn runs a moment later, so the rids the diff allocates to
 * NEW rows are the ones their I ops will claim. Existing rows keep the
 * rids the diff reads from the materialized view. No second source of
 * truth, no guesswork: the number minted here IS the number recorded.
 *
 * Same reference returned whenever nothing changed (reference-inequality
 * discriminators, like stampEgressSeqs). Returns the input untouched when
 * the plane is off / the store is unavailable / the view cannot be read.
 */
export function stampEgressRids(
    st: EgressOpLogStore | undefined | null,
    sessionId: string,
    msgs: readonly BiliMessage[],
    systemText: string | undefined,
): BiliMessage[] {
    if (st === null || st === undefined || !egressPlaneGateOn()) return msgs as BiliMessage[];
    let view: EgressViewRow[];
    try {
        view = st.egressStateView(sessionId);
    } catch {
        return msgs as BiliMessage[];
    }
    // Prospective allocation (see WHY above). The diff mutates rid fields
    // on the FRESH `next` rows only — never on `view` (which holds the
    // stored rows' rids) — so this read path writes nothing.
    const next = buildEgressViewRows(msgs, systemText);
    const ops = diffEgressView(view, next, st.egressStateMaxRid?.(sessionId) ?? 0);
    const sysOffset = next.length - msgs.length;
    let touched = false;
    const out = msgs.map((m, i) => {
        const row = next[i + sysOffset];
        const n = row?.rid;
        if (typeof n !== "number" || n < 1 || m.ledgerSeq === n) return m;
        touched = true;
        return { ...m, ledgerSeq: n };
    });
    return touched ? out : (msgs as BiliMessage[]);
}

// #8732 native review lane (R5): the citation-tag stamper.
//
// The kernel's render strategies tag only the cores a lane asks for —
// "text-plus-tool-result" covers contentType text + tool-result, so a
// REASONING core and a TOOL-CALL core reach the ledger WITHOUT their
// `<acp ...>ref</acp>` tag. The native review lane's R5 requires EVERY
// recorded row's bytes text to carry its own row's ref tag; the stamper
// closes that gap for exactly the cores the kernel skipped.
//
// Identity comes from stampEgressRids' prospective stamp: ledgerSeq IS the
// rid this core's row will get (same diffEgressView the record runs —
// "the number minted here IS the number recorded"), and indexToRef(ledgerSeq)
// is the ref the kernel's own assignRefs ledgerSeq path would have minted
// (refs.ts), so request rows and stamped rows stay consistent.
//
// Idless rows are exempt and stay byte-identical: "" and h_-root elements
// never reach a pinned host lane, and the proxy/idless lanes golden-pin
// their bytes (R5-proxy checks bytes.id, not tags).
const LEADING_ACP_TAG_RE = /^<acp\b[^>]*>([^<]*)<\/acp>/;

export function stampEgressCitations(msgs: readonly BiliMessage[]): BiliMessage[] {
    let touched = false;
    const out = msgs.map((m) => {
        const stamped = stampEgressCitation(m);
        if (stamped !== m) touched = true;
        return stamped;
    });
    return touched ? out : (msgs as BiliMessage[]);
}

function stampEgressCitation(m: BiliMessage): BiliMessage {
    const seq = m.ledgerSeq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return m;
    const element = elementOfCore(m.id).element;
    if (element === "" || EGRESS_H_ROOT_RE.test(element)) return m;
    const ref = indexToRef(seq);
    const text = m.text ?? "";
    // Already tagged with this row's ref (the kernel tagged it, or an earlier
    // stamp) → leave it. A foreign leading tag is left in place: the new tag
    // prepends ahead of it, so the row's own ref stays the first match.
    const leading = LEADING_ACP_TAG_RE.exec(text);
    if (leading !== null && leading[1] === ref) return m;
    const tokens = defaultCountTokens(text) + thinkingTokenValue(m.thinkingTokens);
    return { ...m, text: `${acpTag(ref, tokens, classifyType(m))}\n${text}` };
}

/**
 * 2026-12-10 (server-issued identity): record the assistant REPLY into the
 * egress op log the moment it is captured, so the reply carries a
 * server-issued rid and survives a restart. This closes the "server reply is
 * not persisted" gap: the reply used to live only in the session-metadata
 * stash (which egress sessions strip on persist) and reached the ledger only
 * when a LATER request re-sent it — an idle session's last turn was lost.
 *
 * The reply is appended to the recorded request conversation. The diff
 * matches every existing row (rid preserved, bytes untouched) and mints fresh
 * rids for the reply rows only. Idless reply rows carry msgid "" — the
 * deterministic kernel id lives in the recorded bytes, and an identical re-send
 * matches by occurrence + bytes (no hash identity match).
 *
 * Best-effort by contract: a recording failure NEVER breaks the response path
 * (the reply still goes out to the client). Returns true when rows were
 * appended. No-op (false) when the plane is off, the store is unavailable, the
 * session has no recorded request yet, or the conversation cannot be rebuilt
 * byte-exactly (degrade, never guess).
 */
export function recordEgressReply(
    sessionId: string,
    replyMessages: readonly BiliMessage[],
    log?: LaneLog,
    store?: EgressOpLogStore | null,
): boolean {
    if (!egressPlaneGateOn() || replyMessages.length === 0) return false;
    const st = store ?? getStore()?.egressOpLogStore();
    if (!st) return false;
    try {
        const view = st.egressStateView(sessionId);
        // No recorded request yet → nothing to append to. (Non-egress sessions
        // also land here: their view is empty, so the metadata stash stays the
        // persistence path for them.)
        if (view.length === 0) return false;
        // Reply persistence in the op log is for IDLESS sessions (proxy/MCP/
        // no-msgid), which have no other durable record — without it the last
        // reply is lost on restart and the model's view goes stale. Host
        // (pluginMode) sessions are deliberately NOT recorded here: the host
        // re-sends its whole conversation on restart (replies included), and a
        // msgid "" reply row would collide with the idless sentinel — fork
        // copies the op log verbatim and tail-drops by msgid, and fold
        // coordinates index rows positionally, so extra "" rows break both
        // (every turn's reply would shift lengths and re-light dropped tails).
        // A ledger holding any host-id row IS a host session; skip it. The
        // server-issued carriers (acp_summary_ fold carrier, acp_turn_sep_
        // ordering separator) are NOT host ids — a record-only / idless lane
        // that has had an ordering repair mint a separator must still record its
        // reply (run4 proxy rv4-rv6: the separator flipped ledgerIsHost and the
        // assistant reply was never appended).
        // #8514 defense: sticky — a session that EVER held a real msgid is a
        // host session even if a fold retired those rows from the view (the
        // view-based check alone would wrongly record a "" reply onto such a
        // session and collide with the idless sentinel — the exact corruption
        // this skip exists to prevent).
        const ledgerIsHost = view.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.msgid !== "" && !r.msgid.startsWith("acp_summary_") && !r.msgid.startsWith("acp_turn_sep_"))
            || (st.egressHasHostMsgid?.(sessionId) ?? false);
        if (ledgerIsHost) return false;
        // Idempotency / degenerate-continuation guard (review M3/M1): a reply
        // SEQUENCE identical to the ledger's current tail (same count, same role
        // + same kernel id at every position) is a re-continuation or a retry —
        // the ledger already holds it, and recording it again would duplicate
        // the rows (an empty-input continuation whose mock/upstream reply
        // matches the previous one). This generalizes the original single-message
        // guard: a multi-part reply (assistant text + tool_calls) from a
        // chain-continuation client (previous_response_id, never re-sends
        // history) would otherwise accumulate duplicates PERMANENTLY — no later
        // request diff can remove them (the client never re-sends the history),
        // and a restart/cold load shows the reply twice to the model. Real
        // continuations differ in content → differ in kernel id → record.
        {
            const n = replyMessages.length;
            if (view.length >= n) {
                let allMatch = true;
                for (let i = 0; i < n; i++) {
                    const tail = view[view.length - n + i]!;
                    const msg = replyMessages[i]!;
                    if (tail.msgid === EGRESS_SYSTEM_MSGID || msg.role !== tail.role) { allMatch = false; break; }
                    let tailId: string | undefined;
                    try { tailId = (JSON.parse(tail.bytes) as { id?: unknown }).id as string | undefined; } catch { tailId = undefined; }
                    if (tailId === undefined || tailId !== msg.id) { allMatch = false; break; }
                }
                if (allMatch) return false;
            }
        }
        // Rebuild the recorded request conversation from the log, then append
        // the reply. The rebuild is byte-faithful (the row bytes ARE the core
        // JSON), so the diff sees the request rows unchanged and records only
        // the reply tail.
        const requestCore = rebuildCoreFromLog(view);
        if (requestCore === null) return false;
        const baseSeq = st.egressStateMaxSeq(sessionId);
        const systemText = view.find((r) => r.msgid === EGRESS_SYSTEM_MSGID)?.bytes ?? "";
        const before = view.length;
        const recorded = recordEgressTurn({
            store: st,
            sessionId,
            prev: view,
            baseSeq,
            conversation: [...requestCore, ...replyMessages],
            systemText,
            nowMs: Date.now(),
            // Record-only (unarmed): the reply is server-generated and trusted,
            // and an append never trips the armed U/D/I invariants. Keeping it
            // unarmed also lets generic (proxy/MCP/no-msgid) clients record.
            // The narrowing above already restricted this to IDLESS ledgers, so
            // the request re-base guard in recordEgressTurn cannot fire here
            // (an idless ledger has no host ids) — no bypass is needed.
        });
        return recorded.length > before;
    } catch (err) {
        log?.("warn", `[egress] reply record skipped (session=${sessionId}): ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
}

// #8732 native review lane (R6 + the per-turn reply check): REPLY-TIME
// recording for HOST sessions. recordEgressReply above deliberately skips
// host ledgers (a "" reply row would collide with the idless sentinel), so
// without this mechanism a host session's reply enters the flow only on the
// NEXT request's resend — after the reply check's 1.5s window and after the
// final turn entirely. The host (opencode 2.x plugin) now observes the
// assistant step end with its OWN message id (session.step.ended carries
// assistantMessageID + the upstream responseId) and reports it here; the
// stashed reply cores are recorded under that host id the moment the report
// lands — before any resend. Pairing is by responseId (exact) with a FIFO
// fallback; an unpaired or replayed report is a no-op (the next request's
// resend converges the ledger through the structural-key diff regardless).
type PendingEgressReply = {
    responseId: string | undefined;
    cores: BiliMessage[];
    at: number;
};
const PENDING_REPLY_TTL_MS = 30 * 60 * 1000;
const PENDING_REPLY_PER_SESSION = 8;
const PENDING_REPLY_MAX_SESSIONS = 512;
const pendingEgressReplies = new Map<string, PendingEgressReply[]>();

export function stashEgressPendingReply(sessionId: string, responseId: string | undefined, cores: readonly BiliMessage[]): void {
    if (!egressPlaneGateOn() || sessionId === "" || cores.length === 0) return;
    loggerLog("warn", `[egress-io] DIAG stash sid=${sessionId} rid=${responseId ?? "-"} cores=${cores.length} roles=${cores.map((c) => `${c.role}:${c.contentType ?? ""}`).join(",")}`);
    const now = Date.now();
    const list = pendingEgressReplies.get(sessionId) ?? [];
    list.push({ responseId, cores: [...cores], at: now });
    while (list.length > PENDING_REPLY_PER_SESSION) list.shift();
    pendingEgressReplies.set(sessionId, list);
    if (pendingEgressReplies.size > PENDING_REPLY_MAX_SESSIONS) {
        for (const key of pendingEgressReplies.keys()) {
            pendingEgressReplies.delete(key);
            if (pendingEgressReplies.size <= PENDING_REPLY_MAX_SESSIONS) break;
        }
    }
    for (const [key, entries] of pendingEgressReplies) {
        const kept = entries.filter((p) => now - p.at < PENDING_REPLY_TTL_MS);
        if (kept.length === 0) pendingEgressReplies.delete(key);
        else if (kept.length !== entries.length) pendingEgressReplies.set(key, kept);
    }
}

export function takeEgressPendingReply(sessionId: string, responseId: string | undefined): PendingEgressReply | undefined {
    const list = pendingEgressReplies.get(sessionId);
    if (list === undefined || list.length === 0) return undefined;
    let picked: PendingEgressReply | undefined;
    if (responseId !== undefined) {
        const idx = list.findIndex((p) => p.responseId === responseId);
        if (idx >= 0) picked = list.splice(idx, 1)[0];
    }
    if (picked === undefined) picked = list.shift();
    if (list.length === 0) pendingEgressReplies.delete(sessionId);
    return picked;
}

export interface EgressReplyIdReportResult {
    status: number;
    body: Record<string, unknown>;
}

export function handleEgressReplyIdReport(raw: unknown): EgressReplyIdReportResult {
    if (!egressPlaneGateOn()) return { status: 404, body: { ok: false, error: "egress-plane-off" } };
    const input = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const sessionId = typeof input.conversationId === "string" ? input.conversationId : "";
    const assistantMessageId = typeof input.assistantMessageId === "string" ? input.assistantMessageId : "";
    const responseId = typeof input.responseId === "string" && input.responseId !== "" ? input.responseId : undefined;
    if (sessionId === "" || assistantMessageId === "" || assistantMessageId.length > 512 || /[\s\p{C}]/u.test(assistantMessageId)) {
        loggerLog("warn", `[egress-io] DIAG reply-id-report BAD sid="${sessionId}" mid="${assistantMessageId}" rid=${responseId ?? "-"}`);
        return { status: 400, body: { ok: false, error: "bad-report" } };
    }
    loggerLog("warn", `[egress-io] DIAG reply-id-report recv sid=${sessionId} mid=${assistantMessageId} rid=${responseId ?? "-"}`);
    const st = getStore()?.egressOpLogStore();
    if (!st) return { status: 503, body: { ok: false, error: "store-unavailable" } };
    let view: EgressViewRow[];
    try {
        view = st.egressStateView(sessionId);
    } catch {
        return { status: 503, body: { ok: false, error: "ledger-unreadable" } };
    }
    if (view.length === 0) { loggerLog("warn", `[egress-io] DIAG reply-id-report sid=${sessionId} mid=${assistantMessageId} → 409 no-recorded-request`); return { status: 409, body: { ok: false, error: "no-recorded-request" } }; }
    // The host-ledger gate mirrors recordEgressReply's ledgerIsHost (:773-775):
    // this endpoint exists for HOST sessions; idless lanes keep their
    // response-time recordEgressReply path untouched.
    const ledgerIsHost = view.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.msgid !== "" && !r.msgid.startsWith("acp_summary_") && !r.msgid.startsWith("acp_turn_sep_"))
        || (st.egressHasHostMsgid?.(sessionId) ?? false);
    if (!ledgerIsHost) { loggerLog("warn", `[egress-io] DIAG reply-id-report sid=${sessionId} mid=${assistantMessageId} → 200 idless (view=${view.length} rows, no host msgid)`); return { status: 200, body: { ok: true, skipped: "idless" } }; }
    if (view.some((r) => r.msgid === assistantMessageId)) { loggerLog("warn", `[egress-io] DIAG reply-id-report sid=${sessionId} mid=${assistantMessageId} → 200 already-recorded`); return { status: 200, body: { ok: true, skipped: "already-recorded" } }; }
    const pending = takeEgressPendingReply(sessionId, responseId);
    if (pending === undefined) { loggerLog("warn", `[egress-io] DIAG reply-id-report sid=${sessionId} mid=${assistantMessageId} → 404 no-pending-reply (view=${view.length})`); return { status: 404, body: { ok: false, error: "no-pending-reply" } }; }
    loggerLog("warn", `[egress-io] DIAG reply-id-report sid=${sessionId} mid=${assistantMessageId} → pairing pending cores=${pending.cores.length} responseId=${pending.responseId ?? "-"}`);
    try {
        // wireIndex MUST be dropped: these rows were never part of a wire
        // request, and a leftover wireIndex would join the NEXT turn's prefix
        // restamp into a bogus group (element count collapse → the append
        // count check 400s envelope_reanchor and bricks the session).
        const stamped = pending.cores.map((c, i) => ({ ...c, id: renderCoreId(assistantMessageId, i), wireIndex: undefined }));
        const requestCore = rebuildCoreFromLog(view);
        if (requestCore === null) return { status: 500, body: { ok: false, error: "ledger-rebuild-failed" } };
        const systemText = view.find((r) => r.msgid === EGRESS_SYSTEM_MSGID)?.bytes ?? "";
        const conversation = stampEgressCitations(stampEgressRids(st, sessionId, [...requestCore, ...stamped], systemText));
        recordEgressTurn({
            store: st,
            sessionId,
            prev: view,
            baseSeq: st.egressStateMaxSeq(sessionId),
            conversation,
            systemText,
            nowMs: Date.now(),
        });
        loggerLog("warn", `[egress-io] DIAG reply-id-report sid=${sessionId} mid=${assistantMessageId} → 200 RECORDED`);
        return { status: 200, body: { ok: true } };
    } catch (err) {
        loggerLog("warn", `[egress-io] DIAG reply-id-report sid=${sessionId} mid=${assistantMessageId} → 500 ${err instanceof Error ? err.message : String(err)}`);
        return { status: 500, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
    }
}
