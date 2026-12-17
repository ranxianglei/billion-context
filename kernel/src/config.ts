import type { Config } from "./types.js";

export function defaultConfig(
  modelContextLimit: number,
  overrides: Partial<Config> = {},
): Config {
  const base: Config = {
    tiers: { enabled: true, tier2Trigger: 1000, tier3Trigger: 2000 },
    nudge: {
      maxContextLimitPct: 0.75,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 50000,
      growthCap: 50000,
      minGrowthFloor: 20000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.95,
      tier2GrowthMultiplier: 1.5,
      // Phantom-pressure guard ON by default: pressure-band injection waits
      // for a usage-grade meter reading when the host reports one is absent.
      requireUsageSampleForPressure: true,
      // #5865 backstop bound: the wait above lasts at most this many
      // consecutive estimate-grade rounds; a never-reporting upstream must not
      // starve its pressure nudges forever (0 = no holding at all).
      maxEstimateHoldRounds: 2,
    },
    promotionThreshold: 5,
    truncate: { threshold: 0.95, terminalEscapeAfter: 3 },
    compress: {
      minCompressRange: 5000,
      maxSummaryLength: 20000,
      minSummaryLength: 50,
    },
    protectedTools: [],
    protectedLatestTools: [],
    // #3058: 5 → 3 — owner-tuned: 3 keeps the active turn + previous exchange
    // verbatim while older history folds earlier (tighter context reclaim).
    preserveRecentMessages: 3,
    preserveRecentTokens: 5000,
    modelContextLimit,
    absorb: {
      enabled: false,
      toolName: "absorb",
      // Raised 1000 → 4000 (issue #352): lossless CCR takes over large-result
      // handling; absorb's forced distillation only fires above the new bar.
      minToolTokens: 4000,
      contextThresholdPct: 0,
      excludeTools: [],
    },
    ccr: {
      enabled: false,
      toolName: "acp_retrieve",
      minToolTokens: 4000,
      excludeTools: [],
      maxHeadChars: 96,
    },
  };
  return {
    ...base,
    ...overrides,
    tiers: { ...base.tiers, ...overrides.tiers },
    nudge: { ...base.nudge, ...overrides.nudge },
    truncate: { ...base.truncate, ...overrides.truncate },
    compress: { ...base.compress, ...overrides.compress },
    absorb: overrides.absorb
      ? { ...base.absorb, ...overrides.absorb }
      : base.absorb,
    ccr: overrides.ccr ? { ...base.ccr, ...overrides.ccr } : base.ccr,
  };
}

export function validateConfig(config: Config): string[] {
  const errors: string[] = [];
  if (
    !Number.isFinite(config.modelContextLimit) ||
    config.modelContextLimit <= 0
  ) {
    errors.push("modelContextLimit must be a positive number");
  }
  // #8153: the pre-reservation window the nudge percentage bands judge. The
  // host stamps it with the declared window (>= the reserved
  // modelContextLimit); anything else is a wiring bug — an invalid or
  // inverted base would silently mute every percentage line in decideNudge.
  if (
    config.bandBaseLimit !== undefined &&
    (!Number.isFinite(config.bandBaseLimit) ||
      config.bandBaseLimit <= 0 ||
      config.bandBaseLimit < config.modelContextLimit)
  ) {
    errors.push(
      "bandBaseLimit must be a positive number not below modelContextLimit (pre-reservation window for the nudge percentage bands)",
    );
  }
  // #8432: turn-aligned folding is an opt-in boolean mode. Absent/false = the
  // legacy path (byte-identical); only an explicit non-boolean is a wiring bug.
  if (config.turnAligned !== undefined && typeof config.turnAligned !== "boolean") {
    errors.push("turnAligned must be a boolean when set (#8432 turn-aligned folding)");
  }
  if (config.nudge.minContextLimitPct > config.nudge.maxContextLimitPct) {
    errors.push(
      "nudge.minContextLimitPct must not exceed nudge.maxContextLimitPct",
    );
  }
  if (config.nudge.maxContextLimitPct > config.nudge.emergencyThresholdPct) {
    errors.push(
      "nudge.maxContextLimitPct must not exceed nudge.emergencyThresholdPct",
    );
  }
  if (
    config.nudge.minPressureBenefitTokens !== undefined &&
    (!Number.isFinite(config.nudge.minPressureBenefitTokens) ||
      config.nudge.minPressureBenefitTokens < 0)
  ) {
    errors.push("nudge.minPressureBenefitTokens must be finite and >= 0");
  }
  if (config.promotionThreshold < 1) {
    errors.push("promotionThreshold must be >= 1");
  }
  if (config.truncate.threshold <= 0 || config.truncate.threshold > 1) {
    errors.push("truncate.threshold must be in (0, 1]");
  }
  if (
    config.truncate.terminalEscapeAfter !== undefined &&
    (!Number.isInteger(config.truncate.terminalEscapeAfter) ||
      config.truncate.terminalEscapeAfter < 0)
  ) {
    errors.push("truncate.terminalEscapeAfter must be an integer >= 0");
  }
  for (const tier of [config.tiers.tier2Trigger, config.tiers.tier3Trigger]) {
    if (tier < 1) errors.push("tier triggers must be >= 1");
  }
  if (config.tiers.tier3Trigger <= config.tiers.tier2Trigger) {
    errors.push("tiers.tier3Trigger must be greater than tiers.tier2Trigger");
  }
  if (config.nudge.tierGrowthTokens !== undefined) {
    for (const [tier, value] of Object.entries(config.nudge.tierGrowthTokens)) {
      if (value !== undefined && (!Number.isFinite(value) || value < 1)) {
        errors.push(`nudge.tierGrowthTokens.${tier} must be a positive number`);
      }
    }
  }
  if (
    config.neverPreserveRecentTools !== undefined &&
    (!Array.isArray(config.neverPreserveRecentTools) ||
      config.neverPreserveRecentTools.some((t) => typeof t !== "string"))
  ) {
    errors.push("neverPreserveRecentTools must be a string array");
  }
  if (
    config.preserveRecentTools !== undefined &&
    (!Array.isArray(config.preserveRecentTools) ||
      config.preserveRecentTools.some((t) => typeof t !== "string"))
  ) {
    errors.push("preserveRecentTools must be a string array");
  }
  if (config.absorb) {
    if (config.absorb.enabled && !config.absorb.toolName) {
      errors.push("absorb.toolName must be a non-empty string when enabled");
    }
    if (
      !Number.isFinite(config.absorb.minToolTokens) ||
      config.absorb.minToolTokens < 0
    ) {
      errors.push("absorb.minToolTokens must be >= 0");
    }
    if (
      config.absorb.contextThresholdPct < 0 ||
      config.absorb.contextThresholdPct > 1
    ) {
      errors.push("absorb.contextThresholdPct must be in [0, 1]");
    }
  }
  if (config.rules) {
    if (
      config.rules.maxRules !== undefined &&
      (!Number.isFinite(config.rules.maxRules) || config.rules.maxRules < 1)
    ) {
      errors.push("rules.maxRules must be >= 1");
    }
    if (
      config.rules.maxRuleChars !== undefined &&
      (!Number.isFinite(config.rules.maxRuleChars) ||
        config.rules.maxRuleChars < 1)
    ) {
      errors.push("rules.maxRuleChars must be >= 1");
    }
  }
  if (config.ccr) {
    if (config.ccr.enabled && !config.ccr.toolName) {
      errors.push("ccr.toolName must be a non-empty string when enabled");
    }
    if (
      !Number.isFinite(config.ccr.minToolTokens) ||
      config.ccr.minToolTokens < 0
    ) {
      errors.push("ccr.minToolTokens must be >= 0");
    }
    if (
      !Number.isFinite(config.ccr.maxHeadChars) ||
      config.ccr.maxHeadChars < 0
    ) {
      errors.push("ccr.maxHeadChars must be >= 0");
    }
  }
  return errors;
}
