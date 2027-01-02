import { assignRefs, BLOCKED_REF, highestUsedIndex, indexToRef, refForRaw, refToIndex } from "./refs.js";
import { remintCoveredLiveIds } from "./instance-reid.js";
import { coveredRangesOf, prune, isSummaryMessageId } from "./prune.js";
import { syncBlocks } from "./sync.js";
import { advanceSurvival, activeBlocks, blockById } from "./state.js";
import { allocateBlockId, allocateRunId, createInitialState } from "./state.js";
import { countMessageTokens, defaultCountTokens, thinkingTokenValue } from "./tokenize.js";
import { validateConfig } from "./config.js";
import {
  BoundaryNotFoundError,
  resolveBoundaries,
  parseBoundary,
} from "./boundaries.js";
import type { ResolvedRange } from "./boundaries.js";
import { truncateLargeToolOutputs } from "./truncate-tools.js";
import { scrubLoneSurrogates } from "./truncate.js";
import { hideConsumedCompressCalls } from "./hide-consumed.js";
import { applyFoldPressureReset } from "./fold-pressure.js";
import { appendAbsorbPrompts, hideAbsorbedMessages } from "./absorb.js";
import { preTransformSnapshotNode, viewLatchNode } from "./view-latch.js";
import type { CoverageRange, EmergencyTruncateLatchEntry, MessageRefMap } from "./types.js";
import { applyMessageFilters, listMessageFilters } from "./filter/index.js";
import { activeBlockSpans } from "./block-map.js";
import { createRenderRefsNode } from "./render-refs.js";
import type { RenderStrategy } from "./render-refs.js";
import { isToolMessage } from "./message-kind.js";
import {
  projectUnit,
  collectCoverage,
  buildProjectionShared,
} from "./unit-projection.js";
import {
  appendMediaRefsSection,
  collectFoldMediaRefs,
} from "./media-refs.js";
import {
  warnScreenDrop,
  createConsoleWarnSink,
  computeProtectedRefs,
  refNumber,
  type WarnSink,
} from "./recommend.js";
import { MessageRangeStrategy } from "./recommend-strategy.js";
import { TurnStrategy } from "./turn-strategy.js";
import { DefaultPlanStrategy } from "./plan-strategy.js";
import {
  runPipeline,
  type PipelineContext,
  type PipelineNode,
  type NodeIO,
  type NodeEffects,
} from "./pipeline.js";
import type {
  ApplyCompressionResult,
  CompressionBlock,
  CompressionCoreView,
  CompressionState,
  CompressionTier,
  Config,
  ContextBreakdown,
  ContextRanges,
  CoreMessage,
  NudgeConfig,
  NudgeDecision,
  NudgeState,
  ProcessTurnResult,
  Recommendation,
  StatusReport,
} from "./types.js";

export interface Ports {
  countTokens?: (text: string) => number;
  /** #7791: durable sink for the kernel's own mid-turn diagnostics (screen
   *  funnel drops, config-validation warnings). The kernel stays I/O-free, so
   *  it used to reach the outside world through `console.warn` — and hosts
   *  that EMBED the kernel inside an interactive agent process (pi/omp/dsh
   *  inline lanes) have that console write land on the host TUI terminal,
   *  appending kernel diagnostics to the input-box line (#2827/#5706/#5940
   *  are the same defect class from other sources). Hosts now inject a sink
   *  and route these lines into their own durable log. Omitted = legacy
   *  `console.warn` (CLI hosts, tests) — byte-identical to pre-#7791 output. */
  warn?: (message: string) => void;
  /** #4313 (toggle, PR #5236): enable immutable message timestamps — first-
   *  sight stamp minting into state.tsStamps and the <acp> tag's time
   *  attribute on the render node. Default false: neither runs, so a
   *  flag-off core renders byte-identically to pre-#4313 masters (hydrated
   *  ts values are carried but never displayed). Set true by hosts whose
   *  session opted in via compress.messageTimestamps / BILI_MESSAGE_TIMESTAMPS.
   *  Resolved ONCE per core (instance scope) — storage-layer stamping stays
   *  unconditional either way, so enabling later renders full history times. */
  timestamps?: boolean;
}

export interface CompressionCore {
  processTurn(input: ProcessTurnInput): ProcessTurnResult;
  /** #9160: incremental entry — see ProcessTurnIncrementalInput. */
  processTurnIncremental(input: ProcessTurnIncrementalInput): ProcessTurnResult;
  applyCompression(input: ApplyCompressionInput): ApplyCompressionResult;
  /** #9689 Phase 4: the compress ACTION as a node pipeline (compress -> cleanup -> foldDelta). applyCompression delegates here. */
  compressTurn(input: ApplyCompressionInput): ApplyCompressionResult;
  /** #9232: the fold booking's product — delta declarations, not a view. */
  computeFoldDelta(input: FoldDeltaInput): FoldDeltaResult;
  defaultNodes(): PipelineNode[];
  decompress(
    blockId: string,
    state: CompressionState,
  ): CompressionBlock | undefined;
  search(query: string, state: CompressionState): CompressionBlock[];
  status(
    state: CompressionState,
    tokenCount: number,
    config: Config,
  ): StatusReport;
}

export interface ProcessTurnInput {
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  tokenCount: number;
  /** Where tokenCount came from:
   *   - "usage": a billing-grade reading (a fresh upstream input_tokens
   *     sample or a provenance-stable anchor derived from one).
   *   - "estimate": a local fallback (char-bound estimate — e.g. right
   *     after an aborted turn or a cache-TTL expiry that left no usage
   *     report). Such readings structurally run high relative to what will
   *     actually be billed.
   * Feeds the phantom-pressure guard: with nudge.requireUsageSampleForPressure
   * (default on) an ESTIMATE reading never arms the pressure band outright —
   * the injection is deferred one round until a usage-grade reading lands,
   * which costs nothing in practice (the next request carries the report).
   * The #5865 backstop bounds that deferral to nudge.maxEstimateHoldRounds
   * (default 2) consecutive estimate rounds so a backend that NEVER reports
   * usage cannot starve its pressure nudges forever. Omit for legacy behavior
   * (guard off). Non-pressure tiers are unaffected.
   */
  tokenCountSource?: "usage" | "estimate";
  /**
   * Which messages get an <acp> ref tag injected into their text
   * (the render-refs pipeline node). Refs are ALWAYS assigned regardless
   * (assign-refs node runs unconditionally).
   *   - "all" (default): tag every mapped message — in-process hosts
   *     like pai-acp want tags for the LLM to reference compress ranges.
   *   - "text-only": tag only user/assistant text; leave tool-call args
   *     and tool-result content pristine — legacy proxy default where
   *     structured content must not be polluted.
   *   - "text-plus-tool-result": tag user/assistant text AND tool-result
   *     content (current proxy default); tool-call args stay pristine.
   *   - "none": leave all text untouched — hosts that read the ref map
   *     directly from result.state.messageRefs.
   */
  renderTags?: RenderStrategy;
  /** #3236: the EXACT message array class applyCompression will run on for
   * this lane. Hosts whose render view (`messages`) differs from the fold
   * view (pruned separators, host-side compaction tails) pass the unpruned
   * log here so recommendation screening and unit projection judge ranges on
   * the same class execute will — advertised and applied can't diverge.
   * Omit when `messages` already IS that class. */
  applyView?: CoreMessage[];
}

/** #9232: the fold-booking product. computeFoldDelta runs the SAME
 *  pipeline the old fold re-render ran, then diffs its output against its
 *  input in ID space. The product is the DELTA — the view itself never
 *  crosses this boundary (owner ruling 2026-12-24: 从根源断绝全量产出).
 *  The host maps the declarations onto ledger ops (D-runs / I / U) and
 *  lands them through the gated append chain; the armed full-duplicate
 *  assertion keeps guarding every VIEW-producing path. */
export interface FoldDeltaInsertion {
  /** id of the output message immediately BEFORE this insertion in the
   *  output view; `null` = first output row. The host resolves it to the
   *  anchor rid (a survivor's ledger rid, an earlier insertion's fresh
   *  rid, or the system row's sentinel 0). */
  afterId: string | null;
  message: CoreMessage;
}
export interface FoldDeltaInput {
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  tokenCount: number;
  /** Render strategy for the internal pass; defaults to "none" — the fold
   *  booking never re-renders acp tags (tags are ingress stamps). #9621:
   *  the fold delta never renders regardless; kept for input-shape
   *  compatibility and ignored. */
  renderTags?: RenderStrategy;
}
export interface FoldDeltaResult {
  /** Post-fold state — the same mutation surface the old re-render
   *  committed (viewLatches, lastPassIds, survival advance, ...). #9621:
   *  the advisory nudge stamps are NOT recomputed by the fold (the nudge
   *  scan is skipped); they ride through from the input state and the next
   *  real turn recomputes them. */
  state: CompressionState;
  /** Input ids that disappeared from the output view (folded, hidden or
   *  retired), in input order. */
  deletedIds: string[];
  /** New output rows (summary carriers, absorb prompts), in output order. */
  inserted: FoldDeltaInsertion[];
  reasoningBlankRefs?: string[];
}

/** #9160: the incremental pass input. `messages` is the FRESH TAIL only —
 *  the ledger seed is the ledger's business; this pass must not reprocess
 *  it (the #9136 seed-echo family). The two extra fields restore what the
 *  seed would have provided to a full pass. */
/**
 * #9160: the incremental entry. EGRESS-PLANE ONLY — the tail boundary
 * (`ledgerView` = ledger seed + tail) is a ledger construct; an off-plane
 * caller has no ledger to seed from and must use `processTurn`. The host gate
 * (prepare-openai) only takes this path on an armed+swapped egress turn.
 */
export type ProcessTurnIncrementalInput = ProcessTurnInput & {
  /** The FULL authoritative view (ledger seed + tail) that the decision
   *  nodes (recommend) judge foldability on. Required — without it a
   *  tail-only pass advertises nothing (the tail alone is never
   *  foldable) and the nudge's recommendation is empty forever. */
  ledgerView: CoreMessage[];
};

export interface ApplyCompressionInput {
  ranges: {
    startRef: string;
    endRef: string;
    summary: string;
    topic?: string;
    compressCallId?: string;
    summaryMaxChars?: number;
  }[];
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  protectedMessageIds?: Set<string>;
  /** #9635: fold-declaration driver. When set, applyCompression computes the
   *  fold delta (deletedIds/inserted/reasoningBlankRefs) over `view`
   *  with `config` and exposes it on the result's `fold` field — the host's
   *  fold booking consumes the declaration instead of re-running the fold
   *  pipeline itself. `view` MUST be the ledger view the booking books against
   *  (the egress fold source), so every declared id resolves to a ledger row.
   *  Block creation is unaffected — it always runs over `messages`.
   *
   *  `finalize` (optional) is a host callback run on the built state right
   *  BEFORE the declaration is computed. Host-side post-apply mutations that the
   *  booking must NOT revert (e.g. the #2748 image-note footer, the #2627
   *  turn-sep coverage scrub) belong here: the booking commits the declaration's
   *  state snapshot, so anything applied only after applyCompression returns
   *  would be silently overwritten by a pre-mutation snapshot. */
  fold?: { view: CoreMessage[]; config: Config; finalize?: (state: CompressionState) => void };
  /** #10215 problem 3: HARD overflow (usage >= 100% of the window) at the time
   *  the model issued this compress call. When true the minCompressRange SIZE
   *  gate is bypassed so an orphaned sub-threshold fragment (a refused range
   *  isolated by surrounding folds) folds instead of being rejected forever.
   *  The host sets it from the nudge the model is acting on
   *  (lastNudge.contextUsage >= 1.0) — the SAME signal the recommend side used
   *  to offer the fragment, so offer and fold agree (no advertise/reject loop).
   *  Only the size arm is relaxed; unknown/dead-ref and integrity gates are
   *  untouched. Absent/false = the #847 size gate is byte-identical. */
  hardOverflow?: boolean;
}

/**
 * Per-range classification from a single resolveBoundaries pass. "ok" ranges
 * go on to applySingleRange (which re-resolves internally for tool-pair
 * adjustment); "consumed" means the refs existed but their messages were
 * hidden by an existing block; "unknown" means a ref never existed in this
 * session; "invalid" means a ref failed to parse (e.g. "foo").
 */
type RangeResolution =
  | { status: "ok"; resolved: ResolvedRange }
  | { status: "consumed"; error: BoundaryNotFoundError }
  | { status: "unknown"; error: BoundaryNotFoundError }
  | { status: "invalid"; error: Error };

/** #3939 ③: bound on persisted emergency-truncate latch entries. Each entry
 *  carries a clipped text (≤ keepPrefix+marker+keepSuffix ≈ 4KiB); a fold
 *  clears the latch, so normal sessions hold a handful at most. Oldest drop. */
const MAX_TRUNCATE_LATCH = 64;

// #9689 Phase 3: STALL_HARVEST_RATIO (the #5698 harvest-stall threshold) moved
// to ./fold-pressure.js — its only consumer — and is re-exported here so the
// existing import (tests/issue5698-t1-harvest-stall.test.ts pulls it from
// ../src/compress.js) keeps resolving.
export { STALL_HARVEST_RATIO } from "./fold-pressure.js";

function rangeError(
  spec: { startRef: string; endRef: string },
  message: string,
): string {
  return `range ${spec.startRef}..${spec.endRef}: ${message}`;
}

function numericBlockId(id: string): number {
  const parsed = /^b(\d+)$/.exec(id);
  return parsed ? Number(parsed[1]) : 0;
}

function refGateDiagnostics(
  state: CompressionState,
  requestedRanges: number,
  unknownCount: number,
): string {
  const highest = highestUsedIndex(state.messageRefs);
  const highestRef = highest > 0 ? indexToRef(highest) : "none";
  // #3302: the bare "highest ref" read as "valid numbers live below here" and
  // sent models probing downward/upward one number at a time (each probe a
  // full round). State the sparse-space fact instead.
  return `[diagnostics: session highest allocated ref=${highestRef} (the ref space is sparse — numbers at or below it are NOT necessarily allocated, so probing numbers will not find a valid one; use only refs acp_status lists), unknown ranges in request=${unknownCount}/${requestedRanges}, session history=${state.stats.compressionCount} compression(s), ${state.blocks.length} block(s)]`;
}

function danglingMessageRefs(
  state: CompressionState,
  messages: CoreMessage[],
  spec: { startRef: string; endRef: string },
): string[] {
  const visible = new Set(messages.map((m) => m.id));
  const dangling: string[] = [];
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed || parsed.kind !== "message") continue;
    const rawId =
      state.messageRefs.byRef[parsed.raw] ??
      state.messageRefs.byRef[indexToRef(parsed.numericId)];
    if (!rawId) {
      // #3302: a host-pruned byRef entry leaves no rawId to inspect, but a
      // dead-ref tombstone proves the number WAS allocated here and its
      // message was later pruned — the same "no longer backs any message"
      // fact, so it counts as dangling (DEAD) instead of vanishing.
      const padded = indexToRef(parsed.numericId);
      if (state.deadRefs?.includes(parsed.raw) || state.deadRefs?.includes(padded)) {
        dangling.push(padded);
      }
      continue;
    }
    if (visible.has(rawId)) continue;
    const covered = state.blocks.some(
      (block) => block.active && block.effectiveMessageIds.includes(rawId),
    );
    if (!covered) dangling.push(parsed.raw);
  }
  return dangling;
}

// Active block(s) whose coverage includes any boundary ref of the spec.
// Unlike danglingMessageRefs (which only tests message refs), block-ref
// boundaries are expanded through their effectiveMessageIds so a stale bN
// ref resolves to the higher-tier block that now owns its content.
function coveringBlockIds(
  state: CompressionState,
  spec: { startRef: string; endRef: string },
): string[] {
  const found = new Set<string>();
  for (const ref of [spec.startRef, spec.endRef]) {
    const parsed = parseBoundary(ref);
    if (!parsed) continue;
    let rawIds: string[] = [];
    if (parsed.kind === "message") {
      const rawId =
        state.messageRefs.byRef[parsed.raw] ??
        state.messageRefs.byRef[indexToRef(parsed.numericId)];
      if (rawId) rawIds = [rawId];
    } else {
      rawIds =
        blockById(state, `b${parsed.numericId}`)?.effectiveMessageIds ?? [];
    }
    if (rawIds.length === 0) continue;
    for (const candidate of activeBlocks(state)) {
      if (rawIds.some((id) => candidate.effectiveMessageIds.includes(id))) {
        found.add(candidate.blockId);
      }
    }
  }
  return [...found].sort((x, y) => numericBlockId(x) - numericBlockId(y));
}

// Block-ID-boundary advice is only actionable when tier distillation is ready;
// emitting it otherwise sends the model to retry bN..bM ranges that cannot
// fire yet (the misleading hint behind ranxianglei/billion-context-pi#470).
// Exported so the uncompressed status view (report.ts) can advertise the
// byte-identical tier-distillation action the nudge and the compress
// failure receipts use — one wording, every surface.
export function tierActionHint(config: Config, state: CompressionState): string {
  if (!config.tiers.enabled) return "";
  // #5765: retired blocks are excluded from distillation targets — a hint
  // spanning one would point the model at a range apply refuses (#5765 guard
  // below), and folding them would pull their material back into the view.
  const live = activeBlocks(state).filter((b) => !b.retired);
  const t2 = live.filter((b) => b.tier === 2);
  if (t2.length >= config.tiers.tier3Trigger) {
    return ` Tier condensation is actionable now: compress({ content: "${t2[0]!.blockId}–${t2[t2.length - 1]!.blockId} optional topic\\nsummary markdown..." }) merges those tier-2 blocks into one tier-3 block.`;
  }
  const t1 = live.filter((b) => b.tier === 1);
  if (t1.length >= config.tiers.tier2Trigger) {
    return ` Tier distillation is actionable now: compress({ content: "${t1[0]!.blockId}–${t1[t1.length - 1]!.blockId} optional topic\\nsummary markdown..." }) merges those tier-1 blocks into one tier-2 block.`;
  }
  return "";
}


// ============================================================================
// #9689 Phase 1 — applyCompression decomposed into named stages. The
// orchestrator (applyCompression) coordinates these stages and owns the
// control flow (early returns, atomic-batch rollback). Each stage is a
// faithful extraction of the corresponding inline block: zero behavior change,
// but each is independently readable/testable, and Phase 2's stateless
// compression entry reuses them with explicit inputs.
// ============================================================================

/** One requested compress range (startRef/endRef/summary/topic/...). */
type RangeSpec = ApplyCompressionInput["ranges"][number];

/** parseRanges stage 1/4 — classify every requested range ONCE with a single
 *  resolveBoundaries pass. "ok" ranges proceed to buildBlocks; "consumed"
 *  means the refs existed but their messages are hidden under an existing
 *  block; "unknown" means a ref never existed in this session; "invalid" means
 *  a ref failed to parse. The classification feeds overlap skipSpecs, the
 *  minCompressRange gate, and the per-range loop — previously
 *  each re-resolved and silently swallowed failures, so consumed/unknown
 *  ranges produced misleading "too small" errors. */
function classifyRanges(
  ranges: RangeSpec[],
  messages: CoreMessage[],
  state: CompressionState,
): {
  classifications: Map<RangeSpec, RangeResolution>;
  classificationErrors: string[];
  consumedRanges: RangeSpec[];
} {
  const classifications = new Map<RangeSpec, RangeResolution>();
  const classificationErrors: string[] = [];
  const consumedRanges: RangeSpec[] = [];
  for (const spec of ranges) {
    try {
      const resolved = resolveBoundaries({
        startRef: spec.startRef,
        endRef: spec.endRef,
        messages,
        state,
      });
      classifications.set(spec, { status: "ok", resolved });
    } catch (error) {
      if (error instanceof BoundaryNotFoundError) {
        classifications.set(
          spec,
          error.kind === "unknown"
            ? { status: "unknown", error }
            : { status: "consumed", error },
        );
        if (error.kind === "consumed") {
          consumedRanges.push(spec);
        } else {
          classificationErrors.push(rangeError(spec, error.message));
        }
      } else {
        classifications.set(spec, {
          status: "invalid",
          error: error instanceof Error ? error : new Error(String(error)),
        });
        classificationErrors.push(
          rangeError(
            spec,
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    }
  }
  return { classifications, classificationErrors, consumedRanges };
}

/** parseRanges stage 2/4 — #2362 dead-ref tombstones. A requested endpoint
 *  whose ref is known to this session but backs no visible or folded message
 *  is unreachable — the client rewrote or dropped that message. Record it so
 *  every later receipt and acp_status says DEAD instead of inviting another
 *  doomed retry (the self-amplifying failure loop). Tombstone-with-clear: refs
 *  are never removed from byRef (Kernel Contract), and a tombstone lifts once
 *  its message reappears in the view. Mutates state.deadRefs in place (the
 *  orchestrator passes a fresh clone). */
function computeDeadRefTombstones(
  state: CompressionState,
  messages: CoreMessage[],
  classifications: Map<RangeSpec, RangeResolution>,
  ranges: RangeSpec[],
): Map<RangeSpec, string[]> {
  const visibleIdsForDead = new Set(messages.map((m) => m.id));
  let deadRefs: string[] = (state.deadRefs ?? []).filter((ref) => {
    const rawId = state.messageRefs.byRef[ref];
    return !(rawId !== undefined && visibleIdsForDead.has(rawId));
  });
  const danglingBySpec = new Map<RangeSpec, string[]>();
  for (const spec of ranges) {
    const resolution = classifications.get(spec);
    if (resolution === undefined || resolution.status !== "consumed") continue;
    const dangling = danglingMessageRefs(state, messages, spec);
    if (dangling.length === 0) continue;
    danglingBySpec.set(spec, dangling);
    for (const ref of dangling) {
      if (!deadRefs.includes(ref)) deadRefs.push(ref);
    }
  }
  if (deadRefs.length > 0) {
    state.deadRefs = [...new Set(deadRefs)].sort(
      (a, b) => Number(a.replace(/^m/, "")) - Number(b.replace(/^m/, "")),
    );
  } else {
    state.deadRefs = undefined;
  }
  return danglingBySpec;
}

/** parseRanges stage 3/4 — the ok/unknown classification counts the gate
 *  needs (#9689 Phase 1 extraction; the refold-in-place decisions that
 *  shared this stage, #398/#400, were removed with the mechanism — #9726). */
function computeRangeCounts(
  classifications: Map<RangeSpec, RangeResolution>,
): { resolvableCount: number; unknownCount: number } {
  let resolvableCount = 0;
  let unknownCount = 0;
  for (const resolution of classifications.values()) {
    if (resolution.status === "ok") resolvableCount++;
    else if (resolution.status === "unknown") unknownCount++;
  }
  return { resolvableCount, unknownCount };
}

/** parseRanges stage 4/4 — overlap detection uses resolved boundary indices,
 *  not messageIds: a summary-only range (block refs over a pruned view) has
 *  empty messageIds after synthetic-id filtering but still occupies its
 *  [startIndex, endIndex] span. Overlapping ranges warn+skip (earliest wins)
 *  rather than aborting the whole batch — see ISSUE-42 / dog/billion-context-pi#21. */
function computeOverlapSkips(
  classifications: Map<RangeSpec, RangeResolution>,
): { skipSpecs: Set<RangeSpec>; warnings: string[] } {
  const rangeSpans: { spec: RangeSpec; start: number; end: number }[] = [];
  for (const [spec, resolution] of classifications) {
    if (resolution.status !== "ok") continue;
    rangeSpans.push({
      spec,
      start: resolution.resolved.startIndex,
      end: resolution.resolved.endIndex,
    });
  }
  const sortedRanges = [...rangeSpans].sort((a, b) => a.start - b.start);
  const skipSpecs = new Set<RangeSpec>();
  const warnings: string[] = [];
  let acceptedMaxIndex = -1;
  for (const entry of sortedRanges) {
    if (entry.start <= acceptedMaxIndex) {
      skipSpecs.add(entry.spec);
      warnings.push(
        `Skipped range (${entry.spec.startRef}..${entry.spec.endRef}) — overlaps an earlier range in the batch; the earlier range takes precedence. Keep ranges disjoint.`,
      );
      continue;
    }
    if (entry.end > acceptedMaxIndex) acceptedMaxIndex = entry.end;
  }
  return { skipSpecs, warnings };
}

/** gate — #9689 Phase 1 extraction of the minCompressRange pre-check. Returns
 *  null when the gate does not fire (minCompressRange<=0, empty ranges,
 *  a block-boundary range, or enough content) and the orchestrator
 *  proceeds to the summary-length pre-check. Otherwise returns the ready
 *  rejection/no-op result. Three return shapes, matching the original exactly:
 *  gateMessage===null returns the UNTOUCHED inputState (no range was counted,
 *  e.g. unparseable refs); pure-resubmit and normal-reject return the cloned
 *  state (which carries only the #2362 dead-ref tombstones as a side effect). */
function evaluateCompressRangeGate(ctx: {
  ranges: RangeSpec[];
  messages: CoreMessage[];
  classifications: Map<RangeSpec, RangeResolution>;
  skipSpecs: Set<RangeSpec>;
  consumedRanges: RangeSpec[];
  danglingBySpec: Map<RangeSpec, string[]>;
  state: CompressionState;
  inputState: CompressionState;
  config: Config;
  resolvableCount: number;
  unknownCount: number;
  classificationErrors: string[];
  /** #10215 problem 3: hard-overflow size-gate bypass (see ApplyCompressionInput). */
  hardOverflow?: boolean;
}): ApplyCompressionResult | null {
  const {
    ranges,
    messages,
    classifications,
    skipSpecs,
    consumedRanges,
    danglingBySpec,
    state,
    inputState,
    config,
    resolvableCount,
    unknownCount,
    classificationErrors,
    hardOverflow,
  } = ctx;
  if (!(config.compress.minCompressRange > 0 && ranges.length > 0)) {
    return null;
  }
  let totalRangeChars = 0;
  let hasBlockBoundaryRange = false;
  let countedRanges = 0;
  let firstCountedSpec: RangeSpec | undefined;
  // #9726: on full-log hosts a covered span RESOLVES "ok" (nothing is hidden
  // from the view), so a pure covered resubmit never lands in consumedRanges
  // and used to fall through to the size arm — "combine more" advice naming
  // no cover. When EVERY counted range is fully covered by active blocks it is
  // the same idempotent retry as a consumed pure-resubmit: name the covering
  // block(s) and return the same no-op receipt instead.
  const coveredIds = collectCoverage(state);
  let allCountedCovered = true;
  for (const [spec, resolution] of classifications) {
    if (resolution.status !== "ok" || skipSpecs.has(spec)) continue;
    if (resolution.resolved.boundaryKind === "block") {
      hasBlockBoundaryRange = true;
      continue;
    }
    countedRanges++;
    firstCountedSpec ??= spec;
    for (const id of resolution.resolved.messageIds) {
      const msg = messages.find((m) => m.id === id);
      // #10284: reclaimable mass = visible chars + reasoning sidecar
      // (thinkingTokens*4). A reasoning-heavy message has a large reasoning
      // payload but little visible text; the size floor must not reject it on
      // visible chars alone. Additive keeps pure visible text on real chars
      // (#57/#70 CJK unchanged); same caliber as pendingByTier /
      // mergeRangesToThreshold (recommend == apply, #847 invariant preserved).
      totalRangeChars += msg
        ? (msg.text?.length ?? 0) + thinkingTokenValue(msg.thinkingTokens) * 4
        : 0;
      if (!coveredIds.has(id)) allCountedCovered = false;
    }
  }
  if (
    hasBlockBoundaryRange ||
    // #10215 problem 3: at hard overflow the size gate is bypassed so an
    // orphaned sub-threshold fragment folds (the recommend side offered it on
    // the same signal). Only the SIZE arm relaxes — the unknown/dead-ref and
    // covered-resubmit diagnostics below still classify genuinely dead ranges.
    hardOverflow === true ||
    totalRangeChars >= config.compress.minCompressRange
  ) {
    return null;
  }
  const diagnostics = refGateDiagnostics(state, ranges.length, unknownCount);
  const firstConsumed = consumedRanges[0];
  const anchorSpec =
    firstConsumed ?? (allCountedCovered ? firstCountedSpec : undefined);
  const covering = anchorSpec ? coveringBlockIds(state, anchorSpec) : [];
  const coverDetail =
    covering.length > 0
      ? `its content is already summarized in active block(s) ${covering.join(", ")}${covering.length === 1 ? ` — use search_context or decompress ${covering[0]} if you need details from it` : ""}`
      : `its refs no longer point to directly compressible content (stale block ref(s) distilled or consumed by higher-tier blocks)`;
  const danglingRefs = consumedRanges.flatMap(
    (spec) => danglingBySpec.get(spec) ?? [],
  );
  // #3302: name the failing endpoints — "unknown ranges in request=1/1" said
  // nothing about WHICH side failed, so the model kept re-probing the same
  // doomed endId against fresh startIds.
  const unknownEndpoints = new Set<string>();
  for (const [spec, resolution] of classifications) {
    if (resolution.status !== "unknown") continue;
    const endpoint = resolution.error.endpoint;
    unknownEndpoints.add(
      `${endpoint}Id=${endpoint === "start" ? spec.startRef : spec.endRef}`,
    );
  }
  let gateMessage =
    resolvableCount === 0 &&
    consumedRanges.length === 0 &&
    unknownCount > 0
      ? `None of the ${ranges.length} requested range(s) resolved — every ref is unknown to this session${unknownEndpoints.size > 0 ? `, failing endpoints: ${[...unknownEndpoints].join(", ")}` : ""}. Refs are per-session snapshots, assigned once when a message is first rendered; no compress reassigns them. An unknown ref is usually a stale artifact from an earlier generation (switching model or upstream mid-conversation starts a fresh session whose refs restart at m00001, and a native-compaction rebase resets them the same way) or a typo — but a number at or below the highest allocated ref may also simply be an unallocated gap: the ref space is sparse. ${diagnostics} Do not probe for valid numbers. Run acp_status, then call the compress tool again using only the refs it reports.`
      : consumedRanges.length > 0
        ? danglingRefs.length > 0
          ? `Requested range(s) cannot be anchored (e.g. ${firstConsumed!.startRef}..${firstConsumed!.endRef}): refs ${danglingRefs.join(", ")} are known to this session but no longer back any visible or folded message — the client rewrote or dropped those messages (an edit reissues a new ref; host-native compaction or a bulk history rewrite drops them outright), and no active block covers them. These refs are now recorded as DEAD: no range that includes them can compress now or later, whatever the neighbors. Do not retry this range in any form — run acp_status and target only the live refs it reports. ${diagnostics}`
          : `Requested range(s) already compressed (e.g. ${firstConsumed!.startRef}..${firstConsumed!.endRef}) — ${coverDetail}. Nothing new to compress in that window. ${diagnostics} Continue the task, or run acp_status and target one of the CURRENT compressible ranges it reports.${tierActionHint(config, state)}`
        : countedRanges > 0
          ? allCountedCovered && firstCountedSpec
            ? `Requested range(s) already compressed (e.g. ${firstCountedSpec.startRef}..${firstCountedSpec.endRef}) — ${coverDetail}. Nothing new to compress in that window. ${diagnostics} Continue the task, or run acp_status and target one of the CURRENT compressible ranges it reports.${tierActionHint(config, state)}`
            : `Total compressible content too small (${totalRangeChars} chars across ${countedRanges} range(s), min ${config.compress.minCompressRange}). Combine more messages into your range(s) to meet the threshold.`
          : null;
  if (gateMessage === null) {
    // No range was counted (every spec failed classification, e.g.
    // unparseable refs). The per-range errors name the real cause; a
    // "too small" verdict here would mislead the model into combining
    // more messages instead of fixing its refs (#310).
    return {
      state: inputState,
      result: {
        blocksCreated: 0,
        tokensCompressed: 0,
        errors: [...classificationErrors],
        warnings: [],
      },
    };
  }
  const reversalNotes: string[] = [];
  for (const [spec, resolution] of classifications) {
    if (resolution.status === "ok" && !skipSpecs.has(spec)) {
      const note = resolution.resolved.reversedNote;
      if (note) reversalNotes.push(note);
    }
  }
  if (reversalNotes.length > 0) {
    gateMessage += ` ${reversalNotes.join(" ")}`;
  }
  // #4521: a PURE resubmit (every requested range already consumed, no
  // dangling/dead refs, nothing countable left) is the idempotent retry of an
  // already-folded bill of work — historically refused with "Requested range(s)
  // already compressed", which read as a failure and dragged another retry.
  // Return it as the no-op success class instead: same informative text, zero
  // errors, host renders a "[Compression no-op:" receipt that folds away
  // (#4289 class). Mixed batches (some consumed + some live-but-too-small)
  // keep the refusal — there is real work left to re-plan. #9726: the
  // full-log-host twin counts as pure too — every counted range fully covered
  // by active blocks (nothing hidden, so nothing classifies as consumed).
  const pureResubmit =
    danglingRefs.length === 0 &&
    unknownCount === 0 &&
    ((countedRanges === 0 && consumedRanges.length > 0) ||
      (allCountedCovered && consumedRanges.length === 0));
  if (pureResubmit) {
    return {
      state,
      result: {
        blocksCreated: 0,
        tokensCompressed: 0,
        errors: [],
        warnings: [
          `${gateMessage} Nothing failed and nothing needed redoing — do not resend these ranges.`,
        ],
        noop: true,
      },
    };
  }
  // Rejected batches still carry their side effect: the dead-ref tombstones
  // marked above (#2362). The clone differs from inputState ONLY in that field
  // before the gate, so returning it is safe.
  return {
    state,
    result: {
      blocksCreated: 0,
      tokensCompressed: 0,
      errors: [gateMessage, ...classificationErrors],
      warnings: [],
    },
  };
}

/** validateSummaries — #3003/#5894 all-or-nothing summary-LENGTH pre-check.
 *  Length-class failures are a pure function of (spec.summary,
 *  spec.summaryMaxChars, cfg) — no state, no cross-range coverage — so they
 *  can be screened BEFORE any block commits. Screening turns the common PARTIAL
 *  outcome (one oversized summary rejects while sibling ranges land and open a
 *  seam) into a clean 0-commit reject. #5894: the FLOOR judges the BATCH, not
 *  each paragraph — a multi-candidate batch passes when its COMBINED summaries
 *  reach minSummaryLength. EMPTY and MAX stay per-range in both shapes. Returns
 *  the batch floor flag (for buildBlocks) plus the failure details; the
 *  orchestrator builds the rejection result. */
function validateSummaries(
  ranges: RangeSpec[],
  classifications: Map<RangeSpec, RangeResolution>,
  skipSpecs: Set<RangeSpec>,
  compressConfig: Config["compress"],
): {
  batchFloorByTotal: boolean;
  lengthFailures: string[];
  failureKinds: Set<SummaryLengthKind>;
} {
  const foldCandidates: RangeSpec[] = [];
  for (const spec of ranges) {
    if (skipSpecs.has(spec)) continue;
    const resolution = classifications.get(spec);
    if (resolution === undefined) continue;
    if (resolution.status !== "ok") continue;
    foldCandidates.push(spec);
  }
  const lengthFailures: string[] = [];
  // #6730: track the DIRECTION of each length failure so the remediation text
  // points the same way the validation failed (grow for too-short/empty,
  // shrink for too-long) instead of one generic "shorten to fit its cap".
  const failureKinds = new Set<SummaryLengthKind>();
  const minLen = compressConfig.minSummaryLength;
  if (foldCandidates.length === 1) {
    const solo = foldCandidates[0]!;
    try {
      validateSummaryLength(solo, compressConfig);
    } catch (error) {
      if (isSummaryLengthError(error)) failureKinds.add(error.kind);
      lengthFailures.push(
        rangeError(
          solo,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  } else {
    for (const spec of foldCandidates) {
      try {
        validateSummaryLength(spec, compressConfig, { skipMin: true });
      } catch (error) {
        if (isSummaryLengthError(error)) failureKinds.add(error.kind);
        lengthFailures.push(
          rangeError(
            spec,
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    }
    if (minLen > 0 && foldCandidates.length > 1) {
      const total = foldCandidates.reduce(
        (sum, spec) => sum + (spec.summary?.trim() ?? "").length,
        0,
      );
      if (total < minLen) {
        failureKinds.add("tooShort");
        lengthFailures.push(
          `Batch summary too short (${total} chars across ${foldCandidates.length} ranges, min ${minLen}). The combined summaries must capture the compressed content's key information.`,
        );
      }
    }
  }
  const batchFloorByTotal = foldCandidates.length > 1;
  return { batchFloorByTotal, lengthFailures, failureKinds };
}

/** buildBlocks — the per-range apply loop. Applies every range to ONE shared
 *  state in order (first-come-first-served on shared seams), refreshing the
 *  coverage snapshot each iteration so later siblings judge "already covered"
 *  against earlier siblings that landed in the SAME batch. Any throw is
 *  collected into applyErrors; the orchestrator rolls the WHOLE batch back
 *  (atomic-batch semantics, #3003 double-seam prevention). Returns the
 *  accumulators; mutates state (block creation). `runIdOf` is the
 *  orchestrator's lazy run-id allocator (#2370 — never advance nextRunId on a
 *  no-op failure); `countTokens` the core's token counter. */
function buildBlocks(ctx: {
  ranges: RangeSpec[];
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  classifications: Map<RangeSpec, RangeResolution>;
  skipSpecs: Set<RangeSpec>;
  danglingBySpec: Map<RangeSpec, string[]>;
  protectedMessageIds: Set<string>;
  batchFloorByTotal: boolean;
  countTokens: (text: string) => number;
  runIdOf: () => string;
  now: number;
}): {
  blocksCreated: number;
  tokensCompressed: number;
  errors: string[];
  warnings: string[];
  notes: string[];
  applyErrors: string[];
} {
  const {
    ranges,
    messages,
    state,
    config,
    classifications,
    skipSpecs,
    danglingBySpec,
    protectedMessageIds,
    batchFloorByTotal,
    countTokens,
    runIdOf,
    now,
  } = ctx;
  let blocksCreated = 0;
  let tokensCompressed = 0;
  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const applyErrors: string[] = [];
  let preExistingCoverage = collectCoverage(state);
  for (const spec of ranges) {
    // The batch applies every range to ONE shared state in order, so each
    // projection must judge "already covered" against the siblings that landed
    // EARLIER in this same batch, not only the pre-batch snapshot: without the
    // refresh, two adjacent ranges whose spans share the seam tool pair both
    // claimed it. First-come-first-served: the earlier range keeps the seam;
    // the later one shrinks to its own new messages or becomes the #4521
    // idempotent no-op. Cheap: active blocks × their id sets.
    preExistingCoverage = collectCoverage(state);
    if (skipSpecs.has(spec)) continue;
    const resolution = classifications.get(spec);
    if (resolution === undefined) continue;
    if (resolution.status === "consumed") {
      const dangling = danglingBySpec.get(spec);
      warnings.push(
        dangling && dangling.length > 0
          ? `Skipped range (${spec.startRef}..${spec.endRef}) — its refs ${dangling.join(", ")} are DEAD (the client rewrote or dropped those messages); this range can never compress, do not retry it.`
          : `Skipped range (${spec.startRef}..${spec.endRef}) — already compressed (messages consumed by existing block(s)); nothing to compress.`,
      );
      continue;
    }
    if (resolution.status === "unknown" || resolution.status === "invalid") {
      errors.push(rangeError(spec, resolution.error.message));
      continue;
    }
    warnings.push(...resolution.resolved.snappedBoundaries);
    const note = resolution.resolved.reversedNote;
    if (note) notes.push(note);
    // A clamped endpoint landed on a real message but the REQUESTED ref was
    // never allocated in this session — it will be minted for an unrelated
    // later message, so persisting it as the block's recorded span aliases
    // that future message. Record the effective (anchored) ref instead;
    // error attribution below keeps the original spec so the model sees its
    // own range in any failure text.
    const resolved = resolution.resolved;
    const effectiveSpec =
      resolved.effectiveStartRef !== undefined ||
      resolved.effectiveEndRef !== undefined
        ? {
            ...spec,
            startRef: resolved.effectiveStartRef ?? spec.startRef,
            endRef: resolved.effectiveEndRef ?? spec.endRef,
          }
        : spec;
    try {
      const outcome = applySingleRange({
        spec: effectiveSpec,
        messages,
        state,
        runId: runIdOf(),
        config,
        protectedMessageIds,
        countTokens,
        preExistingCoverage,
        minFloorCovered: batchFloorByTotal,
        now,
      });
      blocksCreated += outcome.noop ? 0 : 1;
      tokensCompressed += outcome.tokens;
      warnings.push(...outcome.warnings);
    } catch (error) {
      applyErrors.push(
        rangeError(
          spec,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  }
  return { blocksCreated, tokensCompressed, errors, warnings, notes, applyErrors };
}

// ---------------------------------------------------------------------------
// #9689 Phase 2 — the PURE compression entry.
//
// applyCompression is the host-facing adapter: it owns the full CompressionState
// (pressure domain + compression domain), the fold declaration, and the
// side effects. compressPure is the pure core underneath it. It takes the
// compression domain as explicit inputs — the ledger view, a block snapshot, the
// ref map, the requested ranges, the config, and the deterministic id counters
// — and returns the compression product: the new blocks, the validation outcome
// (errors / warnings / notes), and the post-call counters.
//
// Purity contract (asserted by tests):
//   - It never reads or writes the pressure domain (nudge / stats / latches /
//     timestamps / terminalStreak / pendingOrphanSweep / renderDeferredRefs).
//   - It never mutates its inputs (blocks / messageRefs / ranges are cloned or
//     treated as read-only).
//   - It is a pure function of its arguments: the same input yields the same
//     output, including block/run ids (the counters are part of the input).
//
// What stays OUT (in the adapter, because they need the full state or are host
// concerns): the fold I/D declaration (computeFoldDelta + the host finalize
// hook), and the post-fold pressure-domain resets (delegated to
// ./fold-pressure.js — applyFoldPressureReset — so the compression path writes
// no pressure state inline; the per-turn pipeline nodes remain the pressure
// domain's own producers and are out of scope here).
// ---------------------------------------------------------------------------

export interface CompressPureInput {
  /** Ledger view — the exact messages compression runs against. */
  messages: CoreMessage[];
  /** Block snapshot — the current blocks. Cloned internally; never mutated. */
  blocks: CompressionBlock[];
  /** Ref map — coverage + protection domain. Read-only. */
  messageRefs: MessageRefMap;
  /** Hidden-orphan refs carried in (read-only boundary domain). Cloned; never mutated. */
  hiddenOrphanRefs?: string[];
  /** Compression history depth. READ-ONLY scalar — the gate diagnostic reads
   *  only compressionCount; the whole producer stats object never crosses the
   *  barrier. The adapter owns all stats writes. */
  compressionCount: number;
  /** Wall-clock millis for block createdAt. REQUIRED input —
   *  compressPure never reads the clock, so the same input yields
   *  byte-identical output (statelessness). */
  now: number;
  /** Requested ranges. Cloned + scrubbed internally; never mutated. */
  ranges: RangeSpec[];
  config: Config;
  /** Dead-ref tombstones carried in. Cloned internally; never mutated. */
  deadRefs?: string[];
  /** Deterministic id counters — part of the input, so the same input yields
   *  the same block/run ids. Default to createInitialState() when absent. */
  nextBlockId?: number;
  nextRunId?: number;
  /** Caller-computed protection domain; derived from the snapshot when absent. */
  protectedMessageIds?: Set<string>;
  /** Token counter (injected for parity with the host ports). Pure: same text
   *  -> same count. Defaults to defaultCountTokens. */
  countTokens?: (text: string) => number;
  /** #10215 problem 3: hard-overflow size-gate bypass (see ApplyCompressionInput).
   *  Threaded from the host's compress call; absent = the #847 gate unchanged. */
  hardOverflow?: boolean;
}

interface CompressPureOutcomeBase {
  /** Compression-domain blocks after the call. committed: new blocks appended;
   *  every reject path: identical to the input snapshot. */
  blocks: CompressionBlock[];
  /** Dead-ref tombstones after the call. The gate "nothing resolved" branch
   *  hands back the INPUT tombstones (it discards the working clone own); every
   *  other path hands back the newly computed set. */
  deadRefs?: string[];
  nextBlockId: number;
  nextRunId: number;
  errors: string[];
  warnings: string[];
}

/** Every requested range failed classification — nothing was even attempted. */
export interface CompressPureAllFailed extends CompressPureOutcomeBase {
  kind: "all-failed";
}
/** The minCompressRange / ref gate rejected the batch (nothing landed). */
export interface CompressPureGateRejected extends CompressPureOutcomeBase {
  kind: "gate-rejected";
  /** true = pure resubmit of already-compressed ranges (a noop, not a failure). */
  noop: boolean;
}
/** The summary-length pre-check rejected the batch (nothing landed). */
export interface CompressPureSummaryRejected extends CompressPureOutcomeBase {
  kind: "summary-rejected";
}
/** A range threw during application — atomic batch rollback (nothing landed). */
export interface CompressPureApplyError extends CompressPureOutcomeBase {
  kind: "apply-error";
  /** warnings to keep on rollback = the overlap warnings, i.e. slice(0, base). */
  warningsBase: number;
}
/** The pipeline ran to completion (>= 0 blocks committed). */
export interface CompressPureCommitted extends CompressPureOutcomeBase {
  kind: "committed";
  blocksCreated: number;
  tokensCompressed: number;
  notes: string[];
}

export type CompressPureResult =
  | CompressPureAllFailed
  | CompressPureGateRejected
  | CompressPureSummaryRejected
  | CompressPureApplyError
  | CompressPureCommitted;

/**
 * THE BARRIER (#9689) between the producer-side full session state and the pure
 * compression consumer. `enterCompression` projects a CompressionState down to
 * the CompressionCoreView the pure core is allowed to see; `exitCompression`
 * writes the consumer's product back. These are the ONLY sanctioned way across
 * the seam — everything producer-side (stats writes, nudge, latches, timestamps,
 * rules, …) lives outside and compressPure is blind to it by construction.
 */
export function enterCompression(state: CompressionState): CompressionCoreView {
  return {
    blocks: state.blocks,
    messageRefs: state.messageRefs,
    deadRefs: state.deadRefs,
    hiddenOrphanRefs: state.hiddenOrphanRefs,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
  };
}

/** The consumer's write-back surface: the fields the pure core owns and mutates.
 *  messageRefs / hiddenOrphanRefs are READ-ONLY for the consumer, so they never
 *  cross back — enterCompression hands them over, exitCompression ignores them. */
export type CompressionCoreProduct = Pick<
  CompressPureResult,
  "blocks" | "deadRefs" | "nextBlockId" | "nextRunId"
>;

export function exitCompression(
  state: CompressionState,
  product: CompressionCoreProduct,
): void {
  state.blocks = product.blocks;
  state.deadRefs = product.deadRefs;
  state.nextBlockId = product.nextBlockId;
  state.nextRunId = product.nextRunId;
}

export function compressPure(input: CompressPureInput): CompressPureResult {
  const countTokens = input.countTokens ?? defaultCountTokens;

  // Ephemeral compression-domain state. The pressure domain (nudge / stats /
  // latches / timestamps) stays at createInitialState defaults and is never
  // read or written below — that is the purity boundary.
  const state: CompressionState = createInitialState();
  state.blocks = input.blocks.map((block) => ({
    ...block,
    directMessageIds: [...block.directMessageIds],
    effectiveMessageIds: [...block.effectiveMessageIds],
    directBlockIds: [...block.directBlockIds],
  }));
  state.messageRefs = input.messageRefs;
  const inputDeadRefs = input.deadRefs;
  state.deadRefs = inputDeadRefs ? [...inputDeadRefs] : undefined;
  state.hiddenOrphanRefs = input.hiddenOrphanRefs ? [...input.hiddenOrphanRefs] : undefined;
  // The ephemeral stats carries ONLY the compressionCount the gate diagnostic
  // reads. tokensCompressed/absorbedTokens are producer-domain and never read
  // here; the adapter delegates to applyFoldPressureReset (./fold-pressure.js),
  // the only writer outside the barrier.
  state.stats = { tokensCompressed: 0, compressionCount: input.compressionCount };
  if (input.nextBlockId !== undefined) state.nextBlockId = input.nextBlockId;
  if (input.nextRunId !== undefined) state.nextRunId = input.nextRunId;

  // Ranges are cloned + scrubbed internally so the caller objects are untouched
  // (applyCompression scrubs its own copy at ingest; scrubbing an already-
  // scrubbed string is a no-op, so the two passes compose).
  const ranges: RangeSpec[] = input.ranges.map((spec) => ({
    ...spec,
    ...(spec.summary !== undefined
      ? { summary: scrubLoneSurrogates(spec.summary) }
      : {}),
  }));

  // Lazy run-id allocation (#2370): never advance nextRunId on a no-op failure.
  let allocatedRunId: string | null = null;
  const runIdOf = (): string => (allocatedRunId ??= allocateRunId(state));

  // apply is a pure executor — the exclude plan (protected refs) is
  // produced by the recommendation strategy and handed in via input; it is
  // never recomputed here. Absent input => empty set (the carve no-ops).
  const protectedMessageIds = input.protectedMessageIds ?? new Set<string>();

  // parseRanges 1/4 — classify every requested range ONCE.
  const { classifications, classificationErrors, consumedRanges } =
    classifyRanges(ranges, input.messages, state);
  // parseRanges 2/4 — #2362 dead-ref tombstones (mutates state.deadRefs).
  const danglingBySpec = computeDeadRefTombstones(
    state,
    input.messages,
    classifications,
    ranges,
  );
  // parseRanges 3/4 — classification counts for the gate.
  const { resolvableCount, unknownCount } = computeRangeCounts(classifications);
  // parseRanges 4/4 — overlap detection (earliest wins, warn+skip).
  const { skipSpecs, warnings: overlapWarnings } =
    computeOverlapSkips(classifications);
  const warnings = [...overlapWarnings];

  // gate — minCompressRange pre-check. Returns null when it does not fire.
  // gateInputState is a DISTINCT object so the gate "nothing resolved" branch
  // (which returns inputState verbatim, discarding the tombstones) is
  // identifiable from a plain reject (which returns the working clone). The
  // gate never reads inputState — it only hands it back — so a shallow copy is
  // enough, and compressPure discards whichever state object comes back.
  const gateInputState: CompressionState = { ...state };
  const gateResult = evaluateCompressRangeGate({
    ranges,
    messages: input.messages,
    classifications,
    skipSpecs,
    consumedRanges,
    danglingBySpec,
    state,
    inputState: gateInputState,
    config: input.config,
    resolvableCount,
    unknownCount,
    classificationErrors,
    hardOverflow: input.hardOverflow,
  });
  if (gateResult !== null) {
    const res = gateResult.result;
    const base = {
      blocks: state.blocks,
      nextBlockId: state.nextBlockId,
      nextRunId: state.nextRunId,
      errors: res.errors,
      warnings: res.warnings,
    };
    if (res.noop) {
      // Pure resubmit — the working clone tombstones stand.
      return { kind: "gate-rejected", noop: true, ...base, deadRefs: state.deadRefs };
    }
    if (gateResult.state === gateInputState) {
      // "Nothing resolved" — hand back the INPUT tombstones (the gate discards
      // the working clone own), matching applyCompression inputState return.
      return { kind: "gate-rejected", noop: false, ...base, deadRefs: inputDeadRefs };
    }
    // Plain reject — the newly computed tombstones stand.
    return { kind: "gate-rejected", noop: false, ...base, deadRefs: state.deadRefs };
  }

  // validateSummaries — #3003/#5894 all-or-nothing summary-LENGTH pre-check.
  const summaryCheck = validateSummaries(
    ranges,
    classifications,
    skipSpecs,
    input.config.compress,
  );
  const batchFloorByTotal = summaryCheck.batchFloorByTotal;
  if (summaryCheck.lengthFailures.length > 0) {
    return {
      kind: "summary-rejected",
      blocks: state.blocks,
      deadRefs: state.deadRefs,
      nextBlockId: state.nextBlockId,
      nextRunId: state.nextRunId,
      errors: [
        "Batch rejected before folding any range — " + summaryCheck.lengthFailures.length + " of " + ranges.length + " requested range(s) failed summary-length validation: " + summaryCheck.lengthFailures.join(" | ") + ". Nothing was folded, so no prefix was rewritten. " + lengthRemediation(summaryCheck.failureKinds),
        ...classificationErrors,
      ],
      warnings: [],
    };
  }

  // #3939: pristine pre-loop snapshot — any apply-level throw rejects the WHOLE
  // batch with zero commits instead of leaving earlier siblings landed.
  const preLoopState = cloneState(state);
  const warningsBase = warnings.length;

  // buildBlocks — the per-range apply loop (atomic batch, shared state).
  const applied = buildBlocks({
    ranges,
    messages: input.messages,
    state,
    config: input.config,
    classifications,
    skipSpecs,
    danglingBySpec,
    protectedMessageIds,
    batchFloorByTotal,
    countTokens,
    runIdOf,
    now: input.now,
  });
  const errors = [...applied.errors];
  const allWarnings = [...warnings, ...applied.warnings];

  if (applied.applyErrors.length > 0) {
    return {
      kind: "apply-error",
      // Roll back to the pre-loop snapshot: the input blocks + the tombstones
      // recorded during classification, with the pre-build counters.
      blocks: preLoopState.blocks,
      deadRefs: preLoopState.deadRefs,
      nextBlockId: preLoopState.nextBlockId,
      nextRunId: preLoopState.nextRunId,
      errors: [
        "Batch rejected before folding any range — " + applied.applyErrors.length + " of " + ranges.length + " requested range(s) failed during application: " + applied.applyErrors.join(" | ") + ". Nothing was folded, so no prefix was rewritten. Fix or drop the offending range(s), then resend the whole batch.",
        ...classificationErrors,
      ],
      warnings: allWarnings.slice(0, warningsBase),
      warningsBase,
    };
  }

  return {
    kind: "committed",
    blocks: state.blocks,
    deadRefs: state.deadRefs,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
    errors,
    warnings: allWarnings,
    notes: [...applied.notes],
    blocksCreated: applied.blocksCreated,
    tokensCompressed: applied.tokensCompressed,
  };
}

export function createCore(ports: Ports = {}): CompressionCore {
  const countTokens = ports.countTokens ?? defaultCountTokens;
  // #7791: one diagnostic sink per core. Hosts that embed the kernel inside an
  // interactive agent process inject their durable-log writer here; everything
  // else keeps the byte-identical `console.warn` behavior.
  // #8016: the default is a FRESH sink per core (not the module-level
  // consoleWarnSink singleton), so two unwired cores no longer share one
  // screen-drop budget — the counter is keyed by the sink object, and the
  // singleton was one object for the whole process, letting a busy core
  // silence a sibling's diagnostics.
  const warn: WarnSink = ports.warn ?? createConsoleWarnSink();
  // #4313 toggle: single gate for both pipeline nodes (stamp + render);
  // captured once per core so every lane built from this core agrees.
  const timestampsOn = ports.timestamps === true;

  function applyCompression(
    input: ApplyCompressionInput,
  ): ApplyCompressionResult {
    // #9689 Phase 4: delegate to compressTurn (the node pipeline). Single
    // implementation — applyCompression is the host-facing entry point; the
    // compress ACTION is the compressNode -> cleanupNode -> foldDeltaNode chain.
    return compressTurn(input);
  }

  // #9689 Phase 4: compressTurn — the compress ACTION as a node pipeline,
  // mirroring processTurn's shape. Three independent nodes:
  //   1. compressNode    — the pure compression (enter/compressPure/exit).
  //   2. cleanupNode     — pressure-domain reset, reusing the fold-pressure module
  //                        (applyFoldPressureReset). Downstream of compress, not inline.
  //   3. foldDeltaNode   — fold I/D declaration (finalize + computeFoldDelta).
  // The compress core (compressPure) stays pure; cleanup and delta are separate nodes
  // so the compress action itself is just "input ranges -> output summary".
  //
  // compressTurn uses its OWN runner + node type (not the shared processTurn
  // PipelineNode/PipelineContext in pipeline.ts) because the compress IO shape
  // (state + messages + ranges + effects) differs from NodeIO (messages + state +
  // effects). The node-chain pattern is the same; the plumbing is dedicated.

  interface CompressTurnCtx {
    readonly input: ApplyCompressionInput;
    readonly preFoldBlockIds: Set<string>;
  }

  interface CompressNodeEffects extends Record<string, unknown> {
    readonly rejected?: boolean;
    readonly noop?: boolean;
    readonly blocksCreated?: number;
    readonly tokensCompressed?: number;
    readonly errors?: string[];
    readonly warnings?: string[];
    readonly notes?: string[];
    readonly foldDelta?: FoldDeltaResult;
  }

  interface CompressNodeIO {
    readonly state: CompressionState;
    readonly messages: CoreMessage[];
    readonly ranges: ApplyCompressionInput["ranges"];
    readonly effects: CompressNodeEffects;
  }

  interface CompressNode {
    readonly name: string;
    run(io: CompressNodeIO, ctx: CompressTurnCtx): CompressNodeIO;
    enabled?(io: CompressNodeIO, ctx: CompressTurnCtx): boolean;
  }

  function runCompressPipeline(
    nodes: CompressNode[],
    io: CompressNodeIO,
    ctx: CompressTurnCtx,
  ): CompressNodeIO {
    let current = io;
    for (const node of nodes) {
      if (node.enabled && !node.enabled(current, ctx)) continue;
      current = node.run(current, ctx);
    }
    return current;
  }

  function compressNode(io: CompressNodeIO, ctx: CompressTurnCtx): CompressNodeIO {
    const { input } = ctx;
    const state = io.state;
    // BARRIER in (#9689): project the full state down to the pure consumer view.
    const view = enterCompression(state);
    const pure = compressPure({
      messages: io.messages,
      blocks: view.blocks,
      messageRefs: view.messageRefs,
      ranges: io.ranges,
      config: input.config,
      deadRefs: view.deadRefs,
      hiddenOrphanRefs: view.hiddenOrphanRefs,
      compressionCount: state.stats.compressionCount,
      now: Date.now(),
      nextBlockId: view.nextBlockId,
      nextRunId: view.nextRunId,
      // pure executor — exclude plan from input, never recomputed.
      protectedMessageIds: input.protectedMessageIds,
      countTokens,
      // #10215 problem 3: hard-overflow size-gate bypass from the host call.
      hardOverflow: input.hardOverflow,
    });
    // BARRIER out (#9689): write the consumer's product back into the working state.
    exitCompression(state, pure);

    if (
      pure.kind === "all-failed" ||
      pure.kind === "gate-rejected" ||
      pure.kind === "summary-rejected" ||
      pure.kind === "apply-error"
    ) {
      // Every reject path: nothing landed. The pure core already produced the
      // final errors/warnings.
      return {
        ...io,
        effects: {
          rejected: true,
          blocksCreated: 0,
          tokensCompressed: 0,
          errors: pure.errors,
          warnings: pure.warnings,
          ...(pure.kind === "gate-rejected" && pure.noop ? { noop: true } : {}),
        },
      };
    }
    // committed.
    return {
      ...io,
      effects: {
        blocksCreated: pure.blocksCreated,
        tokensCompressed: pure.tokensCompressed,
        errors: pure.errors,
        warnings: pure.warnings,
        ...(pure.notes.length > 0 ? { notes: pure.notes } : {}),
        ...(pure.blocksCreated === 0 && pure.errors.length === 0 ? { noop: true } : {}),
      },
    };
  }

  function cleanupNode(io: CompressNodeIO, ctx: CompressTurnCtx): CompressNodeIO {
    const e = io.effects;
    applyFoldPressureReset(
      io.state,
      e.blocksCreated ?? 0,
      e.tokensCompressed ?? 0,
      ctx.preFoldBlockIds,
    );
    return io;
  }

  function foldDeltaNode(io: CompressNodeIO, ctx: CompressTurnCtx): CompressNodeIO {
    const fold = ctx.input.fold;
    if (!fold || (io.effects.blocksCreated ?? 0) <= 0) return io;
    fold.finalize?.(io.state);
    const foldDelta = computeFoldDelta({
      messages: fold.view,
      state: io.state,
      config: fold.config,
      tokenCount: 0,
    });
    return { ...io, effects: { ...io.effects, foldDelta } };
  }

  function buildCompressNodes(): CompressNode[] {
    return [
      { name: "compress", run: compressNode },
      {
        name: "cleanup",
        run: cleanupNode,
        enabled: (io) => io.effects.rejected !== true,
      },
      {
        name: "foldDelta",
        run: foldDeltaNode,
        enabled: (io, ctx) => io.effects.rejected !== true && !!ctx.input.fold && (io.effects.blocksCreated ?? 0) > 0,
      },
    ];
  }

  function compressTurn(input: ApplyCompressionInput): ApplyCompressionResult {
    const state = cloneState(input.state);
    const ranges = input.ranges.map((range) => ({
      ...range,
      ...(range.summary !== undefined
        ? { summary: scrubLoneSurrogates(range.summary) }
        : {}),
    }));
    const preFoldBlockIds = new Set(state.blocks.map((block) => block.blockId));

    const final = runCompressPipeline(
      buildCompressNodes(),
      { state, messages: input.messages, ranges, effects: {} },
      { input, preFoldBlockIds },
    );

    const e = final.effects;
    const fold = e.foldDelta;
    return {
      state: final.state,
      result: {
        blocksCreated: e.blocksCreated ?? 0,
        tokensCompressed: e.tokensCompressed ?? 0,
        errors: e.errors ?? [],
        warnings: e.warnings ?? [],
        ...(e.notes ? { notes: e.notes } : {}),
        ...(e.noop ? { noop: true } : {}),
      },
      ...(fold ? { fold } : {}),
    };
  }

  function processTurn(input: ProcessTurnInput): ProcessTurnResult {
    const configErrors = validateConfig(input.config);
    if (configErrors.length > 0) {
      warn(
        `[acp-kernel] Config validation warnings: ${configErrors.join("; ")}. Thresholds may not fire correctly.`,
      );
    }
    const ctx: PipelineContext = {
      config: input.config,
      tokenCount: input.tokenCount,
      tokenCountSource: input.tokenCountSource,
      countTokens,
    };
    const initial: NodeIO = {
      messages: input.messages,
      state: input.state,
      effects: { applyView: input.applyView },
    };
    // Conversion (assign-refs) and rendering (render-refs) are separate
    // concerns. Refs are always assigned; renderTags only controls which
    // message texts receive an <acp> tag.
    const strategy: RenderStrategy = input.renderTags ?? "all";
    const nodes = buildNodes(strategy);
    // #462: snapshot the raw inbound ids BEFORE any node runs — reconcile-
    // live-ids consumes the PREVIOUS pass's snapshot (echo continuity), and the
    // returned state carries THIS pass's snapshot for the next one.
    const inboundIds = input.messages.map((m) => m.id);
    const result = runPipeline(nodes, initial, ctx);
    const state = finalizePassState(result.state, inboundIds);
    // #6928: the #4521 armed-but-silent refresh line ("[ACP status: …]",
    // emitted on turns where a nudge plan is armed but its banner is not
    // delivered) is removed. It fired precisely when the banner was withheld,
    // so its "compressible now" list was always below-gate residue — a
    // standing fold directive contradicting the same turns' compress receipt
    // ("named for visibility, not as fold suggestions" / "No compressible
    // ranges remain"). Ref-guessing backstops remain: the compress receipt and
    // the unknown-ref refusal both report the session's highest allocated ref.
    return {
      messages: result.messages,
      state,
      nudge: result.effects.nudge,
      terminalEscape: result.effects.terminalEscape,
      truncationSkipped: result.effects.truncationSkipped,
      reasoningBlankRefs: result.effects.reasoningBlankRefs,
    };
  }

  /** #2362 tombstone-with-clear + the #462 lastPassIds snapshot — the shared
   *  close-out of a pass, so processTurn and processTurnIncremental finish
   *  identically. */
  function finalizePassState(
    passState: CompressionState,
    inboundIds: string[],
  ): CompressionState {
    let deadRefs = passState.deadRefs;
    if (deadRefs && deadRefs.length > 0) {
      const inboundSet = new Set(inboundIds);
      const kept = deadRefs.filter((ref) => {
        const rawId = passState.messageRefs.byRef[ref];
        return !(rawId !== undefined && inboundSet.has(rawId));
      });
      deadRefs = kept.length > 0 ? kept : undefined;
    }
    return { ...passState, lastPassIds: inboundIds, deadRefs };
  }

  // #9160: the incremental entry. The host hands this pass the FRESH TAIL
  // only — the ledger seed is authoritative bytes the kernel must not
  // reprocess (the #9136 seed-echo family: every full reprocess of the seed
  // is a chance to drift the ledger's rows). Transform nodes run on the
  // tail; the decision nodes (recommend) judge on ctx.ledgerView (the full
  // view); the global modules (prune / pre-transform-snapshot /
  // absorb-hide / absorb-prompt) are omitted — between folds they have no
  // work under the ledger.
  function processTurnIncremental(
    input: ProcessTurnIncrementalInput,
  ): ProcessTurnResult {
    const configErrors = validateConfig(input.config);
    if (configErrors.length > 0) {
      warn(
        `[acp-kernel] Config validation warnings: ${configErrors.join("; ")}. Thresholds may not fire correctly.`,
      );
    }
    const ctx: PipelineContext = {
      config: input.config,
      tokenCount: input.tokenCount,
      tokenCountSource: input.tokenCountSource,
      countTokens,
      ledgerView: input.ledgerView,
    };
    const initial: NodeIO = {
      messages: input.messages,
      state: input.state,
      effects: { applyView: input.applyView },
    };
    const strategy: RenderStrategy = input.renderTags ?? "all";
    const nodes = buildNodes(strategy, "incremental");
    // #462: same snapshot discipline as the full pass — this pass's inbound
    // is the tail, so lastPassIds tracks the tail (the seed never re-enters
    // the input; reconcile-live-ids only ever renumbers tail instances).
    const inboundIds = input.messages.map((m) => m.id);
    const result = runPipeline(nodes, initial, ctx);
    const state = finalizePassState(result.state, inboundIds);
    return {
      messages: result.messages,
      state,
      nudge: result.effects.nudge,
      terminalEscape: result.effects.terminalEscape,
      truncationSkipped: result.effects.truncationSkipped,
      reasoningBlankRefs: result.effects.reasoningBlankRefs,
    };
  }


  function decompress(blockId: string, state: CompressionState) {
    return blockById(state, blockId);
  }

  function search(query: string, state: CompressionState): CompressionBlock[] {
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0);
    if (terms.length === 0) return [];
    const scored = activeBlocks(state)
      .map((block) => ({ block, score: scoreRelevance(block, terms) }))
      // No relevance floor: precision comes from ranking + the caller's limit.
      // A floor >= 0.04 would silently drop the scorer's minimum positive
      // signal (one summary occurrence) — #2158.
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score);
    return scored.map((entry) => entry.block);
  }

  function status(
    state: CompressionState,
    tokenCount: number,
    config: Config,
  ): StatusReport {
    const active = activeBlocks(state);
    const usage =
      config.modelContextLimit > 0 ? tokenCount / config.modelContextLimit : 0;
    return {
      contextUsage: usage,
      tokenCount,
      modelContextLimit: config.modelContextLimit,
      activeBlocks: active.length,
      totalBlocks: state.blocks.length,
      tokensCompressed: state.stats.tokensCompressed,
      breakdown: {
        active: active.length,
        total: state.blocks.length,
      },
    };
  }

  /** #9232: the fold booking diffs the pipeline output against its input IN
   *  ID SPACE. The delta IS the product: deleted ids become retire ops,
   *  insertions/survivors become I/U ops. The full view is never produced —
   *  that is the structural fix for #9232: the armed full-duplicate assertion
   *  inspects a full VIEW, and a fold that re-renders one can never satisfy
   *  it, so the fold stops producing views and the host lands the declared
   *  delta through the gated append chain instead (the assertion itself is
   *  untouched — it keeps guarding every view-producing path).
   *  #9621: compress produces the delta DIRECTLY — this runs the fold itself
   *  (prune: covered rows out, carriers in at their anchors) plus the fold's
   *  own view/state close-out: reasoning reclamation and consumed-compress-call
   *  retirement (the two survivor byte-changers), the view-latch refresh that
   *  rides every fold boundary (#3939 ⑤ — the fold is exactly where latches
   *  refresh), sync-blocks survival and the finalize-pass tombstones/lastPassIds.
   *  The turn pipeline is NOT run: the advisory recommend/nudge token scans over
   *  the whole ledger history — the "full recompute" this issue names — are
   *  absent, as are the gated-off absorb/filter/emergency nodes. Survivor
   *  declaration stays byte-for-byte the #9232 shape: EVERY survivor is declared,
   *  and the host's ledger comparison stays the gate that decides which become U
   *  ops (untouched). */
  function computeFoldDelta(input: FoldDeltaInput): FoldDeltaResult {
    const configErrors = validateConfig(input.config);
    if (configErrors.length > 0) {
      warn(
        `[acp-kernel] Config validation warnings: ${configErrors.join("; ")}. Thresholds may not fire correctly.`,
      );
    }
    const ctx: PipelineContext = {
      config: input.config,
      tokenCount: input.tokenCount,
      countTokens,
    };
    const initial: NodeIO = {
      messages: input.messages,
      state: input.state,
      effects: {},
    };
    // #9621: the fold and the reasoning reclamation are TWO SEPARATE
    // concerns, run as separate steps — the reclamation is no longer a node
    // hidden inside the fold's node list. (The turn pipeline is still absent:
    // the advisory recommend/nudge token scans — the "full recompute" this
    // issue names — and the gated-off absorb/filter/emergency nodes never run.)
    //
    // STEP 1 — THE FOLD (the D+I product): reconcile-live-ids keeps echoed rows
    // addressable; sync-blocks advances survival; prune IS the fold (covered
    // rows out, carriers in at their anchors); pre-transform-snapshot stashes
    // the pre-transform view for the latch.
    // STEP 2 — THE REASONING RECLAMATION (the U product): a distinct concern
    // from the fold. It blanks oversized reasoning in the folded view and
    // declares WHICH rows it blanked (reasoningBlankRefs). It keeps its
    // pipeline position (before the latch — applyViewLatch compares
    // transformed.text against the pre-transform bytes, so the blank must land
    // first) so the declared delta is unchanged.
    // STEP 3 — THE FOLD'S CLOSE-OUT: hide-compress-calls retires consumed
    // compress pairs; view-latch refreshes the latch at this fold boundary
    // (#3939 ⑤ — the fold is exactly where latches refresh).
    //
    // runPipeline is a plain ordered fold over its node list, so splitting it
    // into these steps is equivalent to the one list — the declared delta is
    // byte-for-byte identical (the #9232-1 oracle pins that).
    // #462: snapshot the raw inbound ids BEFORE any node runs — same
    // discipline as processTurn (echo continuity + this pass's snapshot).
    const inboundIds = input.messages.map((m) => m.id);
    const folded = runPipeline(
      [reconcileLiveIdsNode, syncBlocksNode, pruneNode, preTransformSnapshotNode],
      initial,
      ctx,
    );
    // #9689 goal ⑥ (phase B): reasoning reclamation is OFF in the fold for
    // now. It returns later as a clean D+I (retire + re-insert), never an
    // in-place U. Skipping the blank node keeps the fold's declared product
    // I+D-only — no reasoning U, no reasoningBlankRefs.
    const reclaimed = folded;
    const closed = runPipeline([hideCompressCallsNode, viewLatchNode], reclaimed, ctx);
    const state = finalizePassState(closed.state, inboundIds);
    // DECLARE the delta — #9689 goal ⑥: the fold's product is I+D ONLY.
    // D = the fold's retired rows, I = the carriers it inserted. Survivors are
    // NOT declared (no `updated`): the fold never mutates a survivor's bytes,
    // so there is nothing to compare and no U channel — the retired #9682
    // sidecar-comparator family of bugs cannot occur by construction.
    const inputIdSet = new Set(input.messages.map((m) => m.id));
    const outputIdSet = new Set(closed.messages.map((m) => m.id));
    const deletedIds: string[] = [];
    for (const id of inputIdSet) {
      if (!outputIdSet.has(id)) deletedIds.push(id);
    }
    const inserted: FoldDeltaInsertion[] = [];
    let prevOutId: string | null = null;
    for (const m of closed.messages) {
      if (!inputIdSet.has(m.id)) {
        inserted.push({ afterId: prevOutId, message: m });
      }
      prevOutId = m.id;
    }
    return {
      state,
      deletedIds,
      inserted,
      reasoningBlankRefs: reclaimed.effects.reasoningBlankRefs,
    };
  }

  function defaultNodes(): PipelineNode[] {
    return buildNodes("all");
  }

  /** Build the pipeline node list for a given render strategy. "none" omits
   *  the render-refs node entirely; "all"/"text-only"/"text-plus-tool-result"
   *  append a render-refs node bound to that strategy.
   *  #9160: phase "incremental" omits the GLOBAL modules (prune,
   *  pre-transform-snapshot, absorb-hide, absorb-prompt) — under the egress
   *  ledger the seed rows are authoritative bytes between folds, prune's
   *  covered set is a fold-time product (the fold records its own retire
   *  rows), the view-latch source-of-truth is the ledger, and absorb is
   *  retired on the plane. view-latch stays in the incremental list but is a
   *  guaranteed no-op there (its source, preTransformMessages, is set only by
   *  the omitted pre-transform-snapshot node). The default "all" list stays
   *  byte-identical. */
  function buildNodes(
    strategy: RenderStrategy,
    phase: "all" | "incremental" = "all",
  ): PipelineNode[] {
    const base: PipelineNode[] = [
      reconcileLiveIdsNode,
      createStampTimestampsNode(timestampsOn),
      assignRefsNode,
      syncBlocksNode,
      ...(phase === "incremental" ? [] : [pruneNode, preTransformSnapshotNode]),
      ...(phase === "incremental" ? [] : [absorbHideNode, absorbPromptNode]),
      filterNode,
      reasoningBlankNode,
      hideCompressCallsNode,
      viewLatchNode,
      createRecommendNode(warn),
      nudgeNode,
      emergencyTruncateNode,
    ];
    if (strategy === "none") return base;
    return [...base, createRenderRefsNode(strategy, { timestamps: timestampsOn })];
  }

  return {
    processTurn,
    processTurnIncremental,
    applyCompression,
    compressTurn,
    computeFoldDelta,
    defaultNodes,
    decompress,
    search,
    status,
  };
}

// --- Pipeline nodes -------------------------------------------------------
// Each node owns ONE concern. The ref map has a SINGLE writer (assignRefsNode);
// tags are DERIVED at the end (renderRefsNode) — no dual source of truth, so
// the old stripHallucinations band-aid is gone. Truncation is the LAST
// token-reducing safety valve; render-refs is the final annotation pass.

const reconcileLiveIdsNode: PipelineNode = {
  name: "reconcile-live-ids",
  run(io) {
    return { ...io, messages: remintCoveredLiveIds(io.messages, io.state) };
  },
};

// #4313: stamp each message with its immutable local time-of-occurrence,
// ONCE — for GENUINELY NEW arrivals only. Runs after reconcile-live-ids (so
// the final post-remint id is what gets stamped, matching ledger rows) and
// before assign-refs, whose byRaw map is still pre-this-pass: an id absent
// from it is arriving now (Date.now() mints its stamp); an id already
// present is a PRE-FEATURE / previously-seen message and must never be
// backfilled (spec §5 + #3939 philosophy: NULL means unknown, and fabricating
// "today" for an old message would be a lie). Hydrated ids carry their stored
// ts (column value) and merely record it here; a persisted stamp outranks any
// carried value (single source of truth = the ledger). Values persist in
// state.tsStamps (tokenSnapshot discipline): restarts replay byte-identical
// tags, and the render path only ever READS the stored value — it never calls
// Date.now() (prefix-cache invariant). Ephemeral retrieval injections never
// consume a stamp (same exemption as ref assignment).
// Factory (#4313 toggle, PR #5236): with `enabled` false the node is a full
// no-op — it mints nothing, backfills nothing and never touches tsStamps,
// keeping flag-off sessions byte-identical to pre-#4313 masters (the render
// side gates independently in render-refs.ts).
function createStampTimestampsNode(enabled: boolean): PipelineNode {
  if (!enabled) return { name: "stamp-timestamps", run(io) { return io; } };
  return {
  name: "stamp-timestamps",
  run(io) {
    const stamps = { ...(io.state.tsStamps ?? {}) };
    const knownIds = io.state.messageRefs.byRaw;
    let changed = false;
    // #5608-C: the time-attribute visibility high-water mark is written EXACTLY
    // once — the moment this session first runs the timestamp pipeline — to the
    // PRE-PASS highest ref index. Refs minted afterwards exceed it structurally
    // (assign-refs continues from highest+1); older refs stay excluded until an
    // edit/fold re-mints them onto a higher seat, whose tag bytes already change
    // with the new number (the attribute then costs zero extra).
    // Consequence: flipping #4313 on mid-session (or the default off→on upgrade)
    // costs ZERO prefix bytes, and a restart never re-opens the window.
    const hwmFresh = io.state.timestampsHighWaterRefSeq === undefined;
    const hwm = hwmFresh
      ? highestUsedIndex(io.state.messageRefs)
      : (io.state.timestampsHighWaterRefSeq as number);
    // #5608-B: the host arms this one-shot from a fresh-child-from-parent path.
    const suppressed = io.state.suppressMintingOnce === true;
    const messages = io.messages.map((m) => {
      if (!m.id) return m;
      const stamped = stamps[m.id];
      if (stamped !== undefined) {
        if (m.ts === stamped) return m;
        // Attached earlier (persisted before the #5608-C gate existed): keep the
        // provider-cached bytes verbatim — stability beats retrospective gating.
        // Unattached: render the attribute only for ELIGIBLE current refs (minted
        // after the feature became effective for this session).
        const cur = knownIds[m.id];
        const seq = cur === undefined ? null : refToIndex(cur);
        if (seq === null || seq <= hwm) return m;
        changed = true;
        return { ...m, ts: stamped };
      }
      const carried = typeof m.ts === "number" ? m.ts : undefined;
      // #5608-B: while the host arm is set (a FRESH-state child just inherited
      // a parent's history — resume adoption / fork clone), NEVER mint
      // Date.now(): those ids' real times are unknown, and fabricating
      // "today" for old messages is a lie (spec §5; #5608-A display tier).
      // Carried values still win; everything else stays honest NULL.
      const ts =
        carried ??
        (!suppressed && knownIds[m.id] === undefined ? Date.now() : undefined);
      if (ts === undefined) return m;
      stamps[m.id] = ts;
      changed = true;
      return { ...m, ts };
    });
    if (!changed && !hwmFresh && !suppressed) return io;
    const nextState = { ...io.state, tsStamps: stamps, timestampsHighWaterRefSeq: hwm as number };
    // Self-clear without a phantom key: omitting the property entirely keeps
    // key-sensitive state comparisons (and JSON shape) clean.
    if (suppressed) delete nextState.suppressMintingOnce;
    return { ...io, messages, state: nextState };
  },
  };
}

// #8878: the outbound-only turn separator (host src/turn-separator.ts,
// prefix "acp_turn_sep_") is a wire ordering marker, never a referenceable
// message — the model must not be able to cite it, and it must not consume a
// ref slot. It still
// occupies a flow rid (owner principle: anything sent on the wire is in the
// flow and recorded); it simply carries no kernel ref and no <acp> tag. The
// prefix is mirrored here (kernel stays host-independent).
const RESPONSES_TURN_SEPARATOR_ID_PREFIX = "acp_turn_sep_";

const assignRefsNode: PipelineNode = {
  name: "assign-refs",
  run(io, ctx) {
    // #9310: the ref map MUST cover the same array the recommendation engine
    // scans. In the incremental pass that array is ctx.ledgerView (the FULL
    // ledger), not io.messages (the fresh tail). Assigning refs to the tail only
    // left every seed message — above all the server-recorded res rows (assistant
    // reasoning / tool-call / text), which are recorded after the kernel pass and
    // re-enter as seed on the next turn — permanently ref-less. buildCompressibleRanges
    // then skipped every one of them ("no ref" gate) and the session reported
    // "nothing compressible" even at 500%+ usage (issue #9310). Off the incremental
    // pass ctx.ledgerView is undefined, so this falls back to io.messages and the
    // full pass is byte-identical. assignRefs is idempotent — an id that already
    // holds a ref is skipped (refs.ts `if (prev) ... continue`) — so rescanning the
    // ledger never churns existing refs; seed rows carry ledgerSeq=rid and take the
    // #4316 ledgerSeq channel, reproducing m<rid> byte-for-byte (== the flow table
    // and the #9151 cold-rebuild overlay).
    const refResult = assignRefs(ctx.ledgerView ?? io.messages, {
      existing: io.state.messageRefs,
      nextIndex: highestUsedIndex(io.state.messageRefs) + 1,
      egressPlaneOn: ctx.config.egressPlaneOn,
      // #8878: the outbound turn separator is never referenceable — it rides
      // the flow (occupies a rid) but carries no ref and no tag.
      shouldSkip: (m) =>
        m.id.startsWith(RESPONSES_TURN_SEPARATOR_ID_PREFIX),
    });
    // #3939 ②/#3805: a BLOCKED→numeric migration mints the ref NOW but the
    // carrier's <acp> tag render is DEFERRED to the next fold boundary —
    // stamping it this turn would rewrite an old message mid-history on an
    // otherwise quiet turn (prefix-cache breaker). Cleared on fold success.
    const migratedRefs = refResult.migratedIds
      .map((id) => refResult.map.byRaw[id])
      .filter((r): r is string => typeof r === "string" && r !== BLOCKED_REF);
    const state = migratedRefs.length
      ? {
          ...io.state,
          messageRefs: refResult.map,
          renderDeferredRefs: [
            ...new Set([...(io.state.renderDeferredRefs ?? []), ...migratedRefs]),
          ],
        }
      : { ...io.state, messageRefs: refResult.map };
    return { ...io, state };
  },
};

const syncBlocksNode: PipelineNode = {
  name: "sync-blocks",
  run(io, ctx) {
    // #9160: the incremental pass feeds only the fresh tail — block presence
    // (and the tokenSnapshot prune below) must still see the FULL ledger
    // view, or every block whose messages live in the seed would deactivate
    // on every turn. The full pass leaves ledgerView unset → io.messages,
    // byte-identical to pre-#9160.
    const synced = syncBlocks(ctx.ledgerView ?? io.messages, io.state);
    advanceSurvival(synced.state, ctx.config.promotionThreshold);
    return { ...io, state: synced.state };
  },
};

const pruneNode: PipelineNode = {
  name: "prune",
  run(io, ctx) {
    return {
      ...io,
      messages: prune(io.messages, io.state, {
        isCompressTool: ctx.config.isCompressTool,
      }),
      // #2663: keep the pre-prune resent array reachable so recommend can
      // judge foldability on the same input class applyCompression sees.
      effects: { ...io.effects, originalMessages: io.messages },
    };
  },
};

const absorbHideNode: PipelineNode = {
  name: "absorb-hide",
  enabled: (io) => (io.state.absorbed?.length ?? 0) > 0,
  run(io) {
    return { ...io, messages: hideAbsorbedMessages(io.messages, io.state) };
  },
};

const absorbPromptNode: PipelineNode = {
  name: "absorb-prompt",
  enabled: (_io, ctx) => ctx.config.absorb?.enabled === true,
  run(io, ctx) {
    const applied = appendAbsorbPrompts(
      io.messages,
      io.state,
      ctx.config,
      ctx.tokenCount,
      ctx.countTokens,
    );
    return {
      ...io,
      messages: applied.messages,
      effects: { ...io.effects, absorbPromptedCount: applied.promptedCount },
    };
  },
};

const filterNode: PipelineNode = {
  name: "filter",
  enabled: (_io, ctx) =>
    !!ctx.config.messageFilters?.enabled && listMessageFilters().length > 0,
  run(io, ctx) {
    const applied = applyMessageFilters(io.messages, ctx.config.messageFilters);
    return { ...io, messages: applied.messages };
  },
};

// #9176: kernel-side twin of the host's #651 reasoning-drop pass
// (src/reasoning-drop.ts dropCompressReasoningIds). Blanks (text -> "") the
// oversized reasoning runs attached to CLOSED rounds -- the compress tool call
// in the base scope, any closed round with `tail` -- so the reclaim rides with
// the kernel output instead of a host post-pass. Unlike the host pass (which
// removes the messages), this keeps them in the view with empty text. Pure,
// idempotent, fail-safe (any error returns the input unchanged). Detection must
// run BEFORE hide-compress-calls strips the compress anchors (#3222).
function blankCompressReasoning(
  messages: CoreMessage[],
  isCompressTool: (name: string) => boolean,
  threshold: number,
  tailScope: boolean,
): { messages: CoreMessage[]; blankedIds: Set<string> } {
  if (messages.length === 0) return { messages, blankedIds: new Set() };
  try {
    const last = messages.length - 1;
    const ids = new Set<string>();
    const resultAt = new Map<string, number>();
    for (let i = 0; i <= last; i++) {
      const m = messages[i]!;
      if (m.contentType === "tool-result" && typeof m.toolCallId === "string" && !resultAt.has(m.toolCallId)) {
        resultAt.set(m.toolCallId, i);
      }
    }
    // Contiguous reasoning run ending at k-1: the assistant text cores a turn
    // emits between its reasoning and its closing core (openai wire order
    // reasoning -> text -> tool_calls) are stepped over first; any other core
    // ends the turn. null when there is no such run.
    const runBefore = (i: number): number[] | null => {
      let k = i;
      while (k > 0 && messages[k - 1]!.contentType === "text" && messages[k - 1]!.role === "assistant") k--;
      if (k === 0 || messages[k - 1]!.contentType !== "reasoning") return null;
      const idx: number[] = [];
      let j = k - 1;
      while (j >= 0 && messages[j]!.contentType === "reasoning") { idx.push(j); j--; }
      return idx;
    };
    const harvest = (i: number): void => {
      const idx = runBefore(i);
      if (idx === null) return;
      let total = 0;
      for (const k of idx) total += (messages[k]!.text ?? "").length;
      if (total > threshold) for (const k of idx) ids.add(messages[k]!.id);
    };
    for (let i = 0; i <= last; i++) {
      const m = messages[i]!;
      if (m.contentType !== "tool-call" || typeof m.toolName !== "string" || !isCompressTool(m.toolName)) continue;
      const ri = typeof m.toolCallId === "string" ? resultAt.get(m.toolCallId) : undefined;
      if (ri === undefined || ri <= i || ri >= last) continue;
      harvest(i);
    }
    // (#7144) tail scope: any closed round, not only compress turns.
    if (tailScope) {
      for (let i = 0; i <= last; i++) {
        const m = messages[i]!;
        if (m.contentType === "tool-call") {
          const ri = typeof m.toolCallId === "string" ? resultAt.get(m.toolCallId) : undefined;
          if (ri === undefined || ri <= i || ri >= last) continue;
        } else if (m.contentType === "text") {
          if (i >= last) continue;
        } else {
          continue;
        }
        harvest(i);
      }
    }
    if (ids.size === 0) return { messages, blankedIds: ids };
    return { messages: messages.map((m) => (ids.has(m.id) ? { ...m, text: "" } : m)), blankedIds: ids };
  } catch {
    // fail-safe: return the input unchanged rather than corrupt the view
    return { messages, blankedIds: new Set() };
  }
}

const reasoningBlankNode: PipelineNode = {
  name: "reasoning-blank",
  enabled: (_io, ctx) => ctx.config.reasoningBlank?.enabled === true,
  run(io, ctx) {
    const cfg = ctx.config.reasoningBlank!;
    const threshold =
      typeof cfg.threshold === "number" && Number.isFinite(cfg.threshold) && cfg.threshold >= 0
        ? Math.floor(cfg.threshold)
        : 2048;
    const isCompress = ctx.config.isCompressTool ?? ((n: string) => n === "compress");
    const blanked = blankCompressReasoning(io.messages, isCompress, threshold, cfg.tail === true);
    // #9176: declare WHICH reasoning messages were blanked (as refs) so the
    // host fold booking can map them to rids and exempt the resulting frozen-row
    // U ops from the armed U-gate — they are the reclaim, not drift.
    const refs: string[] = [];
    if (blanked.blankedIds.size > 0) {
      const byRaw = io.state.messageRefs.byRaw;
      for (const id of blanked.blankedIds) {
        const ref = byRaw[id];
        if (typeof ref === "string") refs.push(ref);
      }
    }
    return { ...io, messages: blanked.messages, effects: { ...io.effects, reasoningBlankRefs: refs } };
  },
};

const hideCompressCallsNode: PipelineNode = {
  name: "hide-compress-calls",
  run(io, ctx) {
    const hidden = hideConsumedCompressCalls(
      io.state,
      io.messages,
      ctx.config.isCompressTool,
    );
    // #3769: fold the newly-swept orphans into the persistent monotonic set so
    // they stay hidden across turns/restarts/upgrades, then consume the fold
    // marker (one-shot) — a quiet turn leaves both untouched except clearing a
    // stale marker.
    const patch: Partial<CompressionState> = {
      hiddenOrphanRefs: hidden.hiddenOrphanRefs,
      pendingOrphanSweepMinRef: undefined,
    };
    if (hidden.newlySweptCallIds.length > 0) {
      patch.sweptOrphanCallIds = [
        ...new Set([
          ...(io.state.sweptOrphanCallIds ?? []),
          ...hidden.newlySweptCallIds,
        ]),
      ];
    }
    return {
      ...io,
      messages: hidden.messages,
      state: { ...io.state, ...patch },
    };
  },
};

// #9753: the recommendation funnel runs behind the RecommendStrategy
// abstraction. MessageRangeStrategy is the traditional implementation (the
// funnel that used to live inline in this node, moved verbatim). Swapping
// recommendation algorithms = swapping this instance.
const messageRangeStrategy = new MessageRangeStrategy();
const turnStrategy = new TurnStrategy();
// #9963 ROOT FIX: recommendation and compression share ONE plan function. The
// executor (src/stream.ts / src/server.ts) routes every submitted range through
// DefaultPlanStrategy.plan; the recommender now filters its own offers through
// the SAME instance so an advertised range can never be one the plan rejects.
const recommendPlanGate = new DefaultPlanStrategy();

// #10296 GAP INVARIANT (user: "给裂缝直接打断言,有裂缝就直接跑错"). A contiguous
// alive compressible region of significant reclaimable mass MUST be offered. If a
// whole region is stranded — no recommended range spans it — the recommendation
// funnel has a silent dead zone: the context keeps growing while compression
// reports "nothing to fold" (the live 444→535 / ~49K gap that rode a session to
// 89% with pendingT1=0). Fail LOUD naming the stranded span; red is the
// deliverable, never a silent leak. Exported so the invariant is unit-testable
// with a constructed gap independent of the full funnel.
export interface CompressionGapInput {
  /** The strategy's raw compressible regions (pre screen/plan). */
  contextRanges: ContextRanges;
  /** The FINAL offer (post strategy screen + DefaultPlanStrategy.plan). */
  recommendedRanges: ReadonlyArray<{ startRef: string; endRef: string }>;
  /** Array the offer was BUILT on (ref→message mass measurement). */
  buildArray: CoreMessage[];
  /** Array apply/screen judge on (projection source). */
  screenArray: CoreMessage[];
  state: CompressionState;
  config: Config;
  countTokens: (text: string) => number;
}
/**
 * #10296 compression-gap invariant: fail loud when a significant, projection-
 * foldable region survives into contextRanges.compressible but the funnel never
 * offers it (strategy/screen dropped it, or the plan gate silently rejected it).
 *
 * SCOPE / KNOWN BLIND SPOTS (this is a targeted invariant, NOT a proof of "no gap
 * exists"): it only sees regions that SURVIVE into contextRanges.compressible.
 * Content removed UPSTREAM is invisible to it — integrity withdrawals INV1/2/3
 * (computeIntegrityWithdrawals, e.g. reasoning beside a kept protected call, the
 * #5531 monotonic-residue class), an empty compressible set, and a gap fragmented
 * into sub-minCompressRange islands (#10215). Those dead-zone classes need their
 * own guards; this assertion covers the "alive foldable region unoffered" class.
 */
export function assertNoCompressionGap(input: CompressionGapInput): void {
  if (input.contextRanges.compressible.length === 0) return;
  const { contextRanges, recommendedRanges, buildArray, screenArray, state, config, countTokens } = input;
  const gapMinMass = config.compress.minCompressRange;
  // Spanned = covered by the FINAL offer (recommendedRanges, post plan-gate). A
  // significant foldable region the funnel never offers — whether the
  // strategy/screen dropped it or the plan gate silently rejected it — is the
  // dead zone. Carrier mass is excluded below so a legitimate #9963
  // carrier-endpoint rejection never false-positives.
  const offeredSpans = recommendedRanges
    .map((r) => [refNumber(r.startRef), refNumber(r.endRef)] as const)
    .filter((s): s is [number, number] => s[0] !== null && s[1] !== null);
  // ref -> message, to measure ONLY genuinely foldable content. A summary
  // carrier (acp_summary_bN) is NOT foldable into itself — its text must not
  // count as reclaimable mass, or every carrier-endpoint region false-positives.
  const msgByRefNum = new Map<number, CoreMessage>();
  for (const m of buildArray) {
    const n = refNumber(refForRaw(state.messageRefs, m.id) ?? "");
    if (n !== null) msgByRefNum.set(n, m);
  }
  // A region is only partly safe if the offer covers ALL of it. Subtract the
  // offered spans from each compressible region and inspect the UNCOVERED runs:
  // offering the tail of a region while stranding its head (the #10296 shape —
  // tail m00536+ offered, gap m00444–m00534 left behind) must still fire. An
  // any-overlap test would wrongly call such a region "spanned".
  const candidates: { startRef: string; endRef: string; mass: number }[] = [];
  for (const region of contextRanges.compressible) {
    const lo = refNumber(region.startRef);
    const hi = refNumber(region.endRef);
    if (lo === null || hi === null || hi < lo) continue;
    const covered = new Uint8Array(hi - lo + 1);
    for (const [rlo, rhi] of offeredSpans) {
      for (let n = Math.max(lo, rlo); n <= Math.min(hi, rhi); n++) covered[n - lo] = 1;
    }
    // Maximal uncovered runs.
    let runStart = -1;
    for (let n = lo; n <= hi + 1; n++) {
      const isUncovered = n <= hi && covered[n - lo] === 0;
      if (isUncovered && runStart < 0) runStart = n;
      if (!isUncovered && runStart >= 0) {
        const runEnd = n - 1;
        let mass = 0;
        for (let k = runStart; k <= runEnd; k++) {
          const m = msgByRefNum.get(k);
          if (!m || isSummaryMessageId(m.id)) continue; // carrier: not foldable
          mass += (m.text ?? "").length + thinkingTokenValue(m.thinkingTokens) * 4;
        }
        if (mass >= gapMinMass) {
          candidates.push({ startRef: indexToRef(runStart), endRef: indexToRef(runEnd), mass });
        }
        runStart = -1;
      }
    }
  }
  // A stranded region is only a GAP if it is genuinely foldable. Re-run the SAME
  // projection the screen/apply use: a region the projection dooms (fatal: splits
  // a turn/pair/run, or nothing foldable) is legitimately unofferable, not a leak.
  // Only a foldable region the funnel still refuses to offer is the dead zone.
  // The projection is built lazily — only when a candidate exists does a session
  // pay the O(n) shared-derivation cost (the candidate scan itself is O(n)).
  const stranded: string[] = [];
  if (candidates.length > 0) {
    const coverage = collectCoverage(state);
    const shared = buildProjectionShared(screenArray, state, config, countTokens);
    const protectedRefs = computeProtectedRefs(screenArray, state, config, countTokens);
    for (const { startRef, endRef, mass } of candidates) {
      let foldable = false;
      try {
        const proj = projectUnit({
          messages: screenArray,
          state,
          config,
          startRef,
          endRef,
          preExistingCoverage: coverage,
          protectedMessageIds: protectedRefs,
          shared,
        });
        // Require REAL foldable raw content (filteredIds>0). A span that only
        // consumes active blocks (filteredIds=0) is a guaranteed apply-time
        // no-op the screen legitimately drops — not a gap.
        foldable = proj.fatal === null && proj.filteredIds.length > 0;
      } catch (e) {
        // Mirror the screen (#3406 item 9): an unresolvable boundary is an
        // expected silent skip; any OTHER error is a real fault — let it surface
        // rather than masking a potential gap behind "not foldable" (rule 0).
        if (e instanceof BoundaryNotFoundError) foldable = false;
        else throw e;
      }
      if (foldable)
        stranded.push(`${startRef}–${endRef}(${Math.round(mass)}chars)`);
    }
  }
  if (stranded.length > 0) {
    throw new Error(
      `[#10296 compression-gap] significant foldable region(s) stranded by the recommendation funnel (alive non-carrier content >= minCompressRange, projection-foldable, yet no recommended range spans them): ${stranded.join(", ")}. The context grows while compression reports nothing-to-fold — fix the recommendation/plan gate.`,
    );
  }
}

const createRecommendNode = (warn: WarnSink): PipelineNode => ({
  name: "recommend",
  run(io, ctx) {
    // #9160: the incremental pass judges foldability on the FULL ledger view
    // (ctx.ledgerView) — the tail-only input is never foldable on its own.
    // undefined = judge on the input (the full pass, byte-identical).
    const scan = ctx.ledgerView ?? io.messages;
    // #9316: when the host hands us an applyView (the advisory / status
    // recompute lanes), BUILD on it too — not only screen on it. Building on
    // the larger `scan` produced units whose boundary refs fall OUTSIDE the
    // applyView → BoundaryNotFoundError at the screen → silently dropped. The
    // #9316 incident: scan=40, applyView=15, every unit died at the screen and
    // the session never folded (usage overflowed to 510%). With no applyView set
    // — today's incremental #9160 pass and the plain full pass both leave it
    // unset — build falls back to `scan` exactly as before, byte-identical,
    // including the #2663 pre-prune integritySource split (screenArray may still
    // be the pre-prune original; build stays on the post-prune view, a superset
    // relationship that never strands a ref). An incremental caller that does set
    // applyView builds on it too — the #3236-consistent behavior, not a new path.
    const buildArray = io.effects.applyView ?? scan;
    // #3236: screening must judge on the exact array class applyCompression
    // runs on — the host's applyView when provided, else the pre-prune
    // original (#2663 integritySource), else the view itself.
    const screenArray =
      io.effects.applyView ?? io.effects.originalMessages ?? scan;
    // #9753: the funnel runs behind the RecommendStrategy abstraction.
    // MessageRangeStrategy is the traditional implementation — the exact
    // computeProtectedRefs → buildCompressibleRanges → mergeRangesToThreshold
    // → screenRecommendedUnits sequence that used to live here, moved
    // verbatim (build/screen array split + the two protected-set computations
    // preserved). Swapping recommendation algorithms = swapping the strategy
    // instance; nothing downstream of this node changes.
    // #9753: strategy selection — "turn" + turnAligned opts into turn-aligned
    // folding (TurnStrategy); anything else runs the traditional
    // MessageRangeStrategy (byte-identical to before). turnAligned is REQUIRED:
    // TurnStrategy's classifyTurnMessages returns no anchors when turnAligned is
    // not true, so recommending "turn" without it would silently recommend
    // nothing — requiring both keeps the "false opts out to the legacy strategy"
    // promise true (review #9764 finding 2).
    const strategy =
      ctx.config.recommendStrategy === "turn" && ctx.config.turnAligned === true
        ? turnStrategy
        : messageRangeStrategy;
    // #9753: nudge pressure → per-block chunk target. The context that has
    // grown since the last nudge reference is the pressure signal; TurnStrategy
    // chunks turn-aligned content up to this target (a big pressure → bigger
    // blocks). MessageRangeStrategy ignores it. When there is no growth since the
    // last nudge (or no nudge yet), pass undefined — NOT 0 — so the strategy
    // falls back to config.compress.minCompressRange; a literal 0 would hit
    // TurnStrategy's degenerate "all turns into one range" path and could fold a
    // healthy context into a single block right after a fold shrank it (review
    // #9764 finding 6).
    const pressureRef =
      io.state.nudge?.lastNudgeShownTokens ||
      io.state.nudge?.lastPerMessageNudgeTokens ||
      0;
    const pressureTarget =
      pressureRef > 0 && ctx.tokenCount > pressureRef
        ? ctx.tokenCount - pressureRef
        : undefined;
    const proposal = strategy.propose({
      view: { messages: buildArray, blocks: io.state.blocks ?? [] },
      state: io.state,
      config: ctx.config,
      countTokens: ctx.countTokens,
      screenSource: screenArray,
      pressureTarget,
      // #10215 problem 3: at hard overflow the merge gate reclaims orphaned
      // sub-threshold fragments (same signal as the apply-side size bypass).
      hardOverflow: isHardOverflow(ctx.config, ctx.tokenCount),
      warn,
    });
    const { contextRanges, mergedUnits } = proposal;
    // #9963 ROOT FIX (user: "推荐和压缩用同一套算法甚至函数"): the offer is the
    // plan's output, not a parallel eligibility guess. Run the strategy's
    // candidate ranges through the SAME DefaultPlanStrategy.plan the executor
    // runs, on the SAME array class applyCompression judges (#3236 screenArray)
    // and the SAME state, and advertise ONLY what the plan accepts. The plan's
    // summary-endpoint / mixed-endpoint doors then apply identically to offers
    // and folds — a recommended range can no longer be one the fold refuses
    // (the live m00247–m00307 no-op storm: the offer re-listed a carrier-start
    // span the plan rejects). This removes the divergence by construction rather
    // than patching the recovery hint. Valid raw-fold / block-distillation offers
    // pass the plan unchanged, so legitimate recommendation is byte-identical.
    const recommendedRanges = recommendPlanGate.plan({
      candidates: proposal.ranges,
      candidateProtectedRefs: new Set<string>(),
      messages: screenArray,
      state: io.state,
      config: ctx.config,
    }).ranges;
    // #10296 GAP INVARIANT (user: "给裂缝直接打断言,有裂缝就直接跑错"): a contiguous
    // alive compressible region of significant reclaimable mass MUST be offered.
    // If a whole region is stranded — no recommended range spans it — the
    // recommendation funnel has a silent dead zone: the context keeps growing
    // while compression reports "nothing to fold" (the live 444→535 / ~49K gap
    // that rode a session to 89% with pendingT1=0). Fail LOUD naming the stranded
    // span; red is the deliverable, never a silent leak. Sub-threshold regions
    // (< minCompressRange reclaimable chars) are legitimately unofferable alone
    // and excluded; protected/recency regions are not in contextRanges.compressible.
    assertNoCompressionGap({
      contextRanges,
      recommendedRanges,
      buildArray,
      screenArray,
      state: io.state,
      config: ctx.config,
      countTokens: ctx.countTokens,
    });
    const nothingToCompress = contextRanges.compressible.length === 0;
    // Production 2026-11-09 mega-turn incident: the funnel can zero out BELOW
    // the "nothing compressible" level — segments exist and hold messages, but
    // every island dies at the merge gate or the screen, and the host only
    // sees recommendedRanges=[] while its own message-level diagnostic still
    // counts collectible material ("collectible>0 yet ranges=0" was
    // undiagnosable from the host side for a full night). Warn (budgeted)
    // with the stage-by-stage numbers so the killing stage is named directly.
    // #7791: only an UNEXPLAINED zeroing is a diagnostic. When no segment clears
    // the merge gate there is nothing to advertise and "host sees no-ranges" is
    // the correct, everyday outcome of a short conversation — warning there made
    // every ordinary turn of every short session emit an [acp-kernel] line (the
    // field report: the pi TUI printed it several times per user turn). The
    // incident this channel exists for is the opposite shape: units that DID
    // clear the gate and then died at the screen.
    if (mergedUnits.length > 0 && recommendedRanges.length === 0) {
      const segMsgs = contextRanges.compressible.reduce((s, r) => s + r.count, 0);
      const minChars = ctx.config.compress.minCompressRange;
      const subGate = contextRanges.compressible.filter(
        (r) => (r.chars ?? r.tokens * 4) + (r.reasoningTokens ?? 0) * 4 < minChars,
      ).length;
      warnScreenDrop(
        warn,
        `funnel zeroed with material present: segments=${contextRanges.compressible.length} (${segMsgs} msgs, ${subGate} below ${minChars}-char merge gate) → ${mergedUnits.length} merged unit(s) cleared the gate but died at screen; host sees no-ranges`,
      );
    }
    const recommendation: Recommendation = {
      contextRanges,
      recommendedRanges,
      nothingToCompress,
    };
    return { ...io, effects: { ...io.effects, recommendation } };
  },
});

const nudgeNode: PipelineNode = {
  name: "nudge-inject",
  run(io, ctx) {
    const { decision, nudge: decidedNudge } = decideNudge({
      tokenCount: ctx.tokenCount,
      tokenCountSource: ctx.tokenCountSource,
      config: ctx.config,
      state: io.state,
      messages: io.messages,
      recommendation: io.effects.recommendation,
      countTokens: ctx.countTokens,
    });

    let stamped: NudgeState = { ...decidedNudge };

    // #3674: every nudge reference is a LOW-WATER mark — it may only ride
    // DOWN with the observed token count, never up. Growth therefore always
    // measures the climb from the most recent valley, which is exactly what
    // the flat cadence wants. A transitional reading (a compression settling
    // over several turns: 650K -> 92K pinned at the reset, context actually
    // settles at 44K) self-corrects on the very next lower sample, instead of
    // pinning growth negative until a SINGLE drop spans a full growth
    // interval — the old event-gated re-anchor (kernel drift-reset below and
    // its host-side #1595 mirror) dead-zoned every drop that fell short of
    // the full interval, and drops of exactly interval-minus-epsilon then
    // stuck the reference at a phantom high forever (mid-band nudges silent
    // until the over-limit band).
    if (
      stamped.lastPerMessageNudgeTokens === 0 ||
      ctx.tokenCount < stamped.lastPerMessageNudgeTokens
    ) {
      stamped.lastPerMessageNudgeTokens = ctx.tokenCount;
    }
    // lastNudgeShownTokens keeps its 0-vs->0 "pending nudge" meaning but its
    // LEVEL rides down with the same rule: decideNudge keys growth to the
    // shown reference whenever it is non-zero (#478), so a stale-high shown
    // level is the same dead-zone as a stale-high baseline.
    if (
      stamped.lastNudgeShownTokens > 0 &&
      ctx.tokenCount < stamped.lastNudgeShownTokens
    ) {
      stamped.lastNudgeShownTokens = ctx.tokenCount;
    }
    // Per-tier cadence stamps ride down too, so a scale switch (an adapter
    // moving from session-tree accounting to sent-view estimation) or any
    // sustained drop re-arms every tier's growth window on the next sample —
    // a stamp above the window can no longer suppress `tokenCount -
    // lastShownByTier[t] >= growthFloor` forever; no global stamp-clear
    // event is needed. Copy-on-write: the shallow `stamped` spread above
    // still shares this object with the incoming state.
    {
      // Legacy states (and hand-built fixtures) may predate this map — degrade
      // to "nothing to lower" instead of crashing on Object.values(undefined).
      const stamps = stamped.lastShownByTier ?? {};
      let drifted = false;
      for (const stamp of Object.values(stamps)) {
        if (stamp > ctx.tokenCount) {
          drifted = true;
          break;
        }
      }
      if (drifted) {
        const lowered: Record<number, number> = {};
        for (const [tier, stamp] of Object.entries(stamps)) {
          lowered[Number(tier)] = Math.min(stamp, ctx.tokenCount);
        }
        stamped.lastShownByTier = lowered as typeof stamped.lastShownByTier;
      }
    }

    if (decision.shouldInject) {
      stamped.lastNudgeShownTokens = ctx.tokenCount;
      // Record the injected tier's own cadence baseline. Shared baseline
      // (lastNudgeShownTokens) suppresses lower-priority tiers within this
      // turn; the per-tier entry throttles re-firing of the SAME tier.
      if (decision.tier !== null) {
        stamped.lastShownByTier = {
          ...stamped.lastShownByTier,
          [decision.tier]: ctx.tokenCount,
        };
      }
      // #5698: bank the offered tier-1 mass as the compliance denominator —
      // the first applyCompression after this fire compares its harvest
      // against this number to detect a non-draining T1 channel.
      if (decision.tier === 1 && decision.breakdown) {
        stamped.lastT1FirePending = decision.breakdown.pendingT1;
      }
    }

    return {
      ...io,
      state: exitNudge(io.state, stamped),
      effects: { ...io.effects, nudge: decision },
    };
  },
};

const emergencyTruncateNode: PipelineNode = {
  name: "emergency-truncate",
  // #9235 (owner ruling 2026-12-24): the egress plane never emergency-truncates.
  // Clips rewrite mid-history bytes — a prefix-cache breaker the #3939 latch
  // could only stabilize, never undo — and reclaim on this plane is fold's
  // job (boundary-preserving, ledger-sanctioned). True overflow surfaces
  // upstream and the host force-refolds (overflowRefold). Non-egress planes
  // keep the node unchanged. Two levers, one ruling: egressPlaneOn (the main
  // lane + the fold booking — which also arm the assignRefs tripwires) and
  // emergencyTruncateDisabled (node-only — for plane feeds not stamped at
  // source, where arming would #9029-throw: the round-2 re-render).
  enabled:
    (_io, ctx) =>
      ctx.config.egressPlaneOn !== true &&
      ctx.config.emergencyTruncateDisabled !== true,
  run(io, ctx) {
    const usage =
      ctx.config.modelContextLimit > 0
        ? ctx.tokenCount / ctx.config.modelContextLimit
        : 0;
    const prevStreak = io.state.terminalStreak ?? 0;
    // #3939 ③/#3691: replay latched clips BEFORE the watermark check. The
    // decision to clip was made once at the watermark; re-evaluating it every
    // turn against a fluctuating estimate flips the same bytes full↔clipped —
    // a mid-history rewrite on every request (prefix-cache breaker). Refs are
    // content-bound, so an edited message misses its entry and re-judges from
    // scratch; entries whose messages left the view retire; the whole latch
    // resets on the next successful fold (applyCompression).
    const storedLatch = io.state.emergencyTruncateLatch ?? [];
    // BLOCKED is shared by protected messages, not a message identity (#5101).
    const latch = storedLatch.filter((entry) => entry.ref !== BLOCKED_REF);
    const liveRefs = new Set<string>();
    // #9160: liveness is judged on the FULL view — on the incremental pass
    // `ctx.ledgerView` carries the ledger seed, whose messages did NOT leave
    // the view (they moved to the seed), so their latch entries survive.
    // Truncation decisions still run on `io.messages` (the tail): re-clipping
    // seed bytes would rewrite frozen ledger rows. This is the one node the
    // issue table classifies FULL while the incremental phase runs it on the
    // tail — deliberate: under ledger authority, re-clipping the seed is the
    // unsafe direction (it rewrites frozen bytes). Full pass: ledgerView is
    // unset → io.messages, byte-identical.
    for (const m of ctx.ledgerView ?? io.messages) {
      const ref = io.state.messageRefs.byRaw[m.id];
      if (ref !== undefined && ref !== BLOCKED_REF) liveRefs.add(ref);
    }
    const latchLive = latch.filter((e) => liveRefs.has(e.ref));
    let messages = io.messages;
    let replaySaved = 0;
    if (latch.length > 0) {
      const byRef = new Map(latch.map((e) => [e.ref, e.text]));
      messages = io.messages.map((m) => {
        const ref = io.state.messageRefs.byRaw[m.id];
        const clipped =
          ref !== undefined && ref !== BLOCKED_REF ? byRef.get(ref) : undefined;
        if (clipped === undefined || clipped === m.text) return m;
        replaySaved += Math.max(
          0,
          ctx.countTokens(m.text ?? "") - ctx.countTokens(clipped),
        );
        return { ...m, text: clipped };
      });
    }
    if (usage < ctx.config.truncate.threshold) {
      if (storedLatch.length === 0 && prevStreak === 0) return io;
      return {
        ...io,
        messages,
        state: {
          ...io.state,
          terminalStreak: 0,
          emergencyTruncateLatch:
            latchLive.length > 0 ? latchLive : undefined,
        },
      };
    }
    const trunc = truncateLargeToolOutputs(
      messages,
      // Account for replayed clips: they already shrank the real request;
      // charging their tokens again would over-truncate fresh candidates.
      Math.max(0, ctx.tokenCount - replaySaved),
      ctx.config,
      ctx.countTokens,
      {
        protectRecentMessages: ctx.config.preserveRecentMessages,
        includeTextMessages: true,
      },
    );

    // Terminal-floor detection (#300): usage at/above the last-resort
    // threshold while NO tier can reclaim the benefit floor AND truncation
    // saved nothing means the irreducible floor exceeds the limit — no
    // kernel-side action can bring this session back under it. Track a
    // streak so one noisy turn doesn't declare terminality; N consecutive
    // stuck events emit the escape signal for the host to surface once.
    const nudge = io.effects.nudge;
    const minBenefit = nudge?.breakdown.minPressureBenefit ?? 0;
    const maxPending = nudge?.breakdown.maxPending ?? 0;
    const noViableCompression =
      nudge !== undefined &&
      (minBenefit > 0 ? maxPending < minBenefit : maxPending <= 0);
    const stuck = noViableCompression && trunc.savedTokens <= 0;
    const streak = stuck ? prevStreak + 1 : 0;
    const escapeAfter = ctx.config.truncate.terminalEscapeAfter ?? 3;
    const triggered = stuck && escapeAfter > 0 && streak >= escapeAfter;

    const effects: NodeEffects = {
      ...io.effects,
      truncatedCount: trunc.truncatedCount,
    };
    if (trunc.savedTokens <= 0) {
      effects.truncationSkipped =
        trunc.candidatesFound === 0
          ? `emergency-truncate ran at ${Math.round(usage * 100)}% usage but found no truncatable content (no oversized tool-result or text message outside the last ${ctx.config.preserveRecentMessages} messages)`
          : `emergency-truncate found ${trunc.candidatesFound} candidate(s) at ${Math.round(usage * 100)}% usage but none were large enough to save tokens`;
    }
    if (triggered) {
      effects.terminalEscape = {
        message: `Usage at ${Math.round(usage * 100)}% (${ctx.tokenCount}/${ctx.config.modelContextLimit} tokens) persists with nothing compressible above the benefit floor and no truncatable content: compression cannot reduce this context below the limit. Start a new session or use native compaction.`,
        usage,
        tokenCount: ctx.tokenCount,
        modelContextLimit: ctx.config.modelContextLimit,
        stuckEvents: streak,
      };
    }
    // #3939 ③: fold this pass's clips into the latch (replacing any same-ref
    // entry) so later turns replay them byte-identically. Bounded so a long
    // session cannot grow the persisted state without limit; the oldest
    // entries drop first.
    const clips: EmergencyTruncateLatchEntry[] = [];
    for (const id of trunc.truncatedIds ?? []) {
      const ref = io.state.messageRefs.byRaw[id];
      const clippedMsg = trunc.messages.find((m) => m.id === id);
      if (
        ref !== undefined &&
        ref !== BLOCKED_REF &&
        clippedMsg?.text !== undefined
      ) {
        clips.push({ ref, text: clippedMsg.text });
      }
    }
    const clipRefs = new Set(clips.map((c) => c.ref));
    const nextLatch = [
      ...latchLive.filter((e) => !clipRefs.has(e.ref)),
      ...clips,
    ];
    if (nextLatch.length > MAX_TRUNCATE_LATCH) {
      nextLatch.splice(0, nextLatch.length - MAX_TRUNCATE_LATCH);
    }
    return {
      ...io,
      messages: trunc.messages,
      state: {
        ...io.state,
        terminalStreak: streak,
        emergencyTruncateLatch:
          nextLatch.length > 0 ? nextLatch : undefined,
      },
      effects,
    };
  },
};

interface SingleRangeInput {
  spec: {
    startRef: string;
    endRef: string;
    summary: string;
    topic?: string;
    compressCallId?: string;
    summaryMaxChars?: number;
  };
  messages: CoreMessage[];
  state: CompressionState;
  runId: string;
  config: Config;
  protectedMessageIds?: Set<string>;
  countTokens: (text: string) => number;
  preExistingCoverage: Set<string>;
  /** #5894: the caller's batch-level FLOOR check already covered this summary
   *  (multi-candidate batch met minSummaryLength in TOTAL) — waive the
   *  per-range min; EMPTY + MAX stay enforced. */
  minFloorCovered?: boolean;
  /** Wall-clock millis for block createdAt (threaded from compressPure). */
  now: number;
}

interface SingleRangeOutcome {
  tokens: number;
  warnings: string[];
  /** #4521: set when the range resolved legally but folded nothing (all
   *  content already covered, or entirely inside the protected zone). The
   *  caller counts zero blocks and records the warning instead of rejecting
   *  the batch — an idempotent resubmit is success-shaped, not a failure. */
  noop?: boolean;
}

function applySingleRange(input: SingleRangeInput): SingleRangeOutcome {
  const warnings: string[] = [];
  // #3236: the pre-block sequence runs as ONE shared projection
  // (unit-projection.ts) that the recommendation side screens with — same
  // definition for advertise and execute; fatal errors are thrown verbatim.
  // #8434: apply builds the SAME shared the screen uses (real covered set +
  // the production countTokens), so turn-aligned steer classification no
  // longer drifts between advertise and execute. For non-turnAligned
  // configs every shared field is value-identical to the old inline path.
  const projection = projectUnit({
    messages: input.messages,
    state: input.state,
    config: input.config,
    startRef: input.spec.startRef,
    endRef: input.spec.endRef,
    preExistingCoverage: input.preExistingCoverage,
    protectedMessageIds: input.protectedMessageIds,
    shared: buildProjectionShared(
      input.messages,
      input.state,
      input.config,
      input.countTokens,
    ),
    warnings,
  });
  if (projection.fatal) {
    // #4521: a range that lies ENTIRELY inside the protected zone is a legal
    // no-op, not a failure — the model aimed at the newest tail (exactly the
    // messages it just produced) and there is nothing it may fold there.
    // Rejecting it sent retry loops back into the same zone (live incident:
    // four consecutive zone refusals in session 01a18a4d, 20:09). The
    // recommendation side still demotes zone fatals to gaps, so advertised
    // ranges never point here (#3236 unchanged).
    if (projection.fatal.kind === "zone") {
      const highest = highestUsedIndex(input.state.messageRefs);
      return {
        tokens: 0,
        warnings: [
          `Range ${input.spec.startRef}..${input.spec.endRef} folded nothing — it lies entirely inside the protected zone (the last ${input.config.preserveRecentMessages} messages and/or the most recent user message), which always stays visible. Nothing failed; do not resend this range. Session highest allocated ref is ${highest > 0 ? indexToRef(highest) : "none"} — target older ranges only.`,
        ],
        noop: true,
      };
    }
    // #7596: the integrity withdrawal (a visible tool-call must keep its
    // reasoning run and its results) removed EVERY message of this fresh fold
    // — the range sits astride the protected-zone boundary and the kernel
    // keeps the whole turn intact rather than folding a split turn. Before
    // this the fatal threw and the ATOMIC batch contract rolled back sibling
    // ranges that would have folded fine; the model re-sent the same batch
    // (full context re-read every time) until the breaker fired. Like the
    // zone fatal above it is now a legal no-op: siblings still fold, and the
    // warning points the model at older ranges instead of a guaranteed
    // re-failure. Merge split fatals never carry `degradable` and still throw.
    if (projection.fatal.kind === "split" && projection.fatal.degradable) {
      const highest = highestUsedIndex(input.state.messageRefs);
      // Cause-aware remedy: a turn/pair split is cured by keeping the turn out
      // of the fold (or waiting for it to age out of the protected zone), but a
      // pure assistant-run merge is not — aging does not help; the two turns
      // simply must not share a fold without a visible separator between them.
      const turnOrPair = projection.splitTurnCount > 0 || projection.splitPairCount > 0;
      // splitRunCount is only bumped when a separator is *picked* to keep two
      // runs apart, not when the whole fold is withdrawn. A degradable no-op
      // always implies >=1 withdrawal, and the only withdrawal that bumps no
      // counter is the INV3 full withdrawal (needsFullWithdrawal) - which is
      // by definition an assistant-run merge. So a run-merge cause shows up
      // here as splitRunCount>0 (separator picked) OR no turn/pair cause at
      // all (full withdrawal).
      const runMerge = projection.splitRunCount > 0 || !turnOrPair;
      const gate = [
        turnOrPair ? "keeps every visible tool call's reasoning run and its results together" : null,
        runMerge ? "keeps the two assistant turns separated" : null,
      ]
        .filter((s): s is string => s !== null)
        .join(", and ");
      const wouldBreak = [
        turnOrPair ? "split that turn at the protected-zone boundary" : null,
        runMerge ? "merge two assistant runs" : null,
      ]
        .filter((s): s is string => s !== null)
        .join(" or ");
      const remedy = turnOrPair
        ? "it cannot fold until the whole turn ages out of the protected zone"
        : "the two assistant turns cannot share a fold — fold a range that keeps them apart";
      return {
        tokens: 0,
        warnings: [
          `Range ${input.spec.startRef}..${input.spec.endRef} folded nothing — the integrity gate ${gate}, and folding this range would ${wouldBreak}, so the range was withdrawn in full instead of split. Nothing failed; do not resend this range as-is — ${remedy}. Session highest allocated ref is ${highest > 0 ? indexToRef(highest) : "none"} — target older ranges only.`,
        ],
        noop: true,
      };
    }
    throw projection.fatal.error;
  }
  const {
    filteredIds,
    consumedBlockIds,
    boundaryKeptBlockIds,
    effectiveMessageIds,
    outputTier,
    isBlockBoundary,
  } = projection;

  // #5765 retire: consuming a retired block would re-summarize its material
  // into the new parent's RESIDENT summary and flip the block inactive —
  // acp_restore would then reject it forever, breaking the rollback
  // guarantee. Refuse the range; the model excludes the id or restores first.
  const retiredConsumed = consumedBlockIds.filter(
    (id) => blockById(input.state, id)?.retired === true,
  );
  if (retiredConsumed.length > 0) {
    throw new Error(
      `Range ${input.spec.startRef}..${input.spec.endRef} would consume retired block(s) ${retiredConsumed.join(", ")} — their summaries are out of the resident view by explicit user decision. Re-target the range excluding them, or call acp_restore({ blockId }) first if they should be foldable again.`,
    );
  }

  // Livelock guard (billion-context-pi#199): a message-ref range whose entire
  // content is already owned by active block(s) — its raw ids are all covered
  // or dropped as protected tool pairs — resolves with zero NEW direct
  // messages. Creating a block here would be an empty same-tier rewrite
  // (directMessageIds: []) that still reports blocksCreated>0: fake success.
  // The caller's view does not change, so a model driven by that report
  // repeats the identical call forever. Promote/merge must go through
  // explicit block-boundary refs (bN..bM) instead.
  if (
    !isBlockBoundary &&
    filteredIds.length === 0 &&
    consumedBlockIds.length > 0
  ) {
    const first = consumedBlockIds[0]!;
    const last = consumedBlockIds[consumedBlockIds.length - 1]!;
    // #4521: full-log hosts resolve covered spans as "ok" (never classified
    // consumed), so an idempotent resubmit of an already-folded range used to
    // land HERE and reject the whole batch ("Batch rejected before folding any
    // range") — the dominant retry-loop driver on pi/plugin sessions. A
    // covered span with nothing new is a no-op success: zero blocks, zero
    // errors, one warning that names the covering blocks and how to rewrite
    // them if that was the intent.
    return {
      tokens: 0,
      warnings: [
        `Range ${input.spec.startRef}..${input.spec.endRef} folded nothing — every message in it is already covered by active block(s) ${consumedBlockIds.join(
          ", ",
        )}. Nothing failed and nothing needed redoing; do not resend this range. To rewrite or merge those blocks, reference them by block ID (${first}..${last}) instead.`,
      ],
      noop: true,
    };
  }

  validateCompressionRange(input);

  if (filteredIds.length === 0 && consumedBlockIds.length === 0) {
    // #4521: everything in the range was dropped by content filters
    // (protected tool pairs, media, …) with no zone hit and no consumed
    // blocks — same idempotent no-op class as the two above, so the batch is
    // not poisoned by it. #5919: the projection may have carried a specific
    // reason (e.g. a merge skipped because its turn cannot be closed now) —
    // surface those before the generic explanation.
    const highest = highestUsedIndex(input.state.messageRefs);
    // Every resolvable message in the range is covered by an active block
    // that is not fully inside the range — a same-batch sibling that claimed
    // the seam tool pair, or a pre-existing block straddling the range edge.
    // Name that class instead of the generic "protected or filtered" one.
    // The wording must NOT claim same-batch involvement: the pre-existing
    // straddling case lands here too, with no block created in this batch.
    const allCovered =
      (effectiveMessageIds.size > 0 &&
        [...effectiveMessageIds].every((id) => input.preExistingCoverage.has(id))) ||
      // #7770: the auto-split may have emptied effectiveMessageIds by stripping
      // the kept higher-tier block's coverage — that range IS the "already
      // covered by active block(s)" class, not "protected or filtered".
      (effectiveMessageIds.size === 0 && boundaryKeptBlockIds.length > 0);
    return {
      tokens: 0,
      warnings: [
        ...warnings,
        allCovered
          ? `Range ${input.spec.startRef}..${input.spec.endRef} folded nothing — every message in it is already covered by active block(s). Nothing failed; do not resend this range. To rewrite or merge those blocks, reference them by block ID instead.`
          : `Range ${input.spec.startRef}..${input.spec.endRef} folded nothing — all of its content is protected or filtered (protected tool calls/results, media, or the recent-message zone), which always stays visible. Nothing failed; do not resend this range. Session highest allocated ref is ${highest > 0 ? indexToRef(highest) : "none"}.`,
      ],
      noop: true,
    };
  }

  let compressedTokens = 0;
  for (const id of filteredIds) {
    const message = input.messages.find((entry) => entry.id === id);
    compressedTokens += message
      ? countMessageTokens(message, input.countTokens)
      : 0;
  }
  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    if (consumed) {
      compressedTokens += input.countTokens(consumed.summary);
    }
  }

  // #5620: ref-recoverable media folded here keeps its re-access handles in
  // the stored summary — appended mechanically (never model discretion; on
  // the wire a URL part is often invisible to the summarizer), and carried
  // forward from consumed blocks so merges/distillations drop none.
  const foldMediaRefs = collectFoldMediaRefs(
    filteredIds.map((id) => input.messages.find((entry) => entry.id === id)),
    consumedBlockIds.map((id) => blockById(input.state, id)),
  ).map(scrubLoneSurrogates);

  const blockId = allocateBlockId(input.state);
  // #4316 layer 3 / #9120: resolve the fold's ledger coverage ranges before
  // constructing the block. The claim is recorded only when it is EXACT —
  // see resolveCoverageRanges.
  const coveredRanges = resolveCoverageRanges(
    filteredIds.map((id) => input.messages.find((entry) => entry.id === id)),
    consumedBlockIds.map((id) => blockById(input.state, id)),
  );
  // #8015 / #9883: the recorded span must be the block's ACTUAL coverage, not
  // the requested range. An auto-split strips the kept higher-tier block's ids
  // (#8015) and an integrity withdrawal / carrier exclusion strips the
  // leading/trailing residue (#9883) — in both cases the requested refs span
  // messages the block does not own. Persisting the request made the nudge/receipt
  // block-map claim coverage that contradicts the compressible-ranges list: the
  // withdrawn residue stays visible and compressible, yet the block-map said it
  // was already inside the block, so the model saw a self-contradictory nudge and
  // re-folded the residue in circles. Record the covered frontier for every RAW
  // message fold (an untouched fold's frontier equals the requested refs, so it is
  // unchanged). Block-boundary distillation (bN..bM) keeps its block-ID specs:
  // resolveBlockSpan derives their m-ref span from effectiveMessageIds. The
  // requested range is preserved separately (requestedStartRef/requestedEndRef)
  // for foreign-carrier identity matching (#2970), which keys on the requested range.
  const isRawMessageRange =
    refToIndex(input.spec.startRef) !== null &&
    refToIndex(input.spec.endRef) !== null;
  const coveredRefs =
    boundaryKeptBlockIds.length > 0 || isRawMessageRange
      ? [...effectiveMessageIds]
          .map((id) => refForRaw(input.state.messageRefs, id))
          .filter((ref): ref is string => ref !== null && ref !== BLOCKED_REF)
          .sort((a, b) => (refToIndex(a) ?? 0) - (refToIndex(b) ?? 0))
      : [];
  const ledgerStartRef =
    coveredRefs.length > 0 ? coveredRefs[0]! : input.spec.startRef;
  const ledgerEndRef =
    coveredRefs.length > 0
      ? coveredRefs[coveredRefs.length - 1]!
      : input.spec.endRef;
  const block: CompressionBlock = {
    blockId,
    runId: input.runId,
    tier: outputTier,
    topic: input.spec.topic,
    summary: appendMediaRefsSection(input.spec.summary, foldMediaRefs),
    directMessageIds: filteredIds,
    effectiveMessageIds: [...effectiveMessageIds],
    directBlockIds: [...consumedBlockIds],
    compressedTokens,
    createdAt: input.now,
    survivedCount: 0,
    generation: "young",
    active: true,
    compressCallId: input.spec.compressCallId,
    startRef: ledgerStartRef,
    endRef: ledgerEndRef,
    requestedStartRef: input.spec.startRef,
    requestedEndRef: input.spec.endRef,
    ...(coveredRanges && coveredRanges.length > 0
      ? { coveredRanges }
      : {}),
  };
  input.state.blocks.push(block);

  for (const consumedId of consumedBlockIds) {
    const consumed = blockById(input.state, consumedId);
    // A fold retires only blocks of a STRICTLY lower tier than its output.
    // Raw folds (message ranges, outputTier 1) therefore never retire
    // same-tier blocks: an overlapping re-fold lets the old block stay active
    // (coverage may coexist) instead of swallowing it — the recommender should
    // not propose overlapping ranges, this is the executor backstop.
    // Higher-tier distillations (outputTier = targetTier + 1) still retire the
    // lower-tier blocks they distill from, so "t2 retires t1" is unchanged.
    if (consumed && consumed.tier < outputTier) consumed.active = false;
  }

  return { tokens: compressedTokens, warnings };
}

/**
 * #4316 layer 3 / #9120: compute a fold's unified-ledger coverage claim from
 * its direct (folded) messages and consumed blocks. Returns the merged
 * range list ONLY when the claim is exact:
 *   - every direct message carries an integer ledgerSeq stamp;
 *   - every consumed block carries its own ranges (coveredRangesOf);
 *   - merging the resulting segments (direct seq points + consumed ranges,
 *     overlaps/adjacency merged) yields the EXACT union the fold covers.
 * #9120: holes are FIRST-CLASS — a protected message inside the fold range
 * is a gap between segments and simply stays a gap (the retired single
 * [startSeq, endSeq] interval could not express a hole, so any hole used to
 * void the whole claim and the id path — fragile to id churn — stayed
 * authoritative). Never guessed: an unstamped message or an unbounded
 * consumed block voids the claim entirely (undefined).
 */
function resolveCoverageRanges(
  directMessages: Array<CoreMessage | undefined>,
  consumedBlocks: Array<CompressionBlock | undefined>,
): CoverageRange[] | undefined {
  const segments: CoverageRange[] = [];
  for (const message of directMessages) {
    if (
      !message ||
      typeof message.ledgerSeq !== "number" ||
      !Number.isInteger(message.ledgerSeq)
    ) {
      return undefined; // unstamped direct traffic — never guess
    }
    segments.push({ start: message.ledgerSeq, end: message.ledgerSeq });
  }
  for (const consumed of consumedBlocks) {
    if (!consumed) return undefined; // missing consumed block — never guess
    const ranges = coveredRangesOf(consumed);
    if (ranges.length === 0) {
      return undefined; // unbounded consumed block (or legacy) — never guess
    }
    segments.push(...ranges);
  }
  if (segments.length === 0) return undefined;
  segments.sort((a, b) => a.start - b.start || a.end - b.end);
  // Merge adjacent/overlapping segments; holes stay as segment breaks — the
  // union of the returned ranges is exactly the covered set (#9120).
  const merged: CoverageRange[] = [{ ...segments[0]! }];
  for (const segment of segments.slice(1)) {
    const last = merged[merged.length - 1]!;
    if (segment.start <= last.end + 1) {
      // Adjacent or overlapping — merge (overlap can only shrink the union,
      // keeping the claim exact).
      if (segment.end > last.end) last.end = segment.end;
    } else {
      merged.push({ ...segment });
    }
  }
  return merged;
}

function validateCompressionRange(input: SingleRangeInput): void {
  const cfg = input.config.compress;
  validateSummaryLength(input.spec, cfg, {
    skipMin: input.minFloorCovered === true,
  });

  // #4521: the empty-range case (no direct messages, no consumed blocks)
  // moved to the caller as an idempotent NO-OP outcome — see applySingleRange.
  // Throwing here rejected whole batches for ranges that were legal but had
  // nothing left to fold.
}

// #6730: the three direction-distinct summary-length failures. The batch
// rejection message must advise in the SAME direction as the failure that
// fired — a "too short" summary must be told to GROW, never "shorten to fit
// its cap". The old single generic string said "shorten or split ... to fit
// its cap" for EVERY length failure, so a too-short summary got advice that
// made it shorter, and the model retried into a guaranteed-fail loop (full
// context re-read each time) until the circuit breaker fired.
type SummaryLengthKind = "empty" | "tooShort" | "tooLong";

// The guarded-file subset (verif/subset-guard.ts) excludes class declarations
// and non-NEWABLE `new` targets, so this is a plain-Error factory plus a type
// guard instead of a class — same shape and messages, no class.
type SummaryLengthError = Error & { kind: SummaryLengthKind };

function summaryLengthError(kind: SummaryLengthKind, message: string): SummaryLengthError {
  const error = new Error(message) as SummaryLengthError;
  error.name = "SummaryLengthError";
  error.kind = kind;
  return error;
}

function isSummaryLengthError(error: unknown): error is SummaryLengthError {
  if (!(error instanceof Error) || error.name !== "SummaryLengthError") return false;
  const kind = (error as SummaryLengthError).kind;
  return kind === "empty" || kind === "tooShort" || kind === "tooLong";
}

/** Build the batch-rejection remediation text from the set of failure
 *  directions actually present. Each direction gets advice pointing the SAME
 *  way its validation failed; the "drop the range" exit is always offered. */
function lengthRemediation(kinds: Set<SummaryLengthKind>): string {
  const parts: string[] = [];
  if (kinds.has("tooShort") || kinds.has("empty")) {
    parts.push(
      "expand each too-short/empty summary until it reaches its minimum — write out the key information the range actually contains (do NOT shorten it)",
    );
  }
  if (kinds.has("tooLong")) {
    parts.push("shorten or split each too-long summary to fit its cap");
  }
  return `Fix it and resend the whole batch: ${parts.join("; and ")}; or drop the offending range(s) and resend only the rest that validate.`;
}

function validateSummaryLength(
  spec: { summary: string; summaryMaxChars?: number },
  cfg: Config["compress"],
  opts: { skipMin?: boolean } = {},
): void {
  const summary = spec.summary?.trim() ?? "";

  if (summary.length === 0) {
    throw summaryLengthError(
      "empty",
      "Summary is empty — provide a meaningful summary of the compressed range.",
    );
  }

  // #5894: skipMin — the caller judged the FLOOR at batch level (multi-candidate
  // total); EMPTY + MAX below stay enforced, only the per-range min is waived.
  if (
    !opts.skipMin &&
    cfg.minSummaryLength > 0 &&
    summary.length < cfg.minSummaryLength
  ) {
    throw summaryLengthError(
      "tooShort",
      `Summary too short (${summary.length} chars, min ${cfg.minSummaryLength}). The summary must capture the compressed range's key information.`,
    );
  }

  const effectiveMax = spec.summaryMaxChars ?? cfg.maxSummaryLength;
  if (effectiveMax > 0 && summary.length > effectiveMax) {
    throw summaryLengthError(
      "tooLong",
      `Summary too long (${summary.length} chars, max ${effectiveMax}). Strip noise — keep critical paths, decisions, errors, and code references. Or pass summaryMaxChars to increase the limit — don't lose critical info just to fit.`,
    );
  }
}

/**
 * THE NUDGE BARRIER (#9689) — mirrors enterCompression/exitCompression for the
 * nudge sub-object. `enterNudge` is the read endpoint (the pure decision layer
 * sees ONLY this NudgeState view); `exitNudge` is the write endpoint (the
 * execution layer stamps the view and writes it back as a fresh state). The
 * decision layer (decideNudge) never mutates state — it computes the next
 * NudgeState and returns it; the producer side lives in nudgeNode.
 */
export function enterNudge(state: CompressionState): NudgeState {
  return state.nudge;
}

export function exitNudge(
  state: CompressionState,
  nudge: NudgeState,
): CompressionState {
  return { ...state, nudge };
}

/** decideNudge is pure: it returns the decision AND the next nudge view (it
 *  never mutates the incoming state). The execution layer (nudgeNode) owns
 *  stamping / injection and writes the result back via exitNudge. */
export interface NudgeDecisionResult {
  decision: NudgeDecision;
  nudge: NudgeState;
}

interface NudgeInput {
  tokenCount: number;
  tokenCountSource?: "usage" | "estimate";
  config: Config;
  state: CompressionState;
  messages: CoreMessage[];
  recommendation?: Recommendation;
  countTokens: (t: string) => number;
}

function resolveAdaptiveGrowth(
  modelContextLimit: number,
  nudge: NudgeConfig,
): number {
  if (!modelContextLimit || modelContextLimit <= 0) return nudge.growthFloor;
  return Math.min(
    nudge.growthCap,
    Math.max(
      nudge.growthFloor,
      Math.round(modelContextLimit * nudge.growthRatio),
    ),
  );
}

/** Minimum reclaimable tokens for a pressure-band nudge to be worth injecting.
 *  A sub-threshold rewrite (e.g. re-distilling a 232-token summary at near-
 *  equal size) resets the nudge baselines on success, re-arming the still-hot
 *  band next turn — a zero-yield loop (#198). Scales with the window so an
 *  inflated host tokenCount can never make a tiny pending look actionable:
 *  max(5000, round(limit × 0.01)); explicit 0 restores legacy any-pending. */
function resolveMinPressureBenefit(
  modelContextLimit: number,
  nudge: NudgeConfig,
): number {
  return (
    nudge.minPressureBenefitTokens ??
    Math.max(5000, Math.round(modelContextLimit * 0.01))
  );
}

/** #10215: HARD overflow = usage >= 100% of the judging window. The single
 *  signal shared by the nudge min-benefit bypass (4a), the recommend merge-gate
 *  sub-threshold reclaim (problem 3), pendingByTier's effective filter, and the
 *  apply-side size gate — so an orphaned fragment is offered AND folded on the
 *  same condition (no advertise/reject loop). Judged against bandBaseLimit (the
 *  unreserved window, #8153) exactly like decideNudge's usage. */
export function isHardOverflow(config: Config, tokenCount: number): boolean {
  const bandBase = config.bandBaseLimit ?? config.modelContextLimit;
  return bandBase > 0 && tokenCount / bandBase >= 1.0;
}

/** Compressible amount for each tier. T1 = EFFECTIVE merged-range tokens —
 *  only ranges whose real char count >= minCompressRange count (avoids
 *  inflation from fragmentation; matches the apply-side gate, which counts
 *  raw `msg.text.length`, so a nudge never offers a range the kernel would
 *  atomically reject — see CompressibleRange.chars); T2 = total summary
 *  tokens of all active tier-1 blocks; T3 = total summary tokens of all
 *  active tier-2 blocks. */
function pendingByTier(
  state: CompressionState,
  recommendation: Recommendation | undefined,
  countTokens: (t: string) => number,
  minCompressRange: number,
  /** #10215 problem 3: at hard overflow the recommend side emits sub-threshold
   *  orphaned fragments; count them here too (skip the minCompressRange filter)
   *  so pendingT1 reflects what the nudge actually offers — otherwise the floor
   *  stays invisible (T1 effective 0) and the reclaim never fires. */
  hardOverflow = false,
): Record<number, { pending: number; targetBlocks: CompressionBlock[] }> {
  const out: Record<
    number,
    { pending: number; targetBlocks: CompressionBlock[] }
  > = {};
  const merged = recommendation?.recommendedRanges ?? [];
  // #10284: the benefit floor measures RECLAIMABLE mass = visible chars PLUS
  // the reasoning sidecar (reasoningTokens*4). A reasoning-heavy turn carries a
  // large thinkingTokens payload but little visible text; `r.chars` (visible
  // only) judged it sub-threshold and the nudge went silent while reasoning
  // dominated the context (T1 effective 0 at usage 92–99%). Additive keeps pure
  // visible text on the real-chars caliber (#57/#70 CJK accounting unchanged).
  const effective =
    minCompressRange > 0 && !hardOverflow
      ? merged.filter(
          (r) => (r.chars ?? r.tokens * 4) + (r.reasoningTokens ?? 0) * 4 >= minCompressRange,
        )
      : merged;
  out[1] = {
    pending: effective.reduce((s, r) => s + r.tokens, 0),
    targetBlocks: [],
  };
  // #5765: retired summaries are not resident mass and their blocks are not
  // foldable targets — counting them here would nudge distillation ranges the
  // apply side refuses.
  const active = activeBlocks(state).filter((b) => !b.retired);
  const t1 = active.filter((b) => b.tier === 1);
  const t2 = active.filter((b) => b.tier === 2);
  out[2] = {
    pending: t1.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t1,
  };
  out[3] = {
    pending: t2.reduce((s, b) => s + countTokens(b.summary), 0),
    targetBlocks: t2,
  };
  return out;
}

function decideNudge(input: NudgeInput): NudgeDecisionResult {
  const { config, state, tokenCount, recommendation, countTokens } = input;
  // BARRIER in (#9689): the decision layer reads nudge state ONLY through the
  // nudge view, and never mutates it — it computes the next NudgeState and
  // returns it (NudgeDecisionResult). Stamping / injection live in nudgeNode,
  // outside this pure core.
  const nudge = enterNudge(state);
  const limit = config.modelContextLimit;
  // #8153: percentage bands judge against the UNRESERVED window when the host
  // supplies it — `modelContextLimit` may carry the output-headroom-reserved
  // judging window, which pulls every % line (70% escalation, 75% pressure)
  // down by the reservation and fires them far below the real wall.
  // Absent = legacy behavior (bands judge `modelContextLimit`).
  const bandBase = config.bandBaseLimit ?? limit;
  const usage = bandBase > 0 ? tokenCount / bandBase : 0;
  // #10215: hard overflow (usage >= 100%) — shared by the min-benefit bypass
  // (4a) and the sub-threshold fragment reclaim (problem 3, pendingByTier).
  const hardOverflow = usage >= 1.0;

  const nudgeGrowthTokens = resolveAdaptiveGrowth(limit, config.nudge);
  const minPressureBenefit = resolveMinPressureBenefit(limit, config.nudge);

  const overLimit = usage >= config.nudge.maxContextLimitPct;
  const emergencyOverride = usage >= config.nudge.emergencyThresholdPct;
  // High-pressure band: over maxContextLimitPct (subsumes the emergency
  // threshold). Bypasses growth gate + cadence; gated on effective pending.
  const pressure = overLimit || emergencyOverride;
  // Phantom-pressure guard: `tokenCount` above can rest on a LOCAL ESTIMATE
  // instead of a billing sample (char-bound fallback — typically while no
  // usage report has landed after an aborted turn, or after a cache-TTL
  // expiry that voided the sample-delivery window). Such readings
  // structurally overstate what will actually be billed (they measure inbound
  // bytes the rewrite view is about to drop — observed ~3x billed), and
  // firing EMERGENCY/OVER-LIMIT rewrites keyed to that meter destroys content
  // the bill never saw and burns the prefix cache. Deferring the pressure
  // action costs at most one round on reporting backends: the very next
  // request carries a fresh billing report (or a provenance-stable anchor).
  // Billed readings ("usage") and legacy callers (source omitted) keep
  // byte-identical behavior; opt out via nudge.requireUsageSampleForPressure
  // = false.
  // #5865 estimate-hold backstop: "at most one round" only holds while the
  // upstream reports usage. A backend that NEVER does (anonymous zero-
  // baseline / silent-backend sessions, #728/#553 — where the local estimate
  // is the ONLY pressure signal) would otherwise be deferred forever, one
  // estimate round after another. Track the consecutive-estimate streak in
  // NudgeState and stop deferring once it exceeds nudge.maxEstimateHoldRounds
  // (default 2): the double-ghost windows the guard exists for stay covered.
  // Starvation bound: for a usage-reporting backend the streak rarely exceeds
  // 1, so the cap is ~maxEstimateHoldRounds missed opportunities; for a
  // silent backend the streak has been accumulating since the session's
  // first round, so pressure is injected the moment it first arrives.
  const estimateHoldStreak =
    input.tokenCountSource === "estimate"
      ? (nudge.estimateHoldStreak ?? 0) + 1
      : 0;
  const maxEstimateHoldRounds = Math.max(
    0,
    Math.floor(config.nudge.maxEstimateHoldRounds ?? 2),
  );
  const pressureDeferredNoSample =
    pressure &&
    input.tokenCountSource === "estimate" &&
    config.nudge.requireUsageSampleForPressure !== false &&
    estimateHoldStreak <= maxEstimateHoldRounds;

  const baseline = nudge.lastPerMessageNudgeTokens;
  const hadPendingNudge = nudge.lastNudgeShownTokens > 0;

  const hasPendingNudge = hadPendingNudge;
  const effectiveThreshold = hasPendingNudge
    ? Math.floor(nudgeGrowthTokens / 2)
    : nudgeGrowthTokens;

  const growthReference =
    nudge.lastNudgeShownTokens > 0
      ? nudge.lastNudgeShownTokens
      : baseline > 0
        ? baseline
        : tokenCount;

  const growthFloor = Math.max(
    config.nudge.minGrowthFloor,
    config.nudge.minGrowthRatio * nudgeGrowthTokens,
  );

  const growthSinceReference = tokenCount - growthReference;

  const rec = recommendation;
  const tiers = pendingByTier(
    state,
    rec,
    countTokens,
    config.compress.minCompressRange,
    hardOverflow,
  );

  // Tier arbitration. Emergency (usage >= emergencyThresholdPct) ignores tier
  // priority and picks the tier with the MAX pending. Non-emergency defaults to
  // T1; T2/T3 override via either path: (a) COUNT — the number of active
  // lower-tier blocks reached tiers.tier2Trigger/tier3Trigger (the documented
  // block-count trigger; summaries are ~10:1 condensed so a token comparison
  // against raw pending starves), or (b) TOKEN MASS — crossed the per-tier
  // threshold AND exceeds the effective pending of every lower tier (T2 > T1
  // effective; T3 > T2 and > T1 effective). Per-tier thresholds (#2376):
  // nudge.tierGrowthTokens.{t1,t2,t3} may pin each mass trigger independently;
  // each unset tier keeps its derived default (T1 = growth step, T2/T3 = the
  // shared multiplier threshold), so absent config decides byte-identically.
  const tier2Threshold = Math.round(
    nudgeGrowthTokens * (config.nudge.tier2GrowthMultiplier ?? 1.5),
  );
  const tierThresholds: Record<CompressionTier, number> = {
    1: config.nudge.tierGrowthTokens?.t1 ?? nudgeGrowthTokens,
    2: config.nudge.tierGrowthTokens?.t2 ?? tier2Threshold,
    3: config.nudge.tierGrowthTokens?.t3 ?? tier2Threshold,
  };
  let injectedTier: CompressionTier | null = null;
  let injectedReason = "";
  let bestPending = 0;
  const t1Eff = tiers[1]?.pending ?? 0;
  const t2Pen = tiers[2]?.pending ?? 0;
  const t3Pen = tiers[3]?.pending ?? 0;
  const maxPending = Math.max(0, t1Eff, t2Pen, t3Pen);
  // #5698: the T1 channel is PROVEN non-draining — its last fire was answered
  // by a fold harvesting < STALL_HARVEST_RATIO of the offered pending
  // (#5671 treadmill: nudges offering ~450K answered by 3-6K folds, forever).
  // While set, a mass-qualified distillation tier may fire AHEAD of T1
  // (growth band) and T1 leaves the pressure-band candidate set when a
  // distill tier can pay the minimum benefit. The stall is an effectiveness
  // signal on the T1 channel — consistent with #379's "mass is the need
  // signal": it is consulted only when the distill tier's own mass ALREADY
  // qualifies. Absent the flag (eager lanes, fresh states, tiers off)
  // everything decides byte-identically.
  const t1HarvestStall =
    config.tiers.enabled && nudge.t1HarvestStall === true;
  let stallEscalated = false;
  // #8153: escalation band = [maxContextLimitPct − 0.05, maxContextLimitPct).
  // Below the pressure line the kernel is quiet (pending < growth threshold)
  // while the host's emergency nudge re-injects a GENERIC message with no
  // tier target — the standing summary mass (T2/T3 pending) is never named,
  // the model keeps doing small T1 folds, and usage oscillates in the band
  // forever (measured: 21 consecutive ESC injections, zero distills).
  const escalationBandActive =
    !pressure &&
    config.tiers.enabled &&
    usage >= config.nudge.maxContextLimitPct - 0.05 &&
    usage < config.nudge.maxContextLimitPct;
  let escalationBand = false;
  // First-sight mass bypass (#194): growthReference seeds to tokenCount when
  // no baseline exists, so a session that ARRIVES with a huge ready mass
  // (stateless full-history ingest / restored state) shows growthSinceReference
  // ≈ 0 and waits for a full floor of NEW tokens before its first compress —
  // #351 sat 934K-ready for 18 idle minutes and died ~4 min short of the floor.
  // The floor paces WITHIN a backlog; it must not gate draining one. The bypass
  // re-arms after every SUCCESSFUL compression (which clears the baseline):
  // still-in-band with ready mass over threshold keeps nudging the backlog
  // down, one compress per re-fire — no growth debt between compressions.
  // Guardrails: while the model IGNORES a nudge the shown stamp stays set, so
  // this never re-fires on an unresponsive session; a fresh session below the
  // usage band still waits, as before; and the tier branches below apply
  // unchanged.
  const firstSightMassReady =
    nudge.lastNudgeShownTokens === 0 &&
    baseline === 0 &&
    usage >= config.nudge.minContextLimitPct &&
    Math.max(t1Eff, t2Pen, t3Pen) >= nudgeGrowthTokens;
  // #5415: the #5293 abort-absorb re-anchors the growth reference to the
  // current meter, zeroing growth on every user-aborted turn. Abort-heavy
  // clients (85 absorbs in one 4.5h log) then never cross the floor and a
  // huge ready mass sits idle for hours ("growth 4450 < floor 33750, ready:
  // T1 302220"). The host banks the repeatedly-skipped MEASURED growth into
  // nudge.absorbedDebt and counts the absorbs. Debt (and the drain
  // guard below) pay ONLY once absorbCount >= 2: a SINGLE abort stays
  // byte-identically quiet as #5293 pinned — its debt may be large (one
  // abort after a long quiet stretch banks the whole interval) but it must
  // not re-fire the cadence on the user's redirect. The SECOND absorb is
  // the proof the session is abort-heavy, not redirect-polite, so the bank
  // pays into the floor like live growth and the 209-era cadence recovers.
  const absorbedDebt = nudge.absorbedDebt ?? 0;
  const absorbCount = nudge.absorbCount ?? 0;
  const repeatAbsorbs = absorbCount >= 2;
  const payableDebt = repeatAbsorbs ? absorbedDebt : 0;
  // Backlog-drain guard (#5415; same philosophy as the #194 first-sight
  // bypass — the floor paces WITHIN a backlog, it must not gate draining
  // one): when absorbs have REPEATEDLY disturbed the cadence (count >= 2),
  // no nudge is outstanding (lastNudgeShownTokens === 0 — an ignored nudge
  // keeps it set, so this never re-fires on an unresponsive session), and
  // the ready mass is at least double the T1 threshold, drain now instead
  // of idling behind the starved growth leg. Single-absorb and debt-free
  // sessions decide byte-identically: the bypass cannot touch them.
  const backlogDrainReady =
    repeatAbsorbs &&
    absorbedDebt > 0 &&
    nudge.lastNudgeShownTokens === 0 &&
    Math.max(t1Eff, t2Pen, t3Pen) >= 2 * tierThresholds[1] &&
    usage >= config.nudge.minContextLimitPct;
  const growthReady =
    firstSightMassReady ||
    backlogDrainReady ||
    growthSinceReference + payableDebt >= growthFloor;
  const t2Count = tiers[2]?.targetBlocks.length ?? 0;
  const t3Count = tiers[3]?.targetBlocks.length ?? 0;

  // Count-triggered tier distillation (#379): block COUNT is not a need
  // signal — 10:1-condensed summaries can stack 5 blocks of almost nothing
  // to reclaim, and each distillation rewrites the wire from the fold anchor
  // onward (prefix-cache loss, billion-context#1249). The count path defaults
  // OFF (tier2Trigger 1000 / tier3Trigger 2000) and fires on pure count when
  // explicitly configured — no usage gate: growth/token-mass are the need
  // signal, percentages are not (#379 deletes the #238 gate).
  const t2CountReady = t2Count >= config.tiers.tier2Trigger;
  const t3CountReady = t3Count >= config.tiers.tier3Trigger;
  // #10266 P4/P3: stranded-island backfill. A big fold leaves small old gaps;
  // once the big content is folded the total pending drops below the benefit
  // floor and the pressure nudge stops firing, stranding the gaps permanently
  // (the rid126-181 leak: 8728 tok left between b1[2,124] and b10[182,202]).
  // A compressible range entirely OLDER than the newest-covered region is a
  // gap left behind by folds — backfill it under pressure even when the total
  // pending is below the normal floor, so old islands never leak. Bounded:
  // only fires in the pressure band, only for genuinely stranded mass that
  // clears minCompressRange (the apply side would refuse anything smaller).
  const refNumOf = (ref: string | undefined): number => {
    const m = /(\d+)\s*$/.exec(ref ?? "");
    return m ? Number.parseInt(m[1]!, 10) : 0;
  };
  // #10266 review B1: use the RESOLVED m-ref span (activeBlockSpans →
  // resolveBlockSpan), not the raw stored startRef. Pure bN..bM distillation
  // blocks keep a b-ref startRef; refNumOf("b9")=9 would conflate block numbers
  // with message numbers (false-stranded / missed-stranded). activeBlockSpans
  // derives the m-span from effectiveMessageIds for those blocks.
  const newestCoveredStart = activeBlockSpans(state).reduce(
    (mx, s) => Math.max(mx, refNumOf(s.startRef)),
    0,
  );
  const strandedRanges = (recommendation?.recommendedRanges ?? []).filter(
    (r) => newestCoveredStart > 0 && refNumOf(r.endRef) < newestCoveredStart,
  );
  const strandedT1Mass = strandedRanges.reduce((s, r) => s + r.tokens, 0);
  // #10266 review A1: minCompressRange is a CHAR threshold — the apply gate
  // sums raw chars (evaluateCompressRangeGate totalRangeChars) and the T1
  // effective filter uses (r.chars ?? r.tokens*4). Compare stranded mass in
  // CHARS so the backfill offers exactly what the apply side would accept; a
  // token comparison was ~4x too strict and left [5000 chars, 5000 tok) gaps
  // stranded (the leak class only partially closed).
  const strandedChars = strandedRanges.reduce(
    (s, r) => s + (r.chars ?? r.tokens * 4) + (r.reasoningTokens ?? 0) * 4,
    0,
  );
  const strandedBackfillReady =
    config.compress.minCompressRange > 0 &&
    strandedChars >= config.compress.minCompressRange &&
    usage >= config.nudge.minContextLimitPct;
  if (pressure) {
    // High pressure: pick the tier with the MAX pending so pressure can route
    // to distillation when that reclaims the most tokens. Gated on effective
    // pending (real chars >= minCompressRange for T1) so we never offer ranges
    // the kernel would atomically reject. emergency vs over-limit only
    // changes the reason label/voice; truncate.threshold remains the
    // independent last resort when there is genuinely nothing to compress.
    // #5698: with the T1 channel proven non-draining, max-pending would just
    // re-select the tier that demonstrated it cannot deliver (T1 447K pending,
    // 3-6K per nudge) — take T1 out of the running when a distill tier can pay
    // the minimum benefit, so pressure routes to the channel that works.
    const candidates: CompressionTier[] = [];
    if (!(t1HarvestStall && Math.max(t2Pen, t3Pen) >= minPressureBenefit)) {
      candidates.push(1);
    }
    if (config.tiers.enabled) {
      candidates.push(2, 3);
    }
    let best: CompressionTier | null = null;
    for (const t of candidates) {
      const p = tiers[t]?.pending ?? 0;
      if (p > bestPending) {
        bestPending = p;
        best = t;
      }
    }
    // Minimum-benefit gate (#198): a sub-threshold pending can never look
    // actionable, no matter how hot the band is — otherwise every "success"
    // resets the baselines and the same EMERGENCY nudge re-injects each turn.
    // #10215 problem 4a: at HARD overflow (usage >= 100% of the window) the
    // min-benefit gate is bypassed. The context is already over the window, so
    // even a sub-threshold reclaim must fire instead of letting the session
    // explode in silence (the incident: EMERGENCY 140% with T2 3250 < 5000 was
    // suppressed). emergencyOverride only relabels; hardOverflow is the escape.
    // #10266 P4: a stranded-island backfill targets T1 (the gaps are raw
    // messages) even when the max-pending tier would route to distillation or
    // the total pending is below the benefit floor. Only in the backfill-only
    // case (below floor, not hard overflow) — normal pressure routing unchanged.
    const backfillOnly =
      strandedBackfillReady && !hardOverflow && bestPending < minPressureBenefit;
    if (backfillOnly) {
      best = 1;
    }
    if (
      best !== null &&
      (bestPending >= minPressureBenefit || hardOverflow || strandedBackfillReady) &&
      // #10215 Finding7: hard overflow overrides the estimate-grade hold too —
      // an over-window context must not wait out the (bounded) estimate-hold
      // streak before the escape nudge fires (matches the "hard-overflow
      // backstop unaffected" contract on the deferred-pressure reason below).
      (!pressureDeferredNoSample || hardOverflow)
    ) {
      injectedTier = best;
      stallEscalated = t1HarvestStall && best !== 1;
      const label = hardOverflow
        ? "HARD-OVERFLOW"
        : emergencyOverride
          ? "EMERGENCY"
          : "OVER-LIMIT";
      injectedReason = backfillOnly
        ? `${label} T1 backfill: ${strandedT1Mass} tok of stranded old gaps left by earlier folds (below the ${minPressureBenefit} benefit floor), usage ${Math.round(usage * 100)}% — fold the listed ranges so the stranded old gaps do not leak`
        : best === 1
          ? `${label} T1: max effective pending ${bestPending}, usage ${Math.round(usage * 100)}%`
          : `${label} T${best} distill: max pending ${bestPending} (T1 effective ${t1Eff}, T2 ${t2Pen}, T3 ${t3Pen}), usage ${Math.round(usage * 100)}%`;
    }
  } else if (growthReady) {
    // #5698 stall escalation: while the T1 channel is proven non-draining,
    // a distill tier whose own mass qualifies may fire ahead of T1 — without
    // the normal `> t1Eff` dominance requirement (the treadmill state has
    // T1 effective 447K vs T2 112K, so dominance can never hold even though
    // ONE distill call reclaims 91.6% of the floor). Cadence still applies.
    if (t1HarvestStall && t3Pen >= tierThresholds[3] && t3Pen > t2Pen) {
      const lastShown = nudge.lastShownByTier[3] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 3;
        stallEscalated = true;
        injectedReason = `T3 condense ready: ${tiers[3]!.targetBlocks.length} tier-2 blocks (${t3Pen} tokens) >= ${tierThresholds[3]}${config.nudge.tierGrowthTokens?.t3 === undefined ? " (1.5x)" : ""} and > T2 ${t2Pen}, usage ${Math.round(usage * 100)}%`;
      }
    }
    if (
      injectedTier === null &&
      t1HarvestStall &&
      t2Pen >= tierThresholds[2]
    ) {
      const lastShown = nudge.lastShownByTier[2] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 2;
        stallEscalated = true;
        injectedReason = `T2 distill ready: ${tiers[2]!.targetBlocks.length} tier-1 blocks (${t2Pen} tokens) >= ${tierThresholds[2]}${config.nudge.tierGrowthTokens?.t2 === undefined ? " (1.5x)" : ""}, usage ${Math.round(usage * 100)}%`;
      }
    }
    if (injectedTier === null && t1Eff >= tierThresholds[1]) {
      injectedTier = 1;
      injectedReason = `T1 effective ${t1Eff} >= ${tierThresholds[1]}, growth ${growthSinceReference}, usage ${Math.round(usage * 100)}%`;
    } else if (
      injectedTier === null &&
      config.tiers.enabled &&
      (t2CountReady || (t2Pen >= tierThresholds[2] && t2Pen > t1Eff))
    ) {
      const lastShown = nudge.lastShownByTier[2] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 2;
        injectedReason = t2CountReady
          ? `T2 distill ready: ${t2Count} tier-1 blocks >= tier2Trigger ${config.tiers.tier2Trigger} (${t2Pen} tokens), usage ${Math.round(usage * 100)}%`
          : `T2 distill ready: ${tiers[2]!.targetBlocks.length} tier-1 blocks (${t2Pen} tokens) >= ${tierThresholds[2]}${config.nudge.tierGrowthTokens?.t2 === undefined ? " (1.5x)" : ""} and > T1 effective ${t1Eff}, usage ${Math.round(usage * 100)}%`;
      }
    } else if (
      injectedTier === null &&
      config.tiers.enabled &&
      (t3CountReady ||
        (t3Pen >= tierThresholds[3] && t3Pen > t2Pen && t3Pen > t1Eff))
    ) {
      const lastShown = nudge.lastShownByTier[3] ?? 0;
      const cadenceMet =
        lastShown === 0 || tokenCount - lastShown >= growthFloor;
      if (cadenceMet) {
        injectedTier = 3;
        injectedReason = t3CountReady
          ? `T3 condense ready: ${t3Count} tier-2 blocks >= tier3Trigger ${config.tiers.tier3Trigger} (${t3Pen} tokens), usage ${Math.round(usage * 100)}%`
          : `T3 condense ready: ${tiers[3]!.targetBlocks.length} tier-2 blocks (${t3Pen} tokens) >= ${tierThresholds[3]}${config.nudge.tierGrowthTokens?.t3 === undefined ? " (1.5x)" : ""} and > T2 ${t2Pen} and > T1 effective ${t1Eff}, usage ${Math.round(usage * 100)}%`;
      }
    }
  }

  // #8153: in the escalation band, target the heaviest distill tier when it
  // holds at least HALF the T1 threshold of pending mass (owner spec: the
  // half-threshold is the sole gate — T1 stays small in this state by
  // construction, and waiting for the full threshold would starve exactly
  // the standing-summary mass this band exists to drain). T3 wins ties.
  // No persistent cadence stamp — like the pressure branch, eligibility is
  // re-checked every request against the actual pending; a model that
  // ignores the nudge simply re-receives it next turn (same steady state as
  // the host ESC it replaces, but now with a named target and block list).
  if (injectedTier === null && escalationBandActive) {
    const halfT1 = Math.round(tierThresholds[1] * 0.5);
    const t2ok = t2Pen >= halfT1;
    const t3ok = t3Pen >= halfT1;
    if (t2ok || t3ok) {
      const best: CompressionTier = t3ok && t3Pen >= t2Pen ? 3 : 2;
      injectedTier = best;
      escalationBand = true;
      injectedReason =
        best === 3
          ? `ESCALATION T3 condense: usage ${Math.round(usage * 100)}% in the escalation band (>= ${Math.round((config.nudge.maxContextLimitPct - 0.05) * 100)}%), ${tiers[3]!.targetBlocks.length} tier-2 blocks (${t3Pen} tokens) >= half of T1 threshold ${halfT1} (T1 effective ${t1Eff}, T2 ${t2Pen})`
          : `ESCALATION T2 distill: usage ${Math.round(usage * 100)}% in the escalation band (>= ${Math.round((config.nudge.maxContextLimitPct - 0.05) * 100)}%), ${tiers[2]!.targetBlocks.length} tier-1 blocks (${t2Pen} tokens) >= half of T1 threshold ${halfT1} (T1 effective ${t1Eff}, T3 ${t3Pen})`;
    }
  }

  const shouldInject = injectedTier !== null;
  if (shouldInject && firstSightMassReady) {
    injectedReason += " [first-sight mass]";
  }
  if (shouldInject && stallEscalated) {
    injectedReason += " [T1 harvest stall]";
  }
  if (shouldInject && escalationBand) {
    injectedReason += " [escalation band]";
  }

  let reason: string;
  if (injectedTier !== null) {
    reason = injectedReason;
  } else if (pressure && pressureDeferredNoSample) {
    const label = emergencyOverride ? "EMERGENCY" : "OVER-LIMIT";
    reason = `${label}: usage ${Math.round(usage * 100)}% but the meter reading is estimate-grade (no billing sample landed this cycle, max pending ${maxPending}) — pressure injection held (estimate round ${estimateHoldStreak} of ${maxEstimateHoldRounds}) until a usage-grade reading decides or the estimate-hold backstop elapses; hard-overflow backstop unaffected`;
  } else if (pressure) {
    const label = emergencyOverride ? "EMERGENCY" : "OVER-LIMIT";
    reason =
      bestPending === 0
        ? `${label}: usage ${Math.round(usage * 100)}% but no tier has effective compressible content (T1 effective ${t1Eff}, T2 ${t2Pen}, T3 ${t3Pen}) — nudge suppressed to avoid offering ranges below minCompressRange`
        : `${label}: usage ${Math.round(usage * 100)}% but max pending ${bestPending} < min benefit ${minPressureBenefit} tokens (T1 effective ${t1Eff}, T2 ${t2Pen}, T3 ${t3Pen}) — suppressed: rewriting below the benefit floor reclaims almost nothing while usage stays high; truncate.threshold remains the safety valve`;
  } else {
    const tiersList = [1, 2, 3] as const;
    const eligible = tiersList.filter((t) => config.tiers.enabled || t === 1);
    const countReady = (t: 1 | 2 | 3) =>
      t === 2
        ? t2Count >= config.tiers.tier2Trigger
        : t === 3
          ? t3Count >= config.tiers.tier3Trigger
          : false;
    const ready = eligible
      .filter((t) => (tiers[t]?.pending ?? 0) >= tierThresholds[t])
      .map((t) => `T${t} ${tiers[t]!.pending}`);
    const readyCount = eligible
      .filter(
        (t) => (tiers[t]?.pending ?? 0) < tierThresholds[t] && countReady(t),
      )
      .map((t) => `T${t} ${t === 2 ? t2Count : t3Count} blocks (count)`);
    const readyAll = [...ready, ...readyCount];
    const readyHint =
      readyAll.length > 0 ? `, ready: ${readyAll.join(", ")}` : "";
    const blocked = eligible
      .filter(
        (t) =>
          ((tiers[t]?.pending ?? 0) >= tierThresholds[t] || countReady(t)) &&
          (nudge.lastShownByTier[t] ?? 0) > 0 &&
          tokenCount - (nudge.lastShownByTier[t] ?? 0) < growthFloor,
      )
      .map((t) => `T${t} (cadence)`);
    const blockedHint =
      blocked.length > 0 ? `, blocked: ${blocked.join(", ")}` : "";
    // Report the ACTUAL blocking condition, not a fixed template. A session
    // can have plenty to compress (pending >= threshold) but still not
    // inject because growth/floor/cadence isn't met — the old fixed
    // "< threshold" string lied in that case.
    // The floor below which NO tier can fire by mass; with all tiers unset
    // this is exactly nudgeGrowthTokens (the T1 threshold is the minimum).
    const minTierThreshold = Math.min(
      tierThresholds[1],
      tierThresholds[2],
      tierThresholds[3],
    );
    const pendingShort = maxPending < minTierThreshold;
    const growthShort = growthSinceReference < growthFloor;
    const parts: string[] = [];
    if (pendingShort)
      parts.push(`max compressible ${maxPending} < threshold ${minTierThreshold}`);
    if (growthShort)
      parts.push(
        absorbedDebt > 0 && !repeatAbsorbs
          ? `growth ${growthSinceReference} + absorbed ${absorbedDebt} held (single abort, #5293) < floor ${growthFloor}`
          : payableDebt > 0
            ? `growth ${growthSinceReference} + absorbed ${absorbedDebt} across ${absorbCount} aborts < floor ${growthFloor}`
            : `growth ${growthSinceReference} < floor ${growthFloor}`,
      );
    if (escalationBandActive)
      parts.push(
        `in escalation band (usage >= ${Math.round((config.nudge.maxContextLimitPct - 0.05) * 100)}%) but T2 ${t2Pen} / T3 ${t3Pen} pending < half of T1 threshold ${Math.round(tierThresholds[1] * 0.5)} — no distill target to name`,
      );
    if (parts.length === 0)
      parts.push(
        `max compressible ${maxPending}, growth ${growthSinceReference}`,
      );
    reason = `${parts.join("; ")}${readyHint}${blockedHint}`;
  }

  const ctxBreakdown = computeContextBreakdown(
    input.messages,
    tokenCount,
    growthSinceReference,
    countTokens,
  );


  const decision: NudgeDecision = {
    shouldInject,
    reason,
    compressibleRanges: rec?.recommendedRanges ?? [],
    protectedRanges: rec?.contextRanges.protected ?? [],
    activeBlockSpans: activeBlockSpans(state),
    tierTargetBlocks: injectedTier ? tiers[injectedTier]!.targetBlocks : [],
    contextUsage: usage,
    tier: injectedTier,
    breakdown: {
      usage,
      growth: growthSinceReference,
      growthReference,
      effectiveThreshold,
      nudgeGrowthTokens,
      growthFloor,
      hasPendingNudge: hasPendingNudge ? 1 : 0,
      overLimit: overLimit ? 1 : 0,
      emergencyOverride: emergencyOverride ? 1 : 0,
      pressureDeferredNoSample: pressureDeferredNoSample ? 1 : 0,
      escalationBand: escalationBand ? 1 : 0,
      estimateHoldStreak,
      minPressureBenefit,
      pendingT1: tiers[1]!.pending,
      pendingT2: tiers[2]!.pending,
      pendingT3: tiers[3]!.pending,
      maxPending,
    },
    contextBreakdown: ctxBreakdown,
    // #8432: renderer stamp — the turn-boundary rule note rides the nudge
    // text only when the mode is on (absent = byte-identical text).
    turnAligned: config.turnAligned === true,
  };
  const nextNudge: NudgeState = {
    ...nudge,
    estimateHoldStreak: estimateHoldStreak > 0 ? estimateHoldStreak : undefined,
  };
  return { decision, nudge: nextNudge };
}

function computeContextBreakdown(
  messages: CoreMessage[],
  total: number,
  growth: number,
  countTokens: (t: string) => number,
): ContextBreakdown {
  const count = countTokens ?? ((t: string) => Math.ceil(t.length / 4));
  let system = 0,
    tool = 0,
    summaries = 0,
    code = 0,
    text = 0;
  for (const msg of messages) {
    const tokens = countMessageTokens(msg, count);
    if (msg.text?.startsWith("[Compressed conversation section]")) {
      summaries += tokens;
    } else if (isToolMessage(msg)) {
      tool += tokens;
    } else if (msg.role === "system") {
      system += tokens;
    } else if (msg.text?.includes("```")) {
      code += tokens;
    } else {
      text += tokens;
    }
  }
  return { system, tool, summaries, code, text, total, growth };
}

function cloneState(state: CompressionState): CompressionState {
  return {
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
    tokenSnapshot: { ...(state.tokenSnapshot ?? {}) },
    // #4313: first-sight time stamps ride every clone — dropping them here
    // loses the block coverage window (and re-arm nothing: already-refed ids
    // are never re-minted, so the loss would be silent).
    tsStamps: state.tsStamps ? { ...state.tsStamps } : undefined,
    nudge: { ...state.nudge, anchors: { ...state.nudge.anchors } },
    stats: { ...state.stats },
    absorbed: (state.absorbed ?? []).map((record) => ({ ...record })),
    rules: (state.rules ?? []).map((rule) => ({ ...rule })),
    nextRuleId: state.nextRuleId,
    terminalStreak: state.terminalStreak,
    nextBlockId: state.nextBlockId,
    nextRunId: state.nextRunId,
    hiddenOrphanRefs: state.hiddenOrphanRefs
      ? [...state.hiddenOrphanRefs]
      : undefined,
    sweptOrphanCallIds: state.sweptOrphanCallIds
      ? [...state.sweptOrphanCallIds]
      : undefined,
    pendingOrphanSweepMinRef: state.pendingOrphanSweepMinRef,
    deadRefs: state.deadRefs ? [...state.deadRefs] : undefined,
    lastPassIds: state.lastPassIds ? [...state.lastPassIds] : undefined,
    // #4797: the one-time ledger-alignment gate must survive the fold clone
    // too — same contract as the sync clone (kernel/src/sync.ts); dropping it
    // re-arms the restamp on every applyCompression.
    refLedgerAligned: state.refLedgerAligned,
    // #5608-C/#5608-B: the visibility mark and the honest-NULL arm ride the
    // fold clone with the same contract — losing either re-opens its window.
    // Conditional spread: legacy states carry neither key and must stay
    // key-free (an explicit undefined would materialize a phantom key that
    // every state-shape / state-key digest compares).
    ...(state.timestampsHighWaterRefSeq !== undefined
        ? { timestampsHighWaterRefSeq: state.timestampsHighWaterRefSeq }
        : {}),
    ...(state.suppressMintingOnce !== undefined
        ? { suppressMintingOnce: state.suppressMintingOnce }
        : {}),
  };
}

function scoreRelevance(block: CompressionBlock, terms: string[]): number {
  const topic = (block.topic ?? "").toLowerCase();
  const summary = block.summary.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const topicHits = countOccurrences(topic, term);
    if (topicHits > 0) score += Math.min(topicHits * 0.15, 0.45);
    const summaryHits = countOccurrences(summary, term);
    if (summaryHits > 0) score += Math.min(summaryHits * 0.04, 0.2);
  }
  return Math.min(score, 1);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!haystack || !needle) return 0;
  let count = 0;
  let position = 0;
  while ((position = haystack.indexOf(needle, position)) !== -1) {
    count++;
    position += needle.length;
  }
  return count;
}

export { createInitialState };
