import type { FoldDeltaResult } from "./compress.js";

export type MessageRole = "user" | "assistant" | "system" | "tool";

export type MessageContentType =
  "text" | "tool-call" | "tool-result" | "reasoning";

export interface CoreMessage {
  id: string;
  role: MessageRole;
  contentType: MessageContentType;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  /** Host-projected token count of the reasoning/thinking payload that rides
   *  along with this message every request but is NOT part of `text` (e.g. Pi's
   *  `{type:"thinking"}` parts, which are resent each turn but invisible in the
   *  visible text projection). Metering-only: never rendered, truncated, or
   *  indexed. The host MUST attach it to exactly one core per original message
   *  (e.g. the first emitted core) — split tool-call cores sharing a base id
   *  must not repeat it or totals are multiplied. */
  thinkingTokens?: number;
  /** Host-declared checkpoint carrier (#335): this message is the host's own
   *  rendered summary of an earlier compression block (e.g. a host-managed
   *  surface that does not use the kernel's prune/rebuild pipeline). The value
   *  is the distilled block's id. Semantics: a plain message-ref range does
   *  NOT supersede that block, so the kernel keeps a carrier of a still-active
   *  block visible (excluded from folding); block-ref boundaries (bN..bM,
   *  T2/T3 distillation) fold it like any message. A carrier of an
   *  inactive/unknown block folds normally. Reserved-prefix ids
   *  (`acp_summary_*`) stay kernel-internal and never need this marker. */
  summaryOfBlockId?: string;
  /** #4316 layer 3 — server-ledger numbering. Set by store-served views
   *  (snapshot-render prefix rows, incremental canonical rows): the unified
   *  transcript's (session, seq) for this message, assigned once at ingest
   *  and never re-minted. When present, assignRefs issues the ref as the
   *  direct display of this number, so client-side byte churn (model-switch
   *  re-stamps, image re-encodes) cannot renumber the model's citations.
   *  Callers must guarantee per-session uniqueness; a collision falls back
   *  to the counter path for the loser. Not serialized into wire payloads —
   *  it rides CoreMessage sidecars and the persisted store rows verbatim. */
  ledgerSeq?: number;
  /** #4313: immutable local wall-clock timestamp (epoch ms) of WHEN this
   *  message happened, stamped ONCE at first sight and never changed again.
   *  Rendered into the <acp> tag as time="yyyy-mm-dd hh:mm:ss"; absent =
   *  pre-feature message, rendered without the attribute (legacy bytes stay
   *  byte-identical). Set by store-served views from the unified messages
   *  table's ts column (fork inheritance is a plain row clone); for
   *  memory-only lanes the stamp-timestamps pipeline node mints it via
   *  Date.now() at intake and persists it through
   *  {@link CompressionState.tsStamps} so restarts replay the same value.
   *  The render path only ever READS this stored value — it never calls
   *  Date.now() itself (prefix-cache invariant). */
  ts?: number;
}

export type CompressionTier = 1 | 2 | 3;

export type BlockGeneration = "young" | "old";

/** One #3939 ③ emergency-truncation latch entry: the post-clip text of a
 *  message (keyed by its padded ref). See CompressionState.emergencyTruncateLatch. */
export interface EmergencyTruncateLatchEntry {
  ref: string;
  text: string;
}

/** A closed, inclusive [start, end] range of ledger seqs (rid space on the
 *  egress plane). #9120: the unit of block coverage. */
export interface CoverageRange {
  start: number;
  end: number;
}

export interface CompressionBlock {
  blockId: string;
  runId: string;
  tier: CompressionTier;
  topic?: string;
  summary: string;
  directMessageIds: string[];
  effectiveMessageIds: string[];
  directBlockIds: string[];
  /** Token count of the original messages compressed by this block (for accurate reporting). */
  compressedTokens: number;
  createdAt: number;
  survivedCount: number;
  generation: BlockGeneration;
  active: boolean;
  /** Host-set: the user explicitly decompressed (expanded) this block, so its
   *  deactivated state is intentional and must survive syncBlocks re-activation.
   *  Absent/false for blocks deactivated by other means (orphan GC, tier
   *  distillation, consumed-by-parent) — those keep the legacy resurrection
   *  behavior. */
  expanded?: boolean;
  /** #5765 retire: the user marked this block retired — its summary is no
   *  longer injected into the resident view (prune skips its anchor) while its
   *  folded messages stay covered and decompress/search keep working. The
   *  block remains `active` (its absence from the view is intentional, so
   *  syncBlocks must not deactivate it and orphan GC must not reap it).
   *  acp_restore clears the flag. Optional: old persisted states lack the
   *  field, which reads as false (never retired). */
  retired?: boolean;
  /** #5765 rewrite: the summary text immediately before the last acp_rewrite,
   *  kept one step deep so a rewrite is roll-backable without re-compressing.
   *  A further rewrite overwrites this slot (only the immediate predecessor
   *  is retained by design). */
  previousSummary?: string;
  /** #5765 rewrite: Date.now() of the last acp_rewrite on this block. */
  rewrittenAt?: number;
  durationMs?: number;
  compressCallId?: string;
  startRef?: string;
  endRef?: string;
  /** #9883: the range the compress call REQUESTED (its args), preserved for
   *  foreign-carrier identity matching (#2970) which keys on the requested
   *  range. startRef/endRef record the ACTUAL covered frontier (integrity
   *  withdrawal / auto-split can shrink it below the request); the requested
   *  span stays here so a host-native carrier quoting its args still resolves
   *  to this block. Optional: old persisted states lack it and fall back to
   *  startRef/endRef (which for them still hold the requested range). */
  requestedStartRef?: string;
  requestedEndRef?: string;
  /** #9120: the block's coverage as MULTIPLE rid(seq) intervals (issue
   *  #9120: one compression call can cover several disjoint segments — the
   *  protected messages inside a fold range are holes, and a single span
   *  cannot say so without swallowing them). Inclusive bounds in the same
   *  1-based display space as CoreMessage.ledgerSeq (on the egress plane
   *  that space IS the rid). Canonical form: sorted, disjoint, adjacent or
   *  overlapping segments merged — resolveCoverageRanges produces it.
   *  Recorded ONLY when the fold can prove the claim exact: every direct
   *  folded message carried a ledgerSeq stamp and every consumed block
   *  carried its own ranges. Undefined/empty = unstamped traffic or a
   *  fold the kernel could not prove positionally; never guessed — the id
   *  path stays authoritative for those. Replaces the #4316 layer-3 single
   *  interval (startSeq/endSeq, retired 2026-12-22; old persisted states
   *  are read through the coveredRangesOf compat shim). */
  coveredRanges?: CoverageRange[];
  /** #9004: the egress-plane rid (message number) this block's summary
   *  carrier binds to. The host writes it back when the fold books the
   *  carrier (diffEgressView allocates the rid); the kernel then stamps it
   *  onto the re-rendered carrier as CoreMessage.ledgerSeq, so the record
   *  leg binds the carrier by rid — retiring the carrier's last msgid-keyed
   *  lookup (#9016). Undefined = not yet booked (legacy blocks, or the fold
   *  turn before the host writes back): the carrier enters fresh (#9010). */
  carrierRid?: number;
}

/** A compression block's current ref span, pre-resolved for display. */
export interface BlockSpan {
  blockId: string;
  tier: CompressionTier;
  startRef: string;
  endRef: string;
}

export interface MessageRefMap {
  byRaw: Record<string, string>;
  byRef: Record<string, string>;
}

export interface NudgeState {
  lastPerMessageNudgeTokens: number;
  lastNudgeShownTokens: number;
  baselineTokens: number;
  anchors: Record<string, unknown>;
  /** Per-tier cadence baseline: the tokenCount at which that tier last had a
   *  nudge injected. A tier is allowed to inject again only once
   *  `tokenCount - lastShownByTier[tier] >= growthFloor`, independent of other
   *  tiers. Using a record (not N named fields) so adding tier 4+ needs no
   *  schema change. */
  lastShownByTier: Record<number, number>;
  /** #5415: growth debt + absorb count booked by the host's #5293
   *  abort-absorb. absorbAbortedTurnGrowth() re-anchors the reference to
   *  the current meter, which skips not just the aborted turn's unreported
   *  partial (intended, #5293) but also the MEASURED growth from the old
   *  reference up to the pre-abort anchor. That skipped-but-real growth is
   *  banked here; absorbCount tracks how many absorbs happened. Debt pays
   *  into the growth floor (and unlocks the backlog-drain guard) only once
   *  absorbCount >= 2 — a SINGLE abort stays exactly as quiet as #5293
   *  pinned (no nudge on the user's redirect), while abort-heavy clients
   *  (85 absorbs in one reported 4.5h log) recover the 209-era cadence
   *  instead of starving with a huge ready mass idle for hours. Both reset
   *  by applyCompression alongside the other baselines. */
  absorbedDebt?: number;
  absorbCount?: number;
  /** #5698: pendingT1 (effective) recorded at the last tier-1 nudge fire —
   *  the denominator for T1 harvest-stall detection. Consumed by the first
   *  applyCompression after the fire; re-recorded at every tier-1 fire. */
  lastT1FirePending?: number;
  /** #5698: the last tier-1 fire was answered by a fold harvesting <
   *  STALL_HARVEST_RATIO of the offered pending — the T1 channel is not
   *  draining (partial model compliance). While set, tier arbitration lets
   *  a mass-qualified T2/T3 fire ahead of T1 instead of starving forever.
   *  Cleared by a compliant harvest or any distillation. */
  t1HarvestStall?: boolean;
  /** #5865 estimate-hold backstop: count of CONSECUTIVE processTurn events
   *  whose meter reading was estimate-grade. Reset to 0 by any usage-grade
   *  reading. Only consulted while nudge.requireUsageSampleForPressure is on:
   *  the pressure band defers while this count <=
   *  nudge.maxEstimateHoldRounds and falls back to estimate-driven injection once it exceeds the bound, so a
   *  backend that never reports usage cannot starve its pressure nudges
   *  forever. Persisted so the streak survives restarts like the rest of
   *  NudgeState. */
  estimateHoldStreak?: number;
}

export interface CompressionStats {
  tokensCompressed: number;
  compressionCount: number;
  /** Cumulative tokens reclaimed by absorb (instant tool-result hiding). Optional for pre-absorb persisted states. */
  absorbedTokens?: number;
}

/** View-latch entry shape (#3939 ⑤) — see CompressionState.viewLatches. */
export interface ViewLatchEntry {
  text: string | null;
  hidden?: boolean;
}

/** One instant tool-result absorption: the original tool-call + tool-result
 *  pair is hidden from view once recorded; the model's absorb call (carrying
 *  the distilled summary) remains as the durable record. */
export interface AbsorbRecord {
  toolCallId: string;
  callMessageId: string;
  resultMessageId: string;
  absorbCallId?: string;
  summary: string;
  tokensReclaimed: number;
  createdAt: number;
}

export interface AbsorbConfig {
  enabled: boolean;
  /** Model-facing absorb tool name (adapters may rename, e.g. acp_absorb). */
  toolName: string;
  /** Only tool results >= this many tokens get the forced absorb prompt. 0 = all. */
  minToolTokens: number;
  /** Only prompt when context usage >= this fraction of modelContextLimit. 0 = size gate alone. */
  contextThresholdPct: number;
  /** Tool-name patterns (glob suffix allowed) never absorbable, independent of protectedTools. */
  excludeTools: string[];
  /** #3402: when true, only image-bearing tool results are candidates, and they bypass minToolTokens. */
  mediaOnly?: boolean;
}

/** #5765: opt-in switch for the block-lifecycle tools (acp_retire /
 *  acp_restore / acp_rewrite). Absent/disabled = off: the tools are not
 *  advertised, not injected, not in the prompt, and a stray call gets a
 *  "not enabled" receipt (host-side). */
export interface BlockOpsConfig {
  enabled: boolean;
}

/** Emitted when the session's irreducible floor (system prompt + block
 *  summaries + protected zones + small uncompressible tail) exceeds
 *  modelContextLimit: usage stayed at/above truncate.threshold for N
 *  consecutive events while no tier could reclaim the benefit floor AND
 *  emergency truncation saved nothing (#300). Hosts surface this ONCE (UI +
 *  one-time model-side message) instead of repeating the emergency nudge
 *  forever — the kernel keeps emitting it every event while the condition
 *  holds; deduplication is the host's job. */
export interface TerminalEscapeSignal {
  /** Model/host-facing guidance text. */
  message: string;
  usage: number;
  tokenCount: number;
  modelContextLimit: number;
  /** Consecutive events the terminal condition has held. */
  stuckEvents: number;
}

/** A persistent reminder recorded via the acp_rule tool (see rules.ts).
 *  Injected into the system prompt every turn by the adapter and hard-protected
 *  from compression. Ids are never re-issued (see nextRuleId). */
export interface RuleRecord {
  id: string;
  text: string;
}

/** Persistent-rule ("acp_rule") feature settings (see rules.ts). Absent or
 *  enabled !== true = feature off — the adapter never injects the tool; kernel
 *  protection is unconditional but side-effect-free without acp_rule messages.
 *  Deviates from kernel#282's original "no Config field" stance: hosts gate the
 *  feature and carry their limit overrides through the resolved Config
 *  (billion-context#750 reads config.rules.enabled + resolveRuleLimits). */
export interface RulesConfig {
  enabled?: boolean;
  maxRules?: number;
  maxRuleChars?: number;
}

/**
 * BARRIER — the CONSUMER side of compression state. Exactly the data the
 * compression mechanism reads or writes; nothing else may cross into the pure
 * core. Owner: the compression core (via compressPure). The producer side lives
 * in CompressionProducerState; CompressionState is the union of both, and
 * enterCompression/exitCompression (compress.ts) are the only sanctioned way
 * across the barrier.
 */
export interface CompressionCoreView
{
  blocks: CompressionBlock[];
  messageRefs: MessageRefMap;
  /** Padded refs (mNNNNN) of HIDDEN orphan compress call/result messages — the
   *  orphans beyond the keep-last-N window that hide-consumed removed from the
   *  visible view this turn. Written every processTurn by the hide-compress-calls
   *  node so boundary resolution can snap a range endpoint that lands on such a
   *  hidden-but-intact artifact to its adjacent visible message instead of
   *  dead-ending the whole range (#396). A drifted/dangling ref (#387) is NOT in
   *  this set and keeps the clear "cannot be anchored" error. Optional for
   *  pre-feature persisted states. */
  hiddenOrphanRefs?: string[];
  /** Padded refs (mNNNNN) proven UNREACHABLE (#2362): known in messageRefs but
   *  backing no visible or folded message — the client rewrote or dropped those
   *  messages (an edit reissues a new ref; a host-native compaction or bulk
   *  history rewrite drops them outright), so no range citing them can ever
   *  compress. Marked by applyCompression when a requested endpoint dangles;
   *  a tombstone lifts automatically once the ref's message reappears in an
   *  inbound view (processTurn / applyCompression). The refs themselves are
   *  NEVER removed from messageRefs (Kernel Contract: ids are never re-issued).
   *  Optional: pre-feature persisted states lack it. */
  deadRefs?: string[];
  nextBlockId: number;
  nextRunId: number;
}

/**
 * The PRODUCER side of compression state — everything compression never reads
 * or writes: pressure accounting (nudge/stats), render latches, rules, ledger
 * alignment, timestamps, turn-pass continuity. Lives OUTSIDE the barrier and may
 * evolve freely; the compression core is blind to it by construction.
 */
export interface CompressionProducerState
{
  /** First-render token count per message ref (mNNNNN). Written once when a
   *  message is first rendered, then read forever — stable across density
   *  recalibration so rendered <acp tokens> tags do not churn and bust the
   *  provider prefix cache. Keyed by ref (not raw id): refs survive restarts
   *  and omp live-N raw-id replacement. */
  tokenSnapshot: Record<string, number>;
  nudge: NudgeState;
  stats: CompressionStats;
  /** Instant tool-result absorption records. Optional: pre-absorb persisted states lack it. */
  absorbed?: AbsorbRecord[];
  /** Consecutive processTurn events at/above truncate.threshold where no tier
   *  could reclaim the benefit floor AND emergency truncation saved nothing
   *  (#300). Drives the terminalEscape signal; reset by usage dropping below
   *  threshold, viable compression appearing, truncation savings, or a
   *  successful applyCompression. Optional for pre-existing persisted states. */
  terminalStreak?: number;
  /** Persistent reminders recorded via acp_rule (see rules.ts). Optional:
   *  pre-rules persisted states lack it. */
  rules?: RuleRecord[];
  /** Monotonic rule-id counter (`rule${n}`). Never reset by remove/clear so an
   *  issued id is never re-issued with different content. Optional: defaults
   *  to 1 when absent on older persisted states. */
  nextRuleId?: number;
  /** Persistent, MONOTONIC set of orphan compress-call ids permanently swept
   *  (#3769). An orphan (a failed compress call/result with no matching block)
   *  is only removed from the visible view when a REAL fold gives a cache-safe
   *  place to do it: the hide node sweeps orphans at/after the fold's earliest
   *  start ref onto this set, and they stay hidden forever — across the next
   *  turn, repeated processTurn calls, restarts and upgrades. Monotonic (never
   *  shrinks) so a previously-hidden record can never reappear once the client
   *  resends full history. Replaces the old keep-last-two rotation, which hid
   *  the oldest failure on EVERY quiet turn and moved the cached prefix
   *  breakpoint forward for no new fold. Optional: pre-feature persisted states
   *  lack it (nothing was permanently hidden under the old per-pass rule). */
  sweptOrphanCallIds?: string[];
  /** Numeric part (mNNNNN -> NNNNN) of the EARLIEST start ref of the most
   *  recent fold that has not yet been consumed by an orphan sweep (#3769).
   *  Written by applyCompression when it creates >=1 block (min over the newly
   *  created blocks' startRef); consumed + cleared by the hide-compress-calls
   *  node on the next processTurn, which then sweeps orphans with ref >= this
   *  value (orphans before it sit in the still-cached prefix and stay visible).
   *  Carries the position so the sweep is cache-neutral: it only removes records
   *  the fold already invalidated. Optional: absent until the first post-fix fold. */
  pendingOrphanSweepMinRef?: number;
  /** Emergency-truncation latch (#3939 ③/#3691): the clipped texts (post-clip
   *  bytes, keyed by padded ref) of messages clipped by the emergency-truncate
   *  node. The watermark decision is made ONCE — replaying these clips on every
   *  later turn keeps the outbound bytes stable when the token estimate
   *  fluctuates across the threshold (the #3691 full↔clipped oscillation was a
   *  mid-history rewrite on every request). Entries retire when their message
   * leaves the resent view (folded/edited-away) and the whole latch resets on
   *  the next successful fold (applyCompression) — after a fold the watermark
   *  re-evaluates from scratch. Optional: pre-feature states have none (the
   *  pre-latch node clipped from scratch each turn). */
  /** #3939 ③: emergency truncation latch entries (see above). Optional:
     pre-existing persisted states lack it. */
  emergencyTruncateLatch?: EmergencyTruncateLatchEntry[];
  /** #4316 layer 3 PR3/3: refs have been aligned onto the unified ledger
     (ref = store row seq + 1) exactly once. Set by restampRefsToLedger;
     assignRefs' stamp path keeps new arrivals aligned from then on. */
  refLedgerAligned?: boolean;
  /** #5608-C: high-water mark of ref index for time-attribute visibility.
     Written exactly once by the first enabled stamp pass (= its PRE-PASS
     highest ref index). A stored timestamp renders into a tag only when the
     message's CURRENT ref index exceeds it — i.e. its ref was minted after
     this session first ran with #4313 on; older refs keep their attribute-free
     bytes until an edit/fold re-mints them (the number change already broke
     those bytes, so the attribute costs zero extra). Restamp/ledger alignment
     raises it as well (#5608-C), so alignment never re-grants attributes to
     old refs mid-prefix. Optional: absent until the feature first runs. */
  timestampsHighWaterRefSeq?: number;
  /** #5608-B: one-shot honest-NULL arm for the stamp node. Set by the host
     right before a FRESH-state child's first turn when that child inherited a
     parent's history (resume adoption / fork clone): the stamp node must not
     mint Date.now() for ids it did not actually watch arrive — unknown times
     stay NULL instead of being fabricated as "today" (#5608-A display tier).
     Consumed by the first enabled stamp pass whether or not anything was
     stamped. Process-lifetime only — hydration never carries it across a
     restart (dropping it is the safe default). */
  suppressMintingOnce?: boolean;
  /** Ref-migration render deferral (#3939 ②/#3805): padded refs minted by the
   *  BLOCKED→numeric migration (assignRefs, #2607). The number exists (citable
   *  via decompress({ imageRef }) bookkeeping) but the carrier message keeps
   *  its pre-migration, UNTAGGED bytes until the next successful fold —
   *  stamping the <acp> tag on the migration turn would rewrite an old
   *  message mid-history on an otherwise quiet turn (a prefix-cache breaker:
   *  #3805 durable carriers flipping bytes with no fold in sight). Cleared by
   *  applyCompression on fold success; entries are inert once their message
   *  leaves the view (ids are never re-issued). Optional: absent until the
   *  first migration. */
  renderDeferredRefs?: string[];
  /** Fold-gated view latch (#3939 ⑤): post-transform view bytes per padded
   *  ref, replayed VERBATIM on quiet turns. The opt-in mid-history rewriters
   *  (absorb-hide, filter keepLastOnly) re-derive their output every
   *  pass from state/context (absorb records growing, keep-last-only
   *  demotions as new occurrences arrive) —
   *  without a latch each change flips OLD message bytes on an otherwise
   *  quiet turn (the #3805 prefix-cache breaker class). Structural, not
   *  per-feature: every transform output is latched at first application and
   *  replays until the next successful fold (applyCompression resets the
   *  whole map — the refresh rides the fold's own history rewrite); new or
   *  edited messages (new ref) latch fresh at their arrival boundary.
   *  Entry: text=null = passthrough (source bytes stand); text=string =
   *  transformed bytes; hidden=true = dropped from the view. Optional:
   *  absent until the first latched transform. */
  viewLatches?: Record<string, ViewLatchEntry>;
  /** #3939 ⑤: digest of the transform-relevant config slices (absorb/
   *  message-filters). A config edit is a user action boundary — matching
   *  ①'s fold/user-action rule, the latch releases when the digest
   *  changes so enabling a transform applies on the next turn (one rewrite
   *  riding the config change), never on a quiet turn. */
  viewLatchConfigDigest?: string;
  /** #4313: first-sight wall-clock stamps per RAW message id (epoch ms).
   *  Written by the stamp-timestamps pipeline node on the turn each id is
   *  first seen (Date.now() once per id; hydrated/carrying ids record their
   *  stored value instead). Persists with kstate so a restart re-renders
   *  every tagged message byte-identically — same tokenSnapshot discipline.
   *  Never pruned: raw ids are never re-issued (Kernel Contract), so the map
   *  can only grow like messageRefs.byRaw does. Optional: pre-feature states
   *  lack it (their messages keep rendering without the time attribute). */
  tsStamps?: Record<string, number>;
  /** Exact inbound ids of the PREVIOUS processTurn pass (pre-pipeline,
   * converter-derived). Continuity signal for reconcile-live-ids (#462): an
   * id that is covered by a fold but was present in the prior pass is the
   * folded original's RESEND (stateless hosts resend full history every
   * turn) and must keep its id so prune drops it; the same id absent from
   * the prior pass is a genuinely new identical instance and gets renumbered
   * (#1476). Optional: pre-feature persisted states lack it — one pass of
   * 0.0.95 semantics (renumber nothing), self-heals once written. Written
   * every processTurn. */
  lastPassIds?: string[];
}

/**
 * Full session compression state = consumer view (inside the barrier) +
 * producer state (outside it). The split is structural, not behavioral: the
 * runtime shape is identical to the pre-split interface. Compression consumes
 * only CompressionCoreView; see compressPure / enterCompression / exitCompression.
 */
export interface CompressionState extends CompressionCoreView, CompressionProducerState {}

export interface TierConfig {
  enabled: boolean;
  /** Distill to tier 2 once the count of ACTIVE tier-1 blocks reaches this.
   *  Default 5. Independent of raw-message pending: summaries are ~10:1
   *  condensed, so a token-mass comparison against T1 pending would starve. */
  tier2Trigger: number;
  /** Condense to tier 3 once the count of ACTIVE tier-2 blocks reaches this.
   *  Default 10. */
  tier3Trigger: number;
}

export interface NudgeConfig {
  maxContextLimitPct: number;
  minContextLimitPct: number;
  frequency: number;
  iterationThreshold: number;
  force: "soft" | "strong";
  growthRatio: number;
  /** Adaptive growth threshold = modelContextLimit × this ratio, clamped to [growthFloor, growthCap]. Default 0.05 (5%). */
  growthFloor: number;
  /** Upper clamp for adaptive growth threshold. Default 50000. */
  growthCap: number;
  /** Anti-thrashing: suppress nudge unless growth ≥ max(minGrowthFloor, minGrowthRatio × growthTokens). Default 5000. */
  minGrowthFloor: number;
  /** Ratio for growth floor: max(minGrowthFloor, minGrowthRatio × growthTokens). Default 0.45. */
  minGrowthRatio: number;
  /** Emergency override: always nudge when usage ≥ this fraction. Default 0.98 (98%). */
  emergencyThresholdPct: number;
  /** Growth multiplier for the tier-2 trigger: T2 distillation fires when T2
   *  pending ≥ nudgeGrowthTokens × this multiplier AND T2 > T1 effective.
   *  Default 1.5. */
  tier2GrowthMultiplier: number;
  /** Per-tier growth thresholds in tokens (#2376): independent trigger sizes
   *  for the T1/T2/T3 token-mass paths. Each UNSET tier falls back to the
   *  derived default (T1 = resolved nudgeGrowthTokens, T2/T3 =
   *  nudgeGrowthTokens × tier2GrowthMultiplier), so an absent or empty object
   *  is fully backward compatible. Only the token-mass trigger comparisons
   *  change — count triggers, cadence floor, first-sight mass bypass and the
   *  pressure/emergency routing keep their existing bases. */
  tierGrowthTokens?: { t1?: number; t2?: number; t3?: number };
  /** Minimum tokens the pressure band (usage ≥ maxContextLimitPct /
   *  emergencyThresholdPct) must be able to reclaim before injecting. Below
   *  this, the rewrite reclaims almost nothing while high usage keeps the
   *  band hot — each "success" resets the baselines and re-injects next turn
   *  (zero-yield loop, #198). Default: max(5000, round(modelContextLimit ×
   *  0.01)). Set 0 to restore the legacy any-pending behavior. */
  minPressureBenefitTokens?: number;
  /** Phantom-pressure guard: require the meter reading behind the pressure
   *  band (usage >= maxContextLimitPct / emergencyThresholdPct) to be
   *  usage-grade (a billing-sample-backed token count, i.e. the host passed
   *  processTurn({ tokenCountSource: "usage" })) before injecting an
   *  EMERGENCY/OVER-LIMIT nudge. Estimate-grade readings (char-bound local
   *  fallback — e.g. right after an aborted turn or a cache-TTL expiry that
   *  left no usage report) structurally run high, and acting on them
   *  rewrites content off a bad meter; deferring costs at most one round
   *  because the very next request carries a fresh billing report.
   *  Default true; set false to restore estimate-driven pressure injection.
   *  Non-pressure tiers (growth/cadence arms) are unaffected either way. */
  requireUsageSampleForPressure?: boolean;
  /** #5865 ruling (estimate-hold backstop): while that guard is on, a run of
   *  consecutive ESTIMATE-grade readings is only held for at most
   *  `maxEstimateHoldRounds` rounds; from the following round onward the
   *  pressure band acts on the estimate again (legacy behavior). Without the
   *  bound, an upstream that NEVER reports usage (anonymous zero-baseline /
   *  silent-backend sessions — see #728/#553, where the local estimate is
   *  the only pressure signal) would be deferred forever: every round is
   *  estimate-grade and the "next request carries a fresh billing report"
   *  premise never materializes. Default 2: covers the observed double-ghost
   *  windows (aborted turn + its follow-up before the aborted cycle's report
   *  can land) while capping worst-case starvation at two missed
   *  opportunities. 0 disables the hold entirely (the pressure band fires on
   *  the very first estimate round — same practical effect as
   *  requireUsageSampleForPressure=false for the pressure band). */
  maxEstimateHoldRounds?: number;
}

export interface TruncateConfig {
  // Context-usage fraction that triggers the emergency tool-output truncation
  // node (the LAST safety valve of the pipeline). 1.0 = 100% of the model
  // context limit. Removed GC age-deactivation/summary-truncation are gone;
  // this is the only "context near full" fallback that remains.
  threshold: number;
  /** Consecutive processTurn events at/above threshold with no viable
   *  compression and zero truncation savings before terminalEscape fires
   *  (#300). Default 3. Set 0 to disable the signal. */
  terminalEscapeAfter?: number;
}

export interface CompressValidationConfig {
  /** Minimum total chars of original messages in a range to allow compression. 0 = disabled. Default 5000. */
  minCompressRange: number;
  /** Maximum summary length (chars). Summary exceeding this is rejected unless summaryMaxChars override is used. 0 = disabled. Default 20000. */
  maxSummaryLength: number;
  /** Minimum summary length (chars). A single folding range with a shorter
   *  summary is rejected; a multi-range batch is judged on the COMBINED total
   *  of its fold candidates' summaries (#5894) — one trivial span may earn a
   *  short summary without killing the batch. Empty summaries are always
   *  rejected per range. 0 = disabled. Default 50. */
  minSummaryLength: number;
}

export interface Config {
  tiers: TierConfig;
  nudge: NudgeConfig;
  /** Host-declared egress-plane state (#8797): true while the egress plane is
   *  ON (host injects from its rollout gate). Gates the assignRefs tripwire:
   *  with the plane on, a content-hash id (h_…) reaching the kernel is a
   *  rid-channel identity violation and fails loud. Unset/false = tripwire
   *  dormant (ledgerSeq may still ride h_ rows off the egress plane). */
  egressPlaneOn?: boolean;
  /** Host-declared (#9235): disable emergency truncation on THIS feed WITHOUT
   *  arming the tripwires. For plane feeds whose messages are not stamped at
   *  source — e.g. the round-2 re-render, which may carry pre-upgrade log rows
   *  the #9029 tripwire would fail loud on. The ruling "the egress plane never
   *  emergency-truncates" is session-level; the main-lane paths declare
   *  egressPlaneOn (node gate + tripwires), this is the node-only lever. */
  emergencyTruncateDisabled?: boolean;
  // young→old promotion after N survivals (drives merge-blocks). Age-based
  // deactivation is GONE — blocks are never dropped for being old.
  promotionThreshold: number;
  truncate: TruncateConfig;
  compress: CompressValidationConfig;
  protectedTools: string[];
  isToolProtected?: (toolName: string, toolInputText?: string) => boolean;
  /** Host-declared set of tool NAMES that count as a `compress` call for the
   *  consumed-call lifecycle pass (hideConsumedCompressCalls). The kernel
   *  hardcodes only the canonical bare name ("compress"); hosts that expose
   *  compression under a dialect name (e.g. MCP's "mcp__bili__compress")
   *  inject a predicate recognizing both so those calls get the SAME inactive
   *  cleanup + live-range arg reduction as the bare form instead of bypassing
   *  it (billion-context#2970). Unset = bare-name only (byte-identical to
   *  before). Must be pure and cheap: runs once per message per pass. */
  isCompressTool?: (toolName: string) => boolean;
  /** #9176: reasoning-blank — the kernel-side twin of the host's #651
   *  reasoning-drop. When `enabled`, blank (text -> "") the reasoning runs
   *  attached to CLOSED `compress` turns (and, with `tail`, any closed round),
   *  so the reclaim rides with the kernel output instead of a host post-pass.
   *  A round is closed on round evidence: the compress tool-result arrived and
   *  at least one message exists after it. Blanked messages stay in the view
   *  (empty text) — unlike the host's drop, which removed them. The host gates
   *  `enabled` per-request (strict-echo + signed-thinking are host-side signals
   *  the kernel codec does not fully carry). Unset = pass dormant. */
  reasoningBlank?: { enabled?: boolean; threshold?: number; tail?: boolean };
  /** Host-declared message-level hard protection (billion-context#2419):
   *  when set, ANY message for which the predicate returns true is excluded
   *  from compression exactly like a protectedTools hit — BLOCKED ref in
   *  assignRefs (never advertised, never foldable-by-ref) AND dropped from
   *  effectiveMessageIds in applyCompression (stays fully visible; the
   *  summary reflects only what was actually folded). Applies to every
   *  content type; the tool-exchange checks below run additionally, not
   *  instead. Use for host-injected DURABLE STATE carried as ordinary
   *  conversation messages — e.g. dsh's skill catalog, which DSH
   *  fingerprint-gates (sha256 over name+description) and never resends
   *  while unchanged, so folding it loses skill visibility permanently.
   *  Unset = byte-identical behavior to before (only tool exchanges and
   *  media payloads are protectable). Must be pure and cheap: it runs once
   *  per message per turn. */
  isMessageProtected?: (msg: CoreMessage) => boolean;
  /** Host-projected VIRTUAL TOOL PATH for messages that are not tool
   *  exchanges (plain-text durable-state carriers, billion-context#2446
   *  family): when set, the host classifier maps a message to a canonical
   *  path such as "durable/skill-catalog", and the SAME protectedTools /
   *  protectedLatestTools pattern machinery that governs tool exchanges then
   *  governs these messages too — all-instance protection via protectedTools,
   *  latest-per-path via protectedLatestTools. This keeps the POLICY in
   *  config while the host only owns the dialect→identity translation (the
   *  same projection principle as #1947's skill/<name>). Tool-call /
   *  tool-result messages are NEVER re-projected — the classifier's domain is
   *  exactly the messages that carry no toolName. Must be pure and cheap: it
   *  runs once per message per protection scan. */
  messagePathOf?: (msg: CoreMessage) => string | undefined;
  /** Tool-name patterns (glob suffix allowed) protected in their LATEST
   *  instance only: the newest matching tool-call and its paired tool-result
   *  are protected from compression; older instances remain compressible. For
   *  cumulative-snapshot tools (e.g. todo_list) where only the newest result
   *  is the source of truth. */
  protectedLatestTools?: string[];
  /** Tool-name patterns (glob suffix allowed) excluded from the soft-protected
   *  recent zone (preserveRecentMessages / preserveRecentTokens / last user
   *  message). Matching tool calls/results stay compressible even while they
   *  sit in the recent tail, so large spent results (file bodies, command
   *  output) can be reclaimed immediately instead of aging out of the window.
   *  `undefined` = built-in default list (decompress/search_context/read/bash);
   *  an explicit array — including `[]` — replaces the default verbatim
   *  (`[]` excludes nothing: every recent tool result keeps its zone
   *  protection while in the window). */
  neverPreserveRecentTools?: string[];
  /** Tool-name patterns (glob suffix allowed) REMOVED from the effective
   *  never-preserve list — the positive-facing knob: "protect these tools in
   *  the recent zone" without restating the whole built-in list. The common
   *  remedy for the batch-read fold→re-read loop (upstream billion-context
   *  #1198/#1277) is `["read"]`: freshly-read files then age out of the
   *  window normally instead of folding immediately. Effective exclusion =
   *  `(neverPreserveRecentTools ?? built-in) minus preserveRecentTools`;
   *  unset or empty = no subtraction (pure no-op). */
  preserveRecentTools?: string[];
  preserveRecentMessages: number;
  preserveRecentTokens: number;
  modelContextLimit: number;
  /** #8432/#9753: turn-aligned folding — fold boundaries align to user turns.
   *  Gates the turn classification (turn-anchors.ts) the "turn" strategy
   *  (TurnStrategy) uses to group turns. Anchors and steers are NOT protected
   *  or carved at the projection layer anymore (the old #8432 soft-zone +
   *  steer-carve behavior was removed; turn alignment now lives entirely in
   *  the recommendation layer). Unset = byte-identical to the pre-#8432
   *  behavior. See turn-anchors.ts. */
  turnAligned?: boolean;
  /** #9753: which recommendation strategy the compress node runs behind the
   *  RecommendStrategy interface. "message-range" = the traditional
   *  array-adjacency funnel (MessageRangeStrategy). "turn" = turn-aligned
   *  folding (TurnStrategy): recommended spans are grouped by turn. Turn
   *  anchors are NOT protected — each turn's user message FOLDS into that
   *  turn's summary, so the summary is the only record of the turn's user
   *  intent (only the FIRST user message stays on the wire, via the prune
   *  first-user pin — not anchor protection). Spans are split at covered /
   *  dead refs, so a range never straddles an already-compressed block. The
   *  host turns this ON by default (src/config.ts kernelConfig); an explicit
   *  `turnAligned: false` (or "message-range") falls back to
   *  MessageRangeStrategy. Kernel default (unset) = MessageRangeStrategy. */
  recommendStrategy?: "message-range" | "turn";
  /** #8153: denominator for the nudge percentage bands (usage, pressure,
   *  escalation) — the UNRESERVED window the host declares, while
   *  `modelContextLimit` may carry the output-headroom-reserved judging
   *  window. Absent = bands judge against `modelContextLimit` (legacy). */
  bandBaseLimit?: number;
  /** Instant tool-result absorption (see absorb.ts). Absent/disabled = feature off. */
  absorb?: AbsorbConfig;
  /** #5765: block-lifecycle tools (acp_retire/acp_restore/acp_rewrite).
   *  Absent/disabled = feature off (default). */
  blockOps?: BlockOpsConfig;
  /** Persistent acp_rule reminders (see rules.ts). Absent/disabled = feature off. */
  rules?: RulesConfig;
  messageFilters?: import("./filter/types.js").MessageFiltersConfig;
}

export type CompressMode = "range" | "message";

export interface CompressRangeSpec {
  startRef: string;
  endRef: string;
  summary: string;
  topic?: string;
  compressCallId?: string;
  /** Per-call override for max summary length. Model can set this when content needs more detail. */
  summaryMaxChars?: number;
}

export interface CompressCall {
  mode: CompressMode;
  ranges: CompressRangeSpec[];
}

export interface CompressibleRange {
  startRef: string;
  endRef: string;
  count: number;
  tokens: number;
  /** Range size in VISIBLE characters (sum of message text lengths). The
   *  apply-side minCompressRange gate counts reclaimable mass = visible chars
   *  + reasoningTokens*4 (#10284), so recommend-side gates must use this field
   *  plus the reasoning sidecar — NOT `tokens` alone — or the two sides
   *  disagree whenever a host injects a tokenizer where tokens != chars/4
   *  (e.g. a CJK-aware estimator: 1 token per char, making `tokens*4` a ~4x
   *  overestimate). Always set on ranges produced by buildCompressibleRanges
   *  / mergeRangesToThreshold; hand-built ranges without it fall back to the
   *  historical tokens*4 estimate for backwards compat. */
  chars?: number;
  /** #10284: host-projected reasoning token mass (sum of thinkingTokens) inside
   *  this range. Folding reclaims it, so the size/benefit gate counts it as
   *  reclaimable mass ON TOP of visible chars (additive — pure visible text is
   *  unchanged, preserving the CJK real-chars accounting #57/#70). Absent on
   *  hand-built ranges and reasoning-free ranges. */
  reasoningTokens?: number;
  toolPct: number;
  textPct: number;
  dangerous?: boolean;
  /** Count of user-role messages inside this range (set by
   *  buildCompressibleRanges / mergeRangesToThreshold). Summaries must capture
   *  every user request, so the count tells the model whether it needs a
   *  per-message listing before compressing. Absent on hand-built ranges. */
  userMsgs?: number;
  /** Messages-array index of this range's first message (buildCompressibleRanges
   *  / mergeBatch). formatRanges orders/merges by POSITION via these, never by
   *  ref number — ref order can be non-monotonic vs array order (subagent
   *  interleaving, mid-array summary nodes), and ref-number merging then yields
   *  endpoints resolveBoundaries collapses to a tiny slice (#887). Absent on
   *  hand-built ranges → formatRanges falls back to ref-number ordering. */
  startIndex?: number;
  /** Messages-array index of this range's last message. */
  endIndex?: number;
  /** #3192/#3205: buildCompressibleRanges sets this when the range opens right
   *  after a dead-ref hole. A dropped message leaves NO array slot, so the hole
   *  has no index gap and the index check alone would let mergeRangesToThreshold
   *  bridge back into one doomed span bracketing the dead ref. */
  noMergeBefore?: boolean;
  /** buildCompressibleRanges sets this when the gap immediately before this
   *  range is SPAN-SAFE: composed exclusively of members the apply side
   *  tolerates INSIDE a spanning fold — protected-tool exchanges
   *  (config.protectedTools / always-protected list, carved by
   *  filterProtectedToolMessages, "Bug 39") and integrity-withdrawn members
   *  (the fold gate withdraws them again at apply; they stay visible, #564
   *  reverse-split semantics). mergeRangesToThreshold bridges across such
   *  gaps so sub-gate islands can accumulate to minCompressRange instead of
   *  all dying below it (production 2026-11-09: a mega-turn with a protected
   *  exchange every ~4 rounds fragmented every island to 3-5K chars,
   *  mergeRangesToThreshold dropped them all → recommendedRanges=[] → the
   *  host's emergency lane fell back to irreversible physical pruning while
   *  the host's four-bucket diagnostic still showed 84 "collectible"
   *  messages). Hard gaps (blocks, carriers, media, dead refs, unrefed
   *  messages, soft zone) never set this — they keep splitting ranges. */
  bridgeableGapBefore?: boolean;
}

export interface ProtectedRange {
  startRef: string;
  endRef: string;
  count: number;
  tokens: number;
  tools: string[];
  /** exact ref ids of the protected messages in this group — the
   *  operational form of the exclude plan. apply's carve consumes these (via
   *  protectedMessageIds); the startRef..endRef span can bridge messages that
   *  are NOT protected, so the plan carries precise refs, never the span. */
  refs?: string[];
  /** Messages-array index of first message (see CompressibleRange.startIndex). */
  startIndex?: number;
  /** Messages-array index of last message. */
  endIndex?: number;
  /** #3192/#3205: see CompressibleRange.noMergeBefore — set when this protected
   *  range opens right after a dead-ref hole, so formatRanges does not bridge a
   *  preceding compressible range across the hole into one doomed span. */
  noMergeBefore?: boolean;
}

export interface ContextRanges {
  compressible: CompressibleRange[];
  protected: ProtectedRange[];
}

export interface Recommendation {
  contextRanges: ContextRanges;
  recommendedRanges: CompressibleRange[];
  nothingToCompress: boolean;
}

export interface ContextBreakdown {
  system: number;
  tool: number;
  summaries: number;
  code: number;
  text: number;
  total: number;
  growth: number;
}

export interface NudgeDecision {
  shouldInject: boolean;
  reason: string;
  compressibleRanges: CompressibleRange[];
  protectedRanges?: ProtectedRange[];
  /** Active blocks with their current ref spans (creation order), pre-resolved
   *  by decideNudge so renderers need no raw state. The nudge lists what to
   *  compress; this ledger tells where existing blocks already stand, so a
   *  remembered block boundary can be cross-checked without an acp_status
   *  round-trip (#251). */
  activeBlockSpans?: BlockSpan[];
  /** When `tier` is set, the active lower-tier blocks that should be distilled
   *  into a single higher-tier block. Empty when no tier nudge. */
  tierTargetBlocks?: CompressionBlock[];
  contextUsage: number;
  tier: CompressionTier | null;
  breakdown: NudgeBreakdown;
  contextBreakdown?: ContextBreakdown;
  /** #8432: true when turn-aligned folding is active — the nudge renderer
   *  appends the turn-boundary rule note. Absent/false = the note is not
   *  rendered (byte-identical nudge text to before). */
  turnAligned?: boolean;
}

/** Numeric debug/reason fields exposed alongside a nudge decision. Keeping
 *  these typed (rather than a bare Record<string, number>) means adapters
 *  that read e.g. emergencyOverride get a compile-time signal if a key is
 *  renamed or removed. */
export interface NudgeBreakdown {
  usage: number;
  growth: number;
  growthReference: number;
  effectiveThreshold: number;
  nudgeGrowthTokens: number;
  growthFloor: number;
  hasPendingNudge: number;
  overLimit: number;
  emergencyOverride: number;
  pendingT1: number;
  pendingT2: number;
  pendingT3: number;
  /** Max pending across all tiers — compared against minPressureBenefit by the
   *  emergency-truncate node to detect a terminal floor (#300). */
  maxPending: number;
  /** Open numeric ledger for debug/reason fields. Documented special keys:
   *   - pressureDeferredNoSample (1/0): the pressure-band injection was
   *     deferred for lack of a usage-grade sample
   *     (NudgeConfig.requireUsageSampleForPressure); the host early-
   *     advertising arm (emergencyNudge) must mirror this bit. Absent on
   *     hand-built decisions — pre-fix semantics apply there.
   */
  [key: string]: number;
}

export interface ResolvedBoundary {
  startIndex: number;
  endIndex: number;
  protectedGaps: number[];
}

export interface ApplyCompressionResult {
  state: CompressionState;
  result: {
    blocksCreated: number;
    tokensCompressed: number;
    errors: string[];
    /** Non-fatal notices (e.g. protected messages excluded from a range).
     *  The compression still succeeded; the host should surface these to the
     *  model so it understands what was skipped. */
    warnings: string[];
    /** Kernel-side rewrites of the model's input (e.g. reversed refs
     *  normalized to ascending order), for hosts to render into the tool
     *  result so the model knows its input was changed (#310). Omitted when
     *  empty. */
    notes?: string[];
    /** True when every requested range resolved legally but NOTHING needed
     *  folding — all content already covered by active blocks or inside the
     *  protected zone (#4521 no-op class). Not an error: the model
     *  re-submitting an already-folded bill of work gets an idempotent
     *  success-shaped receipt instead of a refusal, so the retry ladder that
     *  used to spin on "Batch rejected before folding any range" dies at the
     *  source. Hosts render it with the "[Compression no-op:" prefix and fold
     *  the exchange away like other zero-applied compress results (#4289). */
    noop?: true;
  };
  /** #9635: the fold declaration — present when a fold was committed AND the
   *  caller supplied the `fold` input (ledger view + fold config). The host's
   *  fold booking consumes this instead of re-running the fold pipeline. The
   *  kernel computes it over the ledger view; `state`/`result` above are
   *  unaffected (block-creating state). Absent for no-op/rejected batches and
   *  for callers that did not request a declaration. */
  fold?: FoldDeltaResult;
}

export interface ProcessTurnResult {
  messages: CoreMessage[];
  state: CompressionState;
  nudge?: NudgeDecision;
  /** Terminal floor detected (#300): compression and truncation are both
   *  exhausted while usage stays at/above truncate.threshold. Emitted every
   *  event while the condition holds; hosts surface it once. */
  terminalEscape?: TerminalEscapeSignal;
  /** Set when emergency truncation ran at/above its threshold but reclaimed
   *  nothing — hosts should warn-log this (it was silent before, #300). */
  truncationSkipped?: string;
  /** #9176: refs (mNNNNN) of reasoning messages the reasoning-blank node blanked
   *  this turn. The host fold booking maps these to rids and hands them to
   *  recordEgressTurn so the frozen-row U ops the blanking produces are exempted
   *  from the armed U-gate. Undefined when the node was disabled or blanked none. */
  reasoningBlankRefs?: string[];
}

export interface StatusReport {
  contextUsage: number;
  tokenCount: number;
  modelContextLimit: number;
  activeBlocks: number;
  totalBlocks: number;
  tokensCompressed: number;
  breakdown: Record<string, number>;
}
