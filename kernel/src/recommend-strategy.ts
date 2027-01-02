/**
 * recommend-strategy.ts — the recommendation abstraction (#9753).
 *
 * The recommendation funnel used to live inline in compress.ts's
 * createRecommendNode. It is now behind a strategy interface so that:
 *
 *   1. The view the recommender sees is a canonical GLOBAL view (message
 *      sequence + explicit block coverage), not a tail-only / holey array.
 *      This is what kills the cross-block "straddle" where a recommended
 *      range swallowed already-compressed blocks (t1 folding t1).
 *   2. Multiple recommendation algorithms can coexist and be swapped by
 *      handing createRecommendNode a different RecommendStrategy instance.
 *      MessageRangeStrategy is the traditional implementation — the exact
 *      funnel that ran before, moved verbatim, so behavior is unchanged.
 *
 * Shared rules every strategy must honor (the design doc's R1-R4):
 *   R1 same-tier recommendations never overlap an existing block's coverage
 *   R2 recommendations leave no gaps (bridging semantics preserved)
 *   R3 recommendations handle protected messages (exclude, never straddle)
 *   R4 recommendations respect range token pressure (min/max gates)
 */
import type {
  CompressionBlock,
  CompressionState,
  Config,
  ContextRanges,
  CoreMessage,
  CompressibleRange,
} from "./types.js";
import {
  computeProtectedRefs,
  buildCompressibleRanges,
  mergeRangesToThreshold,
  screenRecommendedUnits,
} from "./recommend.js";
import type { WarnSink } from "./recommend.js";

/** The production token estimator signature (tokenize.ts defaultCountTokens). */
export type CountTokensFn = (text: string) => number;

/**
 * The canonical global view a recommender reads. Read-only, rebuilt every
 * turn — compression deletes messages and the wire view shifts each turn, so
 * the strategy must never assume a stable array; it derives turn boundaries
 * and foldability from this view plus `state`.
 */
export interface RecommendView {
  /**
   * The full message sequence (each carrying role/contentType and its
   * ref, which on the egress plane is the direct display of ledgerSeq — the
   * server-issued rid). For MessageRangeStrategy this is the BUILD array
   * (applyView ?? ledgerView ?? messages). Step (c) of #9753 turns this into
   * a true full view whose block coverage is explicit, so a recommendation
   * can never span an already-compressed block.
   */
  messages: CoreMessage[];
  /**
   * Coverage truth source, projected from state.blocks (coveredRanges /
   * effectiveMessageIds / span). MessageRangeStrategy reads coverage via
   * `state` and does not consume this yet; the field exists so future
   * strategies can see block coverage without re-deriving it.
   */
  blocks: readonly CompressionBlock[];
}

export interface RecommendInput {
  view: RecommendView;
  /** The compression table — authoritative block/coverage state. */
  state: CompressionState;
  config: Config;
  countTokens: CountTokensFn;
  /**
   * #9316/#2663 legacy wiring: the array class the SCREEN judges on
   * (applyView ?? originalMessages ?? build array), which can differ from
   * view.messages (integrity withdrawal is array-dependent). The redesign
   * folds this into the view; until then the strategy accepts it explicitly
   * so behavior stays byte-identical.
   */
  screenSource?: CoreMessage[];
  /** #7791 budgeted warn sink. Omitted = screenRecommendedUnits' console leg. */
  warn?: WarnSink;
  /**
   * #9753: the pressure value the caller (nudge / host) passes in — the target
   * size per recommended block. TurnStrategy chunks turn-aligned content up to
   * this size; a turn LARGER than it is split into multiple blocks through the
   * same accumulation path (group-several-turns and split-one-big-turn are one
   * code path). Optional — strategies fall back to a config value when unset.
   * MessageRangeStrategy ignores it.
   */
  pressureTarget?: number;
  /**
   * #10215 problem 3: HARD overflow (usage >= 100% of the window). When true the
   * merge gate additionally emits sub-threshold islands (orphaned refused
   * fragments) so they stay re-foldable instead of leaking forever. The
   * apply-side size gate is bypassed on the same signal. False/absent = the
   * #847 merge gate is byte-identical.
   */
  hardOverflow?: boolean;
}

export interface RecommendProposal {
  /** The recommended ranges — the strategy's product. */
  ranges: CompressibleRange[];
  /** Full pre-merge context ranges (nothingToCompress + funnel diagnostics). */
  contextRanges: ContextRanges;
  /** Pre-screen merged units (funnel diagnostics). */
  mergedUnits: CompressibleRange[];
}

/**
 * A recommendation algorithm. `propose` is pure: it reads the view/state and
 * returns a proposal; it never mutates state or messages.
 */
export interface RecommendStrategy {
  readonly name: string;
  propose(input: RecommendInput): RecommendProposal;
}

/**
 * The traditional implementation: the message-range funnel createRecommendNode
 * always ran — computeProtectedRefs → buildCompressibleRanges →
 * mergeRangesToThreshold → screenRecommendedUnits — moved here verbatim. The
 * two computeProtectedRefs calls (build array + screen array) and the
 * build/screen array split (#3236/#9316/#2663) are preserved exactly.
 */
export class MessageRangeStrategy implements RecommendStrategy {
  readonly name = "message-range";

  propose(input: RecommendInput): RecommendProposal {
    const { state, config, countTokens } = input;
    const buildArray = input.view.messages;
    const screenArray = input.screenSource ?? buildArray;

    const protectedRefs = computeProtectedRefs(
      buildArray,
      state,
      config,
      countTokens,
    );
    const contextRanges = buildCompressibleRanges(
      buildArray,
      state,
      config,
      protectedRefs,
      countTokens,
      screenArray,
    );
    const mergedUnits = mergeRangesToThreshold(
      contextRanges.compressible,
      config.compress.minCompressRange,
      // #10215 problem 3: hard-overflow reclaim of orphaned sub-threshold fragments.
      input.hardOverflow === true,
    );
    // #3236: screening re-judges each merged unit through the SAME judgment
    // applySingleRange executes, on the screen array, with its own protected
    // set — mirroring the node's original two computeProtectedRefs calls.
    const screenProtectedRefs = computeProtectedRefs(
      screenArray,
      state,
      config,
      countTokens,
    );
    const ranges = screenRecommendedUnits(
      mergedUnits,
      screenArray,
      state,
      config,
      screenProtectedRefs,
      input.warn,
      countTokens,
    );
    return { ranges, contextRanges, mergedUnits };
  }
}
