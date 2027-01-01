import type { CompressionState } from "./types.js";

/**
 * #9800 (measure 3): compress tool-call messages are the SUMMARY CARRIER for the
 * block they created. While the call is visible the pruned view does NOT render
 * the block's summary anchor (prune.ts #4311 — the anchor is skipped to avoid
 * duplicating the call), and the plugin channel's anchor is an empty shell
 * (plugin-render.ts), so the summary exists ONLY in the call message. Folding
 * that message deletes it from the egress flow table even though the block ledger
 * (egress_block_state) keeps the summary — the model then loses the summary from
 * context.
 *
 * The recommendation layer must therefore treat these messages as holes (never
 * fold them), exactly like covered messages. This is the recommendation-layer
 * half of the "t1 does not consume t1" ruling; the plan-layer backstop is
 * measure 4 (plan-strategy.ts).
 */
export function collectCompressCarrierCallIds(state: CompressionState): Set<string> {
  const ids = new Set<string>();
  for (const block of state.blocks) {
    if (block.active && block.compressCallId) ids.add(block.compressCallId);
  }
  return ids;
}

/**
 * Message ids whose toolCallId is an active block's compressCallId. The compress
 * tool-call and its tool-result share the toolCallId, so the whole exchange is
 * covered. Empty when there are no active compress carriers (the common case).
 */
export function collectCompressCarrierMessageIds(
  messages: ReadonlyArray<{ id: string; toolCallId?: string }>,
  carrierCallIds: ReadonlySet<string>,
): Set<string> {
  const out = new Set<string>();
  if (carrierCallIds.size === 0) return out;
  for (const m of messages) {
    if (m.toolCallId !== undefined && carrierCallIds.has(m.toolCallId)) out.add(m.id);
  }
  return out;
}
