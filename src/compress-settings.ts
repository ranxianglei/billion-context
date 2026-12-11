import { DEFAULT_ABSORB_CONFIG, DEFAULT_CCR_CONFIG, defaultPrompts, resolvePrompts, createPackResolver, builtinSource, createDirPackSource, isValidPackName, type AbsorbConfig, type Config, type CoreMessage, type CcrConfig, type Pack, type PackSurface, type Prompts } from "acp-kernel";
import * as path from "node:path";
import { findRoute, resolveModelEntryOnRoute, type CompressSettings, type NamedProviderRecipe, type ProviderRoutes } from "./config.js";
import { configDir } from "./paths.js";
import { log as loggerLog } from "./logger.js";
import { expandExternalSummaryChainTolerant, type ExternalSummarySettings } from "./external-summary-settings.js";
import { shippedPacksSource } from "./chat-pack.js";

export type { CompressSettings } from "./config.js";

/** Resolve a raw `contextLimit` value to an absolute token count.
 *  - `number` → used as-is (absolute window).
 *  - `string` ending in `%` (e.g. `"70%"`) → that fraction of `nativeLimit`.
 *  - any other `string` → parsed as a number (absolute window).
 *  - `undefined` → `nativeLimit` (the model's full window).
 *
 *  `contextLimit` is the **window size** the kernel uses as the denominator for
 *  its usage ratio (`usage = tokens / contextLimit`) — it is NOT a truncation
 *  cap. All ratio-based thresholds (`emergencyThreshold`, truncate) scale off
 *  it, so shrinking it pulls every threshold down proportionally. To leave
 *  headroom, raise/lower `emergencyThreshold` instead. Always returns int ≥ 1. */
export function resolveContextLimitValue(raw: number | string | undefined, nativeLimit: number): number {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.max(1, Math.floor(raw));
    if (typeof raw === "string") {
        const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(raw.trim());
        if (pct) return Math.max(1, Math.floor((nativeLimit * Number(pct[1])) / 100));
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    return Math.max(1, Math.floor(nativeLimit));
}

/** Per-field deepest-wins merge of the three compression config levels. An
 *  `undefined` field at a deeper level does NOT clear a value set at a shallower
 *  level — only a defined value overrides. This is what "child covers parent"
 *  means: the merge is per-field, never a whole-object replace. */
export function mergeCompress(
    global?: CompressSettings,
    provider?: CompressSettings,
    model?: CompressSettings,
): CompressSettings {
    const pick = <K extends keyof CompressSettings>(k: K): CompressSettings[K] =>
        model?.[k] ?? provider?.[k] ?? global?.[k];
    // `prompts` is the one nested-object field: merge SUB-field-wise across
    // levels (global → provider → model) instead of whole-object replace, so a
    // model-level override of howToCompressRules does not discard a
    // provider-level compressPhilosophy. The kernel's resolvePrompts then
    // fills any still-missing sub-fields from defaultPrompts.
    const promptLevels = [global?.prompts, provider?.prompts, model?.prompts].filter(Boolean) as Partial<Prompts>[];
    // minCompressRangeChars is the canonical name; minCompressRange is a
    // deprecated alias. Resolve the alias per LEVEL first (same level: new
    // name wins), then deepest defined level wins — so a model-level old-name
    // value still beats a global-level new-name value. The merged output
    // always carries the canonical name only.
    const rangeOf = (s?: CompressSettings): number | undefined => s?.minCompressRangeChars ?? s?.minCompressRange;
    // `absorb` is a second nested-object field, merged sub-field-wise exactly
    // like `prompts`: a model-level minToolTokens must not discard a
    // provider-level excludeTools.
    const absorbLevels = [global?.absorb, provider?.absorb, model?.absorb].filter(Boolean) as NonNullable<CompressSettings["absorb"]>[];
    const blockOpsLevels = [global?.blockOps, provider?.blockOps, model?.blockOps].filter(Boolean) as NonNullable<CompressSettings["blockOps"]>[];
    const anchorSidecarLevels = [global?.anchorSidecar, provider?.anchorSidecar, model?.anchorSidecar].filter(Boolean) as NonNullable<CompressSettings["anchorSidecar"]>[];
    const ccrLevels = [global?.ccr, provider?.ccr, model?.ccr].filter(Boolean) as NonNullable<CompressSettings["ccr"]>[];
    const searchLevels = [global?.search, provider?.search, model?.search].filter(Boolean) as NonNullable<CompressSettings["search"]>[];
    const reasoningLevels = [global?.reasoning, provider?.reasoning, model?.reasoning].filter(Boolean) as NonNullable<CompressSettings["reasoning"]>[];
    const reasoningGuardLevels = [global?.reasoningGuard, provider?.reasoningGuard, model?.reasoningGuard].filter(Boolean) as NonNullable<CompressSettings["reasoningGuard"]>[];
    const outputSteeringLevels = [global?.outputSteering, provider?.outputSteering, model?.outputSteering].filter(Boolean) as NonNullable<CompressSettings["outputSteering"]>[];
    const priceProfileLevels = [global?.priceProfile, provider?.priceProfile, model?.priceProfile].filter(Boolean) as NonNullable<CompressSettings["priceProfile"]>[];
    // `tierNudgeTokens` is another nested-object field merged sub-field-wise
    // like `absorb`: a model-level t2 must not discard a provider-level t1.
    const tierNudgeLevels = [global?.tierNudgeTokens, provider?.tierNudgeTokens, model?.tierNudgeTokens].filter(Boolean) as NonNullable<CompressSettings["tierNudgeTokens"]>[];
    // #7666: `degenerateRetry` is merged sub-field-wise like `absorb`: a
    // model-level nudges list must not discard a provider-level maxAttempts.
    const degenerateRetryLevels = [global?.degenerateRetry, provider?.degenerateRetry, model?.degenerateRetry].filter(Boolean) as NonNullable<CompressSettings["degenerateRetry"]>[];
    return {
        modelContextLimit: pick("modelContextLimit"),
        outputHeadroomMaxPct: pick("outputHeadroomMaxPct"),
        maxContextLimit: pick("maxContextLimit"),
        emergencyThresholdPercent: pick("emergencyThresholdPercent"),
        nudgeGrowthTokens: pick("nudgeGrowthTokens"),
        minPressureBenefitTokens: pick("minPressureBenefitTokens"),
        requireUsageSampleForPressure: pick("requireUsageSampleForPressure"),
        maxEstimateHoldRounds: pick("maxEstimateHoldRounds"),
        tierNudgeTokens: tierNudgeLevels.length > 0 ? Object.assign({}, ...tierNudgeLevels) : undefined,
        nudgeModelDecided: pick("nudgeModelDecided"),
        nudgeDecisionMaxTokens: pick("nudgeDecisionMaxTokens"),
        requireNudge: pick("requireNudge"),
        requireRecommendation: pick("requireRecommendation"),
        postComPressTail: pick("postComPressTail"),
        preserveRecentMessages: pick("preserveRecentMessages"),
        preserveRecentTokens: pick("preserveRecentTokens"),
        turnAligned: pick("turnAligned"),
        minCompressRangeChars: rangeOf(model) ?? rangeOf(provider) ?? rangeOf(global),
        maxSummaryLength: pick("maxSummaryLength"),
        minSummaryLength: pick("minSummaryLength"),
        tiers: pick("tiers"),
        protectedLatestTools: pick("protectedLatestTools"),
        protectedTools: pick("protectedTools"),
        protectedUserPatterns: pick("protectedUserPatterns"),
        neverPreserveRecentTools: pick("neverPreserveRecentTools"),
        preserveRecentTools: pick("preserveRecentTools"),
        prompts: promptLevels.length > 0 ? Object.assign({}, ...promptLevels) : undefined,
        acknowledgePromptsRisk: pick("acknowledgePromptsRisk"),
        absorb: absorbLevels.length > 0 ? Object.assign({}, ...absorbLevels) : undefined,
        blockOps: blockOpsLevels.length > 0 ? Object.assign({}, ...blockOpsLevels) : undefined,
        anchorSidecar: anchorSidecarLevels.length > 0 ? Object.assign({}, ...anchorSidecarLevels) : undefined,
        ccr: ccrLevels.length > 0 ? Object.assign({}, ...ccrLevels) : undefined,
        search: searchLevels.length > 0 ? Object.assign({}, ...searchLevels) : undefined,
        rules: pick("rules"),

        visibilityMarkers: pick("visibilityMarkers"),
        // #4313 (PR #5236): display gate — global level only; provider/model
        // values are merged here but the consumer (resolveMessageTimestamps)
        // reads the GLOBAL setting, mirroring the single shared core.
        messageTimestamps: pick("messageTimestamps"),
        streamSummary: pick("streamSummary"),
        // `reasoning` is a third nested-object field merged sub-field-wise
        // exactly like `absorb`/`prompts`: a model-level `threshold` must not
        // discard a provider-level `drop: false`.
        reasoning: reasoningLevels.length > 0 ? Object.assign({}, ...reasoningLevels) : undefined,
        reasoningGuard: reasoningGuardLevels.length > 0 ? Object.assign({}, ...reasoningGuardLevels) : undefined,
        outputSteering: outputSteeringLevels.length > 0 ? Object.assign({}, ...outputSteeringLevels) : undefined,
        priceProfile: priceProfileLevels.length > 0 ? Object.assign({}, ...priceProfileLevels) : undefined,
        reconcile: pick("reconcile"),
        promptPack: pick("promptPack"),
        // Whole-chain replace (same semantics as `tiers`/`rules`): an
        // `externalSummary` object at a deeper level replaces the entire
        // chain above it — there is no per-target or per-budget sub-merge.
        externalSummary: pick("externalSummary"),
        degenerateRetry: degenerateRetryLevels.length > 0 ? Object.assign({}, ...degenerateRetryLevels) : undefined,
    };
}

/** Resolve the merged compression settings for one request: global → provider
 *  (matched by longest-URL-prefix, identical to the context-limit lookup) →
 *  model. Returns a CompressSettings where every field is `undefined` when
 *  nothing is configured at any of the three levels. */
export function resolveCompress(
    routes: ProviderRoutes,
    upstreamUrl: string | undefined,
    model: string | undefined,
    global?: CompressSettings,
): CompressSettings {
    const route = findRoute(routes, upstreamUrl);
    return mergeCompress(global, route?.compress, resolveModelEntryOnRoute(route, model).entry?.compress);
}

let warnedPromptsRisk = false;

/** Resolve the effective compression prompts from merged settings. `prompts`
 *  overrides only take effect when `acknowledgePromptsRisk` resolves to `true`
 *  in the merged settings — the flag merges independently (deepest defined
 *  level wins) and gates all prompt pieces regardless of their own level (the
 *  kernel rules are load-bearing; see Prompts docs). When
 *  ignored, a one-time warning is logged so the misconfiguration is visible.
 *  Non-string fields inside `prompts` are silently dropped by the kernel's
 *  resolvePrompts (a malformed partial never clobbers a good default). */
export function resolveCompressPrompts(s: CompressSettings): Prompts {
    if (!s.prompts) return defaultPrompts;
    if (s.acknowledgePromptsRisk !== true) {
        if (!warnedPromptsRisk) {
            warnedPromptsRisk = true;
            loggerLog("warn", "[compress] prompts override IGNORED: acknowledgePromptsRisk !== true. Set it to true to acknowledge the summary-quality risk.");
        }
        return defaultPrompts;
    }
    try {
        return resolvePrompts(s.prompts, { acknowledgeRisk: true });
    } catch {
        return defaultPrompts;
    }
}

let warnedUnknownPack = new Set<string>();

interface SurfaceResolution {
    surface: PackSurface;
    /** Effective pack name — "default" when unset/invalid/unresolvable
     *  (the surface that actually serves requests). Feeds status-report
     *  surface meta and the session audit stamp. */
    packName: string;
    /** Pack-declared version, when the resolved pack carries one. */
    packVersion?: string;
}

function packResolver(
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): ReturnType<typeof createPackResolver> {
    // #5319: host-shipped packs sit between the user dirs and the kernel
    // builtin registry — same-name user/project files still win, and the
    // kernel registry itself stays untouched (Kernel Boundary: adding a pack
    // must not require a kernel/** change).
    return createPackResolver([
        createDirPackSource("project", dirs?.projectDir ?? path.join(process.cwd(), ".billion-context", "packs")),
        ...(dirs?.userDirs ?? [path.join(configDir(), "packs")]).map((dir) => createDirPackSource("user", dir)),
        shippedPacksSource,
        builtinSource,
    ]);
}

/** Resolve the pack surface for one request: `promptPack` names a pack in the
 *  host's resolver chain [project `./.billion-context/packs` > user
 *  `<configDir>/packs` > shipped host-bundled packs (`chat`, #5319) > kernel
 *  builtin registry]. Unknown names fall back to the identity surface
 *  ({} — kernel defaults everywhere) with a one-time-per-name warning, so a
 *  typo never degrades the compression prompts. Directory layout is host
 *  policy; resolution/sanitization is the kernel's. */
export function resolveCompressSurfaceDetailed(
    s: CompressSettings,
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): SurfaceResolution {
    const name = s.promptPack;
    if (typeof name !== "string" || name === "default" || !isValidPackName(name)) return { surface: {}, packName: "default" };
    const resolver = packResolver(dirs);
    const pack = resolver.resolve(name);
    if (!pack) {
        if (!warnedUnknownPack.has(name)) {
            warnedUnknownPack.add(name);
            loggerLog("warn", `[compress] promptPack "${name}" not found (project/user/builtin); using default surface`);
        }
        return { surface: {}, packName: "default" };
    }
    return { surface: pack.surface, packName: name, packVersion: pack.version };
}

/** Every pack resolvable by name right now (first-wins per name) — the panel
 *  picker's inventory (#5319 web half). Same chain as per-request resolution. */
export function listResolvedPacks(
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): Pack[] {
    return packResolver(dirs).listPacks();
}

export function resolveCompressSurface(
    s: CompressSettings,
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): PackSurface {
    return resolveCompressSurfaceDetailed(s, dirs).surface;
}

/** True when a CompressSettings carries at least one configured field (i.e. it
 *  actually overrides something at some level). */
export function hasCompressSettings(s: CompressSettings): boolean {
    return Object.values(s).some((v) => v !== undefined);
}

/** Apply merged compression settings onto a base kernel Config, returning a NEW
 *  Config (the input is not mutated). `limit` is always written to
 *  `modelContextLimit` (the caller resolves the final limit, including the
 *  compress.modelContextLimit override). Unset fields inherit the base value
 *  untouched. Field mapping:
 *  - `maxContextLimit` → `nudge.maxContextLimitPct` (force-nudge trigger).
 *  - `emergencyThresholdPercent` → `nudge.emergencyThresholdPct` +
 *    `truncate.threshold` (emergency + hard-truncate).
  *  - `nudgeGrowthTokens` → flattens the adaptive band to a fixed step
  *    (sets both `nudge.growthFloor` and `nudge.growthCap`).
  *  - `tierNudgeTokens` → `nudge.tierGrowthTokens` (per-tier token-mass
  *    thresholds, acp-kernel >= 0.0.108): each set sub-field pins that tier's
  *    mass trigger independently; unset sub-fields fall back to the derived
  *    defaults INSIDE the kernel (T1 = growth step, T2/T3 = ×1.5), so a
  *    partially-set object still resolves fully. Absent leaves
  *    `base.nudge.tierGrowthTokens` untouched.
 *  - `preserveRecentMessages` / `preserveRecentTokens` → top-level Config.
  *  - `turnAligned` → top-level Config (#8432 turn-aligned folding, opt-in;
  *    off unless explicitly set).
  *  - `minCompressRangeChars` (deprecated alias: `minCompressRange`) →
  *    `compress.minCompressRange`. The unit is characters.
  *  - `tiers` → `tiers.enabled`.
  *  - `protectedLatestTools` → top-level Config (kernel hard-excludes the
  *    latest instance + paired result of matching tools from every compress
  *    range). Whole-array replace, deepest level wins.
  *  - `protectedTools` → top-level Config (kernel hard-excludes EVERY instance
  *    + paired result of matching tools from every compress range — full-
  *    history protection; see the #639/#1109 trade-off in config.ts).
  *    Whole-array replace, deepest level wins.
  *  - `neverPreserveRecentTools` → top-level Config (kernel recent-zone
  *    exclusion list, acp-kernel >= 0.0.92). Whole-array replace, deepest
  *    level wins; UNSET passes `base.neverPreserveRecentTools` through so the
  *    kernel built-in default list (`decompress/search_context/read/bash`)
  *    keeps governing, while an explicit array (including `[]` = exclude
  *    nothing) replaces it verbatim (#1277: the #1198 read-loop escape
  *    hatch).
  *  - `preserveRecentTools` → top-level Config (kernel positive override,
  *    acp-kernel >= 0.0.93): patterns REMOVED from the effective exclusion
  *    list computed by the kernel — `[
  *    "read"]` is the one-entry #1198/#1277 remedy, no built-in list
  *    restating/freezing. Whole-array replace, deepest level wins; unset
  *    passes `base.preserveRecentTools` through.
  *  - `absorb` → `absorb` (kernel AbsorbConfig; unset fields inherit the
  *    kernel DEFAULT_ABSORB_CONFIG, so a partial user block still resolves
  *    fully). Absent `s.absorb` leaves `base.absorb` untouched — the feature
  *    stays off unless some level enables it.
  *  - `blockOps` → `blockOps` (kernel BlockOpsConfig, acp-kernel >= 0.0.194;
  *    one switch: enabled = the three block-lifecycle tools ride the surface).
  *    Absent `s.blockOps` leaves `base.blockOps` untouched — off by default.
  *  - `rules` → `rules = { enabled }` (kernel RuleFeatureConfig; limits stay
  *    at kernel defaults). Absent `s.rules` leaves `base.rules` untouched.
  *  - `ccr` → `ccr` (kernel CcrConfig, acp-kernel >= 0.0.84; the kernel runs
  *    the ccr-store node inside processTurn between prune and absorb).
  *    Unset fields inherit DEFAULT_CCR_CONFIG. CCR is opt-in on every lane
  *    (#1207 owner decision): absent `s.ccr` leaves `base.ccr` untouched —
  *    the feature stays off until some level sets `enabled: true` and it has
  *    been verified locally. Host arming (server.ts) further gates it behind
  *    the retrieve tool channel, so plugin mode / no-channel wires stay
  *    inert regardless.
 */
// Config as resolved for the kernel, plus preserveRecentTools — the knob
// lands in acp-kernel 0.0.93 (acp-kernel#428) but the resolved object is
// built and typed here regardless of the installed kernel's Config so both
// release windows compile identically. Older kernels ignore the extra key
// (validateConfig does not flag unknown keys). protectedUserPatterns is the
// clone-safe DATA half of the isMessageProtected predicate: the stamp
// (storeEffectiveConfig) strips function fields, and effectiveConfig rebuilds
// the predicate from this list on the session-stamp read path.
export type ResolvedKernelConfig = Config & { preserveRecentTools?: string[]; externalSummary?: ExternalSummarySettings; protectedUserPatterns?: string[] };

/** User-text half of the host predicate: literal substring match on
 *  user-role text messages only. Both the resolve-time builder
 *  (applyCompressSettings) and the read-time restore (session.ts
 *  effectiveConfig) reach it through combineMessageProtectedPredicate, so
 *  the two can never drift. */
function matchesProtectedUserPatterns(patterns: readonly string[], msg: CoreMessage): boolean {
    if (msg.role !== "user" || typeof msg.text !== "string") return false;
    const text = msg.text;
    return patterns.some((pattern) => text.includes(pattern));
}

/** Compose the kernel isMessageProtected hook: the inherited lane predicate
 *  (if any) OR the configured user-text patterns. Returns undefined when
 *  neither exists, so callers can keep the config function-free. */
export function combineMessageProtectedPredicate(
    inherited: Config["isMessageProtected"],
    patterns: readonly string[],
): Config["isMessageProtected"] {
    if (patterns.length === 0) return inherited;
    if (inherited === undefined) return (msg) => matchesProtectedUserPatterns(patterns, msg);
    return (msg) => inherited(msg) === true || matchesProtectedUserPatterns(patterns, msg);
}

// Single source of truth for raw->resolved absorb: applyCompressSettings and the
// plugin-lane base stamp (#1359) both go through this or they drift apart.
export function resolveAbsorbSettings(s: CompressSettings["absorb"]): AbsorbConfig | undefined {
    if (s === undefined) return undefined;
    const d = DEFAULT_ABSORB_CONFIG;
    return {
        enabled: s.enabled === true,
        toolName: s.toolName ?? d.toolName,
        minToolTokens: s.minToolTokens ?? d.minToolTokens,
        contextThresholdPct: s.contextThresholdPct !== undefined ? parsePercent(s.contextThresholdPct) : d.contextThresholdPct,
        excludeTools: s.excludeTools ?? [...d.excludeTools],
        // #3402: bili's default stance is media-scoped — the revival exists to fix
        // image pile-up (#3398) and to kill the old full-text over-compression. The
        // kernel ships mediaOnly neutral (unset); this is the single place the
        // default-on policy is applied. Explicit false restores pre-revival full-text.
        mediaOnly: s.mediaOnly ?? true,
    };
}

export function applyCompressSettings(base: Config, limit: number, s: CompressSettings, recipes: Record<string, NamedProviderRecipe> = {}): ResolvedKernelConfig {
    const nudge = { ...base.nudge };
    const truncate = { ...base.truncate };
    if (s.maxContextLimit !== undefined) nudge.maxContextLimitPct = parsePercent(s.maxContextLimit);
    if (s.emergencyThresholdPercent !== undefined) {
        const pct = parsePercent(s.emergencyThresholdPercent);
        nudge.emergencyThresholdPct = pct;
        truncate.threshold = pct;
    }
    if (s.nudgeGrowthTokens !== undefined && s.nudgeGrowthTokens > 0) {
        nudge.growthFloor = s.nudgeGrowthTokens;
        nudge.growthCap = s.nudgeGrowthTokens;
    }
    // Experimental fold-point carrier relocation (#view-transform-A): the env
    // tier wins over every file level per knob doctrine (#2030), resolved
    // per request like every other wire-facing knob. Off = byte-identical
    // pre-change behavior (the kernel node fast-paths to the same array ref).
    // #3211: explicit 0 is meaningful (legacy any-pending pressure behavior),
    // so pass it through instead of skipping like the growth-token knobs.
    if (s.minPressureBenefitTokens !== undefined) nudge.minPressureBenefitTokens = s.minPressureBenefitTokens;
    // Phantom-pressure guard: an explicit false is meaningful (legacy
    // estimate-driven pressure injection), so pass it through instead of
    // skipping like absent knobs.
    if (s.requireUsageSampleForPressure !== undefined) nudge.requireUsageSampleForPressure = s.requireUsageSampleForPressure;
    // #5865 estimate-hold backstop bound — pass through like every numeric
    // knob (0 is meaningful: it disables the hold).
    if (s.maxEstimateHoldRounds !== undefined && typeof s.maxEstimateHoldRounds === "number") nudge.maxEstimateHoldRounds = Math.floor(s.maxEstimateHoldRounds);
    if (s.tierNudgeTokens !== undefined) {
        const tg: NonNullable<Config["nudge"]["tierGrowthTokens"]> = {};
        if (typeof s.tierNudgeTokens.t1 === "number") tg.t1 = s.tierNudgeTokens.t1;
        if (typeof s.tierNudgeTokens.t2 === "number") tg.t2 = s.tierNudgeTokens.t2;
        if (typeof s.tierNudgeTokens.t3 === "number") tg.t3 = s.tierNudgeTokens.t3;
        if (tg.t1 !== undefined || tg.t2 !== undefined || tg.t3 !== undefined) nudge.tierGrowthTokens = tg;
    }
    const tiers = { ...base.tiers };
    if (s.tiers !== undefined) tiers.enabled = s.tiers;
    const absorb = resolveAbsorbSettings(s.absorb);
    // #1207 owner decision: CCR is opt-in on every lane — no default-on
    // else-branch; an unset `s.ccr` leaves `base.ccr` untouched (off).
    let ccr: CcrConfig | undefined;
    if (s.ccr !== undefined) {
        const d = DEFAULT_CCR_CONFIG;
        // Spread the kernel defaults first so new kernel-side keys (e.g.
        // retrieveInlineTokens, GHSA jc6g v2) carry through without a bili-side
        // edit every time the kernel grows one.
        ccr = {
            ...d,
            enabled: s.ccr.enabled === true,
            toolName: s.ccr.toolName ?? d.toolName,
            minToolTokens: s.ccr.minToolTokens ?? d.minToolTokens,
            excludeTools: s.ccr.excludeTools ?? [...d.excludeTools],
            maxHeadChars: s.ccr.maxHeadChars ?? d.maxHeadChars,
        };
    }
    // Host-marked current-task prompts: the kernel already hard-excludes any
    // message for which Config.isMessageProtected returns true. Map the literal
    // substrings here so a long-lived session can keep its live task prompt out
    // of fold ranges even when tool-result/image user messages follow it (the
    // kernel's last-user protection only covers the last one). The pattern list
    // ALSO rides the resolved config as clone-safe data — the session stamp
    // strips the function below, and effectiveConfig restores the predicate
    // from the list on the plugin tool read path.
    const protectedUserPatterns = s.protectedUserPatterns ?? [];
    const isMessageProtected = combineMessageProtectedPredicate(base.isMessageProtected, protectedUserPatterns);
    const resolved: ResolvedKernelConfig = {
        ...base,
        modelContextLimit: limit,
        nudge,
        truncate,
        tiers,
        preserveRecentMessages: s.preserveRecentMessages ?? base.preserveRecentMessages,
        preserveRecentTokens: s.preserveRecentTokens ?? base.preserveRecentTokens,
        // #8432: turn-aligned folding — top-level kernel Config field (opt-in,
        // off unless explicitly set; an explicit false at a deeper level disables).
        turnAligned: s.turnAligned ?? base.turnAligned,
        compress: {
            ...base.compress,
            minCompressRange: s.minCompressRangeChars ?? s.minCompressRange ?? base.compress.minCompressRange,
            // #3635: previously unmapped, so a configured cap never reached the
            // resolved kernel config (panel PUT and file edits were both inert).
            maxSummaryLength: s.maxSummaryLength ?? base.compress.maxSummaryLength,
            minSummaryLength: s.minSummaryLength ?? base.compress.minSummaryLength,
        },
        protectedLatestTools: s.protectedLatestTools ?? base.protectedLatestTools,
        protectedTools: s.protectedTools ?? base.protectedTools,
        // Clone-safe data twin of the predicate below (see ResolvedKernelConfig).
        ...(protectedUserPatterns.length > 0 ? { protectedUserPatterns } : {}),
        // Combined host predicate: literal current-task markers OR whatever
        // the lane already installed.
        ...(isMessageProtected !== undefined ? { isMessageProtected } : {}),
        neverPreserveRecentTools: s.neverPreserveRecentTools ?? base.neverPreserveRecentTools,
        // base is Config (0.0.92 lacks the field) — the cast keeps both kernel windows compiling.
        preserveRecentTools: s.preserveRecentTools ?? (base as ResolvedKernelConfig).preserveRecentTools,
        // Host-only field, same inheritance pattern: never present on a raw
        // kernel Config, carried through re-application unchanged. The chain
        // (provider/model references) expands against the named recipes
        // HERE, at resolve time — the executor still receives a fully
        // expanded ExternalSummarySettings and never sees references.
        externalSummary: s.externalSummary !== undefined ? expandExternalSummaryChainTolerant(s.externalSummary, recipes) : (base as ResolvedKernelConfig).externalSummary,
        ...(absorb !== undefined ? { absorb } : {}),
        // #5765: one-switch opt-in — absent `s.blockOps` leaves base untouched
        // (off); a present block normalizes enabled (absent/false = off).
        ...(s.blockOps !== undefined ? { blockOps: { enabled: s.blockOps.enabled === true } } : {}),
        ...(s.anchorSidecar !== undefined
            ? {
                  anchorSidecar: {
                      enabled: s.anchorSidecar.enabled === true,
                      ...(s.anchorSidecar.maxAnchors !== undefined ? { maxAnchors: s.anchorSidecar.maxAnchors } : {}),
                      ...(s.anchorSidecar.maxSectionChars !== undefined ? { maxSectionChars: s.anchorSidecar.maxSectionChars } : {}),
                  },
              }
            : {}),
        ...(ccr !== undefined ? { ccr } : {}),
        ...(s.rules !== undefined ? { rules: { enabled: s.rules === true } } : {}),
    };
    return resolved;
}

function parsePercent(v: number | string): number {
    if (typeof v === "number") return v;
    const s = v.trim();
    if (s.endsWith("%")) return Number(s.slice(0, -1)) / 100;
    return Number(s);
}

/** Resolve the per-request kernel Config for one proxied request: the pure
 *  (non-async) half of the server.ts:485-502 pipeline. Given the route graph,
 *  the matched upstream URL, the request model, and the already-resolved native
 *  context window (the caller handles the async registry lookup), this merges
 *  global → provider → model compress settings and applies them onto `base`,
 *  returning the tuned Config (or `base` unchanged when nothing is configured
 *  and the limit is unchanged — CCR is opt-in, so an unset `ccr` never forces
 *  a fresh config). This is the exact function the proxy calls for every
 *  request, extracted so the three-level cascade is testable end-to-end
 *  without spinning up the HTTP server. */
export function resolveRequestConfig(
    base: Config,
    routes: ProviderRoutes,
    embeddedUrl: string | undefined,
    model: string,
    native: number | undefined,
    globalCompress?: CompressSettings,
    namedProviders?: Record<string, NamedProviderRecipe>,
): ResolvedKernelConfig {
    const compress = resolveCompress(routes, embeddedUrl, model, globalCompress);
    const limit = resolveContextLimitValue(compress.modelContextLimit, native ?? base.modelContextLimit);
    if (!hasCompressSettings(compress) && limit === base.modelContextLimit) return base;
    return applyCompressSettings(base, limit, compress, namedProviders ?? {});
}
