// #9689 Phase 3 — fold-triggered PRESSURE-domain resets, separated from the
// compression module. The COMPRESSION PATH (the pure core compressPure + its
// stages, and the applyCompression adapter) writes no pressure state inline;
// every fold-triggered pressure write lives here and the adapter delegates to
// applyFoldPressureReset, so the compress→nudge coupling is cut at this module
// boundary. Scope note: the per-turn pipeline nodes (nudgeNode /
// emergencyTruncateNode / assignRefs / hideCompressCallsNode) are the pressure
// domain's OWN producers and are out of scope for this cut — they are not part
// of the compression path. Behaviour is byte-identical to the former inline
// applyFoldSideEffects (same fields, same order, same guards).
import { refNum } from "./hide-consumed.js";
import type { CompressionState } from "./types.js";

/** #5698: a tier-1 fold answering the fire that offered `pending` tokens must
 *  reclaim at least this fraction of the offered mass for the T1 channel to
 *  count as draining. Partial compliance below it (production #5671: nudges
 *  offering ~450K answered by 3-6K folds) sets the harvest-stall flag so tier
 *  arbitration can route to mass-qualified distillation instead of starving
 *  it behind a never-draining T1. Measured against the fire's pendingT1, so
 *  eager lanes (fold the whole offer) never trip it. */
export const STALL_HARVEST_RATIO = 0.5;

/** post-fold pressure resets — stats bump plus, when the fold committed
 *  blocks, the cache/nudge/latch resets. Mutates state in place. (#3769
 *  orphan-sweep marker, §5.7 growth baseline, #5415 debt bank, #5698
 *  harvest-stall, #300 terminal streak, #3939 truncate/defer/latch
 *  retirements.) */
export function applyFoldPressureReset(
  state: CompressionState,
  blocksCreated: number,
  tokensCompressed: number,
  preFoldBlockIds: Set<string>,
): void {
  state.stats.compressionCount += blocksCreated;
  state.stats.tokensCompressed += tokensCompressed;

  if (blocksCreated > 0) {
    // #3769: record where THIS fold starts so the next processTurn sweeps
    // orphan failures at/after it cache-neutrally, leaving orphans before it
    // in the still-cached prefix. Kept as the running min across folds that
    // commit before a sweep consumes it. The position comes from the covered
    // message refs of each new block, NOT its startRef string: a block-boundary
    // spec stores startRef="bN", whose digits are a BLOCK number, not a message
    // position — parsing it would mark the sweep far too early and rewrite the
    // still-cached prefix (#3769 again). refNum returns null for unmapped/blocked
    // ids, so a fully-pruned coverage simply sets no marker (under-sweep is safe;
    // over-sweep is not).
    let foldStartRef: number | undefined;
    for (const b of state.blocks) {
      if (preFoldBlockIds.has(b.blockId)) continue;
      for (const id of b.effectiveMessageIds) {
        const num = refNum(state.messageRefs.byRaw[id]);
        if (num !== null && (foldStartRef === undefined || num < foldStartRef)) {
          foldStartRef = num;
        }
      }
    }
    if (foldStartRef !== undefined) {
      state.pendingOrphanSweepMinRef =
        state.pendingOrphanSweepMinRef === undefined
          ? foldStartRef
          : Math.min(state.pendingOrphanSweepMinRef, foldStartRef);
    }
    // Compress succeeded: clear the growth baseline so the next turn
    // re-establishes it at the new (lower) token count. Without this the
    // nudge re-fires in a feedback loop (the §5.7 baseline-reset bug).
    state.nudge.lastPerMessageNudgeTokens = 0;
    state.nudge.lastNudgeShownTokens = 0;
    // Clearing the per-tier cadence too: after a successful compression
    // (which may have consumed blocks of tier N to produce tier N+1), every
    // tier should be eligible to re-evaluate from the new token count.
    state.nudge.lastShownByTier = {};
    // #5415: the #5293 abort-absorb debt bank drained with the backlog it
    // tracked — a fresh cadence starts from a clean slate.
    state.nudge.absorbedDebt = 0;
    state.nudge.absorbCount = 0;
    // #5698: T1 harvest-stall accounting (consume-once). The tier-1 fire
    // banked its offered pending; this fold answers it. A distill (any new
    // block above tier 1) proves the distillation channel delivers — clear
    // the stall. A message-shaped fold harvesting < STALL_HARVEST_RATIO of
    // the offered pending is partial compliance: the T1 channel is not
    // draining while the block pile keeps growing (#5671 treadmill) — set
    // the stall so arbitration can route to mass-qualified distillation.
    const distilled = state.blocks
      .filter((b) => !preFoldBlockIds.has(b.blockId))
      .some((b) => (b.tier ?? 1) > 1);
    const firePending = state.nudge.lastT1FirePending;
    if (distilled) {
      state.nudge.t1HarvestStall = false;
      state.nudge.lastT1FirePending = undefined;
    } else if (firePending !== undefined && firePending > 0) {
      state.nudge.t1HarvestStall =
        tokensCompressed < STALL_HARVEST_RATIO * firePending;
      state.nudge.lastT1FirePending = undefined;
    }
    // A successful compression is by definition viable progress — restart
    // the terminal-floor streak so the escape signal can only fire again
    // after N fresh stuck events (#300).
    state.terminalStreak = 0;
    // #3939 ③/#3691: the fold reset the truncation landscape — clipped
    // originals under the fold are gone from the view and the watermark
    // re-evaluates from the new (lower) count, so the latch retires with it.
    // Holding it would replay stale clips onto a view the fold rewrote.
    state.emergencyTruncateLatch = undefined;
    // #3939 ②/#3805: the fold rewrote history — the migration deferral
    // rides it. Any surviving carrier may render its tag from here on; the
    // rewrite is attributed to the fold, not to a quiet turn.
    state.renderDeferredRefs = undefined;
    // #3939 ⑤: the latch refresh rides the fold's own history rewrite —
    // the next pass re-latches every visible message's transform output
    // fresh (absorb hides apply, keep-last-only demotions land).
    state.viewLatches = undefined;
  }
}
