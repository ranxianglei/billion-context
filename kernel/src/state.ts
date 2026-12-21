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

/** #9062: a block's coverage is its ledger rid interval [startSeq, endSeq],
 *  not a msgid list. Returns the ids of the messages whose ledgerSeq falls
 *  inside this block's interval. A block with no recorded interval (an
 *  unprovable fold, or unstamped traffic) contributes nothing — the msgid
 *  list fallback is retired, so coverage is never guessed. */
export function blockCoveredIds(
  messages: CoreMessage[],
  block: CompressionBlock,
): Set<string> {
  const covered = new Set<string>();
  if (
    typeof block.startSeq !== "number" ||
    typeof block.endSeq !== "number" ||
    block.endSeq < block.startSeq
  ) {
    return covered;
  }
  for (const message of messages) {
    const seq = message.ledgerSeq;
    if (typeof seq !== "number" || !Number.isInteger(seq)) continue;
    if (seq >= block.startSeq && seq <= block.endSeq) covered.add(message.id);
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
 *  (== ledgerSeq, #9029) falls inside the block's [startSeq, endSeq] interval.
 *  Non-numeric refs (the #2620 BLOCKED sentinel) never resolve. For callers
 *  that hold the CompressionState but not the message array (fork adoption,
 *  audit notes, ref pruning); callers with the array use blockCoveredIds. */
export function blockCoveredRawIds(
  state: CompressionState,
  block: CompressionBlock,
): Set<string> {
  const covered = new Set<string>();
  if (
    typeof block.startSeq !== "number" ||
    typeof block.endSeq !== "number" ||
    block.endSeq < block.startSeq
  ) {
    return covered;
  }
  for (const [rawId, ref] of Object.entries(state.messageRefs.byRaw)) {
    const idx = refToIndex(ref);
    if (idx === null) continue;
    if (idx >= block.startSeq && idx <= block.endSeq) covered.add(rawId);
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
