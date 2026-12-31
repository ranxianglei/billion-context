/**
 * PlanStrategy — the "plan" stage of the recommend→plan→execute pipeline.
 *
 * Three stages, three roles:
 *   - recommend (RecommendStrategy) produces the MENU: every compressible range
 *     plus the candidate protected ranges. It does NOT decide what folds now.
 *   - plan (PlanStrategy, this file) turns submitted candidate ranges into a
 *     CONCRETE execution plan { ranges, protectedRefs }. ALL decisions about
 *     WHAT folds live here — the executor makes none.
 *   - execute (applyCompression / the #3953 carve) folds mechanically against
 *     the plan's ranges and protectedRefs.
 *
 * Both paths reach the executor through the plan stage:
 *   - the model-driven path: the model picks ranges from the menu, the compress
 *     tool submits them, and the plan converts them into the execution plan
 *     (src/stream.ts → DefaultPlanStrategy.plan).
 *   - the passive path (#9793): pressure selects candidate ranges from the menu,
 *     plans, then folds (src/server.ts → DefaultPlanStrategy.plan).
 * So one plan owns both the #4348 compress-receipt exemptions and the #9800
 * "do not consume a compression block" exclusion — recommendation and execution
 * never disagree about what folds.
 *
 * Why the plan owns protection (and why this dissolves the #4348 tension):
 *   The recommender classifies EVERY compress exchange as a protected gap
 *   (isMessageProtected has no aged exemption) so the report/alignment views
 *   stay stable. But #4348 says compress receipts are machine exhaust: only the
 *   newest COMPRESS_EXCHANGE_KEEP_RECENT are working memory; older exchanges
 *   fold like ordinary tool messages. The apply side already honors that
 *   (filterProtectedToolMessages → isExemptFold). applyFoldExemptions closes the
 *   loop: it strips aged compress exchanges out of a candidate protected set, so
 *   a fold is never truncated at an exchange #4348 considers foldable.
 */
import type {
  CompressibleRange,
  Config,
  CompressionState,
  CoreMessage,
} from "./types.js";
import { collectAgedCompressCallIds } from "./protected.js";
import { refToIndex, indexToRef } from "./refs.js";
import { isRenderedSummaryMessage } from "./prune.js";
import {
  collectCompressCarrierCallIds,
  collectCompressCarrierMessageIds,
} from "./compress-carriers.js";

/**
 * #4348 fold exemptions: remove aged compress exchanges from a candidate
 * protected-ref set. Both halves of an exchange (tool-call and tool-result)
 * share a toolCallId, so both refs drop together — matching the apply side's
 * filterProtectedToolMessages exemption exactly. Single source of truth used by
 * the model-driven path and the plan stage alike.
 */
export function applyFoldExemptions(
  messages: CoreMessage[],
  state: CompressionState,
  config: Config,
  candidateRefs: ReadonlySet<string>,
): Set<string> {
  const protectedRefs = new Set(candidateRefs);
  if (protectedRefs.size === 0) return protectedRefs;
  const agedCallIds = collectAgedCompressCallIds(messages, config);
  if (agedCallIds.size === 0) return protectedRefs;
  const byRaw = state.messageRefs?.byRaw;
  if (!byRaw) return protectedRefs;
  for (const m of messages) {
    if (m.toolCallId && agedCallIds.has(m.toolCallId)) {
      const ref = byRaw[m.id];
      if (ref !== undefined) protectedRefs.delete(ref);
    }
  }
  return protectedRefs;
}

/**
 * The minimal range shape the plan stage needs. Both the model's
 * CompressRangeSpec (carries a summary) and the recommender's
 * CompressibleRange (carries count/tokens) satisfy it. The plan is generic over
 * the caller's range type (model path: CompressRangeSpec; passive path:
 * CompressibleRange) and MAY drop ranges that violate a protection rule.
 */
export interface PlanRange {
  startRef: string;
  endRef: string;
}

/**
 * Parse a message ref ("mNNNNN") to its number, or null for anything else.
 * Delegates to the canonical refToIndex (kernel/src/refs.ts), which trims,
 * lowercases, and bounds-checks — so an uppercase "M00003" parses as a message
 * ref exactly as every other ref parser here does (#9800 F1: the old
 * startsWith("m") was case-sensitive and let uppercase refs slip past the plan
 * guards). A block-id ref ("bN") denotes block-boundary distillation, not a raw
 * fold, and is never rejected by #9800 measure 4.
 */
function messageRefNumber(ref: string): number | null {
  return refToIndex(ref);
}

/**
 * #9800 (measure 4) — would folding `range` consume an ACTIVE compression block?
 *
 * A raw message-ref range (startRef/endRef are mNNNNN) whose ref span overlaps
 * an active block's recorded span (startRef..endRef) would, at execute time, be
 * re-scanned as nested inside that block and consume it — the "t1 eats t1"
 * straddle. The ruling is that t1 never consumes t1: a raw fold produces tier 1
 * and may consume NO existing block; folding blocks requires block-boundary
 * distillation (block-id refs bN..bM), a different ref space that is never
 * rejected here.
 *
 * The recommender already avoids proposing such ranges (measure 3: covered +
 * compress-carrier holes). This is the plan-stage backstop that force-excludes
 * them even when a model submits an overlapping range directly.
 */
function consumesActiveBlock(state: CompressionState, range: PlanRange): boolean {
  const rStartRaw = messageRefNumber(range.startRef);
  const rEndRaw = messageRefNumber(range.endRef);
  if (rStartRaw === null || rEndRaw === null) return false; // block-id range: distillation
  // #9800: the executor normalizes reversed refs (resolveBoundaries swaps them), so
  // the overlap check must too — a reversed range covers the same span as its
  // forward form, and comparing raw endpoints would make the span test vacuous.
  const rStart = Math.min(rStartRaw, rEndRaw);
  const rEnd = Math.max(rStartRaw, rEndRaw);
  const blocks = state.blocks ?? [];
  for (const b of blocks) {
    if (!b.active || b.startRef === undefined || b.endRef === undefined) continue;
    const bStart = messageRefNumber(b.startRef);
    const bEnd = messageRefNumber(b.endRef);
    if (bStart === null || bEnd === null) continue;
    if (bStart <= rEnd && bEnd >= rStart) return true; // ref-span overlap
  }
  return false;
}

/**
 * #9800 (measure 4, carrier half) — the message refs (as numbers) of the summary
 * carriers of ACTIVE blocks.
 *
 * A compress tool-call message is the summary carrier for the block it created:
 * while the call is visible the pruned view does NOT render the block's summary
 * anchor (prune.ts #4311), and the plugin channel's anchor is an empty shell, so
 * the summary exists ONLY in the call message. The carrier ref is structurally
 * OUTSIDE its own block's recorded span (the call is appended after the content
 * it carries, so carrierRef > block.endRef) — consumesActiveBlock's span-overlap
 * check therefore does NOT catch a range that covers the carrier while avoiding
 * the block span. This precomputes the carrier refs so the plan can force-exclude
 * any range covering one: the plan-stage backstop for the recommender's measure-3
 * carrier holes (recommend.ts / turn-strategy.ts).
 */
function collectActiveCarrierRefs(
  state: CompressionState,
  messages: CoreMessage[],
): Set<number> {
  const refs = new Set<number>();
  const carrierCallIds = collectCompressCarrierCallIds(state);
  if (carrierCallIds.size === 0) return refs;
  const carrierMsgIds = collectCompressCarrierMessageIds(messages, carrierCallIds);
  if (carrierMsgIds.size === 0) return refs;
  const byRaw = state.messageRefs?.byRaw;
  if (!byRaw) return refs;
  for (const msgId of carrierMsgIds) {
    const ref = byRaw[msgId];
    if (ref === undefined) continue;
    const refNum = messageRefNumber(ref);
    if (refNum !== null) refs.add(refNum);
  }
  return refs;
}

/**
 * #9800 (measure 4, summary-node door) — does `ref` resolve to a rendered block
 * summary node (acp_summary_bN, the exact shape prune emits)?
 *
 * A rendered-summary node carries a fresh ref that sits OUTSIDE its block's
 * recorded span, so a range starting at it slips past both the span-overlap and
 * carrier guards — but the executor's index-based nesting scan
 * (blockVisibleInRange, boundaries.ts) still finds the block "visible in range"
 * and consumes it, deleting the summary with zero errors/warnings (the livelock
 * guard needs an empty filtered set, so it does not fire). The recommender never
 * proposes such a range (it skips summary nodes), and folding a block is
 * expressed by its block id (bN), never its rendered-summary node — so the plan
 * force-excludes any range whose endpoint is one.
 */
function isSummaryEndpoint(
  state: CompressionState,
  messages: CoreMessage[],
  ref: string,
): boolean {
  // #9800 (correctness review): canonicalize the ref before the byRef lookup —
  // byRef keys are canonical lowercase padded refs, so a raw lookup misses
  // uppercase/unpadded refs (M00003, m3) and lets them bypass the door. The
  // refToIndex path handles case + padding (the same F1 normalization); non-message
  // refs (bN, BLOCKED) yield null → false, unchanged behavior.
  const idx = refToIndex(ref);
  if (idx === null) return false;
  const msgId = state.messageRefs?.byRef?.[indexToRef(idx)];
  if (msgId === undefined) return false;
  const msg = messages.find((m) => m.id === msgId);
  return msg !== undefined && isRenderedSummaryMessage(msg);
}

export interface PlanInput<TRange extends PlanRange = CompressibleRange> {
  /**
   * The ranges the caller intends to fold this pass — submitted by the model
   * (model-driven plan) or pressure-selected from the menu by the passive
   * path (#9793). The plan converts them into the execution plan.
   */
  candidates: TRange[];
  /** Candidate protected refs from the recommender (ProtectedRange.refs). */
  candidateProtectedRefs: ReadonlySet<string>;
  /** The message view the fold runs on (the same view the executor sees). */
  messages: CoreMessage[];
  /** Compression state — messageRefs.byRaw maps a raw message id → ref (mNNNNN). */
  state: CompressionState;
  /** Config (isCompressTool etc.). */
  config: Config;
}

/** #9800 F4: why the plan refused a candidate range (no silent drops). */
export type FoldRejectionReason =
  /** Endpoint resolves to a rendered summary node (acp_summary_bN). */
  | "summary-endpoint"
  /** One message ref + one block ref — ambiguous for the executor's index span. */
  | "mixed-endpoints"
  /** Raw range overlaps an active block's recorded span (would consume it). */
  | "consumes-active-block"
  /** Raw range covers an active block's summary-carrier ref. */
  | "covers-active-carrier";

export interface FoldPlan<TRange extends PlanRange = CompressibleRange> {
  /** The ranges to fold this pass — the executor folds exactly these. */
  ranges: TRange[];
  /**
   * The effective protected refs — candidates minus whatever this plan decided
   * is foldable. The executor truncates a fold at exactly these (and no others).
   */
  protectedRefs: Set<string>;
  /**
   * #9800 F4: the candidate ranges this plan REFUSED, each with the reason — so
   * a dropped range is observable (the model path can tell the caller, the
   * passive path can log) instead of vanishing silently. Empty when nothing is
   * refused. Selection policy lives in the caller (#9793); this is the plan's
   * refusal ledger.
   */
  rejected: Array<{ range: TRange; reason: FoldRejectionReason }>;
}

export interface PlanStrategy {
  readonly name: string;
  /** Pure: turns candidate ranges + candidate protections into a concrete plan. */
  plan<TRange extends PlanRange>(input: PlanInput<TRange>): FoldPlan<TRange>;
}

/**
 * #4348-aware + #9800-enforcing plan: strips aged compress exchanges from the
 * candidate protected set, and force-excludes any candidate range that would
 * consume an active compression block or delete its summary carrier (the "t1
 * does not consume t1" ruling).
 * Selection policy (how much to fold) is the caller's job (#9793); the plan owns
 * what folds and what is protected. Other PlanStrategy implementations can
 * encode different protection / selection policies.
 */
export class DefaultPlanStrategy implements PlanStrategy {
  readonly name = "default";

  plan<TRange extends PlanRange>(input: PlanInput<TRange>): FoldPlan<TRange> {
    const { candidates, messages, config, state, candidateProtectedRefs } = input;
    const protectedRefs = applyFoldExemptions(
      messages,
      state,
      config,
      candidateProtectedRefs,
    );
    // #9800 (measure 4): force-exclude any candidate range that would consume an
    // active compression block OR delete an active block's summary carrier, so
    // the executor never folds it and the block + its summary survive (the "t1
    // does not consume t1" ruling). A block-id (distillation) range is never
    // excluded. The recommender already avoids proposing such ranges (measure 3);
    // this is the plan-stage backstop for model-submitted ranges.
    const carrierRefs = collectActiveCarrierRefs(state, messages);
    // #9800 F4: collect refusals with their reason instead of dropping silently.
    const ranges: TRange[] = [];
    const rejected: Array<{ range: TRange; reason: FoldRejectionReason }> = [];
    for (const range of candidates) {
      // #9800 summary-node ref door: a range whose endpoint resolves to a
      // rendered summary node (acp_summary_bN) carries a fresh ref outside its
      // block's span, so it slips past the span + carrier guards below — but the
      // executor's index-based nesting still consumes the block. Reject it (the
      // recommender never proposes it; folding a block uses its block id).
      if (
        isSummaryEndpoint(state, messages, range.startRef) ||
        isSummaryEndpoint(state, messages, range.endRef)
      ) {
        rejected.push({ range, reason: "summary-endpoint" });
        continue;
      }
      const rStartRaw = messageRefNumber(range.startRef);
      const rEndRaw = messageRefNumber(range.endRef);
      // #9800 F2: classify endpoints before applying guards. Mixed message/block
      // endpoints are ambiguous — the executor resolves the block endpoint to an
      // index span that can consume an active block or cover a carrier without
      // either endpoint matching a block's recorded span — so reject rather than
      // silently exempt. Both non-message = block-boundary distillation (exempt);
      // both message = raw fold (block-overlap + carrier guards below).
      if ((rStartRaw === null) !== (rEndRaw === null)) {
        rejected.push({ range, reason: "mixed-endpoints" });
        continue;
      }
      if (rStartRaw === null || rEndRaw === null) {
        ranges.push(range); // both block refs: distillation
        continue;
      }
      if (consumesActiveBlock(state, range)) {
        rejected.push({ range, reason: "consumes-active-block" });
        continue;
      }
      // #9800: normalize reversed endpoint order. The executor's resolveBoundaries
      // swaps reversed refs (m00010..m00002 folds the same span as m00002..m00010),
      // so the carrier-coverage check must compare against the normalized span —
      // otherwise a reversed range makes the [rStart,rEnd] interval empty and slips
      // past the guard (the carrier sits inside the span the executor will fold).
      const rStart = Math.min(rStartRaw, rEndRaw);
      const rEnd = Math.max(rStartRaw, rEndRaw);
      let coversCarrier = false;
      for (const carrierRef of carrierRefs) {
        if (carrierRef >= rStart && carrierRef <= rEnd) {
          coversCarrier = true;
          break;
        }
      }
      if (coversCarrier) {
        rejected.push({ range, reason: "covers-active-carrier" });
        continue;
      }
      ranges.push(range);
    }
    return { ranges, protectedRefs, rejected };
  }
}
