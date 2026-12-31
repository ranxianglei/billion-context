/**
 * PlanStrategy — the "plan" stage of the recommend→plan→execute pipeline.
 *
 * Three stages, three roles:
 *   - recommend (RecommendStrategy) produces the MENU: every compressible range
 *     plus the candidate protected ranges. It does NOT decide what folds now.
 *   - plan (PlanStrategy, this file) turns submitted candidate ranges into a
 *     CONCRETE execution plan { ranges, protectedRefs }. ALL protection
 *     decisions live here — the executor makes none.
 *   - execute (applyCompression / the #3953 carve) folds mechanically against
 *     the plan's ranges and protectedRefs.
 *
 * Two ways to reach the executor:
 *   - plan → execute (no model): the passive path (#9793) pressure-selects
 *     candidate ranges from the menu, plans, then folds. This is the chain that
 *     must work end-to-end now.
 *   - recommend → execute (model-driven): the model picks ranges from the menu
 *     and the compress tool folds them. The model path does NOT go through the
 *     plan stage; it applies the same #4348 fold exemptions directly (via
 *     applyFoldExemptions below) so both paths agree on compress receipts.
 *   (Future: a model-driven plan — the model submits ranges, the plan converts
 *   them into a concrete execution plan, the executor folds.)
 *
 * Why the plan owns protection (and why this dissolves the #4348 tension):
 *   The recommender classifies EVERY compress exchange as a protected gap
 *   (isMessageProtected has no aged exemption) so the report/alignment views
 *   stay stable. But #4348 says compress receipts are machine exhaust: only the
 *   newest COMPRESS_EXCHANGE_KEEP_RECENT are working memory; older exchanges
 *   fold like ordinary tool messages. The apply side already honors that
 *   (filterProtectedToolMessages → isExemptFold). applyFoldExemptions closes the
 *   loop: it strips aged compress exchanges out of a candidate protected set, so
 *   a fold is never truncated at an exchange #4348 considers foldable. The plan
 *   stage and the model-driven path both call it — one source of truth, so
 *   recommendation and execution never disagree about compress receipts.
 */
import type {
  CompressibleRange,
  Config,
  CompressionState,
  CoreMessage,
} from "./types.js";
import { collectAgedCompressCallIds } from "./protected.js";

/**
 * Rule-based TIER protection (the #4348 "protect newest 3 compress exchanges"
 * is only a small exhaust optimization — this is the load-bearing rule). A fold
 * that DISTILLS existing blocks produces a block one tier above the lowest tier
 * it consumes; it may only consume blocks of a STRICTLY LOWER tier than the one
 * it produces. So a fold producing tier T protects every existing block of
 * tier >= T and consumes only tier < T blocks:
 *   - a t1 fold (raw messages only, produces tier 1) consumes NO existing block;
 *   - a t2 fold (distills tier-1 blocks, produces tier 2) consumes tier-1 but
 *     protects tier-2+;
 *   - a t3 fold consumes tier 1/2, protects tier-3+.
 * This is the fix for the reported bug: a LATER fold consuming/removing an
 * EARLIER compression block, because nothing in the plan shielded it. The
 * protection lives in the PLAN (the single source of truth for protection), so
 * both the model-driven and passive paths agree on it.
 *
 * Returns the raw message ids (directMessageIds) of the protected blocks, which
 * the caller turns into refs. Blocks are matched to a candidate range by their
 * ref span (startRef..endRef) overlapping the range.
 */
export function collectTierProtectedBlockMessageIds(
  state: CompressionState,
  candidates: ReadonlyArray<PlanRange>,
): Set<string> {
  const protectedIds = new Set<string>();
  const blocks = state.blocks ?? [];
  if (blocks.length === 0 || candidates.length === 0) return protectedIds;
  for (const range of candidates) {
    const overlapping = blocks.filter(
      (b) =>
        b.active &&
        b.startRef !== undefined &&
        b.endRef !== undefined &&
        b.startRef <= range.endRef &&
        b.endRef >= range.startRef,
    );
    if (overlapping.length === 0) continue; // raw-only fold: consumes nothing
    const minTier = Math.min(...overlapping.map((b) => b.tier));
    const producedTier = Math.min(3, minTier + 1); // tier this fold produces
    // protect every block of tier >= the tier this fold produces
    for (const b of overlapping) {
      if (b.tier >= producedTier) {
        for (const id of b.directMessageIds) protectedIds.add(id);
      }
    }
  }
  return protectedIds;
}

/**
 * #4348 fold exemptions: remove aged compress exchanges from a candidate
 * protected-ref set. Both halves of an exchange (tool-call and tool-result)
 * share a toolCallId, so both refs drop together — matching the apply side's
 * filterProtectedToolMessages exemption exactly. Single source of truth used by
 * the model-driven path (recommend→execute) and the plan stage alike.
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
 * CompressibleRange (carries count/tokens) satisfy it. The plan passes ranges
 * through UNTOUCHED — only the protection set is computed here — so it is
 * generic over the caller's range type (model path: CompressRangeSpec; passive
 * path: CompressibleRange).
 */
export interface PlanRange {
  startRef: string;
  endRef: string;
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

export interface FoldPlan<TRange extends PlanRange = CompressibleRange> {
  /** The ranges to fold this pass — the executor folds exactly these. */
  ranges: TRange[];
  /**
   * The effective protected refs — candidates minus whatever this plan decided
   * is foldable. The executor truncates a fold at exactly these (and no others).
   */
  protectedRefs: Set<string>;
}

export interface PlanStrategy {
  readonly name: string;
  /** Pure: turns candidate ranges + candidate protections into a concrete plan. */
  plan<TRange extends PlanRange>(input: PlanInput<TRange>): FoldPlan<TRange>;
}

/**
 * #4348-aware plan: passes the caller's candidate ranges through as the ranges
 * to fold, and strips aged compress exchanges from the candidate protected set
 * (older than the newest COMPRESS_EXCHANGE_KEEP_RECENT are machine exhaust and
 * foldable). Selection policy (how much to fold, e.g. pressure-driven) is the
 * caller's job (#9793); the plan owns protection. Other PlanStrategy
 * implementations can encode different protection / selection policies.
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
    // Rule-based tier protection: shield the direct messages of every existing
    // block of tier >= the tier a candidate fold would produce, so a later fold
    // never consumes an earlier compression block (the reported bug). Merged
    // into the plan's protected set — the executor carves around these refs.
    const byRaw = state.messageRefs?.byRaw;
    if (byRaw) {
      for (const id of collectTierProtectedBlockMessageIds(state, candidates)) {
        const ref = byRaw[id];
        if (ref !== undefined) protectedRefs.add(ref);
      }
    }
    return { ranges: candidates, protectedRefs };
  }
}
