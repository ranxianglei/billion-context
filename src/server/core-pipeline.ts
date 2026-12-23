// #9174 — the ONE shared middle layer of the request pipeline (record seam).
//
// Before this module the four wire lanes (prepare-openai / prepare-anthropic /
// prepare-google / prepare-responses) each carried their OWN byte-for-byte copy
// of the egress recording seam: the deferred-booking handler (#8970) and the
// record leg (recordEgressTurnSafely → syncCarrierRidsFromLedger →
// rebuildCoreFromLog → serve-from-log). Changing any of them meant editing four
// places and always missing at least one. These two functions are that seam,
// extracted ONCE; the lanes call them.
//
// What stays in the lanes (deliberately):
//   - the wire→core parse and the core→wire render (inbound/outbound),
//   - the openai record leg, which is a DIFFERENT shape (recordEgressTurn
//     direct + rebuildOutboundFromLog + egressServedFromLog + an inner
//     try/catch) — it reuses makeEgressDeferHandler but keeps its own body,
//   - the fault ladder (per-lane: the typed-fault sets genuinely differ by
//     what each lane can reach, and the F-C re-decode tail is protocol-specific).

import { recordEgressTurnSafely, egressBlockLedgerFor, egressTruncationRids, egressKernelPass, type EgressAuthorityOutcome } from "./egress-lane-io.js";
import { registerEgressPending, migrateEgressPendingForRefold, type EgressPendingTurn } from "./egress-pending.js";
import { syncCarrierRidsFromLedger, type Session } from "../session.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import {
    anthropicToCore, coreToAnthropic,
    openaiToCore, coreToOpenai,
    googleToCore, coreToGoogle,
    responsesToCore, coreToResponses,
    type AnthropicRequestBody, type OpenAIRequestBody, type GoogleRequestBody, type ResponsesRequestBody,
    type BiliMessage,
} from "acp-kernel/wire";
import type { CompressionCore, Config, RenderStrategy } from "acp-kernel";

/** The log funnel every lane already passes around (egress-lane-io.ts keeps
 *  its LaneLog private; the signature is identical). */
type LaneLog = (level: string, msg: string) => void;

/** The exact callback type recordEgressTurnSafely expects for deferTo,
 *  derived from the source so it can never drift from the record seam. */
type EgressDeferHandler = NonNullable<Parameters<typeof recordEgressTurnSafely>[2]["deferTo"]>;

// ---------------------------------------------------------------------------
// 1. The deferred-booking handler (#8970) — was five byte-identical copies.
// ---------------------------------------------------------------------------

/** Build the deferTo callback handed to the record leg. The record seam buffers
 *  this turn's req batch as the session's pending turn instead of appending it;
 *  the reply flushes it at res-done (save()).
 *
 *  #8970 (review HIGH-1): an overflow refold re-prepares the SAME round, so the
 *  pending is migrated in place (migrateEgressPendingForRefold) and the reply's
 *  handle stays valid; a non-reprepare register against the same tail is the
 *  TOCTOU resend, which register's eviction drops as stale.
 *
 *  The handler also reports the largest non-res insert rid in the batch, which
 *  the caller keeps as the ack watermark (egressPendingMaxRid). */
export function makeEgressDeferHandler(args: {
    sessionId: string;
    egressTailKey: string;
    isReprepare: boolean;
    setPending: (handle: EgressPendingTurn, maxRid: number | undefined) => void;
}): EgressDeferHandler {
    const { sessionId, egressTailKey, isReprepare, setPending } = args;
    return (batch) => {
        const migrated = isReprepare ? migrateEgressPendingForRefold(sessionId, egressTailKey, batch) : undefined;
        const handle = migrated ?? registerEgressPending(sessionId, batch, egressTailKey);
        let maxRid: number | undefined;
        for (const op of batch.ops) if (op.type === "I" && op.rid > 0 && op.direction !== "res" && (maxRid === undefined || op.rid > maxRid)) maxRid = op.rid;
        setPending(handle, maxRid);
    };
}

// ---------------------------------------------------------------------------
// 2. The record leg (form A) — was three near-identical copies (google,
//    anthropic, responses). openai's leg is a different shape and stays inline.
// ---------------------------------------------------------------------------

/** Record this turn through the egress op-log seam and serve the rebuilt view
 *  back through onRebuilt. This is the whole "ledger record + outbound
 *  rebuild" step the lanes used to duplicate.
 *
 *  Gate (#7574): when the authority resolved a base but its recordCore is null
 *  (a resolve that refused to hand this turn a recordable view — damaged log or
 *  armed probe failure), the flow is NOT written; return false and let the lane
 *  keep its own core (the retry self-heals).
 *
 *  On a successful record the carrier rids are backfilled from the booked
 *  ledger (#9004: the carrier binds by rid, not msgid), and — only on an
 *  authoritative turn (armed + swap applied) — the outbound is rebuilt from the
 *  log and handed to onRebuilt so the lane renders ITS wire shape from the
 *  rebuilt core.
 *
 *  A null rebuild here is NOT a typed fault: it preserves these three lanes'
 *  long-standing behavior — the kernel output is served beside the ledger and
 *  onRebuilt is simply skipped. This extraction deliberately does not change
 *  that. (The openai leg fails loudly on this exact case with
 *  EgressInvariantFaultError; aligning these lanes to that is a behavior change
 *  that belongs in its own PR, not a silent refactor.) Typed faults raised by
 *  the record itself ARE rethrown by recordEgressTurnSafely and surface through
 *  the lane's catch ladder.
 *
 *  Returns whether the turn was recorded (recorded !== null), which the lane
 *  stores as egressRecordOk for the ack gate. */
export function recordEgressLaneTurn(args: {
    st: Parameters<typeof recordEgressTurnSafely>[0];
    sessionId: string;
    session: Session;
    log: LaneLog;
    egressAuth: EgressAuthorityOutcome | null;
    egressArmed: boolean;
    egressSwapApplied: boolean;
    incrementalResend: boolean;
    /** The kernel's OUTPUT this turn, in the shape recordEgressTurn expects
     *  (the caller applies withoutTurnSeparators when its core still carries
     *  turn separators; the responses core is pre-cleaned). */
    conversation: readonly BiliMessage[];
    systemText: string;
    chainDeclared?: boolean;
    deferTo: EgressDeferHandler;
    onRebuilt: (rebuilt: BiliMessage[]) => void;
}): boolean {
    const { st, sessionId, session, log, egressAuth, egressArmed, egressSwapApplied, incrementalResend, conversation, systemText, chainDeclared, deferTo, onRebuilt } = args;
    if (egressAuth !== null && egressAuth.recordCore === null) return false;
    const recorded = recordEgressTurnSafely(st, sessionId, {
        prev: egressAuth !== null && egressAuth.base.length > 0 ? egressAuth.base : undefined,
        baseSeq: egressAuth?.baseSeq ?? 0,
        incrementalResend,
        conversation,
        systemText,
        log,
        blockLedger: egressBlockLedgerFor(session),
        armed: egressArmed,
        chainDeclared,
        truncatedRids: egressTruncationRids(session.state),
        deferTo,
    });
    if (recorded !== null) syncCarrierRidsFromLedger(session, recorded);
    if (recorded !== null && egressSwapApplied) {
        const rebuilt = rebuildCoreFromLog(recorded);
        if (rebuilt !== null) onRebuilt(rebuilt);
    }
    return recorded !== null;
}

// ---------------------------------------------------------------------------
// 3. The cross-protocol composition — the payoff of the three-layer split.
//
//    LAYER 1 inbound  : wire(A) → protocol-agnostic core messages  (XToCore)
//    LAYER 2 middle   : the ONE protocol-agnostic kernel turn       (egressKernelPass → processTurn)
//    LAYER 3 outbound : core messages → wire(B)                    (coreToX)
//
//    Before the split, each prepare* lane FUSED layer 1 and layer 3 into one
//    1000+ line function bound to a single `protocol` variable, so inbound and
//    outbound could never differ. The split makes A ≠ B expressible: the middle
//    below is the same code path every same-protocol lane runs; only the two
//    adapters around it change.
// ---------------------------------------------------------------------------

/** The four wire protocols a lane can speak, inbound or outbound. */
export type CrossWireProtocol = "anthropic" | "openai" | "google" | "responses";

/** LAYER 1 — inbound adapter: wire(A) → core messages. One per protocol; a thin
 *  call over the kernel's pure XToCore primitive (the conversion itself lives in
 *  the kernel, untouched). This is the inbound half the lanes used to fuse.
 *
 *  WARNING — system content is NOT carried. Each XToCore returns a side field for
 *  the wire's system prompt (anthropic system + cacheControls, openai systemText,
 *  google systemInstruction, responses systemParts); this returns only .msgs and
 *  drops all of it. Harmless for the lean composition below (its test bodies carry
 *  no system), but a PRODUCTION wiring MUST thread the system through or throw
 *  loudly — silently dropping it is exactly a rule-0 degradation. */
export function inboundToCore(
    protocol: CrossWireProtocol,
    body: unknown,
    opts: { egressPlaneOn?: boolean } = {},
): BiliMessage[] {
    switch (protocol) {
        case "anthropic": return anthropicToCore(body as AnthropicRequestBody, opts).msgs;
        case "openai":    return openaiToCore(body as OpenAIRequestBody, opts).msgs;
        case "google":    return googleToCore(body as GoogleRequestBody, opts).msgs;
        case "responses": return responsesToCore(body as ResponsesRequestBody, opts).msgs;
    }
}

/** LAYER 3 — outbound adapter: core messages → wire(B). One per protocol; a thin
 *  call over the kernel's pure coreToX primitive. */
export function coreToWire(
    protocol: CrossWireProtocol,
    messages: BiliMessage[],
    opts: { model?: string } = {},
): unknown {
    switch (protocol) {
        case "anthropic": return coreToAnthropic(messages);
        case "openai":    return coreToOpenai(messages);
        case "google":    return coreToGoogle(messages, { model: opts.model });
        case "responses": return coreToResponses(messages);
    }
}

/** The cross-protocol composition: inbound(A) → shared kernel middle →
 *  outbound(B). This is what the three-layer split makes EXPRESSIBLE. The middle
 *  (egressKernelPass → processTurn) is the SAME protocol-agnostic code path every
 *  same-protocol lane runs; only the two adapters differ.
 *
 *  The middle here is the lean, deterministic path (egressArmed=false → a plain
 *  processTurn: no egress authority, no swap, no record). It also does NOT carry
 *  any protocol's system prompt (see inboundToCore's warning) — wiring this into a
 *  live request path requires threading system through first. The full production
 *  middle layers egress authority, the record seam (recordEgressLaneTurn above),
 *  nudge injection and each protocol's bookkeeping ON TOP of this same kernel
 *  call — the lane-specific bookkeeping is deliberately NOT folded into a single
 *  pass (it genuinely differs per lane: see the divergence notes in the issue);
 *  what the split guarantees is that the wire↔core conversion and the kernel turn
 *  are each written ONCE and freely composable. */
export function composeCrossProtocol(args: {
    core: CompressionCore;
    session: Session;
    config: Config;
    inboundProtocol: CrossWireProtocol;
    inboundBody: unknown;
    outboundProtocol: CrossWireProtocol;
    model?: string;
    renderTags?: RenderStrategy;
}): { outbound: unknown; turn: ReturnType<typeof egressKernelPass>["turn"] } {
    const renderMsgs = inboundToCore(args.inboundProtocol, args.inboundBody, { egressPlaneOn: false });
    const tokenCount = estimateWireTokens(renderMsgs);
    const { turn } = egressKernelPass({
        core: args.core,
        renderMsgs,
        egTailFrom: 0,
        egressArmed: false,
        egressSwapApplied: false,
        snapshotRenderTailStart: undefined,
        state: args.session.state,
        config: args.config,
        tokenCount,
        tokenCountSource: "estimate",
        renderTags: args.renderTags,
        contentStore: undefined,
    });
    const outbound = coreToWire(args.outboundProtocol, turn.messages as BiliMessage[], { model: args.model });
    return { outbound, turn };
}

/** A rough token estimate for the lean composition path. The production lanes
 *  use effectiveTokenCount with protocol-specific image reserves; this only needs
 *  to stay small enough that a short prompt runs a deterministic pass-through
 *  turn under the ceiling. */
function estimateWireTokens(messages: BiliMessage[]): number {
    let chars = 0;
    for (const m of messages) if (typeof m.text === "string") chars += m.text.length;
    return Math.max(1, Math.ceil(chars / 4));
}
