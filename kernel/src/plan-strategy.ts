/**
 * PlanStrategy — the "plan" stage of the recommend→plan→execute pipeline.
 *
 * The recommender (RecommendStrategy) produces the MENU of compressible ranges.
 * The plan decides which messages a fold must NOT touch. ALL protection
 * decisions live here — the executor (applyCompression / the #3953 carve) folds
 * mechanically against the resulting protected set and makes no protection
 * decisions of its own.
 *
 * Why the plan owns protection (and why this dissolves the #4348 tension):
 *   The recommender classifies EVERY compress exchange as a protected gap
 *   (isMessageProtected has no aged exemption) so the report/alignment views
 *   stay stable. But #4348 says compress receipts are machine exhaust: only the
 *   newest COMPRESS_EXCHANGE_KEEP_RECENT are working memory; older exchanges
 *   fold like ordinary tool messages. The apply side already honors that
 *   (filterProtectedToolMessages → isExemptFold). The plan closes the loop: it
 *   strips aged compress exchanges out of the protected set the carve consumes,
 *   so a fold is never truncated at an exchange #4348 considers foldable.
 *   Recommendation and execution therefore no longer disagree about compress
 *   receipts — the plan is the single place that decides.
 *
 * DefaultPlanStrategy is the #4348-aware plan. As with the recommender, other
 * PlanStrategy implementations can encode different protection policies.
 */
import type { Config, CompressionState, CoreMessage } from "./types.js";
import { collectAgedCompressCallIds } from "./protected.js";

export interface PlanInput {
  /** The message view the fold runs on (the same view the executor sees). */
  messages: CoreMessage[];
  /** Compression state — messageRefs.byRaw maps a raw message id → ref (mNNNNN). */
  state: CompressionState;
  /** Config (isCompressTool etc.). */
  config: Config;
  /** Candidate protected refs from the recommender's plan (ProtectedRange.refs). */
  candidateProtectedRefs: ReadonlySet<string>;
}

export interface FoldPlan {
  /**
   * The effective protected refs — candidates minus whatever this plan decided
   * is foldable. The executor truncates a fold at exactly these (and no others).
   */
  protectedRefs: Set<string>;
}

export interface PlanStrategy {
  readonly name: string;
  /** Pure: decides the fold plan from the recommender's candidate plan. */
  plan(input: PlanInput): FoldPlan;
}

/**
 * #4348-aware plan: compress exchanges older than the newest
 * COMPRESS_EXCHANGE_KEEP_RECENT are machine exhaust and foldable, so they are
 * removed from the protected set. Both halves of an exchange (tool-call and
 * tool-result) share a toolCallId, so both refs drop together — matching the
 * apply side's filterProtectedToolMessages exemption exactly.
 */
export class DefaultPlanStrategy implements PlanStrategy {
  readonly name = "default";

  plan(input: PlanInput): FoldPlan {
    const { messages, config, state, candidateProtectedRefs } = input;
    const protectedRefs = new Set(candidateProtectedRefs);
    if (protectedRefs.size === 0) return { protectedRefs };
    const agedCallIds = collectAgedCompressCallIds(messages, config);
    if (agedCallIds.size === 0) return { protectedRefs };
    const byRaw = state.messageRefs?.byRaw;
    if (!byRaw) return { protectedRefs };
    for (const m of messages) {
      if (m.toolCallId && agedCallIds.has(m.toolCallId)) {
        const ref = byRaw[m.id];
        if (ref !== undefined) protectedRefs.delete(ref);
      }
    }
    return { protectedRefs };
  }
}
