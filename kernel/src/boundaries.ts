import { activeBlocks, blockById } from "./state.js";
import { isRenderedSummaryMessage, summaryMessageId } from "./prune.js";
import { highestUsedIndex, refToIndex } from "./refs.js";
import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
  ResolvedBoundary,
} from "./types.js";

export type BoundaryKind = "message" | "block";

export interface ParsedBoundary {
  kind: BoundaryKind;
  numericId: number;
  raw: string;
}

const MESSAGE_REF_PATTERN = /^m0*(\d{1,7})$/;
const BLOCK_REF_PATTERN = /^b(\d{1,9})$/;

export function parseBoundary(ref: string): ParsedBoundary | null {
  const normalized = ref.trim().toLowerCase();
  const messageMatch = MESSAGE_REF_PATTERN.exec(normalized);
  if (messageMatch) {
    const numericId = Number(messageMatch[1]);
    if (numericId >= 1 && numericId <= 9_999_999) {
      return { kind: "message", numericId, raw: normalized };
    }
  }
  const blockMatch = BLOCK_REF_PATTERN.exec(normalized);
  if (blockMatch) {
    const numericId = Number(blockMatch[1]);
    if (numericId >= 1) return { kind: "block", numericId, raw: normalized };
  }
  return null;
}

/**
 * Thrown when a boundary ref parses but cannot be anchored in the visible
 * context. `kind` distinguishes a ref that never existed ("unknown", e.g. a
 * typo or a ref from another session) from one that was consumed by an
 * existing block ("consumed", messages hidden by prune). `endpoint` names the
 * failing side of the range so callers can attribute the error precisely.
 */
export class BoundaryNotFoundError extends Error {
  readonly code = "BOUNDARY_NOT_FOUND";
  readonly kind: "unknown" | "consumed";
  readonly endpoint: "start" | "end";

  constructor(
    kind: "unknown" | "consumed",
    endpoint: "start" | "end",
    message: string,
  ) {
    super(message);
    this.name = "BoundaryNotFoundError";
    this.code = "BOUNDARY_NOT_FOUND";
    this.kind = kind;
    this.endpoint = endpoint;
  }
}

/** #5337 option A: one O(n) raw-id -> index map over a message array. Built
 *  once per screening pass (many units share it) instead of once per unit,
 *  which was one of the O(n) terms multiplied by the unit count. Duplicate
 *  ids resolve to their LAST position — same as the per-call maps replaced. */
export function buildIndexByMessageId(
  messages: readonly CoreMessage[],
): Map<string, number> {
  const byId = new Map<string, number>();
  messages.forEach((message, index) => byId.set(message.id, index));
  return byId;
}

export interface ResolveBoundariesInput {
  startRef: string;
  endRef: string;
  messages: CoreMessage[];
  state: CompressionState;
  /** #5337 option A: prebuilt raw-id -> index map over EXACTLY `messages`
   *  (screening screens many units against one array — build once per pass).
   *  Omitted callers build one here as before. */
  indexByMessageId?: Map<string, number>;
}

export interface ResolvedRange {
  startIndex: number;
  endIndex: number;
  messageIds: string[];
  nestedBlockIds: string[];
  boundaryKind: BoundaryKind;
  protectedGaps: number[];
  snappedBoundaries: string[];
  reversedNote?: string;
  /** Set ONLY when that endpoint was clamped from a phantom number (a ref
   *  above this session's highest allocated ref) down to a visible anchor.
   *  The raw requested ref does not exist in this ledger and WILL be minted
   *  for an unrelated later message — persisting or displaying it as the
   *  block's span aliases that future message. Callers that record the
   *  resolved range (block creation) must use the effective ref. Other snap
   *  classes (dead-ref, hidden-orphan) keep the raw ref: those numbers were
   *  really allocated here and the kernel contract forbids re-issue. */
  effectiveStartRef?: string;
  effectiveEndRef?: string;
}

export function resolveBoundaries(
  input: ResolveBoundariesInput,
): ResolvedRange {
  const start = parseBoundary(input.startRef);
  const end = parseBoundary(input.endRef);
  if (!start || !end) {
    throw new Error(
      `Invalid boundary ref(s): startId="${input.startRef}", endId="${input.endRef}". Use mNNNNN or bN.`,
    );
  }

  const indexByMessageId =
    input.indexByMessageId ?? buildIndexByMessageId(input.messages);

  // Block-to-block distill range (bN..bM): resolve the span by block ID, not
  // by message visibility. A tier-distillation merge consumes the STORED block
  // summaries, so the target blocks do not need to be present in the current
  // view. Requiring a visible anchor deadlocked the nudge in long egress
  // sessions: the raw messages (and even the rendered summary carriers) are
  // folded out of the flow, resolveAnchorIndex threw "consumed" for the
  // active-but-invisible blocks, the gate rejected the advertised distill span
  // as "already compressed", and the nudge re-advertised the same span forever.
  // Mixed message/block and message/message ranges keep the anchor path below.
  if (start.kind === "block" && end.kind === "block") {
    const startBlock = blockById(input.state, `b${start.numericId}`);
    const endBlock = blockById(input.state, `b${end.numericId}`);
    // ID-span fast path ONLY when both endpoints are existing ACTIVE blocks
    // (the distill target). A consumed/inactive endpoint falls through to the
    // anchor path below, which snaps it to its active ancestor (#32 livelock /
    // promote-after-prune); a missing endpoint falls through to throw "unknown".
    if (startBlock?.active && endBlock?.active) {
      return resolveBlockSpan(start, end, input, indexByMessageId);
    }
  }

  let snappedBoundaries: string[] = [];
  const startAnchor = resolveAnchorIndex(
    start,
    input.state,
    indexByMessageId,
    "start",
  );
  if (startAnchor.snapped) snappedBoundaries.push(startAnchor.snapped);
  const endAnchor = resolveAnchorIndex(
    end,
    input.state,
    indexByMessageId,
    "end",
  );
  if (endAnchor.snapped) snappedBoundaries.push(endAnchor.snapped);
  let startIndex = startAnchor.index;
  let endIndex = endAnchor.index;
  // Label-based by construction: the swap below exchanges indices only, so
  // each endpoint's clamped ref stays attached to the caller's label.
  const effectiveStartRef = startAnchor.clampedRef;
  const effectiveEndRef = endAnchor.clampedRef;

  let reversedNote: string | undefined;
  if (startIndex > endIndex) {
    // Direction is notational — startId/endId select exactly one region, so
    // normalizing by swap loses nothing; but the model must see that its
    // input was rewritten (#310).
    [startIndex, endIndex] = [endIndex, startIndex];
    reversedNote = `note: refs were given reversed (${start.raw}→${end.raw}), normalized to ${end.raw}..${start.raw}`;
  }

  const messageIds: string[] = [];
  for (let index = startIndex; index <= endIndex; index++) {
    const message = input.messages[index];
    // Synthetic summary messages are transient view representations, not
    // compressible content: exclude them so they never leak into a new
    // block's effectiveMessageIds/directMessageIds.
    if (message && !isRenderedSummaryMessage(message)) messageIds.push(message.id);
  }

  const boundaryKind: BoundaryKind =
    start.kind === "block" || end.kind === "block" ? "block" : "message";

  const nestedBlockIds: string[] = [];
  const nestedSeen = new Set<string>();
  for (const block of activeBlocks(input.state)) {
    if (blockVisibleInRange(block, indexByMessageId, startIndex, endIndex)) {
      if (!nestedSeen.has(block.blockId)) {
        nestedSeen.add(block.blockId);
        nestedBlockIds.push(block.blockId);
      }
    }
  }

  const protectedGaps: number[] = [];

  return {
    startIndex,
    endIndex,
    messageIds,
    nestedBlockIds,
    boundaryKind,
    protectedGaps,
    snappedBoundaries,
    reversedNote,
    effectiveStartRef,
    effectiveEndRef,
  };
}

/**
 * Block-to-block distill span (bN..bM). Resolves the target blocks by ID so a
 * tier-distillation merge can proceed even when the blocks' raw content (and
 * rendered summary carriers) has been folded out of the current view — the
 * merge consumes the stored block summaries, not the live messages. Missing
 * blocks are "unknown" (typo/wrong session); retired (inactive) blocks are
 * "consumed" (already distilled into a higher tier), matching the anchor path.
 *
 * `nestedBlockIds` is every ACTIVE block whose ref number falls in [lo, hi];
 * `startIndex`/`endIndex`/`messageIds` describe the visible slice of the span
 * when there is one, and are empty when the whole span is folded out (the
 * distill still proceeds via `nestedBlockIds` — projectUnit's block-boundary
 * path consumes the blocks by id and is not gated on a visible raw range).
 */
function resolveBlockSpan(
  start: ParsedBoundary,
  end: ParsedBoundary,
  input: ResolveBoundariesInput,
  indexByMessageId: Map<string, number>,
): ResolvedRange {
  // Caller guarantees both endpoints are existing ACTIVE blocks (checked before
  // calling). Consumed/inactive or missing endpoints never reach here — they
  // fall through to the anchor path, which snaps a consumed ref to its active
  // ancestor (#32) or throws "unknown" for a typo.
  const lo = Math.min(start.numericId, end.numericId);
  const hi = Math.max(start.numericId, end.numericId);

  const nestedBlockIds: string[] = [];
  const nestedSeen = new Set<string>();
  let minIndex = Number.POSITIVE_INFINITY;
  let maxIndex = Number.NEGATIVE_INFINITY;
  for (const block of activeBlocks(input.state)) {
    // #5765: retired blocks keep active=true (retire is a flag, not
    // deactivation), so they show up in activeBlocks() and inside [lo, hi].
    // Consuming one in a distill merge would re-summarize its material into the
    // parent's resident summary and flip it inactive, breaking acp_restore's
    // rollback guarantee - and the #5765 guard would then reject the whole
    // nudge-advertised span. Skip it: a retired block interior to the span is
    // merged around, exactly as the pre-ID-span blockVisibleInRange path did
    // (it never saw retired blocks; their summaries are out of the resident view).
    if (block.retired) continue;
    const n = blockRefNumber(block.blockId);
    if (n === null || n < lo || n > hi) continue;
    if (!nestedSeen.has(block.blockId)) {
      nestedSeen.add(block.blockId);
      nestedBlockIds.push(block.blockId);
    }
    const anchor = visibleBlockAnchor(block, indexByMessageId);
    if (anchor !== null) {
      if (anchor < minIndex) minIndex = anchor;
      if (anchor > maxIndex) maxIndex = anchor;
    }
  }

  const hasVisible = minIndex <= maxIndex;
  const startIndex = hasVisible ? minIndex : 0;
  const endIndex = hasVisible ? maxIndex : -1;

  const messageIds: string[] = [];
  for (let index = startIndex; index <= endIndex; index++) {
    const message = input.messages[index];
    if (message && !isRenderedSummaryMessage(message)) messageIds.push(message.id);
  }

  const reversedNote =
    start.numericId > end.numericId
      ? `note: refs were given reversed (${start.raw}→${end.raw}), normalized to ${end.raw}..${start.raw}`
      : undefined;

  return {
    startIndex,
    endIndex,
    messageIds,
    nestedBlockIds,
    boundaryKind: "block",
    protectedGaps: [],
    snappedBoundaries: [],
    reversedNote,
  };
}

function blockRefNumber(blockId: string): number | null {
  const match = /^b(\d{1,9})$/.exec(blockId);
  return match ? Number(match[1]) : null;
}

interface AnchorResolution {
  index: number;
  snapped: string | null;
  /** Ref the anchor actually landed on, set only by the phantom-frontier
   *  clamp (see ResolvedRange.effectiveStartRef). */
  clampedRef?: string;
}

function resolveAnchorIndex(
  boundary: ParsedBoundary,
  state: CompressionState,
  indexByMessageId: Map<string, number>,
  endpoint: "start" | "end",
): AnchorResolution {
  const label = endpoint === "start" ? "startId" : "endId";
  if (boundary.kind === "message") {
    const paddedRef = formatPaddedRef(boundary.numericId);
    const rawId =
      state.messageRefs.byRef[boundary.raw] ??
      state.messageRefs.byRef[paddedRef];
    if (!rawId) {
      // #3302: a dead-ref tombstone means this number WAS allocated here and its
      // message was later pruned or removed (host-side tombstones, e.g. the
      // native-compaction archive prune) — anchor to the nearest visible
      // neighbor instead of mislabeling the gap "typo or wrong session" and
      // sending the model probing upward for a valid number. Kernel-minted dead
      // refs (#2362) keep their byRef entry and resolve through the branches
      // below, so only host-pruned refs reach this path.
      if (state.deadRefs?.includes(paddedRef)) {
        const neighbor = snapToNeighborVisible(
          state,
          indexByMessageId,
          boundary.numericId,
          endpoint,
        );
        if (neighbor !== null) {
          return {
            index: neighbor.index,
            snapped: `${label}="${boundary.raw}" no longer backs any visible message (its content was pruned or removed by the client) — anchored to the nearest visible message instead, so the range folds slightly less than requested.`,
          };
        }
        throw new BoundaryNotFoundError(
          "consumed",
          endpoint,
          `${label}="${boundary.raw}" is a dead ref (its message was pruned or removed by the client) and no adjacent visible message exists to anchor to — nothing left to fold here. run acp_status for live refs.`,
        );
      }
      // #3302: split the unknown case into two honest ones. Refs are minted in
      // order and never pre-allocated, so a number strictly ABOVE the session's
      // highest allocated ref cannot exist here (stale artifact from an earlier
      // generation or a typo); a gap at or below the highest is a sparse-space
      // hole (pruned or skipped) and must not be read as cross-session.
      const highest = highestUsedIndex(state.messageRefs);
      if (boundary.numericId > highest) {
        // #4521: an endId above the highest allocated ref is the model aiming
        // at "the newest tail" without knowing where it ends — the single most
        // common compress failure on long sessions (it cannot see refs minted
        // after the last banner). START anchors keep the hard refusal (a
        // cross-generation start ref is a real targeting error), but the END
        // anchor clamps down to the highest visible message: the range still
        // folds everything the model meant ("up to now"), and the snapped note
        // teaches the correct ceiling for next time.
        if (endpoint === "end") {
          const neighbor = snapToNeighborVisible(
            state,
            indexByMessageId,
            boundary.numericId,
            endpoint,
          );
          if (neighbor !== null) {
            return {
              index: neighbor.index,
              snapped: `${label}="${boundary.raw}" is above this session's highest allocated ref (${highest > 0 ? formatPaddedRef(highest) : "none"}) — clamped to it (refs are minted in order and never pre-allocated, so higher numbers do not exist yet); the fold lands at ${neighbor.ref}, the last visible message at or below the frontier.`,
              clampedRef: neighbor.ref,
            };
          }
        }
        throw new BoundaryNotFoundError(
          "unknown",
          endpoint,
          `${label}="${boundary.raw}" is above this session's highest allocated ref (${highest > 0 ? formatPaddedRef(highest) : "none"}) — refs are minted in order and never pre-allocated, so it cannot exist in this session (stale artifact from an earlier generation, or a typo). run acp_status for current refs.`,
        );
      }
      throw new BoundaryNotFoundError(
        "unknown",
        endpoint,
        `${label}="${boundary.raw}" was never allocated in this session or was pruned after allocation — the ref space is sparse, so a number at or below the highest is not necessarily present; this is not a cross-session ref. run acp_status for current refs.`,
      );
    }
    const index = indexByMessageId.get(rawId);
    if (index !== undefined) {
      return { index, snapped: null };
    }
    const owner = activeOwnerAnchor(state, [rawId], indexByMessageId);
    if (owner !== null) {
      return {
        index: owner,
        snapped: `${label}="${boundary.raw}" refers to a message already compressed into an active block — anchored to the active block covering it instead.`,
      };
    }
    if (state.hiddenOrphanRefs?.includes(paddedRef)) {
      const neighbor = snapToNeighborVisible(
        state,
        indexByMessageId,
        boundary.numericId,
        endpoint,
      );
      if (neighbor !== null) {
        const dir =
          endpoint === "start"
            ? "the next visible message after it"
            : "the previous visible message before it";
        return {
          index: neighbor.index,
          snapped: `${label}="${boundary.raw}" is a hidden orphan compress call (no matching block) — snapped to ${dir} instead.`,
        };
      }
      throw new BoundaryNotFoundError(
        "consumed",
        endpoint,
        `${label}="${boundary.raw}" is a hidden orphan compress call with no adjacent visible message to anchor to — run acp_status for current refs.`,
      );
    }
    throw new BoundaryNotFoundError(
      "consumed",
      endpoint,
      `${label}="${boundary.raw}" not found in visible context (likely consumed by an existing block).`,
    );
  }

  const block = blockById(state, `b${boundary.numericId}`);
  if (!block) {
    throw new BoundaryNotFoundError(
      "unknown",
      endpoint,
      `${label}="b${boundary.numericId}" does not exist in this session (typo or wrong session) — run acp_status for current refs.`,
    );
  }
  if (block.active) {
    const anchor = visibleBlockAnchor(block, indexByMessageId);
    if (anchor !== null) {
      return { index: anchor, snapped: null };
    }
  }
  const owner = activeOwnerAnchor(
    state,
    block.effectiveMessageIds,
    indexByMessageId,
  );
  if (owner !== null) {
    return {
      index: owner,
      snapped: `${label}="b${boundary.numericId}" was consumed by a higher-tier block — anchored to the active block covering its content instead.`,
    };
  }
  if (!block.active) {
    throw new BoundaryNotFoundError(
      "consumed",
      endpoint,
      `${label}="b${boundary.numericId}" not found in visible context (block distilled/consumed by a higher-tier block).`,
    );
  }
  throw new BoundaryNotFoundError(
    "consumed",
    endpoint,
    `${label}="b${boundary.numericId}" is an active block but none of its content (raw messages or rendered summary) is visible in the current context — run acp_status to verify.`,
  );
}

/**
 * Snap a consumed anchor to the active block that now owns its content.
 * Throwing instead dead-ends compress calls that follow nudge instructions
 * with older (already-distilled) refs — the livelock in dog/billion-context-pi#32.
 *
 * Only TRUE ANCESTORS qualify: an active block that INHERITED the content by
 * consuming another block. If the active block DIRECTLY compressed the
 * message itself, callers must get the "already compressed — retry with the
 * block's bN ref" guidance instead of a silent snap (which would turn a
 * message-range retry into a same-tier duplicate block).
 */
function activeOwnerAnchor(
  state: CompressionState,
  ownedIds: string[],
  indexByMessageId: Map<string, number>,
): number | null {
  if (ownedIds.length === 0) return null;
  const owned = new Set(ownedIds);
  let best: number | null = null;
  for (const block of state.blocks) {
    if (!block.active) continue;
    const inherited = inheritedContentIds(state, block);
    let ownsInherited = false;
    for (const id of owned) {
      if (inherited.has(id)) {
        ownsInherited = true;
        break;
      }
    }
    if (!ownsInherited) continue;
    const anchor = visibleBlockAnchor(block, indexByMessageId);
    if (anchor === null) continue;
    if (best === null || anchor < best) {
      best = anchor;
    }
  }
  return best;
}

/**
 * Content a block INHERITED by consuming other blocks: the union of its
 * children's effective coverage. Derived from `directBlockIds` rather than
 * inferred as effective−direct so imported or rebuilt state shapes cannot
 * flip the consumed-vs-snap decision.
 */
function inheritedContentIds(
  state: CompressionState,
  block: CompressionBlock,
): Set<string> {
  const ids = new Set<string>();
  for (const childId of block.directBlockIds) {
    const child = blockById(state, childId);
    if (!child) continue;
    for (const id of child.effectiveMessageIds) ids.add(id);
  }
  return ids;
}

// Ref numbers are assigned in session order and never recycled, so the visible
// list is an order-preserving subsequence: nearest-by-ref-number ==
// nearest-by-position. Synthetic summary messages carry no ref and legacy
// BLOCKED rows (pre-#9575) don't parse to a ref number, so both are skipped
// here; protected messages carry real refs post-#9575 and are valid candidates. Returns the
// anchor's stored ref text as well: the phantom-frontier clamp needs it to
// record the effective endpoint instead of the phantom request.
function snapToNeighborVisible(
  state: CompressionState,
  indexByMessageId: Map<string, number>,
  refNumber: number,
  endpoint: "start" | "end",
): { index: number; ref: string } | null {
  let best: { index: number; ref: string } | null = null;
  let bestRef: number | null = null;
  for (const [rawId, index] of indexByMessageId) {
    const refText = state.messageRefs.byRaw[rawId];
    if (!refText) continue;
    const ref = refToIndex(refText);
    if (ref === null) continue;
    const inFrontier = endpoint === "start" ? ref > refNumber : ref < refNumber;
    if (!inFrontier) continue;
    const better =
      bestRef === null || (endpoint === "start" ? ref < bestRef : ref > bestRef);
    if (better) {
      bestRef = ref;
      best = { index, ref: refText };
    }
  }
  return best;
}

function formatPaddedRef(index: number): string {
  // Pad floor of 5 (refs.ts REF_WIDTH): no-op for widened indices ≥ 10^5.
  return `m${String(index).padStart(5, "0")}`;
}

/**
 * Visible anchor index for a block: its rendered summary message if present
 * (post-prune views replace raw messages with `acp_summary_bN`), else the
 * earliest visible raw message it covers. Without the summary fallback an
 * active block whose raws were pruned becomes unresolvable and cannot be
 * promoted (dog/billion-context-pi#195).
 */
export function visibleBlockAnchor(
  block: CompressionBlock,
  indexByMessageId: Map<string, number>,
): number | null {
  const summaryIndex = indexByMessageId.get(summaryMessageId(block.blockId));
  if (summaryIndex !== undefined) return summaryIndex;
  return earliestIndexOfIds(block.effectiveMessageIds, indexByMessageId);
}

// A block participates in a range when ANY of its visible representations
// (rendered summary or earliest surviving raw) falls inside it. The summary
// alone is not sufficient: when a block covers the session's first user
// message, prune keeps that one raw and inserts the summary BEFORE it, so the
// summary index can sit outside a range that still contains the raw.
export function blockVisibleInRange(
  block: CompressionBlock,
  indexByMessageId: Map<string, number>,
  startIndex: number,
  endIndex: number,
): boolean {
  const summaryIndex = indexByMessageId.get(summaryMessageId(block.blockId));
  if (
    summaryIndex !== undefined &&
    summaryIndex >= startIndex &&
    summaryIndex <= endIndex
  ) {
    return true;
  }
  const rawIndex = earliestIndexOfIds(
    block.effectiveMessageIds,
    indexByMessageId,
  );
  return rawIndex !== null && rawIndex >= startIndex && rawIndex <= endIndex;
}

export function earliestIndexOfIds(
  ids: string[],
  indexByMessageId: Map<string, number>,
): number | null {
  let earliest: number | null = null;
  for (const id of ids) {
    const index = indexByMessageId.get(id);
    if (index !== undefined && (earliest === null || index < earliest)) {
      earliest = index;
    }
  }
  return earliest;
}

export function toResolvedBoundary(range: ResolvedRange): ResolvedBoundary {
  return {
    startIndex: range.startIndex,
    endIndex: range.endIndex,
    protectedGaps: range.protectedGaps,
  };
}
