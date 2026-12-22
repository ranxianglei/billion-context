import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "./types.js";
import { refToIndex } from "./refs.js";

export function createInitialState(): CompressionState {
  return {
    blocks: [],
    messageRefs: { byRaw: {}, byRef: {} },
    tokenSnapshot: {},
    nudge: {
      lastPerMessageNudgeTokens: 0,
      lastNudgeShownTokens: 0,
      baselineTokens: 0,
      anchors: {},
      lastShownByTier: {},
    },
    stats: {
      tokensCompressed: 0,
      compressionCount: 0,
      absorbedTokens: 0,
      storedCount: 0,
      retrievalCount: 0,
    },
    absorbed: [],
    rules: [],
    nextRuleId: 1,
    nextBlockId: 1,
    nextRunId: 1,
  };
}

export function allocateBlockId(state: CompressionState): string {
  const id = state.nextBlockId;
  state.nextBlockId = Math.max(1, id) + 1;
  return `b${id}`;
}

export function allocateRunId(state: CompressionState): string {
  const id = state.nextRunId;
  state.nextRunId = Math.max(1, id) + 1;
  return `r${id}`;
}

export function blockById(
  state: CompressionState,
  blockId: string,
): CompressionBlock | undefined {
  return state.blocks.find((block) => block.blockId === blockId);
}

export function activeBlocks(state: CompressionState): CompressionBlock[] {
  return state.blocks.filter((block) => block.active);
}

/** #9062-fix: the precise coverage intervals of a block. A block records
 *  `intervals` (one per contiguous run of folded messages — holes like
 *  protected messages, live carriers, and excluded sidecars fall BETWEEN
 *  intervals, never inside one) plus the [startSeq,endSeq] BOUNDING interval
 *  for indexing/display. Coverage checks read `intervals` when present and
 *  fall back to the single bounding interval for legacy blocks (recorded
 *  before intervals existed, or unholed folds where the bounding IS exact).
 *  The -1/-1 "no claim" sentinel and unbounded blocks yield [] — coverage is
 *  never guessed. */
export function coverageIntervalsOf(block: {
  startSeq?: number;
  endSeq?: number;
  intervals?: Array<{ start: number; end: number }>;
}): Array<{ start: number; end: number }> {
  if (Array.isArray(block.intervals) && block.intervals.length > 0) {
    const out: Array<{ start: number; end: number }> = [];
    for (const iv of block.intervals) {
      if (
        iv &&
        typeof iv.start === "number" &&
        typeof iv.end === "number" &&
        Number.isInteger(iv.start) &&
        Number.isInteger(iv.end) &&
        iv.start >= 0 &&
        iv.end >= iv.start
      ) {
        out.push({ start: iv.start, end: iv.end });
      }
    }
    if (out.length > 0) return out;
  }
  if (
    typeof block.startSeq === "number" &&
    typeof block.endSeq === "number" &&
    Number.isInteger(block.startSeq) &&
    Number.isInteger(block.endSeq) &&
    block.startSeq >= 0 &&
    block.endSeq >= block.startSeq
  ) {
    return [{ start: block.startSeq, end: block.endSeq }];
  }
  return [];
}

/** #9062: a block's coverage is its ledger rid intervals (see
 *  coverageIntervalsOf), not a msgid list. Returns the ids of the messages
 *  whose ledgerSeq falls inside one of the block's coverage intervals. A
 *  block with no recorded interval (an unprovable fold, or unstamped
 *  traffic) contributes nothing — coverage is never guessed. */
export function blockCoveredIds(
  messages: CoreMessage[],
  block: CompressionBlock,
): Set<string> {
  const covered = new Set<string>();
  const intervals = coverageIntervalsOf(block);
  if (intervals.length === 0) return covered;
  for (const message of messages) {
    const seq = message.ledgerSeq;
    if (typeof seq !== "number" || !Number.isInteger(seq)) continue;
    for (const iv of intervals) {
      if (seq >= iv.start && seq <= iv.end) {
        covered.add(message.id);
        break;
      }
    }
  }
  return covered;
}

/** #9062: the coverage authority is the rid interval of the active blocks.
 *  Returns the ids of every message whose ledgerSeq falls inside some active
 *  block's [startSeq, endSeq]. Blocks without an interval contribute nothing —
 *  the msgid-list fallback is retired. */
export function coveredMessageIds(
  state: CompressionState,
  messages: CoreMessage[],
): Set<string> {
  const covered = new Set<string>();
  for (const block of state.blocks) {
    if (!block.active) continue;
    for (const id of blockCoveredIds(messages, block)) covered.add(id);
  }
  return covered;
}

/** #9062: coverage without a message array — derive a block's covered RAW ids
 *  from the state's ref map. A raw id is covered when its ref number
 *  (== ledgerSeq, #9029) falls inside one of the block's coverage intervals
 *  (see coverageIntervalsOf). Non-numeric refs (the #2620 BLOCKED sentinel)
 *  never resolve. For callers that hold the CompressionState but not the
 *  message array (fork adoption, audit notes, ref pruning); callers with the
 *  array use blockCoveredIds. */
export function blockCoveredRawIds(
  state: CompressionState,
  block: CompressionBlock,
): Set<string> {
  const covered = new Set<string>();
  const intervals = coverageIntervalsOf(block);
  if (intervals.length === 0) return covered;
  for (const [rawId, ref] of Object.entries(state.messageRefs.byRaw)) {
    const idx = refToIndex(ref);
    if (idx === null) continue;
    for (const iv of intervals) {
      if (idx >= iv.start && idx <= iv.end) {
        covered.add(rawId);
        break;
      }
    }
  }
  return covered;
}

/** #2663: single source of truth for "live host checkpoint carrier" (#335) —
 *  a message that renders the visible summary of a still-active block. The
 *  selector (recommend.ts) and the applier (compress.ts) must judge this with
 *  the SAME predicate or they advertise spans the apply side structurally
 *  rejects (a plain range bridging a live carrier resolves to zero foldable
 *  messages once the covering block is consumed). Stale carriers — block
 *  inactive or id unknown — are NOT live and fold like ordinary messages. */
export function isLiveCheckpointCarrier(
  message: Pick<CoreMessage, "summaryOfBlockId">,
  state: CompressionState,
): boolean {
  const carrierOf = message.summaryOfBlockId;
  return carrierOf !== undefined && blockById(state, carrierOf)?.active === true;
}

export function highestActiveTier(state: CompressionState): 0 | 1 | 2 | 3 {
  let highest: 0 | 1 | 2 | 3 = 0;
  for (const block of state.blocks) {
    if (block.active && block.tier > highest) highest = block.tier;
  }
  return highest;
}

export function advanceSurvival(
  state: CompressionState,
  promotionThreshold: number,
): void {
  for (const block of state.blocks) {
    if (!block.active) continue;
    block.survivedCount += 1;
    if (block.survivedCount >= promotionThreshold) {
      block.generation = "old";
    }
  }
}
