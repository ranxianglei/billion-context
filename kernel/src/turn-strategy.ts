/**
 * turn-strategy.ts — the turn-aligned recommendation strategy (#9753).
 *
 * The SECOND RecommendStrategy implementation. Where MessageRangeStrategy
 * segments by array adjacency + user-message boundaries (buildCompressibleRanges),
 * TurnStrategy segments by TURN:
 *
 *   - A turn starts at a turn ANCHOR (classifyTurnMessages: the user message
 *     whose nearest visible predecessor is assistant/system/reasoning or none).
 *   - Consecutive SMALL turns are grouped into one fold range (pressure-driven,
 *     via mergeRangesToThreshold's minCompressRange accumulation).
 *   - Each fold range STARTS at its turn's anchor and spans the turn content.
 *
 * Why the range starts at the anchor (the decisive mechanism):
 *   At apply, #3953 (unit-projection.ts:414) truncates a fold at the first
 *   INTERIOR protected message — but ONLY when `firstProtectedIdx > 0`. When
 *   the range's FIRST message is protected (the anchor, firstProtectedIdx===0)
 *   it does NOT truncate; it CARVES every protected message out (anchors stay
 *   visible, never folded) and folds the intervening content into one summary.
 *   So a range that starts at an anchor yields exactly the t1 shape the design
 *   calls for: N preserved turn anchors + 1 summary block. No projection-layer
 *   change is required — #3953 already carves HEAD-protected ranges.
 *
 * This is an EXPERIMENTAL strategy (user: "先这样做做实验才能知道最好策略").
 * It is selected explicitly; MessageRangeStrategy remains the default so the
 * existing behavior is untouched until the experiment is wired in.
 */
import type {
  CompressibleRange,
  CompressionState,
  ContextRanges,
  CoreMessage,
} from "./types.js";
import { coveredMessageIds } from "./state.js";
import { classifyTurnMessages } from "./turn-anchors.js";
import { isToolMessage } from "./message-kind.js";
import { countMessageTokens } from "./tokenize.js";
import {
  computeProtectedRefs,
  mergeRangesToThreshold,
  screenRecommendedUnits,
} from "./recommend.js";
import type {
  CountTokensFn,
  RecommendInput,
  RecommendProposal,
  RecommendStrategy,
} from "./recommend-strategy.js";

/** Empty proposal — nothing turn-aligned to recommend (turnAligned off / no anchors). */
function emptyProposal(): RecommendProposal {
  const contextRanges: ContextRanges = { compressible: [], protected: [] };
  return { ranges: [], contextRanges, mergedUnits: [] };
}

export class TurnStrategy implements RecommendStrategy {
  readonly name = "turn";

  propose(input: RecommendInput): RecommendProposal {
    const messages = input.view.messages;
    const state = input.state;
    const config = input.config;
    const countTokens = input.countTokens;

    // Turn classification. turnAligned off (or no anchors) → nothing to do;
    // the caller falls back to MessageRangeStrategy.
    const covered = coveredMessageIds(state);
    const { anchors } = classifyTurnMessages(
      messages,
      covered,
      config,
      countTokens,
    );
    if (anchors.size === 0) return emptyProposal();

    // Order anchors by array index.
    const indexOf = new Map<string, number>();
    messages.forEach((m, i) => indexOf.set(m.id, i));
    const anchorIdx = Array.from(anchors)
      .map((id) => indexOf.get(id))
      .filter((i): i is number => i !== undefined)
      .sort((a, b) => a - b);
    if (anchorIdx.length === 0) return emptyProposal();

    // One range per turn, STARTING at the turn's anchor. Turn k spans
    // [anchorIdx[k], anchorIdx[k+1]-1]; the last turn runs to the array end.
    // Including the anchor is what makes #3953 carve (preserve) it instead of
    // truncating at it (see the file header).
    const turnRanges: CompressibleRange[] = [];
    for (let k = 0; k < anchorIdx.length; k++) {
      const start = anchorIdx[k]!;
      const end =
        k + 1 < anchorIdx.length ? anchorIdx[k + 1]! - 1 : messages.length - 1;
      const range = buildSpanRange(messages, start, end, state, countTokens);
      if (range) turnRanges.push(range);
    }
    if (turnRanges.length === 0) return emptyProposal();
    const contextRanges: ContextRanges = {
      compressible: turnRanges,
      protected: [],
    };

    // Group consecutive small turns up to the pressure threshold, then screen.
    // The screen runs the projection, which #3953-carves the anchors out.
    const mergedUnits = mergeRangesToThreshold(
      turnRanges,
      config.compress.minCompressRange,
    );
    if (mergedUnits.length === 0) {
      return { ranges: [], contextRanges, mergedUnits: [] };
    }
    const screenProtectedRefs = computeProtectedRefs(
      messages,
      state,
      config,
      countTokens,
    );
    const ranges = screenRecommendedUnits(
      mergedUnits,
      messages,
      state,
      config,
      screenProtectedRefs,
      input.warn,
      countTokens,
    );
    return { ranges, contextRanges, mergedUnits };
  }
}

/**
 * Build a CompressibleRange over messages[start..end] inclusive, skipping any
 * message without a ref (unaddressable). The span INCLUDES its leading anchor
 * (the caller guarantees messages[start] is a turn anchor). Mirrors the
 * accumulation in buildCompressibleRanges (recommend.ts:556-593) so the range
 * carries the same fields (chars for the apply-side minCompressRange gate,
 * userMsgs, toolPct/textPct, startIndex/endIndex for positional ordering).
 */
function buildSpanRange(
  messages: readonly CoreMessage[],
  start: number,
  end: number,
  state: CompressionState,
  countTokens: CountTokensFn,
): CompressibleRange | null {
  let count = 0;
  let tokens = 0;
  let chars = 0;
  let userMsgs = 0;
  let toolCount = 0;
  let firstRef: string | null = null;
  let lastRef: string | null = null;
  let firstIndex = -1;
  let lastIndex = -1;
  for (let i = start; i <= end; i++) {
    const m = messages[i];
    if (!m) continue;
    const ref = state.messageRefs.byRaw[m.id];
    if (!ref) continue; // unrefed → unaddressable, skip
    if (firstRef === null) {
      firstRef = ref;
      firstIndex = i;
    }
    lastRef = ref;
    lastIndex = i;
    count++;
    const text = m.text ?? "";
    chars += text.length;
    tokens += countMessageTokens(m, countTokens);
    if (m.role === "user") userMsgs++;
    if (isToolMessage(m)) toolCount++;
  }
  if (count === 0 || firstRef === null || lastRef === null) return null;
  const toolPct = Math.round((toolCount / count) * 100);
  return {
    startRef: firstRef,
    endRef: lastRef,
    startIndex: firstIndex,
    endIndex: lastIndex,
    count,
    tokens,
    chars,
    toolPct,
    textPct: 100 - toolPct,
    userMsgs,
  };
}
