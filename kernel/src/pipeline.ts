import type { CompressionState, CoreMessage, NudgeDecision } from "./types.js";

export interface PipelineContext {
  readonly config: import("./types.js").Config;
  readonly tokenCount: number;
  /** Where tokenCount came from (see ProcessTurnInput.tokenCountSource):
   *  "usage" = billing-grade sample, "estimate" = local fallback. Drives the
   *  phantom-pressure guard in the nudge node. Optional — omit for legacy.
   */
  readonly tokenCountSource?: "usage" | "estimate";
  readonly countTokens: (text: string) => number;
  /** #9160: the FULL authoritative view (ledger seed + tail) that decision
   *  nodes (recommend) judge foldability on — set by processTurnIncremental
   *  only. undefined = judge on the node's own input (the full pass). */
  readonly ledgerView?: CoreMessage[];
  /** #10286: the set of block ids that existed BEFORE the fold currently
   *  being declared (compressTurn snapshots it at start). Blocks outside this
   *  set were created by the compress call whose fold delta this pipeline
   *  computes — their presence signals are structurally absent until the
   *  pass's own prune renders the carrier, so sync-blocks must not deactivate
   *  them on stillPresent. undefined = every block participates in
   *  deactivation (pre-#10286 behaviour; the processTurn pipeline never
   *  creates blocks). */
  readonly preFoldBlockIds?: ReadonlySet<string>;
}

export interface NodeEffects {
  nudge?: NudgeDecision;
  recommendation?: import("./types.js").Recommendation;
  truncatedCount?: number;
  terminalEscape?: import("./types.js").TerminalEscapeSignal;
  truncationSkipped?: string;
  /** Pipeline-internal (#2663): the pre-prune resent array, stashed by the
   *  prune node so downstream nodes (recommend) can judge foldability on the
   *  same input class the apply side sees. Optional — custom pipelines without
   *  a prune node simply don't set it and recommend falls back to its input. */
  originalMessages?: CoreMessage[];
  /** #3236: the exact array class applyCompression runs on (host-passed, see
   *  ProcessTurnInput.applyView). Ranks above originalMessages for
   *  foldability judgment — on lanes whose processTurn input is itself a
   *  pruned/render view, even the pre-prune input is not the apply class. */
  applyView?: CoreMessage[];
  /** #3939 ⑤: the post-prune, pre-transform resent view, stashed by the
   *  pre-transform-snapshot node so the view-latch node can replay latched
   *  bytes for messages the transform nodes dropped or rewrote. */
  preTransformMessages?: CoreMessage[];
  /** #9176: refs (mNNNNN) of reasoning messages the reasoning-blank node blanked
   *  this turn (processTurn / processTurnIncremental echo these onto the result). */
  reasoningBlankRefs?: string[];
  readonly [key: string]: unknown;
}

export interface NodeIO {
  messages: CoreMessage[];
  state: CompressionState;
  effects: NodeEffects;
}

export interface PipelineNode {
  readonly name: string;
  run(io: NodeIO, ctx: PipelineContext): NodeIO;
  enabled?: (io: NodeIO, ctx: PipelineContext) => boolean;
}

export function makeIO(
  messages: CoreMessage[],
  state: CompressionState,
  effects: NodeEffects = {},
): NodeIO {
  return { messages, state, effects };
}

export function runPipeline(
  nodes: readonly PipelineNode[],
  initial: NodeIO,
  ctx: PipelineContext,
): NodeIO {
  let io = initial;
  for (const node of nodes) {
    if (node.enabled && !node.enabled(io, ctx)) continue;
    io = node.run(io, ctx);
  }
  return io;
}
