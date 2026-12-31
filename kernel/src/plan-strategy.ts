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
import type { CompressibleRange, Config, CompressionState, CoreMessage } from "./types.js";
import { collectAgedCompressCallIds } from "./protected.js";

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

export interface PlanInput {
  /**
   * The ranges the caller intends to fold this pass — submitted by the model
   * (future model-driven plan) or pressure-selected from the menu by the
   * passive path (#9793). The plan converts them into the execution plan.
   */
  candidates: CompressibleRange[];
  /** Candidate protected refs from the recommender (ProtectedRange.refs). */
  candidateProtectedRefs: ReadonlySet<string>;
  /** The message view the fold runs on (the same view the executor sees). */
  messages: CoreMessage[];
  /** Compression state — messageRefs.byRaw maps a raw message id → ref (mNNNNN). */
  state: CompressionState;
  /** Config (isCompressTool etc.). */
  config: Config;
}

export interface FoldPlan {
  /** The ranges to fold this pass — the executor folds exactly these. */
  ranges: CompressibleRange[];
  /**
   * The effective protected refs — candidates minus whatever this plan decided
   * is foldable. The executor truncates a fold at exactly these (and no others).
   */
  protectedRefs: Set<string>;
}

export interface PlanStrategy {
  readonly name: string;
  /** Pure: turns candidate ranges + candidate protections into a concrete plan. */
  plan(input: PlanInput): FoldPlan;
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

  plan(input: PlanInput): FoldPlan {
    const { candidates, messages, config, state, candidateProtectedRefs } = input;
    return {
      ranges: candidates,
      protectedRefs: applyFoldExemptions(messages, state, config, candidateProtectedRefs),
    };
  }
}
