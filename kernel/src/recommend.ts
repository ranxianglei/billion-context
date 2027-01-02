/**
 * Recommendation engine — compression protection + recommendation.
 *
 * Clean-room reimplementation of the recommendation algorithm (MIT, ours).
 * These pure functions answer two questions every turn:
 *
 *  1. **Protection** — which messages must NOT be compressed? (protected tools,
 *     recent messages, recent tokens)
 *  2. **Recommendation** — which remaining ranges are actually WORTH compressing?
 *     (growth-aware threshold; suppress nudges when ranges are too small)
 *
 * Called by the `recommend` pipeline node. No side effects, no state mutation.
 */

import type {
  CompressibleRange,
  Config,
  ContextRanges,
  CoreMessage,
  ProtectedRange,
} from "./types.js";
import type { CompressionState } from "./types.js";
import { isToolMessage } from "./message-kind.js";
import { coveredMessageIds, isLiveCheckpointCarrier } from "./state.js";
import {
  collectCompressCarrierCallIds,
  collectCompressCarrierMessageIds,
} from "./compress-carriers.js";
import { SUMMARY_HEADER, isRenderedSummaryMessage } from "./prune.js";
import {
  collectFailedCompressCallIds,
  collectLatestProtected,
  collectProtectedToolCallIds,
  hasUnrecoverableMediaPayload,
  isMessageLatestProtected,
  isMessageProtectedWithPairing,
} from "./protected.js";
import { countMessageTokens, defaultCountTokens, thinkingTokenValue } from "./tokenize.js";
import { computeIntegrityWithdrawalsWithCompensation } from "./turn-integrity.js";
import { segmentGroups } from "./segment.js";
import {
  projectUnit,
  collectCoverage,
  buildProjectionShared,
} from "./unit-projection.js";
import { BoundaryNotFoundError } from "./boundaries.js";
import type { UnitProjection } from "./unit-projection.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Precompute the covered-id set once per call (#498): the old per-message
// `state.blocks.some(...)` scan made both recommend paths O(visible × blocks ×
// coverage). Exact-ID lookup is preserved — base-ID normalization is #234.
export function isSyntheticOrPruned(
  message: CoreMessage,
  covered: ReadonlySet<string>,
): boolean {
  if (message.text?.startsWith(SUMMARY_HEADER)) return true;
  // Empty-compression leak (#9963 follow-up): a BOOKED ledger carrier
  // (acp_summary_bN rebuilt verbatim from egress bytes) carries neither
  // summaryOfBlockId nor toolCallId, and its text starts with the rendered
  // <acp> tag — so the SUMMARY_HEADER startsWith above, isLiveCheckpointCarrier
  // (needs summaryOfBlockId), and the #9800 measure-3 toolCallId scan all miss
  // it, and it leaks in as the START endpoint of every offer. The plan door
  // (plan-strategy.ts isSummaryEndpoint) still rejects any range endpointing on
  // it → every offer is a guaranteed 0-block no-op that re-advertises itself.
  // Screen with the SAME id-based predicate the plan door uses (the recommender
  // is documented to skip summary nodes — plan-strategy.ts isSummaryEndpoint
  // header), so the carrier is a hard gap and ranges start at the first real
  // message after it. Robust to any tag-prefixed text, unlike startsWith.
  if (isRenderedSummaryMessage(message)) return true;
  return covered.has(message.id);
}

// ─── 1. Protected Refs (soft protection zone) ─────────────────────────────────

/**
 * computeProtectedRefs — the recent soft-protection zone.
 *
 * Owner directive (2026-12-31): recent-protection is REMOVED. This
 * function used to compute a tail "soft-protected zone" from three recency
 * rules — (1) last-N messages (config.preserveRecentMessages), (2) last-N
 * tokens (config.preserveRecentTokens), (3) last visible user message — plus
 * the #2886 recency-zone tool-pair symmetry. All of it is gone: in
 * turn-aligned mode the recent window is NOT protected. Completed turns fold
 * and the in-progress turn is never recommended, so there is no recent tail
 * that needs shielding — and a permanent recent-zone meant user content (e.g.
 * a pasted log) could never be reclaimed by any fold.
 *
 * What still protects content is rule-based, not recency-based, and lives
 * elsewhere:
 *   - protected tools (skill/task/compress/acp_rule) + the system prompt ->
 *     buildCompressibleRanges / protected.ts (collectProtectedToolCallIds,
 *     ALWAYS_PROTECTED_TOOLS, SKILL_MD_ANCHOR_RE).
 *   - tool-pair / turn integrity (no orphaned function_call, no stranded
 *     reasoning run) -> the #684 turn-integrity gate + #3953 pair map at apply
 *     time (unit-projection.ts), which never read this zone.
 *
 * So computeProtectedRefs now yields the EMPTY set for every caller. The
 * parameters are retained only for signature compatibility.
 */
export function computeProtectedRefs(
  _messages: CoreMessage[],
  _state: CompressionState,
  _config: Config,
  // #8434 F-4: retained on the production estimator for signature
  // compatibility; unused since the recent-zone this budgeted was removed.
  _countTokens: (text: string) => number = defaultCountTokens,
): Set<string> {
  return new Set<string>();
}

// ─── 2. Build Compressible + Protected Ranges ────────────────────────────────

/** Numeric part of a message ref ("m00005" → 5); null for non-m refs.
 *  Exported for TurnStrategy (#9753) so both strategies share the hole logic. */
export function refNumber(ref: string): number | null {
  const m = /^m(\d+)$/i.exec(ref);
  return m ? Number(m[1]) : null;
}

/** True when a recorded-dead ref sits STRICTLY between two live ref numbers —
 *  the endpoints themselves are live (a dead endpoint can't be a compressible
 *  message), so only interior holes matter (#3192/#3205). Exported for
 *  TurnStrategy (#9753) so both strategies share the identical hole check. */
export function hasHoleRefBetween(
  holeNums: ReadonlySet<number>,
  lo: number,
  hi: number,
): boolean {
  for (const n of holeNums) if (n > lo && n < hi) return true;
  return false;
}

interface NoMergeTarget {
  startRef: string;
  endRef: string;
  startIndex?: number;
  endIndex?: number;
  noMergeBefore?: boolean;
}

/** #3192/#3205: tag every range that opens right after a dead-ref hole so the
 *  position-based mergers (mergeRangesToThreshold, formatRanges) cannot bridge
 *  across it — a dropped message leaves no array slot, so the hole has no index
 *  gap and position adjacency alone would re-emit one doomed span bracketing the
 *  dead ref. Runs over compressible + protected together so cross-type
 *  boundaries are covered too. */
function markNoMergeAcrossHoles(
  ranges: NoMergeTarget[],
  holeNums: ReadonlySet<number>,
): void {
  if (holeNums.size === 0 || ranges.length < 2) return;
  const startPos = (r: NoMergeTarget): number =>
    r.startIndex ?? refNumber(r.startRef) ?? 0;
  const order = [...ranges].sort((a, b) => startPos(a) - startPos(b));
  for (let i = 1; i < order.length; i++) {
    const prevEnd = refNumber(order[i - 1]!.endRef);
    const curStart = refNumber(order[i]!.startRef);
    if (prevEnd === null || curStart === null) continue;
    const lo = Math.min(prevEnd, curStart);
    const hi = Math.max(prevEnd, curStart);
    if (hi - lo > 1 && hasHoleRefBetween(holeNums, lo, hi)) {
      order[i]!.noMergeBefore = true;
    }
  }
}

/**
 * #9753: single source of truth for assembling a CompressibleRange from
 * accumulated per-message sums. buildCompressibleRanges (MessageRangeStrategy)
 * and TurnStrategy's buildSpanRange both call this, so the two strategies can
 * never drift apart on range metrics. (They used to: buildCompressibleRanges
 * computed toolPct as a running rounded average while buildSpanRange computed
 * round(toolCount/count*100) — the two diverged by up to 1 point on some tool
 * distributions.) toolPct is the exact count-weighted percentage.
 */
export function buildCompressibleRange(acc: {
  firstRef: string;
  lastRef: string;
  firstIndex: number;
  lastIndex: number;
  count: number;
  tokens: number;
  chars: number;
  reasoningTokens?: number;
  toolCount: number;
  userMsgs: number;
  bridgeableGapBefore?: boolean;
}): CompressibleRange {
  const toolPct =
    acc.count > 0 ? Math.round((acc.toolCount / acc.count) * 100) : 0;
  const range: CompressibleRange = {
    startRef: acc.firstRef,
    endRef: acc.lastRef,
    startIndex: acc.firstIndex,
    endIndex: acc.lastIndex,
    count: acc.count,
    tokens: acc.tokens,
    chars: acc.chars,
    toolPct,
    textPct: 100 - toolPct,
    userMsgs: acc.userMsgs,
  };
  if (acc.reasoningTokens) range.reasoningTokens = acc.reasoningTokens;
  if (acc.bridgeableGapBefore) range.bridgeableGapBefore = true;
  return range;
}

/**
 * Build compressible and protected range groups from the message list.
 *
 * Messages are classified into:
 *   - **compressible**: normal messages outside the protected zone
 *   - **protected**: messages from protected tools (e.g., skill, task)
 *   - **skipped**: covered by blocks, synthetic, or in the protected zone
 *
 * Compressible messages are grouped into contiguous ranges. The protected
 * zone (from `computeProtectedRefs`) splits groups — the unprotected head
 * survives as its own range.
 */
export function buildCompressibleRanges(
  messages: CoreMessage[],
  state: CompressionState,
  config: Config,
  protectedZoneRefs?: Set<string>,
  // #8434 F-4: unified on the production estimator — every entry point that
  // classifies or budgets tokens now shares defaultCountTokens as its
  // default, so a forgotten parameter can never reopen the Finding-A drift.
  countTokens: (text: string) => number = defaultCountTokens,
  /** #2663: the array class the fold gate judges at apply time (the full
   *  resent log — compress.ts passes input.messages). Turn grouping and
   *  call/result pairing are array-dependent, so integrity withdrawal must be
   *  computed on it; screening on a pruned view withdraws different messages
   *  than apply does. Defaults to `messages` for direct callers. */
  integritySource?: CoreMessage[],
): ContextRanges {
  let compressibleMsgs: {
    id: string;
    ref: string;
    gapBefore: boolean;
    /** True when this message's preceding gap is HARD (contains at least one
     *  skip the apply side cannot tolerate inside a spanning fold — see
     *  hardGapSinceCompressible). False = the gap is span-safe (protected-tool
     *  exchanges and/or integrity-withdrawn members only) or absent. */
    gapHard: boolean;
    tokens: number;
    chars: number;
    reasoningTokens: number;
    isTool: boolean;
    isUser: boolean;
    index: number;
  }[] = [];
  const protectedMsgs: {
    ref: string;
    gapBefore: boolean;
    tokens: number;
    tools: string[];
    index: number;
  }[] = [];

  const covered = coveredMessageIds(state);

  // #9753: covered-region holes. A message folded into an ACTIVE block leaves
  // the visible array (its ref stays assigned) — a ref-map hole with NO
  // array-index gap, structurally identical to a dead-ref hole (#3192). Array-
  // adjacency segmentation would bridge it and emit a span straddling the
  // covered block (the "t1 eats t1" straddle: a message-range fold then absorbs
  // the nested block at outputTier 1). Collect covered refs' numbers so the
  // hole checks below treat covered regions exactly like dead refs. Anchors
  // carved out of a block are NOT in effectiveMessageIds, so they stay foldable.
  const coveredRefNums = new Set<number>();
  for (const coveredId of covered) {
    const coveredRef = state.messageRefs.byRaw[coveredId];
    if (coveredRef) {
      const n = refNumber(coveredRef);
      if (n !== null) coveredRefNums.add(n);
    }
  }

  // #9753 (owner directive 2026-12-31): turnSteers computation REMOVED — the
  // steer carve is gone; mid-turn user appends fold like ordinary messages.
  // Turn alignment lives in the recommendation layer (TurnStrategy), not here.

  // Pairing: a tool-result may carry only toolCallId (no toolName). Collect the
  // callIds of protected tool-calls first, then protect matching results too.
  const protectedCallIds = collectProtectedToolCallIds(messages, config);
  // #4289: failed compress exchanges (zero ranges applied) must be advertised
  // as compressible like ordinary messages — without this set their call half
  // stays "protected" here while assignRefs already gave it a foldable ref.
  const failedCompressCallIds = collectFailedCompressCallIds(messages, config);
  // Latest-only protected calls: their results are covered by the pairing
  // union; the calls themselves need the explicit check below (pairing only
  // matches tool-results).
  const latest = collectLatestProtected(messages, config);
  for (const id of latest.callIds) protectedCallIds.add(id);

  // Segmentation is array adjacency, never ref arithmetic: surface-replacing
  // hosts leave holes in the ref map (compressed messages leave the array, refs
  // stay assigned) and insert mid-array summary nodes with fresh HIGH refs —
  // ref arithmetic fragments every range there and emits startRef > endRef
  // pairs. Only a numbered-ref message physically skipped between two entries
  // interrupts; unrefed/BLOCKED consume no slot. On dense append-only hosts the
  // two rules coincide, so ranges are byte-identical to the old behavior.
  let skipSinceCompressible = false;
  let skipSinceProtected = false;
  // Span-safety classification (production 2026-11-09 mega-turn incident): a
  // gap the apply side tolerates INSIDE a spanning fold — protected-tool
  // exchanges (filterProtectedToolMessages carves them, "Bug 39") and
  // integrity-withdrawn members (the fold gate withdraws them again at apply,
  // they stay visible; #564 reverse-split semantics) — is SPAN-SAFE, and
  // mergeRangesToThreshold may bridge across it so sub-gate islands can
  // accumulate to minCompressRange. Every OTHER skip (block coverage, live
  // checkpoint carrier, unrecoverable media, soft zone — whose interior hits
  // TRUNCATE the fold at the first protected message (#3953) — dead-ref
  // holes, BLOCKED/unrefed) is hard: no bridge, ever. Set on any skip other
  // than the protected-exchange branch; cleared when a compressible message
  // is pushed. The protected branch leaves it untouched, so a gap that mixes
  // protected + hard skips stays hard in either order.
  let hardGapSinceCompressible = false;
  let msgIndex = -1;
  // #3192/#3205: numeric set of recorded-dead refs. A dropped message leaves a
  // hole in the ref map that array-adjacency segmentation bridges, so we break
  // groups at those holes (checked right before each compressible push below).
  const deadRefNums = new Set<number>(
    (state.deadRefs ?? [])
      .map((ref) => refNumber(ref))
      .filter((n): n is number => n !== null),
  );
  // #9753: dead-ref holes UNION covered-region holes. Both are ref-map holes
  // with no array-index gap; both must break segmentation (in-loop below) and
  // block re-merging (markNoMergeAcrossHoles). One combined set keeps a single
  // authoritative hole check.
  const holeRefNums = new Set<number>(deadRefNums);
  for (const n of coveredRefNums) holeRefNums.add(n);
  // #9800 (measure 3): compress carrier messages are holes too — never foldable
  // (folding one deletes a still-active block's summary from the flow table).
  const carrierMsgIds = collectCompressCarrierMessageIds(
    messages,
    collectCompressCarrierCallIds(state),
  );
  for (const carrierId of carrierMsgIds) {
    const carrierRef = state.messageRefs.byRaw[carrierId];
    if (carrierRef) {
      const n = refNumber(carrierRef);
      if (n !== null) holeRefNums.add(n);
    }
  }
  let lastCompressibleRefNum: number | null = null;

  for (const msg of messages) {
    msgIndex++;
    const ref = state.messageRefs.byRaw[msg.id];
    if (!ref) {
      // No ref = no slot in the ref map: mergeRangesToThreshold sees an index
      // hole here even though no skip flag fires. Record it as a hard gap so
      // bridging never spans an unrefed message (its foldability is untested).
      hardGapSinceCompressible = true;
      continue;
    }
    if (isSyntheticOrPruned(msg, covered)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      hardGapSinceCompressible = true;
      continue;
    }

    // Live checkpoint carriers (#335/#2663): a message rendering the summary
    // of a still-active block sits outside that block's coverage on purpose
    // (it stays visible), so pruning keeps it and the apply side refuses to
    // fold it in a plain message-ref range (compress.ts live-carrier carve).
    // A span bridging over it drags the covering block in as consumed
    // coverage while every direct message gets carved out — zero foldable
    // messages, livelock guard throws every turn (#2638). Screen with the
    // SAME predicate the apply side uses, and treat it as a gap so no group
    // bridges across it. Stale carriers fold normally.
    if (isLiveCheckpointCarrier(msg, state)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      hardGapSinceCompressible = true;
      continue;
    }

    // #9800 (measure 3): compress carrier (the tool-call holding a still-active
    // block's summary) — never foldable, hard gap like checkpoint carriers.
    if (carrierMsgIds.has(msg.id)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      hardGapSinceCompressible = true;
      continue;
    }

    // Unrecoverable media (no stored bytes AND no re-access handle — since
    // #5620 ref-based media like remote URLs / file ids is foldable, its
    // handle riding the summary) is destroyed by folding with no restore
    // behind it (#1188/#2609): never advertised as compressible, and a gap
    // so no range spans it. Archivable inline images are compressible like
    // text (#2607).
    if (hasUnrecoverableMediaPayload(msg)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      hardGapSinceCompressible = true;
      continue;
    }

    if (
      isMessageProtectedWithPairing(
        msg,
        config,
        protectedCallIds,
        failedCompressCallIds,
      ) ||
      isMessageLatestProtected(msg, latest)
    ) {
      protectedMsgs.push({
        ref,
        gapBefore: skipSinceProtected,
        tokens: countMessageTokens(msg, countTokens),
        tools: msg.toolName ? [msg.toolName] : [],
        index: msgIndex,
      });
      skipSinceProtected = false;
      skipSinceCompressible = true;
      // Protected-exchange skip: the ONLY bridge-able skip class (see the
      // hardGapSinceCompressible doc). Leave hardGapSinceCompressible
      // untouched — a protected gap following a hard gap stays hard.
      continue;
    }

    if (protectedZoneRefs?.has(ref)) {
      skipSinceCompressible = true;
      skipSinceProtected = true;
      hardGapSinceCompressible = true;
      continue;
    }

    // #9753 (owner directive 2026-12-31): steer carve REMOVED. Mid-turn user
    // appends are no longer a protected span-safe class — they fall through to
    // the compressible branch below and fold like ordinary messages. Turn
    // protection now lives only in the recommendation layer (TurnStrategy).

    // #3192/#3205/#9753: break the group at a ref-map hole between this message
    // and the previous compressible one — a dead ref OR a message folded into an
    // active block (both leave no array slot, so no earlier gap flag fires).
    // Same level as covered/pruned/carrier gaps.
    const curRefNum = refNumber(ref);
    if (
      holeRefNums.size > 0 &&
      curRefNum !== null &&
      lastCompressibleRefNum !== null
    ) {
      const lo = Math.min(curRefNum, lastCompressibleRefNum);
      const hi = Math.max(curRefNum, lastCompressibleRefNum);
      if (hi - lo > 1 && hasHoleRefBetween(holeRefNums, lo, hi)) {
        skipSinceCompressible = true;
        hardGapSinceCompressible = true;
      }
    }
    compressibleMsgs.push({
      id: msg.id,
      ref,
      gapBefore: skipSinceCompressible,
      gapHard: hardGapSinceCompressible,
      tokens: countMessageTokens(msg, countTokens),
      chars: (msg.text ?? "").length,
      reasoningTokens: thinkingTokenValue(msg.thinkingTokens),
      isTool: isToolMessage(msg),
      isUser: msg.role === "user",
      index: msgIndex,
    });
    if (curRefNum !== null) lastCompressibleRefNum = curRefNum;
    skipSinceCompressible = false;
    skipSinceProtected = true;
    hardGapSinceCompressible = false;
  }

  // Foldability: the fold gate (src/compress.ts) withdraws every message whose
  // turn would lose its reasoning run or whose call/result pair it would split,
  // because the protected-zone carve removes individual messages after the
  // range is built. A residual range that brushes the zone can therefore hold
  // nothing the fold may take: it was advertised as compressible, and folding
  // it then failed with "Range would split N tool call/result pair(s)". Screen
  // the same messages out here so every advertised range is foldable, and treat
  // each removed message as a gap so no range spans it.
  // #2663: judge foldability on the same array class apply does (see the
  // `integritySource` parameter) — grouping/pairing are array-dependent.
  // #5531: ids already covered by an active block are INVISIBLE, not kept —
  // a covered call cannot strand its turn's reasoning. Without this, every
  // #564 reverse split (call+result folded into a block, reasoning+text left
  // visible) manufactures residue that no later fold may ever take: it is
  // withdrawn here AND rejected at apply, so each growth fold reclaims only
  // the non-residue and the session grows without bound (billion-context#5531).
  // #10215 方案B: the gate now enforces only INV2 (call/result pairs) + INV3
  // (#9122 run separation); the directional INV1 turn withdrawal was removed.
  // Restore the all-or-nothing turn keep (a kept-visible call keeps its whole
  // turn, so it never loses its reasoning run) by running the compensation to
  // a fixpoint AROUND the gate — same withdrawals as the old interleaved
  // INV1+INV2+INV3 fixpoint, so advertised ranges stay foldable at apply
  // (#3236/#9963) while ordinary fully-compressible turns fold their reasoning.
  const unfoldedIds = computeIntegrityWithdrawalsWithCompensation(
    integritySource ?? messages,
    new Set(compressibleMsgs.map((info) => info.id)),
    undefined,
    covered,
  ).withdrawn;
  if (unfoldedIds.size > 0) {
    // Withdrawn members are SPAN-SAFE (apply withdraws them again, they stay
    // visible — see the hardGapSinceCompressible doc): removing one merges the
    // gap before it with the gap after it, and the merged gap stays span-safe
    // iff both were. Chain the hardness across consecutive withdrawals; the
    // surviving record inherits the combined classification.
    let gapPending = false;
    let pendingHard = false;
    const kept: typeof compressibleMsgs = [];
    for (const info of compressibleMsgs) {
      if (unfoldedIds.has(info.id)) {
        gapPending = true;
        pendingHard = pendingHard || info.gapHard;
        continue;
      }
      kept.push(
        gapPending
          ? {
              ...info,
              gapBefore: true,
              gapHard: pendingHard || info.gapHard,
            }
          : info,
      );
      gapPending = false;
      pendingHard = false;
    }
    compressibleMsgs = kept;
  }

  // Build compressible groups via the shared segmentation primitive (segment.ts):
  // split at real array gaps and at user messages once a group has >= 3 messages.
  // Splitting at user boundaries keeps each range aligned to roughly one turn.
  const compressible: CompressibleRange[] = [];
  for (const group of segmentGroups(compressibleMsgs)) {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    let tokens = 0;
    let chars = 0;
    let reasoningTokens = 0;
    let toolCount = 0;
    let userMsgs = 0;
    for (const info of group) {
      tokens += info.tokens;
      chars += info.chars;
      reasoningTokens += info.reasoningTokens;
      if (info.isTool) toolCount++;
      if (info.isUser) userMsgs++;
    }
    compressible.push(
      buildCompressibleRange({
        firstRef: first.ref,
        lastRef: last.ref,
        firstIndex: first.index,
        lastIndex: last.index,
        count: group.length,
        tokens,
        chars,
        reasoningTokens,
        toolCount,
        userMsgs,
        bridgeableGapBefore: first.gapBefore && !first.gapHard,
      }),
    );
  }

  // Build protected groups (contiguous)
  const protectedRanges: ProtectedRange[] = [];
  let pcur: ProtectedRange | null = null;

  for (const info of protectedMsgs) {
    if (pcur && info.gapBefore) {
      protectedRanges.push(pcur);
      pcur = null;
    }
    if (!pcur) {
      pcur = {
        startRef: info.ref,
        endRef: info.ref,
        count: 1,
        tokens: info.tokens,
        tools: [...info.tools],
        refs: [info.ref],
        startIndex: info.index,
        endIndex: info.index,
      };
    } else {
      pcur.endRef = info.ref;
      pcur.endIndex = info.index;
      pcur.count++;
      pcur.tokens += info.tokens;
      pcur.refs!.push(info.ref);
      for (const t of info.tools) {
        if (!pcur!.tools.includes(t)) pcur!.tools.push(t);
      }
    }
  }
  if (pcur) protectedRanges.push(pcur);

  markNoMergeAcrossHoles([...compressible, ...protectedRanges], holeRefNums);

  return {
    compressible: compressible.filter((g) => g.tokens > 0),
    protected: protectedRanges,
  };
}

function mergeBatch(batch: CompressibleRange[]): CompressibleRange {
  const first = batch[0]!;
  const last = batch[batch.length - 1]!;
  const count = batch.reduce((s, r) => s + r.count, 0);
  const tokens = batch.reduce((s, r) => s + r.tokens, 0);
  const chars = batch.reduce((s, r) => s + rangeChars(r), 0);
  const toolPct = Math.round(
    batch.reduce((s, r) => s + r.toolPct * r.count, 0) / count,
  );
  const merged: CompressibleRange = {
    startRef: first.startRef,
    endRef: last.endRef,
    count,
    tokens,
    chars,
    toolPct,
    textPct: 100 - toolPct,
    userMsgs: batch.reduce((s, r) => s + (r.userMsgs ?? 0), 0),
  };
  const reasoningTokens = batch.reduce((s, r) => s + (r.reasoningTokens ?? 0), 0);
  if (reasoningTokens > 0) merged.reasoningTokens = reasoningTokens;
  if (first.startIndex !== undefined && last.endIndex !== undefined) {
    merged.startIndex = Math.min(...batch.map((r) => r.startIndex ?? Infinity));
    merged.endIndex = Math.max(...batch.map((r) => r.endIndex ?? -Infinity));
  }
  if (batch.some((r) => r.dangerous === true)) {
    merged.dangerous = true;
  }
  // #3192/#3205: carry the leading dead-hole boundary forward so downstream
  // position-based merging (formatRanges) still sees it after this batch is
  // re-emitted as a single range.
  if (first.noMergeBefore === true) merged.noMergeBefore = true;
  // Bridge flag propagates the same way: a batch that BRIDGED into this
  // range keeps the marker so any later re-merge sees the span crosses
  // span-safe gaps (and only those — hard gaps never set it).
  if (first.bridgeableGapBefore === true) merged.bridgeableGapBefore = true;
  return merged;
}

/** Effective size of a range in characters — the unit the apply-side
 *  minCompressRange gate uses. Falls back to the historical tokens*4
 *  estimate only for hand-built ranges that predate the `chars` field. */
function rangeChars(r: CompressibleRange): number {
  return r.chars ?? r.tokens * 4;
}

/** #10284: reclaimable mass for the size/benefit gate = visible chars PLUS the
 *  reasoning sidecar (reasoningTokens*4). A reasoning-heavy range has little
 *  visible text but a large reasoning payload that folding reclaims; gating on
 *  visible chars alone made the recommender drop it (T1 effective 0) and the
 *  nudge went silent while reasoning dominated the context. ADDITIVE so pure
 *  visible text stays on the real-chars caliber (#57/#70 CJK accounting
 *  unchanged). Same caliber as the apply-side gate and pendingByTier, so
 *  recommend == apply (#847 invariant preserved). The displayed .chars field
 *  stays visible-only (rangeChars). */
function reclaimableChars(r: CompressibleRange): number {
  // #10284: visible chars + reasoning sidecar mass. Kernel-built ranges always
  // set `chars` (visible) and carry `reasoningTokens` separately, so there is
  // no double-count: `tokens` already includes thinking, but we add reasoning
  // to `chars` (visible), not to `tokens*4`. The chars-less legacy fallback
  // (rangeChars=tokens*4) only fires for hand-built ranges, which never set
  // reasoningTokens — so the fallback never double-counts either.
  return rangeChars(r) + (r.reasoningTokens ?? 0) * 4;
}

/** Merge adjacent ranges into batches that clear `minChars` of REAL text —
 *  the same accounting `applyCompression` uses — so a recommended range is
 *  never below the threshold the kernel would atomically reject. Batching by
 *  token estimates (tokens*4) instead broke whenever the host injected a
 *  tokenizer where tokens != chars/4 (CJK-aware estimators are ~1:1, so
 *  tokens*4 overestimated size ~4x and nudge recommended ranges the apply
 *  side then refused). Invariant: EVERY returned batch alone clears
 *  `minChars`. A sub-threshold tail is folded into the preceding batch
 *  (overshoot allowed); if no batch precedes it, nothing is emitted — the
 *  whole remainder is below the gate, so no selection of it can pass and
 *  offering it only yields guaranteed-rejected calls (billion-context #847).
 *
 *  Exception — span-safe gap bridging (production 2026-11-09 mega-turn):
 *  batches accumulate ACROSS a gap the apply side tolerates inside a spanning
 *  fold (`bridgeableGapBefore`: gaps made exclusively of protected-tool
 *  exchanges — carved at apply, filterProtectedToolMessages "Bug 39" — and/or
 *  integrity-withdrawn members — withdrawn again at apply, they stay visible)
 *  instead of closing at it. The per-CALL #847 gate sums chars over every
 *  range in the request, so a bridged span clears the gate that each island
 *  individually missed. Hard gaps (blocks, carriers, media, dead-ref holes,
 *  unrefed messages, soft zone — whose interior hits truncate the fold at the
 *  first protected message, #3953) still close the batch — their spans are
 *  doomed or carve-to-nothing (#498 / #2663). Sub-threshold remnants STILL
 *  emit nothing: the apply gate is per-call, but a lone island below it has
 *  no legal partner to ride with, and advertising it only yields the
 *  guaranteed-rejected call #847 exists to prevent. */
export function mergeRangesToThreshold(
  ranges: CompressibleRange[],
  minChars: number,
  /** #10215 problem 3: at HARD overflow (usage >= 100%) emit the sub-threshold
   *  islands that the #847 gate would otherwise drop. A refused range orphaned
   *  by surrounding folds into a < minCompressRange fragment bounded by blocks
   *  has no legal partner to ride with, so the normal funnel emits nothing for
   *  it and the session leaks it forever ("No compressible ranges remain" at
   *  140% usage). Over the window every reclaim counts, so the isolated island
   *  is offered as-is; the apply-side size gate is bypassed on the SAME
   *  hardOverflow signal (evaluateCompressRangeGate) so the offer folds instead
   *  of looping. Normal merging is unchanged — only previously-DROPPED
   *  sub-threshold remnants are additionally emitted. Below overflow this flag
   *  is false and the #847 gate is byte-identical. */
  emitSubThresholdIslands = false,
): CompressibleRange[] {
  if (minChars <= 0 || ranges.length === 0) return ranges;
  const result: CompressibleRange[] = [];
  let batch: CompressibleRange[] = [];
  let batchChars = 0;
  // Close the running batch at a boundary: emit it only when it alone clears
  // the gate. A sub-threshold segment bounded by a hard gap cannot be offered
  // (it fails the apply-side #847 gate) and must not be stretched across the
  // gap to reach the threshold, or the emitted span covers non-compressible
  // content (#498). A span-safe gap does NOT close the batch — the span
  // bridges it and apply carves/withdraws the interior (see the header doc).
  // #10215 problem 3: emitSubThresholdIslands additionally emits the
  // sub-threshold remnant (hard-overflow reclaim of an orphaned fragment).
  const closeBatch = () => {
    if (batch.length > 0) {
      if (batchChars >= minChars || emitSubThresholdIslands)
        result.push(mergeBatch(batch));
      batch = [];
      batchChars = 0;
    }
  };
  for (const r of ranges) {
    // #3192/#3205: hard boundary at a dead-ref hole — never bridge across it,
    // even though the hole carries no array-index gap (see noMergeBefore).
    // (A dead-ref gap is a hard gap, so bridgeableGapBefore is unset on
    // ranges following one; the explicit check keeps that invariant
    // authoritative even on hand-built ranges that set both.)
    if (r.noMergeBefore) closeBatch();
    const prev = batch[batch.length - 1];
    // A physical array-index gap between the previous range and this one
    // marks a block / covered / carrier / pruned boundary (buildCompressibleRanges
    // leaves a slot hole there; user-turn splits stay contiguous). Without
    // index data we keep the legacy accumulate-across-everything behavior —
    // EXCEPT that a span-safe gap does not close the batch (bridge).
    if (
      prev &&
      prev.endIndex !== undefined &&
      r.startIndex !== undefined &&
      r.startIndex > prev.endIndex + 1 &&
      !r.bridgeableGapBefore
    ) {
      closeBatch();
    }
    batch.push(r);
    batchChars += reclaimableChars(r);
    if (batchChars >= minChars) closeBatch();
  }
  if (batch.length > 0 && result.length > 0) {
    const prev = result[result.length - 1]!;
    const contiguous =
      !batch[0]!.noMergeBefore &&
      (prev.endIndex === undefined ||
        batch[0]!.startIndex === undefined ||
        batch[0]!.startIndex <= prev.endIndex + 1 ||
        batch[0]!.bridgeableGapBefore === true);
    if (contiguous) {
      result[result.length - 1] = mergeBatch([prev, ...batch]);
    } else if (batchChars >= minChars || emitSubThresholdIslands) {
      result.push(mergeBatch(batch));
    }
  } else if (batch.length > 0 && emitSubThresholdIslands) {
    // #10215 problem 3: a lone sub-threshold island with NO preceding batch
    // (the whole remainder is one orphaned fragment) — normally dropped (#847),
    // emitted at hard overflow so the refused fragment stays re-foldable.
    result.push(mergeBatch(batch));
  }
  return result;
}

/**
 * #3236: re-screen each merged recommended unit through the SAME judgment
 * applySingleRange executes (projectUnit, unit-projection.ts). A unit that
 * would be rejected wholesale — protected-zone-only span, turn/pair split, or
 * nothing new to fold — is demoted to a gap instead of advertised. Without
 * this, global integrity screening passes turns whose partners sit in ANOTHER
 * advertised unit, and every submission of such a range throws "Range would
 * split N turn(s)" — a permanent advertise/reject loop observed in production
 * (billion-context#3236). No re-merge after filtering: re-merging could
 * resurrect a doomed unit under different groupings and oscillate; a dropped
 * unit simply stops being offered until the geometry changes.
 */
export function screenRecommendedUnits(
  units: CompressibleRange[],
  source: CoreMessage[],
  state: CompressionState,
  config: Config,
  protectedRefs: Set<string>,
  /** #7791: inherited from createCore's Ports. Omitted = the screen's legacy
   *  `console.warn` leg, so direct callers keep working unchanged. */
  warn: WarnSink = consoleWarnSink,
  /** #8434: the production token estimator, threaded into the shared
   *  projection so the turn-aligned protection cap is judged with the same
   *  estimator apply will use. Omitted = tokenize.ts default. */
  countTokens: (text: string) => number = defaultCountTokens,
): CompressibleRange[] {
  if (units.length === 0) return units;
  const coverage = collectCoverage(state);
  // #5337 option A: the O(n) per-pass derivations (index map, carrier scan,
  // protected/latest/aged collectors, pair map, anchor, integrity pre) used
  // to be rebuilt INSIDE projectUnit for every screened unit — O(units x n).
  // Build them once here and share across all units in this pass; the
  // judgment itself is unchanged.
  const shared = buildProjectionShared(source, state, config, countTokens);
  return units.filter((unit) => {
    let projection: UnitProjection | undefined;
    try {
      projection = projectUnit({
        messages: source,
        state,
        config,
        startRef: unit.startRef,
        endRef: unit.endRef,
        preExistingCoverage: coverage,
        protectedMessageIds: protectedRefs,
        shared,
      });
    } catch (err) {
      // Endpoints that cannot resolve on this array class (dead/consumed)
      // must never be advertised. BoundaryNotFoundError is that expected
      // case (#3371 screens consumed units through here routinely) and stays
      // silent; any OTHER exception is a programming error being swallowed
      // into a silent demotion — the unit vanished with no trace at all
      // (#3406 item 9). Surface it as a diagnostic (same channel as the
      // config-validation warn in processTurn); behavior is unchanged —
      // still return false, the unit is never advertised.
      if (!(err instanceof BoundaryNotFoundError)) {
        warnScreenDrop(
          warn,
          `dropped unit ${unit.startRef}..${unit.endRef} after projection error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return false;
    }
    if (!projection || projection.fatal !== null) {
      // Production 2026-11-09 mega-turn incident: whole-funnel zeroing is
      // undiagnosable when units vanish here with no trace — the host only
      // sees "kernel ranges=0" while its own message-level diagnostic still
      // counts collectible material. Warn (budgeted, same channel as the
      // projection-error warn above) so a total screen wipe is attributable.
      if (projection?.fatal) {
        warnScreenDrop(
          warn,
          `dropped unit ${unit.startRef}..${unit.endRef}: ${projection.fatal.error.message}`,
        );
      }
      return false;
    }
    if (
      projection.filteredIds.length === 0 &&
      projection.consumedBlockIds.length === 0
    ) {
      warnScreenDrop(
        warn,
        `dropped unit ${unit.startRef}..${unit.endRef}: nothing foldable in span (filteredIds=0, consumedBlocks=0)`,
      );
      return false;
    }
    // #3371: the apply lane's livelock guard (compress.ts, pi#199) returns a
    // no-op receipt for a message-ref range that owns nothing new and only
    // consumes active block(s) — a guaranteed fold-nothing. Screen that exact
    // shape out so an advertised unit can never be a guaranteed apply-time
    // no-op. Block-boundary units (bN..bM, promote/merge) take apply's
    // explicit block route and are exempt, same as the apply-side guard.
    if (
      projection.filteredIds.length === 0 &&
      projection.consumedBlockIds.length > 0 &&
      !projection.isBlockBoundary
    ) {
      warnScreenDrop(
        warn,
        `dropped unit ${unit.startRef}..${unit.endRef}: consumes only active block(s)`,
      );
      return false;
    }
    return true;
  });
}

export type WarnSink = (message: string) => void;

/** The pre-#7791 console leg, named so guarded files can reference it without
 *  an in-file `console` access (verif/subset-guard.ts treats console as an
 *  environment read; the sink itself is an injected, uninterpreted port). */
export const consoleWarnSink: WarnSink = (message: string) => console.warn(message);

/** #8016: a FRESH console sink per call. `createCore` without a `warn` port
 *  used to fall back to the module-level `consoleWarnSink` singleton, so every
 *  such core shared ONE screen-drop budget — the counter in `warnScreenDrop`
 *  is keyed by the sink OBJECT, and the singleton is one object for the whole
 *  process. A busy core exhausted the 40 and silently dropped a sibling core's
 *  diagnostics (shadow core, parallel tests, multi-session host). Each core now
 *  gets its own sink, so budgets are per-core. The singleton `consoleWarnSink`
 *  stays for direct callers of `screenRecommendedUnits` that pass no sink (the
 *  documented legacy leg, which keeps its historical shared budget). */
export function createConsoleWarnSink(): WarnSink {
  return (message: string) => console.warn(message);
}

// Budgeted warn channel for screen-stage drops: the first SCREEN_DROP_WARN_BUDGET
// drops are logged verbatim, afterwards only every Nth (a run of doomed units
// over a long session must stay observable without flooding the host log — the
// production incident produced 28 no-range events/day). Exported for the
// recommend pipeline node's funnel-zero warn (same channel, same budget).
//
// #7791: the counter is keyed by SINK, not by module. It used to be a plain
// module global, so two cores in one process (tests, or a host that keeps a
// second core alive) shared one budget and each could silence the other's
// diagnostics.
const SCREEN_DROP_WARN_BUDGET = 40;
const SCREEN_DROP_WARN_STRIDE = 100;
const screenDropWarnCounts = new WeakMap<WarnSink, number>();

export function warnScreenDrop(warn: WarnSink, detail: string): void {
  const n = (screenDropWarnCounts.get(warn) ?? 0) + 1;
  screenDropWarnCounts.set(warn, n);
  if (n > SCREEN_DROP_WARN_BUDGET && n % SCREEN_DROP_WARN_STRIDE !== 0) return;
  warn(`[acp-kernel] screenRecommendedUnits ${detail}`);
}
