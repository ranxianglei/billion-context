/**
 * turn-strategy.ts — the turn-aligned recommendation strategy (#9753).
 *
 * The SECOND RecommendStrategy implementation. Where MessageRangeStrategy
 * segments by array adjacency + user-message boundaries (buildCompressibleRanges),
 * TurnStrategy segments by TURN:
 *
 *   - A turn starts at a turn ANCHOR (classifyTurnMessages: the user message
 *     whose nearest visible predecessor is assistant/system/reasoning or none).
 *   - Turns are chunked by a PRESSURE value (RecommendInput.pressureTarget,
 *     passed by the caller / nudge; falls back to config.compress.minCompressRange):
 *     consecutive SMALL turns accumulate into one block; a turn LARGER than the
 *     pressure is split into multiple blocks. "Group several turns" and "split one
 *     big turn" are the SAME accumulation path — no special-casing. target <= 0 =>
 *     all turns into one range. The tail is always emitted.
 *   - Each fold range STARTS at its first message: an anchor start makes #3953
 *     CARVE the anchor (the user message stays visible); a content start folds.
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

    // Compute the turns from the anchors: turn k spans [anchorIdx[k],
    // anchorIdx[k+1]-1] (the last turn runs to the end of the array).
    const turns: { start: number; end: number; chars: number }[] = [];
    for (let k = 0; k < anchorIdx.length; k++) {
      const start = anchorIdx[k]!;
      const end =
        k + 1 < anchorIdx.length ? anchorIdx[k + 1]! - 1 : messages.length - 1;
      let chars = 0;
      for (let i = start; i <= end; i++) chars += messages[i]?.text?.length ?? 0;
      turns.push({ start, end, chars });
    }
    if (turns.length === 0) return emptyProposal();

    // Pressure-driven chunking — ONE code path, no special-casing. `target` is
    // the pressure value the caller (nudge / host) passes in (falls back to
    // config.compress.minCompressRange): the target size per block. Consecutive
    // SMALL turns accumulate into one block; a turn LARGER than the pressure is
    // split into multiple blocks. "Group several turns" and "split one big turn"
    // are the same accumulation (user: the two are 融洽的, 没有矛盾和边界).
    // Each group's range STARTS at its first message: when that message is a
    // turn anchor, #3953 CARVES the anchor (the user message stays visible)
    // instead of truncating at it (see the file header); a content-start range
    // folds. target <= 0 => the degenerate "all turns into one range" shape.
    // The tail is always emitted (不够推荐的末尾就是一组).
    const target = input.pressureTarget ?? config.compress.minCompressRange;
    const turnRanges: CompressibleRange[] = [];
    if (target <= 0) {
      const r = buildSpanRange(
        messages,
        turns[0]!.start,
        turns[turns.length - 1]!.end,
        state,
        countTokens,
      );
      if (r) turnRanges.push(r);
    } else {
      let pendingStart: number | null = null;
      let pendingEnd = -1;
      let pendingChars = 0;
      const flush = (): void => {
        if (pendingStart !== null) {
          const r = buildSpanRange(
            messages,
            pendingStart,
            pendingEnd,
            state,
            countTokens,
          );
          if (r) turnRanges.push(r);
        }
        pendingStart = null;
        pendingEnd = -1;
        pendingChars = 0;
      };
      for (const t of turns) {
        if (t.chars > target) {
          // Oversized turn: emit the accumulated small turns first, then split
          // this turn into ~target-sized pieces (the first piece keeps the
          // anchor; the rest are pure content).
          flush();
          for (const r of splitTurnRange(
            messages,
            t.start,
            t.end,
            target,
            state,
            countTokens,
          )) {
            turnRanges.push(r);
          }
        } else {
          if (pendingStart === null) pendingStart = t.start;
          pendingEnd = t.end;
          pendingChars += t.chars;
          if (pendingChars >= target) flush();
        }
      }
      flush();
    }
    if (turnRanges.length === 0) return emptyProposal();
    const contextRanges: ContextRanges = {
      compressible: turnRanges,
      protected: [],
    };

    // Screen the grouped ranges. The projection #3953-carves each range's
    // leading anchor (and any interior protected message) out of the fold.
    // #9753: screen on the array class applyCompression runs on (the host's
    // screenSource when provided), mirroring MessageRangeStrategy. No-op when
    // screenSource is unset — ranges are built on view.messages either way.
    const screenArray = input.screenSource ?? messages;
    const screenProtectedRefs = computeProtectedRefs(
      screenArray,
      state,
      config,
      countTokens,
    );
    const ranges = screenRecommendedUnits(
      turnRanges,
      screenArray,
      state,
      config,
      screenProtectedRefs,
      input.warn,
      countTokens,
    );
    return { ranges, contextRanges, mergedUnits: turnRanges };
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

/**
 * Split one oversized turn [start..end] into ~target-sized sub-ranges. The
 * first sub-range starts at `start` (the turn's anchor, so #3953 carves it and
 * the user message stays visible); subsequent sub-ranges are pure content. Cuts
 * at a message boundary once the accumulated chars reach the target (a single
 * message larger than the target cannot be split further — it makes its piece
 * oversized, which is the best available). The leftover tail is always emitted.
 */
function splitTurnRange(
  messages: readonly CoreMessage[],
  start: number,
  end: number,
  target: number,
  state: CompressionState,
  countTokens: CountTokensFn,
): CompressibleRange[] {
  const ranges: CompressibleRange[] = [];
  let subStart = start;
  let subChars = 0;
  for (let i = start; i <= end; i++) {
    subChars += messages[i]?.text?.length ?? 0;
    if (subChars >= target) {
      const r = buildSpanRange(messages, subStart, i, state, countTokens);
      if (r) ranges.push(r);
      subStart = i + 1;
      subChars = 0;
    }
  }
  if (subStart <= end) {
    const r = buildSpanRange(messages, subStart, end, state, countTokens);
    if (r) ranges.push(r);
  }
  return ranges;
}
