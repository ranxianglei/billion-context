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
 *     big turn" are the SAME accumulation path — no special-casing.
 *
 * What happens to the anchor at apply (#9753 — Rule 4 removed):
 *   Turn anchors are NO LONGER soft-protected, so #3953 does NOT carve them —
 *   a turn's user message FOLDS into that turn's summary like any other
 *   message. The summary is therefore the only record of the turn's user
 *   intent, which is why TURN_ALIGNED_NOTE / the turn-mode preamble instruct
 *   the model to capture "what was asked / done / found / remains" per turn.
 *   (Only the FIRST user message stays on the wire, via the prune first-user
 *   pin — prune.ts — not via any anchor protection.)
 *
 * Straddle safety (#9753, shared with MessageRangeStrategy):
 *   buildSpanRanges splits a span at every ref-map HOLE — a covered ref (an
 *   already-folded block) or a recorded-dead ref — using the SAME refNumber /
 *   hasHoleRefBetween helpers buildCompressibleRanges uses. A turn range can
 *   therefore never span an already-compressed block: the span is cut into the
 *   sub-ranges on either side of the hole, and the post-hole range is marked
 *   noMergeBefore so the merge pass cannot re-bridge it.
 */
import type {
  CompressibleRange,
  CompressionState,
  ContextRanges,
  CoreMessage,
} from "./types.js";
import { coveredMessageIds } from "./state.js";
import {
  collectCompressCarrierCallIds,
  collectCompressCarrierMessageIds,
} from "./compress-carriers.js";
import { classifyTurnMessages } from "./turn-anchors.js";
import { isToolMessage } from "./message-kind.js";
import { countMessageTokens } from "./tokenize.js";
import {
  buildCompressibleRange,
  computeProtectedRefs,
  hasHoleRefBetween,
  refNumber,
  screenRecommendedUnits,
  type WarnSink,
} from "./recommend.js";
import type {
  CountTokensFn,
  RecommendInput,
  RecommendProposal,
  RecommendStrategy,
} from "./recommend-strategy.js";

/** Empty proposal — nothing turn-aligned to recommend (turnAligned off). */
function emptyProposal(): RecommendProposal {
  const contextRanges: ContextRanges = { compressible: [], protected: [] };
  return { ranges: [], contextRanges, mergedUnits: [] };
}

// Budgeted warn channel for the empty-anchor diagnostic (the #7791 silent-failure
// guard). #7791's funnel-zero warn (compress.ts) requires mergedUnits>0, so a view
// with NO visible turn anchor — every user turn folded/covered, leaving only
// orphaned assistant/tool continuations — produced an empty proposal that the host
// could only observe as "no ranges", with the degenerate state never named. This
// closes that: the first NO_ANCHOR_WARN_BUDGET hits log verbatim, then every
// NO_ANCHOR_WARN_STRIDE-th (propose runs every compression pass; a session whose
// only user turn was folded stays anchor-less for many turns, so it must not flood).
// Keyed by sink (WeakMap) so budgets are per-core, mirroring screenDropWarnCounts.
//
// Thresholds intentionally differ from screenDropWarnCounts (40/100): screen-drops
// fire PER UNIT (one pass can drop many units, so a wide verbatim window is
// warranted to capture the variety before throttling), whereas this warn fires at
// most ONCE per propose() pass and is the SOLE signal for a state that would
// otherwise be completely invisible ("no ranges"). Five verbatim hits already span
// five distinct passes — enough to establish the pattern — and the tighter stride
// (50) keeps the single repetitive line observable without flooding a session that
// stays anchor-less for many turns.
const NO_ANCHOR_WARN_BUDGET = 5;
const NO_ANCHOR_WARN_STRIDE = 50;
const noAnchorWarnCounts = new WeakMap<WarnSink, number>();
function warnNoVisibleAnchor(
  warn: WarnSink | undefined,
  msgCount: number,
  tokens: number,
): void {
  if (!warn) return;
  const n = (noAnchorWarnCounts.get(warn) ?? 0) + 1;
  noAnchorWarnCounts.set(warn, n);
  if (n > NO_ANCHOR_WARN_BUDGET && n % NO_ANCHOR_WARN_STRIDE !== 0) return;
  warn(
    `[acp-kernel] TurnStrategy: no visible turn anchor in view — ${msgCount} message(s) (~${tokens} tokens) are orphaned continuations (every user turn is folded/covered or steered). Reclaiming the whole view as ONE synthetic turn (#9825); the next real user message restores turn anchoring.`,
  );
}

export class TurnStrategy implements RecommendStrategy {
  readonly name = "turn";

  propose(input: RecommendInput): RecommendProposal {
    const messages = input.view.messages;
    const state = input.state;
    const config = input.config;
    const countTokens = input.countTokens;

    // turnAligned=false opts out to the legacy strategy. The caller's
    // selection gate (compress.ts) already requires turnAligned, but keeping
    // the promise here makes "false opts out" true at the strategy level too
    // (defense-in-depth): without this guard a no-anchor view with turnAligned
    // off would fall into the synthetic-turn path below and recommend the
    // whole view, breaking the contract documented at the call site.
    if (config.turnAligned !== true) return emptyProposal();

    // Turn classification.
    const covered = coveredMessageIds(state);
    const { anchors } = classifyTurnMessages(
      messages,
      covered,
      config,
      countTokens,
    );

    // #9800 (measure 3): compress carrier messages hold a still-active block's
    // summary (the pruned view renders no anchor while the call is visible, so
    // the summary exists only in the call message). Folding one deletes the
    // summary from the flow table. Add them to the skip+hole set AFTER
    // classifyTurnMessages so turn classification is unaffected; buildSpanRanges
    // then skips them and the hole pass splits spans at them.
    for (const carrierId of collectCompressCarrierMessageIds(
      messages,
      collectCompressCarrierCallIds(state),
    )) {
      covered.add(carrierId);
    }

    // Ref-map holes = covered refs (already-folded blocks) ∪ dead refs. These
    // are the barriers buildSpanRanges splits at — the same hole set
    // MessageRangeStrategy uses, so neither strategy can straddle a block.
    const holeRefNums = new Set<number>();
    for (const deadRef of state.deadRefs ?? []) {
      const n = refNumber(deadRef);
      if (n !== null) holeRefNums.add(n);
    }
    for (const coveredId of covered) {
      const r = state.messageRefs.byRaw[coveredId];
      if (r) {
        const n = refNumber(r);
        if (n !== null) holeRefNums.add(n);
      }
    }

    // Order anchors by array index.
    const indexOf = new Map<string, number>();
    messages.forEach((m, i) => indexOf.set(m.id, i));
    const anchorIdx = Array.from(anchors)
      .map((id) => indexOf.get(id))
      .filter((i): i is number => i !== undefined)
      .sort((a, b) => a - b);

    // Compute the turns from the anchors: turn k spans [anchorIdx[k],
    // anchorIdx[k+1]-1] (the last turn runs to the end of the array).
    const turns: { start: number; end: number; tokens: number }[] = [];
    if (anchorIdx.length === 0) {
      // #9825: NO visible turn anchor — every uncovered message is orphaned.
      // This is the mid-hole tail case: the only user turn was folded, so its
      // anchor is covered, and the assistant/tool continuation that follows
      // belongs to no turn. The old code returned an empty proposal here and
      // the orphans accumulated on the wire forever (the live-session
      // "compression gaps"). Treat the whole view as ONE synthetic turn so the
      // pressure/span logic below reclaims it; buildSpanRanges splits at
      // covered/dead holes, so an already-folded block is never straddled.
      let tokens = 0;
      for (const m of messages) if (m) tokens += countMessageTokens(m, countTokens);
      if (messages.length > 0) {
        turns.push({ start: 0, end: messages.length - 1, tokens });
        // Explicit diagnostic for the empty-anchor scenario (#9825 follow-up):
        // name the degenerate state instead of failing silently. #7791's
        // funnel-zero warn cannot see this case (it requires mergedUnits>0, and
        // the proposal is empty before this reclaim), so without this the host
        // only ever saw "no ranges" and the cause stayed undiagnosable.
        warnNoVisibleAnchor(input.warn, messages.length, tokens);
      }
    } else {
      for (let k = 0; k < anchorIdx.length; k++) {
        const start = anchorIdx[k]!;
        const end =
          k + 1 < anchorIdx.length ? anchorIdx[k + 1]! - 1 : messages.length - 1;
        let tokens = 0;
        for (let i = start; i <= end; i++) {
          const m = messages[i];
          if (m) tokens += countMessageTokens(m, countTokens);
        }
        turns.push({ start, end, tokens });
      }
    }
    if (turns.length === 0) return emptyProposal();

    // Pressure-driven chunking — ONE code path, no special-casing. `target` is
    // the pressure value the caller (nudge / host) passes in (falls back to
    // config.compress.minCompressRange): the target size per block. Consecutive
    // SMALL turns accumulate into one block; a turn LARGER than the pressure is
    // split into multiple blocks. "Group several turns" and "split one big turn"
    // are the same accumulation (user: the two are 融洽的, 没有矛盾和边界).
    // #9764 #3 (units): pressureTarget is in TOKENS (compress.ts: ctx.tokenCount
    // - lastNudgeShownTokens), but turns were accumulated in raw chars — with
    // defaultCountTokens = cjk + ceil(nonCJK/4), latin content flushed at ~1/4
    // of the intended pressure (CJK happened to be ~right). Turns are now
    // accumulated in estimated TOKENS via the same CJK-aware estimator, so the
    // comparison is token-vs-token. The minCompressRange fallback is a CHARS
    // gate, converted through the content's own chars-per-token ratio (derived
    // from the estimator — CJK-aware, not a hardcoded 4x).
    let totalChars = 0;
    let totalTokens = 0;
    for (const m of messages) {
      totalChars += m.text?.length ?? 0;
      totalTokens += countMessageTokens(m, countTokens);
    }
    const charsPerToken = totalTokens > 0 ? totalChars / totalTokens : 4;
    const target =
      input.pressureTarget ?? config.compress.minCompressRange / charsPerToken;
    const turnRanges: CompressibleRange[] = [];

    // Head span (#9753): any messages BEFORE the first visible anchor belong to
    // no turn (an early anchor may be covered/folded, leaving earlier content
    // orphaned). Emit them as their own content-start range so they stay
    // foldable instead of accumulating on the wire forever.
    if (turns[0]!.start > 0) {
      turnRanges.push(
        ...buildSpanRanges(
          messages,
          0,
          turns[0]!.start - 1,
          state,
          countTokens,
          holeRefNums,
          covered,
        ),
      );
    }

    if (target <= 0) {
      turnRanges.push(
        ...buildSpanRanges(
          messages,
          turns[0]!.start,
          turns[turns.length - 1]!.end,
          state,
          countTokens,
          holeRefNums,
          covered,
        ),
      );
    } else {
      let pendingStart: number | null = null;
      let pendingEnd = -1;
      let pendingTokens = 0;
      const flush = (): void => {
        if (pendingStart !== null) {
          turnRanges.push(
            ...buildSpanRanges(
              messages,
              pendingStart,
              pendingEnd,
              state,
              countTokens,
              holeRefNums,
              covered,
            ),
          );
        }
        pendingStart = null;
        pendingEnd = -1;
        pendingTokens = 0;
      };
      for (const t of turns) {
        if (t.tokens > target) {
          // Oversized turn: emit the accumulated small turns first, then split
          // this turn into ~target-sized pieces.
          flush();
          for (const r of splitTurnRange(
            messages,
            t.start,
            t.end,
            target,
            state,
            countTokens,
            holeRefNums,
            covered,
          )) {
            turnRanges.push(r);
          }
        } else {
          if (pendingStart === null) pendingStart = t.start;
          pendingEnd = t.end;
          pendingTokens += t.tokens;
          if (pendingTokens >= target) flush();
        }
      }
      flush();
    }
    if (turnRanges.length === 0) return emptyProposal();
    const contextRanges: ContextRanges = {
      compressible: turnRanges,
      protected: [],
    };

    // Screen the grouped ranges on the array class applyCompression runs on
    // (the host's screenSource when provided), mirroring MessageRangeStrategy.
    // No-op when screenSource is unset — ranges are built on view.messages
    // either way.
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
 * Build the foldable CompressibleRange(s) over messages[start..end] inclusive,
 * splitting at every ref-map HOLE (a covered ref — an already-folded block — or
 * a recorded-dead ref). Messages without a ref are unaddressable and skipped;
 * covered messages are skipped (they are the hole, not foldable content). Each
 * emitted sub-range ends before a hole and the sub-range that opens AFTER a hole
 * is marked noMergeBefore so the merge pass cannot re-bridge across it. Assembles
 * each sub-range through buildCompressibleRange (recommend.ts) — the SAME helper
 * buildCompressibleRanges uses — so the two strategies cannot drift apart on
 * range fields.
 */
function buildSpanRanges(
  messages: readonly CoreMessage[],
  start: number,
  end: number,
  state: CompressionState,
  countTokens: CountTokensFn,
  holeRefNums: ReadonlySet<number>,
  covered: ReadonlySet<string>,
): CompressibleRange[] {
  const ranges: CompressibleRange[] = [];
  let count = 0;
  let tokens = 0;
  let chars = 0;
  let userMsgs = 0;
  let toolCount = 0;
  let firstRef: string | null = null;
  let lastRef: string | null = null;
  let firstIndex = -1;
  let lastIndex = -1;
  let lastRefNum: number | null = null;
  let openedAfterHole = false;

  const flush = (): void => {
    if (count > 0 && firstRef !== null && lastRef !== null) {
      const range = buildCompressibleRange({
        firstRef,
        lastRef,
        firstIndex,
        lastIndex,
        count,
        tokens,
        chars,
        toolCount,
        userMsgs,
      });
      if (openedAfterHole) range.noMergeBefore = true;
      ranges.push(range);
    }
    count = 0;
    tokens = 0;
    chars = 0;
    userMsgs = 0;
    toolCount = 0;
    firstRef = null;
    lastRef = null;
    firstIndex = -1;
    lastIndex = -1;
    openedAfterHole = false;
  };

  for (let i = start; i <= end; i++) {
    const m = messages[i];
    if (!m) continue;
    if (covered.has(m.id)) continue; // covered message = the hole itself, skip
    const ref = state.messageRefs.byRaw[m.id];
    if (!ref) continue; // unrefed → unaddressable, skip
    const refNum = refNumber(ref);
    // A hole strictly between the last accumulated ref and this one → close the
    // current sub-range; the next one opens after the hole (noMergeBefore).
    if (lastRefNum !== null && refNum !== null) {
      const lo = Math.min(refNum, lastRefNum);
      const hi = Math.max(refNum, lastRefNum);
      if (hi - lo > 1 && hasHoleRefBetween(holeRefNums, lo, hi)) {
        flush();
        openedAfterHole = true;
      }
    }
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
    lastRefNum = refNum;
  }
  flush();
  return ranges;
}

/**
 * Split one oversized turn [start..end] into ~target-sized sub-ranges. Each
 * piece is built via buildSpanRanges (so a piece is itself cut at any hole
 * inside it). Cuts at a message boundary once the accumulated TOKENS reach the
 * target (a single message larger than the target cannot be split further — it
 * makes its piece oversized, which is the best available). The leftover tail is
 * always emitted.
 */
function splitTurnRange(
  messages: readonly CoreMessage[],
  start: number,
  end: number,
  target: number,
  state: CompressionState,
  countTokens: CountTokensFn,
  holeRefNums: ReadonlySet<number>,
  covered: ReadonlySet<string>,
): CompressibleRange[] {
  const ranges: CompressibleRange[] = [];
  let subStart = start;
  let subTokens = 0;
  for (let i = start; i <= end; i++) {
    const m = messages[i];
    subTokens += m ? countMessageTokens(m, countTokens) : 0;
    if (subTokens >= target) {
      ranges.push(
        ...buildSpanRanges(messages, subStart, i, state, countTokens, holeRefNums, covered),
      );
      subStart = i + 1;
      subTokens = 0;
    }
  }
  if (subStart <= end) {
    ranges.push(
      ...buildSpanRanges(messages, subStart, end, state, countTokens, holeRefNums, covered),
    );
  }
  return ranges;
}
