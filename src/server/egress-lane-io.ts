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
//      7439-deviations P1-1). Legacy turns differ in the record: legacy
//      skips the record entirely (never advance the flow with untrusted
//      bytes).
//
// The system row lives INSIDE the recorded view (type "system") but is
// excluded from the served core — each lane builds its own system block
// live (prefix-cache anchor), exactly like the OpenAI lane. Callers pass
// the lane's OUTBOUND system text (post-injection), so system drift is
// visible as a +U op on that row.
//
// Rollout gate (egressPlane — knobs.ts egressPlaneGateOn(), DEFAULT-ON per the
// 2026-12-09 owner ruling; env BILI_ROLLOUT_EGRESS_PLANE=0/false or config
// egressPlane:false to disable) and each lane's arming condition are owned by
// the caller.

import { recoverEgressBase, recordEgressTurn, recordEgressTurnDelta, EgressAuthorityRejectError, EGRESS_SYSTEM_MSGID, sanitizeEgressIdentityMetadata, egressEchoContentEq, buildEgressViewRows, LEADING_ACP_TAG_RE, EgressIdentityFaultError, EgressChainAnchorError, EgressInvariantFaultError, EgressStateCorruptError, markEgressRecordingFault, type EgressIdentityInput, type EgressOpLogStore } from "../storage/egress-record.js";
import type { EgressBlockLedgerInput } from "../storage/egress-block.js";
import type { CompressResultRecord } from "../compress-result.js";
import { EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE, EgressConcurrentWriteError, EgressFullTableLoadError } from "../storage/egress-state.js";
import { EnvelopeRejectError } from "./envelope.js";
import { egressPlaneGateOn } from "../knobs.js";
import { outputBudgetField, readOutputBudget } from "./budget.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { withoutTurnSeparators } from "../turn-separator.js";
import { getStore } from "../persist.js";
import type { EgressViewRow } from "../storage/egress-state.js";
import { FLOW_PLACEHOLDER_RE, type BiliMessage } from "acp-kernel/wire";
// #8921 (source-based): refToIndex maps a kernel message ref (m<ledgerSeq>)
// back to its rid; CompressionState carries the kernel's emergency-truncation
// latch. Both come from the kernel's own public entry (no cycle — the kernel
// never imports server code).
import { refToIndex, indexToRef, type CompressionCore, type CompressionState, type Config, type CoreMessage, type FoldDeltaUpdate, type ProcessTurnResult, type RenderStrategy } from "acp-kernel";
import { elementOfCore } from "../msgid-pin.js";
import type { Session } from "../session.js";

type LaneLog = (level: string, msg: string) => void;

/** Ruling 7439-5 identity/order channel + divergence sampler.
 *
 * Part 1 ORDER: every client id that exists in the server view must appear
 * in server-view order (append-only + client-side folding contract; a
 * reorder means the client is not echoing the server's conversation → the
 * turn degrades to legacy). Part 2 DIVERGENCE: up to 8 sampled rows compare
 * contentType + text length + (short, ≤32KB) exact text. A mismatch does NOT
 * fail the probe — the swap below always serves the table's bytes at every
 * paired slot (ruling 7439-5), so a divergence here is only an early heads-up
 * that the client's resend differs from the served view (server-side drift: a
 * tampered or lagging view). The sampler logs the heads-up; the swap's
 * table-wins behavior is the authoritative one. */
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
        log("warn", `[${sessionId}] egress-authority divergence: ${diverged} sampled row(s) differ client-vs-server — the served bytes follow the TABLE (ruling 7439-5); a plugin client's resend is the host echoing the server's conversation, so a divergent slot is server-side drift (a tampered or lagging view), not a client edit`);
    }
    return true;
}

export interface EgressAuthorityOutcome {
    /** This turn's flow point (possibly empty = bootstrap) — passed to
     * the lane's record call as the diff `prev`. */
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
    /** The core the lane's record call writes this turn, or null = the flow is
     * NOT advanced (legacy turn, or a record-only turn whose log is
     * unreadable). */
    recordCore: BiliMessage[] | null;
    /** #9160: index into `swappedCore` where the client's fresh (unpaired)
     * rows begin — the seed is [0, tailFrom), everything after is this
     * turn's tail. Only set on the swap outcome, and only when the
     * unpaired rows form a contiguous suffix (append-only steady state);
     * -1 = interleaved (the arrival-order pairing misaligned, #8966) or
     * nothing fresh — the lane must stay on the full pass. Absent on every
     * non-swap outcome. */
    tailFrom?: number;
    /** #9606: true ONLY on the swap outcome when the client's history is a
     * PURE RESEND — zero unpaired (fresh) rows, so tailFrom stayed at its
     * initial -1 because there was nothing to pair, NOT because the pairing
     * misaligned (interleaved). The record leg skips such a turn entirely
     * (no-op — there is nothing new to record); the turn still serves from the
     * kernel output. The interleaved -1 does NOT set this: that shape keeps
     * the full pass until #9607 turns it into an explicit error. */
    pureResend?: boolean;
}

/** The ONE arming rule of the authority seam — the plane is on for this
 *  install, the request is not a side request (title generation and the other
 *  small utility calls share the session's history but are not the
 *  conversation), and the turn is NOT an internal fallback lane. Every
 *  conversation channel of an egress-ON install — the plugin lane AND the
 *  anonymous proxy/idle lane alike — runs this one seam end-to-end: the
 *  kernel eats the ledger-rebuilt prefix + the client's fresh tail
 *  (full→delta server-side), whether or not the turn carries an x-bili-env
 *  envelope. There is a single authority mechanism; the envelope is an
 *  optional input, not a requirement.
 *
 *  The INTERNAL fallback lanes are deliberately NOT armed: the degraded
 *  zombie lane (#2155), the compression-proxy channel (#4855) and the memory
 *  worker (zcodeMemory) — their payloads are not the session's echoed
 *  conversation (a synthetic extraction payload, a host whose toolset is
 *  deferred server-side), and position-pairing them against the session's log
 *  would feed the wrong bytes to the model (PR #8854 review P0-2/P1-1). They
 *  keep the record-only behavior: kernel input = their own bytes, record = the
 *  permissive diff. The pi-subagent fallback channel (#2268) IS armed (#9006):
 *  a child carries its own conversation key, session and ledger, and its host
 *  replays the child's own accumulated history — the payload IS the session's
 *  echoed conversation, so the pairing premise holds against the child's OWN
 *  log. A side request or a plane-off install is likewise unarmed (recorded
 *  when the log exists). */
export function egressAuthorityArmed(input: { sideRequest: boolean; internalFallback: boolean }): boolean {
    return egressPlaneGateOn() && !input.sideRequest && !input.internalFallback;
}

/** #8781 (owner task — server-issued row identity): the structural element a
 *  core id contributes to the swap-pairing key. The kernel content hash (h_)
 *  and the server-issued row id (r<rid>) BOTH demote to the "" sentinel, the
 *  same demotion buildEgressViewRows applies to their msgid. The legacy #8781
 *  flow placeholder (`acp_flow`) demotes too (server-side, not a client
 *  identity); the post-#8949 codec "" birth handle needs no arm — it IS "".
 *  The swap pairs the flow's rebuilt base (bytes.id = r<rid>, or legacy h_)
 *  against the client's fresh cores (codec-minted "" on the egress plane, h_
 *  off it); keying all of these on "" (instead of on a volatile id that drifts
 *  with the derivation) makes the pairing survive the rewrite. #9013: the
 *  diff-side pairing (egressStructKeys, keyed on row.msgid) is RETIRED — the
 *  diff binds by rid alone and THIS is the only structural pairing left, for
 *  serving fresh client bytes onto rebuilt ledger rows. A client/host id keys
 *  on itself, untouched. */
function structElementOf(id: string): string {
    const element = elementOfCore(id).element;
    return EGRESS_H_ROOT_RE.test(element) || EGRESS_R_ROOT_RE.test(element) || FLOW_PLACEHOLDER_RE.test(element)
        ? ""
        : element;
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
export function biliStructKeys(msgs: readonly BiliMessage[]): string[] {
    const elements = new Map<string, BiliMessage[]>();
    for (const message of msgs) {
        const element = structElementOf(message.id);
        const existing = elements.get(element);
        if (existing) existing.push(message);
        else elements.set(element, [message]);
    }
    const shapeByElement = new Map<string, string>();
    for (const [element, messages] of elements) {
        shapeByElement.set(element, messages.some((message) => elementOfCore(message.id).ordinal > 0) ? "split" : "single");
    }
    return msgs.map((message) => {
        const element = structElementOf(message.id);
        const toolCallId = typeof message.toolCallId === "string" && message.toolCallId.length > 0
            ? message.toolCallId
            : null;
        // #8351 family split: a call and its result are TWO messages — the
        // toolCallId ties them, the role keeps them apart. The retired
        // egressStructKeys carried the same guarantee (the diff side now
        // pairs by rid alone, #9013).
        if (toolCallId !== null) return `${element}\u0000${message.role === "tool" ? "tool-result" : "tool-call"}\u0000tc:${toolCallId}`;
        const contentType = message.contentType ?? "text";
        const shape = shapeByElement.get(element) ?? "single";
        // #9359: carry the role so an echoed assistant reply cannot consume a
        // user row's pairing occurrence. The text shape was role-blind, so on an
        // anchor-less full resend the echoed assistant row (role=assistant)
        // shared the text key with the user rows and, by arrival order, stole the
        // next user row's slot — that user row then fell to the tail and was
        // re-booked (duplicate ledger entry + I1 mid-insertion). The role is part
        // of BOTH sides (rebuildCoreFromLog validates it against CORE_ROLES), so
        // user<->user pairing is unchanged; assistant echoes now key apart and
        // fall to the tail, where reconcileEchoedOrphans absorbs them. Tools
        // already key by toolCallId+role, so they are untouched.
        return `${element}\u0000${shape}\u0000ct:${contentType}\u0000role:${message.role}`;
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
 *  The lane passes it to the inline recordEgressTurnSafely call so the block
 *  tables get their per-turn diff (the unified-leg recorder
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
export function egressBlockLedgerFor(session: Session, compressResultStamp?: CompressResultRecord): EgressBlockLedgerInput | undefined {
    return session.metadata?.["egressAuthority"] === true || egressPlaneGateOn()
        ? { state: session.state, blockContents: session.blockContents, compressResultStamp }
        : undefined;
}


/** #B3: the EgressIdentityInput the lane seam derives from the live Session
 *  (KDD #25). Extracted so the title-refresh re-upsert after deriveTitle
 *  (prepare-openai.ts) rebuilds the row with the freshly derived title instead
 *  of the pre-derive null that resolveEgressAuthority stored on a fresh
 *  session. The mapping must not drift from the ingest session-row mapping
 *  (src/storage/ingest.ts:627-655). */
function buildEgressIdentityInput(session: Session): EgressIdentityInput {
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

/** #9604: the fold-retired rows a resend can echo. A fold retires the rows a
 *  block's covered ranges name — MINUS the rows still live (the kernel may
 *  protect a row it covers) — into the block's summary; the retired rows keep
 *  their I/U bytes in the append-only flow forever ("pruned ≠ gone", #8378/
 *  #4738). Rebuild them from the flow's last-written bytes so the pairing can
 *  offer them as ECHO slots: a stateless client's full-history resend then
 *  pairs each echo with ITS retired slot and the echo is dropped (no-op)
 *  instead of mis-consuming live slots across the fold gap and falling to
 *  the tail as untagged births (the silent full write this issue removes).
 *  Empty (=> the pairing stays live-only, byte-for-byte the old behaviour)
 *  when no fold retired a row, or the store is a shim without the reads. */
function egressFoldEchoSlots(args: {
    sessionId: string;
    st: EgressOpLogStore;
    swapBaseView: readonly EgressViewRow[];
}): Array<{ rid: number; msg: BiliMessage }> {
    const { sessionId, st, swapBaseView } = args;
    if (typeof st.egressBlockView !== "function" || typeof st.egressFlowRowsByRids !== "function") return [];
    const blocks = st.egressBlockView(sessionId);
    if (blocks.size === 0) return [];
    const liveRids = new Set<number>();
    for (const r of swapBaseView) if (r.rid !== undefined) liveRids.add(r.rid);
    const retired = new Set<number>();
    for (const block of blocks.values()) {
        for (const range of block.coveredRanges) {
            // coveredRanges are inclusive rid intervals (#9120); a covered
            // row that is STILL live is a live seed, never an echo slot.
            for (let rid = range.start; rid <= range.end; rid++) {
                if (!liveRids.has(rid)) retired.add(rid);
            }
        }
    }
    if (retired.size === 0) return [];
    const rows = st.egressFlowRowsByRids(sessionId, [...retired].sort((a, b) => a - b));
    // rebuildCoreFromLog is all-or-nothing and reads only type+bytes; the lean
    // rows carry what it needs (msgid/tokens are not part of this read — the
    // flow has no tokens column, they ride the I payload).
    const nonSystem = rows.filter((r) => r.type !== "system");
    const msgs = rebuildCoreFromLog(nonSystem.map((r) => ({ rid: r.rid, msgid: "", tokens: 0, type: r.type, bytes: r.bytes })));
    if (msgs === null) {
        // Rule 0: a fold-retired row whose flow bytes will not rebuild is
        // corruption — fail LOUD, never degrade to live-only pairing. Live-only
        // pairing is exactly the pre-#9604 behaviour that mis-pairs echoes
        // across the fold gap and silently re-writes folded content under NEW
        // rids (the frozen dup-write gate catches rewrites of EXISTING rids, not
        // births). The serving twin check does NOT cover this: assertStateTwinOfFlow
        // validates the state->flow direction, and retired rows live ONLY in the
        // flow (the fold removed them from egress_state), so corrupt retired bytes
        // pass it. Degrading here would re-enable the very bug #9604 removes.
        throw new EgressStateCorruptError(sessionId, "a fold-retired row's flow bytes will not rebuild — refusing live-only pairing, which would silently re-write folded content (#9604)");
    }
    return nonSystem.map((r, i) => ({ rid: r.rid, msg: msgs[i]! }));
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
    const base0 = recoverEgressBase(st, sessionId);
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
    // updated_at keeps the sessions row fresh. 2026-12-22 (rule 0): NO
    // best-effort degrade — a failed upsert propagates and fails the request
    // loudly; the isEgressOnSession egress_flow probe is not a fallback.
    if (armed || session.metadata["egressAuthority"] === true) {
        // 2026-12-22 (rule 0 — 兜底移除): a failed identity upsert is a loud
        // fault, not a best-effort degrade. It propagates and fails the request
        // so broken persistence surfaces immediately, instead of leaving the
        // session invisible to list/GC/load after a restart behind a warn.
        st.ensureEgressIdentity?.(buildEgressIdentityInput(session));
    }
    if (!armed) {
        // Record-only turn: the lane's own core is written as-is and served
        // as-is.
        return { base: base0.view, baseSeq: base0.seq, bootstrapping: false, swappedCore: null, recordCore: core };
    }
    if (base0.view.length === 0) {
        // Turn-1 cold start (ruling 7439-5): the client bytes are the
        // content source EXACTLY ONCE — the turn-1 record puts them in
        // the flow; from turn 2 this branch never runs again for a
        // healthy session.
        log("info", `[${sessionId}] egress-authority: bootstrap — empty flow, client bytes recorded once (turn 1 of the op-log)`);
        return { base: base0.view, baseSeq: base0.seq, bootstrapping: true, swappedCore: null, recordCore: core };
    }
    // #9533: capture-time reply rows (direction "res") are NO LONGER filtered
    // out of the swap base. The old #8841 filter dropped them because a client
    // that FABRICATES its own assistant turns and DISCARDS the server reply
    // double-books the assistant structural-key group (its text vs. the server
    // capture row), and arrival-order pairing mis-pairs them. A real client
    // operates on the anchors/reply the server returns and echoes it back, so
    // echo is absorbed onto the capture row BY IDENTITY (#8953: the rid tag /
    // server-issued r<rid> id is the only absorption channel, content equality
    // is confirmation only — not content guessing), so it does not double-book
    // — and the res row now keeps its kernel ref, so
    // it is compressible and leaves no ref-space hole (the hole that made
    // #9533's fold spec land on a dead id). The returned `base` (auth.base =
    // the record diff's `prev`) stays the full view so capture rows are still
    // retired / preserved by the diff.
    //
    // #8841 / #9302 (swap base cap): cap the swap base at the fork point /
    // client ack base (egress_base_rid). The cap's original rationale (#8841) was
    // mid-history fork children that inherited the parent's WHOLE flow — rows past
    // the fork were the PARENT's continuation, and arrival-order pairing
    // over-paired the child's fresh tail onto them (T2: the child's conv showed the
    // parent's u5 where the child's message-6 belonged). #9302 CUTS the egress
    // ledger at the fork point, so a fork child's flow no longer holds the parent's
    // post-fork rows and the cap is no longer load-bearing for that case. It stays
    // as the general incremental-lane guard: for a normal session egress_base_rid
    // == the last recorded row (buildAck sets it to currentBaseRid each turn), so
    // the cap is a no-op; it only bites a diverged session whose base rid sits
    // behind the flow's max rid (e.g. a client echo reordered past the ack base).
    // The returned `base` (the record diff's prev) stays the FULL view so rows past
    // the base are still retired by the diff, never copied into the swap identity.
    const forkPointRid = st.getEgressBaseRid?.(sessionId) ?? null;
    const swapBaseView = base0.view.filter((r) => {
        if (forkPointRid !== null && forkPointRid > 0 && (r.rid ?? 0) > forkPointRid) return false;
        return true;
    });
    const base = rebuildCoreFromLog(swapBaseView) ?? [];
    if (base.length === 0 || !egressAuthorityProbe(base, core, sessionId, log)) {
        // 2026-12-22 (rule 0 — owner ruling "eg mode: failure is failure";
        // "a3 不要回退，eg 模式不能回退到其他模式"): in eg mode a probe failure
        // (client echo reordered OR the view failed to rebuild) is a LOUD fault —
        // the turn fails, the flow is NOT advanced, and we NEVER fall back to
        // legacy client bytes. The non-eg best-effort degrade below (serve client
        // bytes, re-attempt next turn) is retained ONLY outside eg mode. NO
        // egressFlowUnreadable latch here: a probe failure is a per-turn
        // divergence (the flow itself is healthy and a later conforming turn can
        // still swap), unlike the "no healthy flow point" case above, which is
        // whole-flow-unreadable and latches for an operator reset.
        if (egressPlaneGateOn()) {
            log("error", `[${sessionId}] egress-authority: probe/rebuild failed — flow NOT advanced; eg mode refuses the legacy fallback (turn fails; a later turn re-attempts if the client echo converges)`);
            throw new EgressAuthorityRejectError(`egress-authority: session ${sessionId} conversation flow failed the probe (reordered echo or unrebuildable view) — eg mode refuses to fall back to legacy bytes`);
        }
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
    // #9604: pairing slots carry their rid and a live/echo flag. A stateless
    // client resends its WHOLE history, fold-covered originals included — the
    // fold echoes. With live-only groups those echoes mis-pair across the fold
    // gap (arrival order consumes the wrong live slots: the first echo takes
    // the first survivor's slot, ...), every mispaired row falls to the tail,
    // and the record leg BIRTHS the folded content under NEW rids — the frozen
    // dup-write assertion only catches rewrites of EXISTING rids, a birth takes
    // a new one. The fold-retired rids keep their I/U bytes in the append-only
    // flow forever ("pruned ≠ gone", #8378): admit them as ECHO slots in the
    // same structural groups, rid-ascending, so a rid-aligned resend pairs
    // each echo with ITS retired slot and the echo is dropped (no-op) instead
    // of falling to the tail. No fold (or a shim store without the reads) =>
    // no echo slots => rid-ascending live slots == view order == the old
    // arrival-order pairing, byte for byte.
    const echoSlots = egressFoldEchoSlots({ sessionId, st, swapBaseView });
    type PairSlot = { rid: number; live: boolean; msg: BiliMessage };
    const slotsByKey = new Map<string, PairSlot[]>();
    const addSlot = (key: string | undefined, slot: PairSlot): void => {
        if (key === undefined) return;
        const group = slotsByKey.get(key);
        if (group) group.push(slot);
        else slotsByKey.set(key, [slot]);
    };
    // Live slots: base[i] zips the non-system view row it was rebuilt from
    // (rebuildCoreFromLog emits exactly one message per non-system row, in
    // order — rebuildCoreForExport relies on the same zip).
    const liveRows = swapBaseView.filter((r) => r.type !== "system");
    for (let i = 0; i < base.length; i++) {
        const liveRid = liveRows[i]?.rid;
        // Non-system view rows always carry their rid (the egress identity,
        // dense one-shot). A missing rid here is a contract violation — fail
        // loud, never silently sort a live slot onto rid 0 (the system rid)
        // and mis-pair the echoes against the wrong live rows.
        if (liveRid === undefined) throw new EgressInvariantFaultError(`live view row ${i} carries no rid on session ${sessionId} — cannot pair fold echoes (#9604)`);
        addSlot(baseKeys[i], { rid: liveRid, live: true, msg: base[i]! });
    }
    // Echo slots: keys computed on the retired batch as a whole
    // (biliStructKeys' split detection is batch-scoped).
    const echoKeys = biliStructKeys(echoSlots.map((s) => s.msg));
    echoSlots.forEach((slot, i) => addSlot(echoKeys[i], { rid: slot.rid, live: false, msg: slot.msg }));
    // Rid-ascending groups: a stateless full-history resend arrives in rid
    // order, so occurrence pairing aligns echoes with THEIR slots instead of
    // mis-consuming live ones across the fold gap.
    for (const group of slotsByKey.values()) group.sort((a, b) => a.rid - b.rid);
    const baseCursor = new Map<string, number>();
    const swapped: BiliMessage[] = [];
    let echoesDropped = 0;
    // #9160: track where the client's fresh (unpaired) rows begin. Steady
    // state is append-only — paired (seed) rows first, fresh rows after. A
    // paired row AFTER the first fresh row means the arrival-order pairing
    // misaligned (#8966): no clean seed/tail boundary — report tailFrom -1
    // so the lane stays on the full pass instead of guessing.
    // #9604: the boundary is an index into `swapped`, not `core` — dropped
    // echo slots keep the two spaces apart (the kernel slices renderMsgs).
    let tailFrom = -1;
    let tailInterleaved = false;
    for (let i = 0; i < core.length; i++) {
        const c = core[i]!;
        const k = coreKeys[i]!;
        const group = slotsByKey.get(k);
        if (!group) { if (tailFrom < 0) tailFrom = swapped.length; swapped.push(c); continue; }
        const occ = baseCursor.get(k) ?? 0;
        const slot = occ < group.length ? group[occ] : undefined;
        if (slot === undefined) { if (tailFrom < 0) tailFrom = swapped.length; swapped.push(c); continue; }
        baseCursor.set(k, occ + 1);
        if (!slot.live) {
            // #9604: the row IS a fold echo — it pairs with a retired slot.
            // Drop it (no-op): the covered content is already represented by
            // the block's summary. A drop AFTER the first fresh row is the
            // same misalignment signal as a late pairing (#8966) — report -1
            // and let the full pass re-judge.
            if (tailFrom >= 0) tailInterleaved = true;
            echoesDropped++;
            continue;
        }
        if (tailFrom >= 0) tailInterleaved = true;
        // Ruling 7439-5: the served bytes follow the TABLE at every paired
        // slot. The divergence sampler above (egressAuthorityProbe) already
        // warned if the client's resend differs — a plugin client's resend is
        // the host echoing the server's conversation, so a divergent slot is
        // server-side drift (a tampered or lagging view), not a client edit.
        swapped.push(slot.msg);
    }
    log("info", `[${sessionId}] egress-authority: ${base.length} existing row(s) served from the op-log, ${echoesDropped} fold echo(s) dropped, ${Math.max(0, core.length - base.length)} fresh from the client${base0.degraded ? ` (recovered to op_seq=${base0.seq}, truncated ${base0.truncated} row(s))` : ""}`);
    // #9606: the two flavors of -1, told apart AT the swap layer. tailFrom < 0
    // with zero unpaired rows = a pure resend (the client re-sent the history
    // verbatim — nothing new to record). Interleaved pairing = misaligned
    // (#8966/#9607) — also reported as -1, but NOT a pure resend: it keeps the
    // full pass. The loop sets tailInterleaved only after a fresh row was seen
    // (tailFrom >= 0), so the second term is belt-and-suspenders.
    return { base: base0.view, baseSeq: base0.seq, bootstrapping: false, swappedCore: swapped, recordCore: swapped, tailFrom: tailInterleaved ? -1 : tailFrom, pureResend: tailFrom < 0 && !tailInterleaved };
}

/** #8921 (source-based): map the kernel's OWN emergency-truncation latch to the
 *  set of ledger rids it declared clipped. The latch (session.state.emergency
 *  TruncateLatch) is the kernel's authoritative record of every message it
 *  clipped this session — {ref: m<ledgerSeq>, text: post-clip text}. On the
 *  egress plane a message's ref IS its rid (m<rid>, #4316 layer 3), so
 *  refToIndex(clip.ref) gives the rid. The armed U-gate then exempts a U on
 *  such a rid BY PROVENANCE (the kernel said it clipped this row), never by
 *  inspecting the bytes. Exported so each prepare lane can pass
 *  `egressTruncationRids(session.state)` into its record call. */
/**
 * #9160: whether an openai-lane turn takes the incremental kernel pass. All
 * four conjuncts are load-bearing — each direction is pinned in
 * tests/egress-authority-ladder.test.ts:
 *  - egressArmed && egressSwapApplied: the kernel input was ledger bytes
 *    (authoritative); only then is a tail-only pass sound;
 *  - egTailFrom >= 0: the swap found a contiguous fresh suffix. A fold-covered
 *    echo (a stateless client resending a folded original) is dropped at the
 *    swap (#9604: it pairs with a retired slot and becomes a no-op), so it
 *    never reaches the kernel as a fresh row; what remains is the genuine
 *    tail, and -1 still means "no clean boundary" (pure echo / interleaved
 *    insert). egTailFrom = 0 (whole view fresh) stays eligible and degenerates
 *    to a full input;
 *  - snapshotRenderTailStart === undefined: a D-lane render rewrote the view
 *    with a synthetic summary anchor — no clean boundary, stay full.
 */
export function egressIncrementalPassEligible(args: {
    egressArmed: boolean;
    egressSwapApplied: boolean;
    egTailFrom: number;
    snapshotRenderTailStart: unknown;
}): boolean {
    return args.egressArmed && args.egressSwapApplied && args.egTailFrom >= 0
        && args.snapshotRenderTailStart === undefined;
}

/** #9160 follow-up: consume a resolveEgressAuthority outcome into the lane's
 *  swap state and derive the incremental tail boundary. ONE function shared by
 *  all four prepare lanes — the openai lane grew the inline version first
 *  (#9160) and anthropic/google/responses were still full-pass; this is the
 *  shared shape so the boundary derivation cannot drift between lanes.
 *
 *  - swappedCore === null: no swap happened (bootstrap / probe-fail legacy /
 *    non-armed). Nothing consumed; boundary -1 (full pass).
 *  - incrActive (#8966): the core is ALREADY authoritative — the incremental
 *    assembly (seed = ledger bytes, tail = fresh client bytes) replaced it
 *    upstream, so there is nothing to byte-swap. The boundary is the seed
 *    prefix length (incrSeedCount).
 *  - otherwise: byte-replace the client core with the ledger-paired core
 *    (table-wins, ruling 7439-5); the fresh rows are the contiguous unpaired
 *    suffix the swap reported (tailFrom), -1 when the swap found them
 *    interleaved (no contiguous suffix).
 *
 *  The lane assigns originalMessages = the returned msgs in BOTH consumed
 *  branches (the pre-swap core in the incr branch, the swapped core
 *  otherwise) and sets egressSwapApplied — identical to the pre-refactor
 *  inline blocks. */
export function egressSwapConsume(args: {
    swappedCore: BiliMessage[] | null;
    tailFrom: number | undefined;
    incrActive: boolean;
    incrSeedCount: number;
    msgs: BiliMessage[];
}): { consumed: boolean; msgs: BiliMessage[]; egTailFrom: number } {
    if (args.swappedCore === null) return { consumed: false, msgs: args.msgs, egTailFrom: -1 };
    if (args.incrActive) return { consumed: true, msgs: args.msgs, egTailFrom: args.incrSeedCount };
    return { consumed: true, msgs: args.swappedCore, egTailFrom: args.tailFrom ?? -1 };
}

/** #9160: run the kernel for one turn — the incremental tail pass when the
 *  turn is egress-authoritative with a contiguous fresh tail, the full pass
 *  otherwise. The ONLY place the two kernel entry points are chosen; all four
 *  prepare lanes call it so the gate, the tail slice, the ledger view and the
 *  protection snapshot can never drift between lanes.
 *
 *  The incremental pass feeds the kernel ONLY the fresh tail
 *  (renderMsgs.slice(egTailFrom)); the seed is ledger bytes whose
 *  refs/blocks were reconstructed from the log (#9151). The global modules
 *  (prune / absorb) are skipped between folds; the decision nodes (recommend,
 *  sync-blocks, emergency-truncate) judge on the FULL ledger view via
 *  ledgerView, and the protection set rides a snapshot computed on that same
 *  view (the stage-1 piggyback — no persistence).
 *
 *  NOTE: this returns the RAW kernel result. The seed is NOT spliced back
 *  here — on the incremental pass the kernel output IS the tail and the
 *  ledger is the only full view (#9176). The lane mutates turn.messages
 *  (applyAbsorbView, attachSubagentSessions) after this call. */
export function egressKernelPass(args: {
    core: CompressionCore;
    renderMsgs: BiliMessage[];
    egTailFrom: number;
    egressArmed: boolean;
    egressSwapApplied: boolean;
    snapshotRenderTailStart: unknown;
    state: CompressionState;
    config: Config;
    tokenCount: number;
    tokenCountSource?: "usage" | "estimate";
    renderTags?: RenderStrategy;
}): { turn: ProcessTurnResult; egIncremental: boolean } {
    const egIncremental = egressIncrementalPassEligible({
        egressArmed: args.egressArmed,
        egressSwapApplied: args.egressSwapApplied,
        egTailFrom: args.egTailFrom,
        snapshotRenderTailStart: args.snapshotRenderTailStart,
    });
    const turn = egIncremental
        ? args.core.processTurnIncremental({
            messages: args.renderMsgs.slice(args.egTailFrom),
            ledgerView: args.renderMsgs,
            state: args.state, config: args.config, tokenCount: args.tokenCount,
            tokenCountSource: args.tokenCountSource,
            renderTags: args.renderTags,
        })
        : args.core.processTurn({
            messages: args.renderMsgs, state: args.state, config: args.config,
            tokenCount: args.tokenCount, tokenCountSource: args.tokenCountSource,
            renderTags: args.renderTags,
        });
    return { turn, egIncremental };
}

export function egressTruncationRids(state: CompressionState | undefined): ReadonlySet<number> {
    const rids = new Set<number>();
    for (const clip of state?.emergencyTruncateLatch ?? []) {
        const idx = refToIndex(clip.ref);
        if (idx !== null) rids.add(idx);
    }
    return rids;
}

/**
 * #9176: map the refs the KERNEL's reasoning-blank node declared it blanked in a
 * fold to ledger rids. The fold booking's processTurn re-renders the full ledger
 * view and blanks the closed-compress-round reasoning it can finally see (the
 * cross-boundary rounds the incremental arm never sees). refToIndex gives the rid
 * (m<ledgerSeq> = m<rid> on the egress plane); the armed U-gate then exempts a U
 * on those rids — the fold blanking an already-booked reasoning row is server-side
 * reclaim by provenance, never client drift. Mirrors egressTruncationRids.
 */
export function reasoningBlankRidsFromRefs(refs: readonly string[] | undefined): ReadonlySet<number> {
    const rids = new Set<number>();
    for (const ref of refs ?? []) {
        const idx = refToIndex(ref);
        if (idx !== null) rids.add(idx);
    }
    return rids;
}

/**
 * #9362: build the fold's reasoning-reclaim declaration — the set of reasoning
 * rids the fold delta carries. reasoningBlankRidsFromRefs covers only the rows
 * the kernel's blank node zeroed (over threshold); the fold re-render can also
 * change OTHER reasoning rows' bytes (a re-stamped ts, a companion prune). The
 * fold delta's input is the server's own egress ledger (no client input enters
 * it), so every reasoning byte change in the delta is reclaim by provenance —
 * the armed U-gate must exempt those U's, or the whole booking aborts and the
 * fold's D-retirement + summary carrier leak (#9362's "born but never retired"
 * block). Scoped to reasoning rows only; the gate stays armed for everything
 * else and for callers that omit the declaration (#9232-2).
 */
export function foldReasoningReclaimRids(
    reasoningBlankRefs: readonly string[] | undefined,
    updated: readonly FoldDeltaUpdate[],
): Set<number> {
    const rids = new Set(reasoningBlankRidsFromRefs(reasoningBlankRefs));
    for (const u of updated) {
        if (u.message.contentType !== "reasoning") continue;
        const rid =
            typeof u.message.ledgerSeq === "number"
                ? u.message.ledgerSeq
                : Number(/^r([1-9]\d*)$/.exec(u.id)?.[1]);
        if (Number.isInteger(rid)) rids.add(rid);
    }
    return rids;
}

/** #8312 (the table-as-input-domain flip): the RECORD half of the seam in
 *  its post-flip shape. The flipped lanes swap PRE-kernel (resolveEgress
 * Authority above), so what gets recorded is the KERNEL'S OUTPUT — and the
 * return is the stamped view the tables now hold (the lane serves it back
 * through rebuildCoreFromLog), not a core. The ladder: identity fault → 400
 * envelope reject (the client lost its ids); invariant / corrupt /
 * concurrent-write / any other recording fault → rethrown loudly (rule 0,
 * 2026-12-22: there is NO warn-and-skip-this-turn any more — the turn's rows
 * are never dropped behind a warn). Whether a rethrown fault becomes a loud
 * 500 or a lane-level warn-and-forward depends on the CALLING lane's outer
 * catch (named record faults are rethrown there; the generic tail is still a
 * lane fallback pending the batch-2 owner decision). ORDER MATTERS: record
 * BEFORE any serve-from-log — the served view must contain THIS turn's row. */
// #9275: the ledger's established RAW client system (system row `sys_in`);
// "" when nothing is established (egress off / no row / no sys_in).
export function establishedSystemFor(sessionId: string): string {
    const st = getStore().egressOpLogStore();
    if (st === null || st === undefined) return "";
    return st.egressSystemInput?.(sessionId) ?? "";
}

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
        /** #9275: the client's RAW system for the system row's `sys_in` (see
         *  recordEgressTurn systemInput). Omitted = legacy single-text stamp. */
        systemInput?: string;
        log: LaneLog;
        blockLedger?: EgressBlockLedgerInput;
        armed?: boolean;
        /** #8349 review (Finding A): envelope cmd=create is the client's fresh
          *  truth — forward it so recordEgressTurn re-anchors the session. #9298:
          *  the reanchor retirement is now explicit — an UNTAGGED create emits ONE
          *  D+range over the non-system prev rows (buildCreateReanchorOps); a
          *  rid-TAGGED create keeps cited rows' identity (buildFoldOps). The old
          *  diffEgressView force-retire is gone; the openai lane passes the same. */
        reanchor?: boolean;
        /** 2026-12-10 (owner ruling — previous_response_id as identity anchor): the
          *  caller's chain declaration (the responses lane passes it when the body
          *  carries a non-empty previous_response_id) — see recordEgressTurn
          *  chainDeclared. An unverifiable chain declaration whose record would
          *  rewrite or retire ledger rows faults 400 + chain_anchor_unresolved. */
        chainDeclared?: boolean;
        /** #8921 (source-based): the ledger rids the kernel's emergency-truncation
          *  latch declared it clipped this session (from session.state via
          *  egressTruncationRids). Forwarded to recordEgressTurn so the armed
          *  U-gate exempts the kernel's own truncation by provenance. */
        truncatedRids?: ReadonlySet<number>;
        /** #9021: the incremental-resend arm re-records ledger seed rows the
          *  session already owns; forwarded to recordEgressTurn so the fork
          *  cutoff does not reject them (which re-mints each seed row every
          *  turn and bloats the ledger). */
        incrementalResend?: boolean;
        /** #9301: the client's anchor rid this turn reconciles FROM — set iff the
          * turn is a RECONCILE (the client's anchor was BEHIND the last anchor the
          * server issued and the reply's delivery was lost). Forwarded to
          * recordEgressTurn so the record leg retires ONLY the orphan rows booked
          * after it (buildReconcileOps) and keeps the prefix the client still
          * holds — instead of a whole-round re-anchor that would drop the prefix. */
        reconcileAnchorRid?: number;
        /** #8970: passed straight to recordEgressTurn — when present, the
          * append is DEFERRED (the batch is buffered as the turn's pending;
          * save() flushes it at res-done). */
        deferTo?: Parameters<typeof recordEgressTurn>[0]["deferTo"];
    },
): EgressViewRow[] {
    try {
        // #9232 (turn-delta half): the per-turn seam records the DELTA
        // contract — fresh rows → I, bound-and-changed rows → U (provenance
        // or fault, unchanged), byte-identical survivors → no op, never D.
        // The armed full-duplicate VIEW assertion belongs to the
        // view-recording contract, which this seam no longer produces.
        return recordEgressTurnDelta({
            store: st,
            sessionId,
            prev: args.prev,
            baseSeq: args.baseSeq,
            conversation: args.conversation,
            systemText: args.systemText,
            systemInput: args.systemInput,
            nowMs: Date.now(),
            blockLedger: args.blockLedger,
            armed: args.armed,
            reanchor: args.reanchor,
            chainDeclared: args.chainDeclared,
            truncatedRids: args.truncatedRids,
            incrementalResend: args.incrementalResend,
            reconcileAnchorRid: args.reconcileAnchorRid,
            deferTo: args.deferTo,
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
        // #9021 (rule 0): a corrupt ledger point is a server-side record
        // regression — propagate it loudly (500). A warn-and-keep-going here
        // would silently drop the turn rows from the ledger.
        if (err instanceof EgressStateCorruptError) {
            throw err;
        }
        // 2026-12-22 (rule 0 — 兜底移除): NO silent skip. A concurrent write or
        // any other recording failure propagates OUT of this function instead of
        // dropping this turn's rows and leaving the flow unadvanced. NOTE: this
        // function no longer swallows; whether the caller turns the throw into a
        // loud 500 or logs-and-forwards is the CALLING lane's outer-catch policy
        // (see prepare-{google,anthropic,responses}.ts) — a batch-2 owner call.
        throw err;
    }
}

/** #9052: stamp the flow's STRUCTURED rid onto a rebuilt conversation.
 *  Every flow row carries its number as a structured field — `row.rid`, the
 *  one-shot dense per-session number that IS the row's identity (#9013) —
 *  and this stamps that number onto the core as `ledgerSeq`, the same space
 *  the kernel's refs/prune/compress consume (CoreMessage .ledgerSeq, refs
 *  #4316 L3). The coverage intervals the kernel later proves from these
 *  stamps (CompressionBlock.coveredRanges — #9120, "recorded only when the
 *  fold can prove the claim exact") therefore live in the identical flow space:
 *  no conversion, no view lookup, no id parsing.
 *
 *  The rid is read from the ROW, never parsed out of an id string. The id
 *  parse this replaces (the first #9052 attempt) read `r<rid>` back out of
 *  the message id with a regex — the owner ruled that out: identity must
 *  never be recovered by parsing a string, because it silently degrades
 *  every id that is not already `r<rid>` (host element ids, h_ content
 *  hashes) to unattested, a rule-0 fallback. The row's rid is exact for
 *  EVERY row — h_ and host rows included — because the record leg numbers
 *  every row at record time (#8908) and the number travels WITH the row.
 *
 *  Keep rule (uniform, #9514 reviews B-1/A-F7): keep the identity the
 *  kernel keyed the row by — LIVE (msgid is a byRaw key: carriers keep
 *  their handle, host-pinned rows keep hostId) OR TOMBSTONED (the row's ref
 *  sits in deadRefs: compaction pruned the byRaw entry but the kernel keyed
 *  the bytes id once, and isCitedRow's deadRef arm still cites the row —
 *  #9355 B1). Re-keying either shape would split the fork seed (r<rid>)
 *  from the ledger bytes (the original id) and hard-throw the child's first
 *  kernel turn (#9029). Everything else (idless bytes, genuinely-unkeyed
 *  shapes) re-keys to `r<rid>` so byRaw agrees with the flow. A row with no
 *  usable rid (none on a healthy flow — rid is mandatory at record time)
 *  passes through untouched, element by element. */
export function stampFlowNumbers(
    rebuilt: readonly BiliMessage[],
    rows: readonly EgressViewRow[],
    byRaw: Readonly<Record<string, string>>,
    deadRefs: ReadonlySet<string>,
): BiliMessage[] {
    // Alignment contract: `rebuilt` comes from rebuildCoreFromLog, which
    // skips system rows (and returns null on ANY unparseable row), so on
    // success rebuilt is 1:1 with the NON-SYSTEM rows, in order. Mirror that
    // skip so the pairing stays correct even if a future caller hands us an
    // un-filtered view — the production caller (egressOpLogSource) pre-filters,
    // so this is a no-op there. Never pair positionally against rows that
    // still contain system rows: that would silently shift every stamp.
    const numbered = rows.filter((r) => r.type !== "system");
    let touched = false;
    const out = rebuilt.map((m, i) => {
        const row = numbered[i];
        if (row === undefined || typeof row.rid !== "number" || row.rid < 1) return m;
        let next = m;
        // Keep the identity the kernel keyed the row by — live (byRaw key)
        // OR tombstoned (ref in deadRefs: the kernel keyed the bytes id once,
        // compaction pruned it, isCitedRow's deadRef arm still cites it).
        // Re-keying either split the fork seed from the ledger bytes and
        // hard-threw the child (#9029) — #9514 review-B Finding 1 /
        // review-A F7. Idless and genuinely-unkeyed rows re-key.
        const keep = byRaw[m.id] !== undefined || (m.id !== "" && deadRefs.has(indexToRef(row.rid)));
        if (!keep) {
            const kernelId = `r${row.rid}`;
            if (next.id !== kernelId) next = { ...next, id: kernelId };
        }
        if (next.ledgerSeq !== row.rid) next = { ...next, ledgerSeq: row.rid };
        if (next !== m) touched = true;
        return next;
    });
    // The SAME reference is returned whenever nothing was baked, so the
    // lanes' reference-inequality discriminators keep their exact meaning
    // (the same contract the positional stamper and the retired msgid table
    // both honoured).
    return touched ? out : (rebuilt as BiliMessage[]);
}

/** Live-rid stamping (2026-11-29 owner ruling; supersedes the msgid→rid
 * lookup that the compress face used to run — retired outright (#9052):
 * the compress face now bakes the row's structured rid at source
 * (stampFlowNumbers), with no view and no table).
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
 * same inputs (same view, same ridHighWater = the flow frontier, same
 * reanchor flag) that recordEgressTurn runs a moment later, so the rids the
 * diff allocates to NEW rows are the ones their I ops will claim. Existing
 * rows keep the rids the diff reads from the materialized view. No second
 * source of truth, no guesswork: the number minted here IS the number
 * recorded — INCLUDING the create/reanchor round, where the diff's
 * force-retire retires the preflight round's rows and mints fresh rids
 * (#8774 review F2: without the flag here, a re-prepare round would stamp
 * the OLD rids into the response while the record force-retires them —
 * every citation the client echoes back would anchor on a retired row).
 * Same reference returned whenever nothing changed (reference-inequality
 * discriminators). Returns the input untouched when
 * the plane is off / the store is unavailable; a view that cannot be read
 * (corrupt or transient IO) fails closed rather than passing un-stamped rows
 * to the kernel (#9029).
 */
export function stampEgressRids(
    st: EgressOpLogStore | undefined | null,
    sessionId: string,
    msgs: readonly BiliMessage[],
    systemText: string | undefined,
    opts?: { reanchor?: boolean; incrementalResend?: boolean },
): BiliMessage[] {
    // #8908: the speculative full structural diff that used to live here is
    // retired. rid allocation is now the per-row pass in ingressEgressRows —
    // each row binds BY RID against the live view (declared acp tag, else the
    // server-issued r<rid>), everything else takes the next number above the
    // frontier. Same two guards as the record leg's upsertEgressRows (#9013:
    // rid-only binding), so the number the kernel sees IS the number the record
    // leg claims. Kept as a
    // named seam so the prepare lanes and their suites read as one entry point.
    return ingressEgressRows(st, sessionId, msgs, systemText, opts);
}

/** #8949 (retires the #8781 transport placeholder; owner task — server-issued
 *  row identity): rewrite the kernel's message id to the server-issued row id
 *  `r<rid>`. On the egress plane the codec mints NO id for id-less rows ("" =
 *  no identity yet, see kernel deriveCanonicalMessageId) — the "" is what gets
 *  stamped here. `h_` roots and the legacy `acp_flow` placeholder (#8781,
 *  retired; FLOW_PLACEHOLDER_RE) are rewritten too as defense-in-depth for
 *  pre-retirement stored bytes / any off-plane path that reaches the egress
 *  plane. ONLY those shapes are rewritten — a client/host id is the client's
 *  own identity and passes through byte-identical. Returns the SAME reference
 *  when there is nothing to rewrite (the reference-inequality discriminators in
 *  the lanes keep their meaning). The rid is the row's flow message number,
 *  minted by the per-row pass in ingressEgressRows — "the number minted here IS
 *  the number recorded". */
function withServerRowId(m: BiliMessage, rid: number): BiliMessage {
    const { element, ordinal } = elementOfCore(m.id);
    if (element !== "" && !EGRESS_H_ROOT_RE.test(element) && !FLOW_PLACEHOLDER_RE.test(element)) return m;
    const id = ordinal > 0 ? `r${rid}#p${ordinal}` : `r${rid}`;
    if (m.id === id) return m;
    return { ...m, id };
}

/** #8908 (owner task — 增量入 flow → 拿 rid → 再进内核): the per-row rid
 *  ingress that REPLACES stampEgressRids' full structural diff on the pre-kernel
 *  leg. Each row is given its number BY ROW against the live view — there is no
 *  whole-flow structural pass:
 *
 *   - a row whose leading acp tag (declaredRid) or server-issued `r<rid>` id
 *     (serverRid, recovered by buildEgressViewRows) names a LIVE row binds to
 *     that rid. The same guard upsertEgressRows uses (#8841 direction —
 *     #9013 retired msgid agreement and #9350 retired the #8841 fork cutoff:
 *     the rid IS the identity) is applied HERE so the number the kernel sees
 *     IS the number the record leg will claim — the two legs can never
 *     diverge on which row a rid binds.
 *   - any other row is a fresh row and takes the next number above the frontier
 *     (dense, monotonic, never reused).
 *
 * The rid is then stamped onto the message (ledgerSeq + `r<rid>` id via
 * withServerRowId) so the kernel renders m<rid> citations and the record leg
 * binds the row back by rid. Returns the SAME reference whenever nothing
 * changed; returns the input untouched when the plane is off / the store is
 * unavailable. A view that cannot be read (corrupt or transient IO) fails
 * closed rather than passing un-stamped rows to the kernel (#9029).
 *
 * `reanchor` mirrors the diff's force-retire (#8774 review F2): a reanchor
 * round with no row declaring a rid binds NOTHING and mints fresh rids, so a
 * re-prepare round never stamps the old rids the record leg is force-retiring. */
export function ingressEgressRows(
    st: EgressOpLogStore | undefined | null,
    sessionId: string,
    msgs: readonly BiliMessage[],
    systemText: string | undefined,
    opts?: { reanchor?: boolean; incrementalResend?: boolean },
): BiliMessage[] {
    if (st === null || st === undefined || !egressPlaneGateOn()) return msgs as BiliMessage[];
    // #9029: fail closed when the view cannot be read. A view that cannot be
    // read — corrupt state, or a transient IO error — must not silently
    // de-authority numbering; the egress plane has no id-path fallback (rid is
    // the sole address, #9013, and the kernel ref allocator now faults on
    // ledgerSeq-less rows, #9029), so returning these rows un-stamped would
    // only defer the failure into a misleading kernel fault. Let the real cause
    // propagate instead. (The compress face no longer reads the view at all —
    // since #9052 it bakes the row's structured rid at source
    // (stampFlowNumbers), so there is no view read here to fail open or
    // closed.)
    const view = st.egressStateView(sessionId);
    const next = buildEgressViewRows(msgs, systemText);
    // Live rid → row (first-wins), mirroring upsertEgressRows' prevByRid. The
    // frontier starts at the store's MAX(rid) and rises over every live rid, so
    // a fresh number is always above everything ever issued.
    const liveByRid = new Map<number, EgressViewRow>();
    let rid = Math.max(st.egressStateMaxRid?.(sessionId) ?? 0, 0);
    for (const r of view) {
        if (r.msgid === EGRESS_SYSTEM_MSGID) continue;
        if (typeof r.rid === "number" && r.rid >= 1) {
            if (!liveByRid.has(r.rid)) {
                liveByRid.set(r.rid, r);
            }
            if (r.rid > rid) rid = r.rid;
        }
    }
    const forceRetire =
        opts?.reanchor === true && !next.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.declaredRid !== undefined);
    // #9350: the #8841/#9014 fork cutoff (egress_base_rid / matchCutoffRid) is
    // REMOVED from this bind leg. #9302 made forks membership-based, so a fork
    // child's egress_base_rid is NULL and this gate was already inert there; on
    // a normal session buildAck pins egress_base_rid to the LAST req row, so the
    // gate rejected every post-base row — which is exactly the res echo a raw
    // client replays without an anchor — and re-minted it to a fresh rid each
    // turn (duplicate ledger rows + a per-turn I1 mid-history-rewrite). Binding
    // now relies on dirOk plus the record leg's content-confirm and armed
    // U-gate; a forged or drifted r<rid> still fails those. The ack watermark is
    // still written (buildAck) and still read by the swapBaseView cap.
    const consumed = new Set<number>();
    const sysOffset = next.length - msgs.length;
    let touched = false;
    const out = msgs.map((m, i) => {
        const row = next[i + sysOffset];
        // System row (sentinel rid 0) and any row buildEgressViewRows did not
        // produce a row for are left untouched.
        if (!row || row.msgid === EGRESS_SYSTEM_MSGID) return m;
        let n: number;
        // #9021: server-issued r<rid> first (sole numbering authority, #9030),
        // declared tag only as the id-less fallback — mirrors upsertEgressRows.
        const bindRid = forceRetire ? undefined : (row.rid ?? row.declaredRid);
        const existing = bindRid !== undefined && bindRid >= 1 ? liveByRid.get(bindRid) : undefined;
        if (existing !== undefined && !consumed.has(existing.rid!)) {
            // Same guard as upsertEgressRows — #9013: the rid IS the identity
            // (the msgid-agreement guard is retired; keeping it would re-diverge
            // the two legs on exactly the fork rows this binds): never cross
            // directions (#8841). The #8841 fork cutoff is gone (#9350 — inert
            // for forks since #9302, and it only rejected a booked echo's
            // re-entry). A rejected bind falls through to a fresh number.
            const pd = existing.direction;
            // #9276: a bind keyed by the server-issued r<rid> IS the row's
            // identity (#9013) — the row explicitly claims the ledger rid. The
            // direction DERIVED from its bytes (an untagged row defaults to
            // "req") is a recording hint, not evidence; it must never reject
            // that claim (res tool-call rows are never tagged — #8856 — so
            // their echo always derives "req"). A genuinely fresh row never
            // carries a prev rid; a forged or drifted r<rid> still meets
            // reconcile's content-confirm and the armed U-gate. A declaredRid-
            // only bind (tag without r<rid> id) stays strict — the tag declares
            // its own dir.
            const bindById = row.rid !== undefined;
            const dirOk = bindById || pd === undefined || row.direction === undefined || pd === row.direction;
            // #9350: the fork cutoff (cutOk) is gone — see the note above. A
            // direction-consistent bind takes the row's existing rid.
            if (dirOk) {
                n = existing.rid!;
                consumed.add(n);
            } else {
                n = ++rid;
            }
        } else {
            // Fresh row (no live counterpart, or a stale/retired rid): next
            // number above the frontier.
            n = ++rid;
        }
        let stamped: BiliMessage = m;
        if (stamped.ledgerSeq !== n) {
            stamped = { ...stamped, ledgerSeq: n };
            touched = true;
        }
        const rekeyed = withServerRowId(stamped, n);
        if (rekeyed !== stamped) {
            stamped = rekeyed;
            touched = true;
        }
        return stamped;
    });
    return touched ? out : (msgs as BiliMessage[]);
}

// #8856 (owner ruling 2026-12-18): the citation-tag stamper lived here
// (stampEgressCitations / stampEgressCitation, the #8732 native review lane's
// R5 tagger) and is REMOVED — the tag is now minted at record time in the
// storage layer (stampEgressOpCitations in egress-record.ts), from the same
// diff that issues the row's rid. The server-side stamper was wrong by
// construction on three counts (issue #8856): it tagged from a look-ahead
// ledgerSeq a later-inserted turn separator could shift (the rid-29/30
// off-by-one between the stamped rid and the recorded rid); its idless-row
// exemption (#8781) covered EVERY row after #8804 removed the pin, so the
// stamping was dead; and it ran on the req path only — the res records
// (recordEgressReply / recordEgressGenerationOrphan) never saw it. The record
// layer sees every lane and every direction, and the owner's two assertions
// (the flow-table bytes carry a tag; the tag's rid IS the row's rid) are
// checked there before any write.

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
        // + same CONTENT at every position) is a re-continuation or a retry —
        // the ledger already holds it, and recording it again would duplicate
        // the rows (an empty-input continuation whose mock/upstream reply
        // matches the previous one). This generalizes the original single-message
        // guard: a multi-part reply (assistant text + tool_calls) from a
        // chain-continuation client (previous_response_id, never re-sends
        // history) would otherwise accumulate duplicates PERMANENTLY — no later
        // request diff can remove them (the client never re-sends the history),
        // and a restart/cold load shows the reply twice to the model. Real
        // continuations differ in content → record.
        // #9271: the comparison is CONTENT, never the id field. The recorded
        // row's bytes.id is the server-issued r<rid> (the record leg rewrites
        // it, #8908), while the incoming reply carries the kernel's own id
        // ("" on the plane since #8949) — the two id spaces never agree, so
        // the old `tailId !== msg.id` comparison was dead the moment a reply
        // was recorded and every retry duplicated the tail.
        // egressEchoContentEq strips the server-managed id class (h_ /
        // r<rid> / acp_flow / ""), the citation tag layer and the volatile
        // sidecars, then compares the content JSON. The probe drops exactly
        // the fields buildEgressViewRows drops from a recorded row, so both
        // sides reduce to the same content shape.
        {
            const n = replyMessages.length;
            if (view.length >= n) {
                let allMatch = true;
                for (let i = 0; i < n; i++) {
                    const tail = view[view.length - n + i]!;
                    const msg = replyMessages[i]!;
                    if (tail.msgid === EGRESS_SYSTEM_MSGID || msg.role !== tail.role) { allMatch = false; break; }
                    const probe: Record<string, unknown> = { ...(msg as unknown as Record<string, unknown>) };
                    for (const k of ["id", "ledgerSeq", "orphan", "direction", "cacheControl", "wireIndex"]) delete probe[k];
                    if (!egressEchoContentEq(tail.bytes ?? "", JSON.stringify(probe))) { allMatch = false; break; }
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
        // #9121: legacy ledgers may still carry acp_turn_sep_* rows booked
        // before the record seam started stripping them. The flow writer now
        // refuses separator rows outright (EgressInvariantFaultError), so heal
        // the rebuilt view at read time; new sessions have none — no-op.
        const requestHistory = withoutTurnSeparators(requestCore);
        const baseSeq = st.egressStateMaxSeq(sessionId);
        const systemText = view.find((r) => r.msgid === EGRESS_SYSTEM_MSGID)?.bytes ?? "";
        const before = view.length;
        const recorded = recordEgressTurn({
            store: st,
            sessionId,
            prev: view,
            baseSeq,
            // #8774: the reply rows are SERVER-GENERATED — they enter the view
            // with the explicit 'res' direction, the same direction the
            // record-at-generation capture path gives them, so both recorders
            // agree on a row's source direction without any diff inference.
            conversation: [...requestHistory, ...replyMessages.map((m) => ({ ...m, direction: "res" as const }))],
            systemText,
            nowMs: Date.now(),
            // Record-only (unarmed): the reply is server-generated and trusted,
            // and an append never trips the armed U/D/I invariants. Since
            // #8751 this runs for EVERY mode (host included) — the record-at-generation
            // orphan reconcile in recordEgressTurn matches the reply against the
            // orphan rows already landed (bytes.id carry the canonical base), and
            // #8804's demote keeps any self-hashed h_ off the log, so a captured
            // reply never faults a host ledger; the idempotency guard above usually
            // short-circuits this call anyway (the orphan pass recorded first).
        });
        return recorded.length > before;
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        // #8856 (review P1): the owner's citation-tag assertion is a hard fault —
        // never degrade it to a warn line on the response path. Same rule as
        // recordEgressTurnSafely's rethrow ladder: the row must not land untagged.
        // Log it first, then rethrow — the throw silences every downstream warn,
        // and a silent invariant fault is the one thing we must not ship (review
        // P1-1: observability must not regress when the fault is loud).
        if (err instanceof EgressInvariantFaultError) {
            log?.("error", `[egress] reply record FAILED the citation-tag assertion (session=${sessionId}): ${err.message}`);
            throw err;
        }
        // 2026-12-22 (rule 0 — 兜底移除, owner ruling "eg mode: failure is
        // failure", #9061 batch-3 review MAJOR-1): in eg mode a reply-record
        // failure is a hard fault — mark + rethrow so the caller's eg block
        // (handoff-response.ts, the "reply record fallback FAILED" catch) surfaces
        // it loudly, instead of the best-effort swallow below letting the turn
        // "succeed" with a missing reply row. The caller logs the surfacing
        // decision, so this throws without a duplicate log line. EXCEPTION:
        // EgressConcurrentWriteError is the #8970 benign CAS guard (a concurrent
        // writer won the flush; nothing was written; the dangling wire tag
        // self-heals via the client's echo re-record) — it falls through to the
        // best-effort path in BOTH modes, consistent with handoff-response.ts:706.
        // Non-eg keeps the best-effort ladder below (shadow lane, out of scope).
        if (egressPlaneGateOn() && !(err instanceof EgressConcurrentWriteError)) {
            markEgressRecordingFault(err);
            throw err;
        }
        // #9021 (rule 0) + #8920 (non-eg best-effort): a corrupt ledger point on
        // the reply shadow lane is observable but best-effort — the reply path
        // never breaks the response. (In eg mode the gate above rethrows first.)
        if (err instanceof EgressStateCorruptError) {
            log?.("error", `[egress] reply record: corrupt ledger point (session=${sessionId}) — reply row dropped (best-effort, #8920): ${err.message}`);
            return false;
        }
        log?.("warn", `[egress] reply record skipped (session=${sessionId}): ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
}
