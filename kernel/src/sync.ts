import { baseIdOf, coveredRangesOf, summaryMessageId } from "./prune.js";
import type { CompressionBlock, CompressionState, CoreMessage } from "./types.js";

/** #4316 layer 3 / #9120: true when any visible message's ledgerSeq stamp
 * falls inside ANY of the block's exact coverage ranges. Blocks without
 * ranges and unstamped views answer false — the id path decides those. A
 * block whose ranges are all unproven (the -1/-1 "no claim" sentinel of
 * PR #4725 N1 reads as [] through coveredRangesOf) also answers false: it
 * is absence of evidence, not a positional claim (a [0,0] row IS a real
 * claim over seq 0). */
function blockSeqPresent(
  block: CompressionBlock,
  messages: CoreMessage[],
): boolean {
  const ranges = coveredRangesOf(block);
  if (ranges.length === 0) return false;
  for (const message of messages) {
    const seq = message.ledgerSeq;
    if (typeof seq !== "number" || !Number.isInteger(seq)) continue;
    for (const r of ranges) {
      if (seq >= r.start && seq <= r.end) return true;
    }
  }
  return false;
}

/** 2026-12-04: true when a `compress` tool-call is visible in the view — a
 * fold is FRESH (the host/client still holds the exchange). While it rides,
 * the server strips that turn's rendered summary carriers (#1567), so a
 * freshly-folded block's three presence signals below (covered id / carrier /
 * seq interval) are all transiently absent and the block would be deactivated
 * for a turn or more — which breaks decompress on a fold the user can still
 * see (the incident's b2–b6 deactivation). The deactivation check is gated on
 * this. A host TRUNCATION (no compress exchange in the view) still deactivates
 * — truncation-fork.test.ts. */
function hasVisibleCompressCall(messages: CoreMessage[]): boolean {
  for (const message of messages) {
    if (
      message.contentType === "tool-call" &&
      typeof message.toolCallId === "string" &&
      message.toolCallId.length > 0 &&
      message.toolName === "compress"
    ) {
      return true;
    }
  }
  return false;
}

export interface SyncResult {
  state: CompressionState;
  deactivated: string[];
}

/** #10286: options for syncBlocks. */
export interface SyncBlocksOptions {
  /** The set of block ids that existed BEFORE the fold currently being
   *  declared (the compressTurn pipeline snapshots it at start). A block
   *  OUTSIDE this set was created by the compress call whose fold delta this
   *  pass computes — its three presence signals (covered id / rendered
   *  carrier / ledgerSeq stamp) are all structurally absent from the fold
   *  view until THIS pass's prune renders the carrier, so the stillPresent
   *  deactivation below must not touch it. (The #10286 incident: a t2
   *  distillation's new block was deactivated at birth — the D op retired
   *  the old carrier while the new summary never reached the flow table, so
   *  the model never saw it and the context was gone.) undefined = every
   *  block participates in deactivation — the pre-#10286 behaviour; the
   *  processTurn pipeline never creates blocks, so it stays byte-identical. */
  readonly preFoldBlockIds?: ReadonlySet<string>;
}

export function syncBlocks(
  messages: CoreMessage[],
  state: CompressionState,
  opts?: SyncBlocksOptions,
): SyncResult {
  const presentIds = new Set(messages.map((message) => message.id));
  const presentBases = new Set<string>();
  // Subid coverage only applies to messages that actually carry a string id.
  // Id-less host-shaped entries were silently digested by every release
  // before 0.0.90 (presentIds merely held undefined and no has() ever
  // matched); baseIdOf would throw on them and hard-crash processTurn (#421).
  for (const message of messages) {
    if (typeof message.id === "string") presentBases.add(baseIdOf(message.id));
  }
  const deactivated: string[] = [];
  // 2026-12-04: a visible compress exchange ⇒ a fresh fold whose carriers are
  // being stripped this turn ⇒ exempt the presence deactivation below.
  const freshFold = hasVisibleCompressCall(messages);
  // Deep-clone (not just `{...state}`) so the caller's input state is never
  // mutated: processTurn stamps `state.nudge.*` and reassigns `messageRefs`,
  // and block sub-arrays must not alias the input. Previously nudge/stats/
  // messageRefs were shared references → input-state mutation leak.
  const result: CompressionState = {
    blocks: state.blocks.map((block) => ({
      ...block,
      directMessageIds: [...block.directMessageIds],
      effectiveMessageIds: [...block.effectiveMessageIds],
      directBlockIds: [...block.directBlockIds],
    })),
    messageRefs: {
      byRaw: { ...state.messageRefs.byRaw },
      byRef: { ...state.messageRefs.byRef },
    },
    // Snapshot is keyed by ref with primitive values — shallow copy suffices.
    tokenSnapshot: { ...(state.tokenSnapshot ?? {}) },
    nudge: { ...state.nudge, anchors: { ...state.nudge.anchors } },
    stats: { ...state.stats },
    absorbed: (state.absorbed ?? []).map((record) => ({ ...record })),
    rules: (state.rules ?? []).map((rule) => ({ ...rule })),
    nextRuleId: state.nextRuleId,
    terminalStreak: state.terminalStreak,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
    deadRefs: state.deadRefs ? [...state.deadRefs] : undefined,
    // #3769 orphan-cleanup ledgers — same carry set as cloneState: dropping any
    // of these here would wipe them before the hide-compress-calls node reads
    // them (this node runs first), silently disabling both the fold-gated sweep
    // and the legacy hiddenOrphanRefs upgrade-compat clause every turn.
    hiddenOrphanRefs: state.hiddenOrphanRefs ? [...state.hiddenOrphanRefs] : undefined,
    sweptOrphanCallIds: state.sweptOrphanCallIds ? [...state.sweptOrphanCallIds] : undefined,
    pendingOrphanSweepMinRef: state.pendingOrphanSweepMinRef,
    // #3939 ③: the truncation latch must survive the sync node — dropping it
    // here would re-expose clipped bytes mid-history after a sync carried the
    // rest of the state (#3691 oscillation via the sync path).
    emergencyTruncateLatch: state.emergencyTruncateLatch
      ? state.emergencyTruncateLatch.map((e) => ({ ref: e.ref, text: e.text }))
      : undefined,
    // #3939 ②: the render deferral must survive sync — losing it would stamp
    // migration tags mid-history after a sync carried the ref map (#3805).
    renderDeferredRefs: state.renderDeferredRefs
      ? [...state.renderDeferredRefs]
      : undefined,
    // #3939 ⑤: the view latch must survive sync — losing it re-derives
    // transform output mid-history after a sync carried the state (#3805).
    viewLatches: state.viewLatches
      ? Object.fromEntries(
          Object.entries(state.viewLatches).map(([k, v]) => [k, { ...v }]),
        )
      : undefined,
    viewLatchConfigDigest: state.viewLatchConfigDigest,
    // #4797: the one-time ledger-alignment gate MUST survive the sync clone —
    // dropping it re-arms restampRefsToLedger on every turn, re-populating
    // the host's superseded map forever (the "one-time" restamp stops being
    // one-time; reference/ref-keyed-surfaces.md, flag-propagation contract).
    refLedgerAligned: state.refLedgerAligned,
    // #5608-C: the visibility mark must survive the sync clone — dropping it
    // re-arms the "first pass" write and could lower/refresh the mark (attr
    // bytes would flap turn-to-turn = prefix churn). Conditional spread:
    // legacy states carry no key and must stay key-free.
    ...(state.timestampsHighWaterRefSeq !== undefined
        ? { timestampsHighWaterRefSeq: state.timestampsHighWaterRefSeq }
        : {}),
    // #5608-B: the host arm rides the clone too; it self-clears on the first
    // enabled stamp pass, and dropping it early would just re-open the mint.
    ...(state.suppressMintingOnce !== undefined
        ? { suppressMintingOnce: state.suppressMintingOnce }
        : {}),
    // #4313: first-sight time stamps must survive the sync clone — dropping
    // them here would re-mint every stamped message a fresh wall-clock value
    // on the very next turn (timestamp drift = receipt range churn, and the
    // stored-value contract of the tag's time attribute broken).
    tsStamps: state.tsStamps ? { ...state.tsStamps } : undefined,
  };

  // Refs are additive (assignRefs never removes them from messageRefs), so
  // prune the snapshot by currently-present message refs — otherwise it grows
  // unboundedly as messages are compressed/deleted across a long session.
  const liveRefs = new Set(
    messages
      .map((m) => result.messageRefs.byRaw[m.id])
      .filter((r): r is string => typeof r === "string"),
  );
  if (Object.keys(result.tokenSnapshot).length !== liveRefs.size) {
    const pruned: Record<string, number> = {};
    for (const [ref, n] of Object.entries(result.tokenSnapshot)) {
      if (liveRefs.has(ref)) pruned[ref] = n;
    }
    result.tokenSnapshot = pruned;
  }

  const consumedBlockIds = new Set<string>();
  for (const block of result.blocks) {
    for (const consumedId of block.directBlockIds) {
      consumedBlockIds.add(consumedId);
    }
  }

  for (const block of result.blocks) {
    if (consumedBlockIds.has(block.blockId)) {
      block.active = false;
      continue;
    }
    // Host-set `expanded` = the user explicitly decompressed this block, so its
    // deactivated state is intentional. Re-activating it here would re-fold the
    // already-restored messages next turn (double cost + lost originals). Keep
    // it inactive; a fresh compress of the same range creates a NEW block.
    if (block.expanded) {
      block.active = false;
      continue;
    }
    // #5765 retire: the summary is intentionally absent from the view AND the
    // folded messages are pruned — no presence signal survives by design, so
    // the stillPresent check below would deactivate the block every turn once
    // the stale rendered copy leaves the client's history. Deactivation would
    // let orphan GC reap the stored content and break decompress. Keep it
    // active: the retired flag is the only switch, acp_restore clears it.
    if (block.retired) {
      block.active = true;
      continue;
    }
    block.active = true;
    // A block whose raw messages were replaced by its rendered summary
    // (pruned view) is still present — the summary IS the block's visible
    // representation. Without this, hosts passing pruned views would lose
    // block activity every turn.
    // #4316 layer 3: a block with an exact ledger interval is also still
    // present when ANY visible message carries a ledgerSeq stamp inside the
    // interval — the host restored/re-stamped the originals (fresh ids, same
    // positions), and the positional claim survives the id churn that the
    // id-membership check above just missed.
    const stillPresent =
      block.effectiveMessageIds.some((id) => presentBases.has(baseIdOf(id))) ||
      presentIds.has(summaryMessageId(block.blockId)) ||
      blockSeqPresent(block, messages);
    // 2026-12-04: while a compress exchange is visible (freshFold) the server
    // strips that turn's carriers, so a freshly-folded block's presence signals
    // are transiently absent — deactivating it would break decompress on a fold
    // the user can still see. Gate the deactivation on NOT being a fresh fold;
    // host truncation (no visible exchange) still deactivates (truncation-fork).
    // #10286: freshFold keys on the compress exchange being VISIBLE in the
    // view — on the proxy channel the compress exchange is ephemeral by design
    // (settled in-place, never booked into the egress op-log), so the exemption
    // never fired there and a fold's NEW block was deactivated at birth: the
    // D op retired the old carrier while the new summary's carrier was never
    // rendered (collectSummaryAnchors walks ACTIVE blocks only). A block
    // outside preFoldBlockIds was created by the compress call currently
    // folding — exempt it unconditionally: its absence is structural, not
    // evidence the block no longer exists.
    const createdThisFold =
      opts?.preFoldBlockIds !== undefined &&
      !opts.preFoldBlockIds.has(block.blockId);
    if (!stillPresent && !freshFold && !createdThisFold) {
      block.active = false;
      deactivated.push(block.blockId);
    }
  }

  return { state: result, deactivated };
}
