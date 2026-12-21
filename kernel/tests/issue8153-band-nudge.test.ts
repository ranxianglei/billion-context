import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage } from "../src/types.js";
import { validateConfig } from "../src/config.js";

// #8153: the nudge percentage bands must judge against the UNRESERVED window
// when the host supplies it (bandBaseLimit). Measured incident: a 262144-
// window session reserved 49152 for max output, so every % line judged the
// 212992 remainder — 145K of input read 67% and tripped the host's 70%
// escalation nudge while the client and the upstream both saw ~55%. And in
// the 70–75% band the kernel stayed silent (pending < growth threshold)
// while the host re-injected a generic nudge forever, never naming the
// standing summary mass (T2 pending) that was the only thing worth
// distilling.

const LIMIT = 200_000; // the reserved judging window (modelContextLimit)
const BAND_BASE = 250_000; // the full declared window (bandBaseLimit)

function buildConfig(bandBaseLimit?: number): Config {
    return {
        tiers: { enabled: true, tier2Trigger: 1000, tier3Trigger: 2000 },
        nudge: {
            maxContextLimitPct: 0.75,
            minContextLimitPct: 0.05,
            frequency: 1,
            iterationThreshold: 15,
            force: "soft",
            growthRatio: 0.25, // 200000 * 0.25 = 50000 -> flat 50K step (KDD#8)
            growthFloor: 50_000,
            growthCap: 50_000,
            minGrowthFloor: 50_000,
            minGrowthRatio: 1,
            emergencyThresholdPct: 0.98,
        },
        promotionThreshold: 100,
        truncate: { threshold: 1 },
        merge: { maxSummaryLength: 1_000_000, minOldGenBlocks: 100 },
        compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
        protectedTools: [],
        preserveRecentMessages: 0,
        preserveRecentTokens: 0,
        modelContextLimit: LIMIT,
        ...(bandBaseLimit !== undefined ? { bandBaseLimit } : {}),
    };
}

function textMessage(role: CoreMessage["role"], id: string, text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

// 24 small messages: ~6K tokens of T1 mass — far below every threshold, so
// no growth/pressure tier can inject on mass alone. #9062: each message
// carries its ledgerSeq (1-based position), so the folds below prove a
// contiguous rid interval and the folded block stays present across turns
// (sync's stillPresent) — the stamped traffic the egress plane produces.
function smallMessages(): CoreMessage[] {
    return Array.from({ length: 24 }, (_, i) => ({
        ...textMessage(i % 2 === 0 ? "user" : "assistant", `m${i}`, `msg ${i} ` + "z".repeat(990)),
        ledgerSeq: i + 1,
    }));
}

test("#8153 A: bandBaseLimit moves the pressure line up to the full window", () => {
    const core = createCore();
    const messages = smallMessages();
    const state0 = core.processTurn({
        messages,
        state: createInitialState(),
        config: buildConfig(BAND_BASE),
        tokenCount: 5_000,
    }).state;

    // 180K input: 90% of the reserved 200K (old denominator) but 72% of the
    // full 250K — below the 75% pressure line.
    const turn = core.processTurn({
        messages,
        state: state0,
        config: buildConfig(BAND_BASE),
        tokenCount: 180_000,
    });
    assert.ok(
        Math.abs(turn.nudge.contextUsage - 180_000 / BAND_BASE) < 0.001,
        `usage judges the band base, got ${turn.nudge.contextUsage}`,
    );
    assert.equal(
        turn.nudge.breakdown.overLimit,
        0,
        `no pressure below the full-window 75%, reason: ${turn.nudge.reason}`,
    );

    // Legacy control: without bandBaseLimit the same reading is 90% of the
    // reserved window -> over limit.
    const legacy = core.processTurn({
        messages,
        state: core.processTurn({
            messages,
            state: createInitialState(),
            config: buildConfig(),
            tokenCount: 5_000,
        }).state,
        config: buildConfig(),
        tokenCount: 180_000,
    });
    assert.equal(legacy.nudge.breakdown.overLimit, 1, "legacy reads the reserved window");
});

test("#8153 A: above the full-window line the pressure path still fires", () => {
    const core = createCore();
    const messages = smallMessages();
    const state0 = core.processTurn({
        messages,
        state: createInitialState(),
        config: buildConfig(BAND_BASE),
        tokenCount: 5_000,
    }).state;

    // 195K / 250K = 78% >= 75% -> over limit on the band base (97.5% legacy).
    const turn = core.processTurn({
        messages,
        state: state0,
        config: buildConfig(BAND_BASE),
        tokenCount: 195_000,
    });
    assert.equal(turn.nudge.breakdown.overLimit, 1, `reason: ${turn.nudge.reason}`);
});

test("#8153 B: the 70-75% band names the qualifying distill tier (T2)", () => {
    const core = createCore();
    const config = buildConfig();
    const messages = smallMessages();
    let state = core.processTurn({
        messages,
        state: createInitialState(),
        config,
        tokenCount: 10_000,
    }).state;
    // A real fold whose summary is the standing mass: 150K chars ≈ 37K
    // tokens of T2 pending — over half the 50K T1 threshold, below it.
    state = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00010", summary: "s".repeat(150_000) }],
        messages,
        state,
        config,
    }).state;

    // 145K / 200K = 72.5% — inside the escalation band, below pressure.
    const turn = core.processTurn({
        messages,
        state,
        config,
        tokenCount: 145_000,
    });
    assert.equal(
        turn.nudge.shouldInject,
        true,
        `expected an escalation-band T2 nudge, got: ${turn.nudge.reason}`,
    );
    assert.equal(turn.nudge.tier, 2, `expected tier 2, reason: ${turn.nudge.reason}`);
    assert.equal(turn.nudge.breakdown.escalationBand, 1);
    assert.ok(
        turn.nudge.reason.startsWith("ESCALATION T2"),
        `reason should name the escalation band, got: ${turn.nudge.reason}`,
    );
    assert.ok(
        turn.nudge.tierTargetBlocks.length >= 1,
        "the nudge must carry the target block list",
    );
});

test("#8153 B: below the half-threshold the band stays silent", () => {
    const core = createCore();
    const config = buildConfig();
    const messages = smallMessages();
    let state = core.processTurn({
        messages,
        state: createInitialState(),
        config,
        tokenCount: 10_000,
    }).state;
    // 60K chars ≈ 15K tokens < 25K (half the 50K T1 threshold).
    state = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00010", summary: "s".repeat(60_000) }],
        messages,
        state,
        config,
    }).state;

    const turn = core.processTurn({
        messages,
        state,
        config,
        tokenCount: 145_000,
    });
    assert.equal(
        turn.nudge.shouldInject,
        false,
        `sub-half-threshold mass must not inject, got: ${turn.nudge.reason}`,
    );
    assert.equal(turn.nudge.breakdown.escalationBand, 0);
    assert.ok(
        turn.nudge.reason.includes("in escalation band"),
        `the quiet reason should name the band, got: ${turn.nudge.reason}`,
    );
});

test("#8153 B: below the band the distill mass stays gated as before", () => {
    const core = createCore();
    const config = buildConfig();
    const messages = smallMessages();
    let state = core.processTurn({
        messages,
        state: createInitialState(),
        config,
        tokenCount: 10_000,
    }).state;
    state = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00010", summary: "s".repeat(150_000) }],
        messages,
        state,
        config,
    }).state;

    // 135K / 200K = 67.5% < 70% — outside the band, nothing may fire.
    const turn = core.processTurn({
        messages,
        state,
        config,
        tokenCount: 135_000,
    });
    assert.equal(
        turn.nudge.shouldInject,
        false,
        `below the band no escalation, got: ${turn.nudge.reason}`,
    );
    assert.equal(turn.nudge.breakdown.escalationBand, 0);
});

test("#8153 B: at/above the pressure line the old pressure path owns the decision", () => {
    const core = createCore();
    const config = buildConfig();
    const messages = smallMessages();
    let state = core.processTurn({
        messages,
        state: createInitialState(),
        config,
        tokenCount: 10_000,
    }).state;
    state = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00010", summary: "s".repeat(150_000) }],
        messages,
        state,
        config,
    }).state;

    // 160K / 200K = 80% >= 75% — pressure, not the escalation band.
    const turn = core.processTurn({
        messages,
        state,
        config,
        tokenCount: 160_000,
    });
    assert.equal(turn.nudge.breakdown.overLimit, 1, `reason: ${turn.nudge.reason}`);
    assert.equal(
        turn.nudge.breakdown.escalationBand,
        0,
        "the pressure path never carries the escalation flag",
    );
});

test("#8153 B: tiers disabled -> no escalation targeting", () => {
    const core = createCore();
    const config: Config = { ...buildConfig(), tiers: { enabled: false, tier2Trigger: 1000, tier3Trigger: 2000 } };
    const messages = smallMessages();
    let state = core.processTurn({
        messages,
        state: createInitialState(),
        config,
        tokenCount: 10_000,
    }).state;
    state = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00010", summary: "s".repeat(150_000) }],
        messages,
        state,
        config,
    }).state;

    const turn = core.processTurn({
        messages,
        state,
        config,
        tokenCount: 145_000,
    });
    assert.equal(
        turn.nudge.shouldInject,
        false,
        `tiers off: no distill targeting, got: ${turn.nudge.reason}`,
    );
});

test("#8153 B: a heavier T3 condenses ahead of T2 inside the band", () => {
    const core = createCore();
    const config = buildConfig();
    const messages = smallMessages();
    let state = core.processTurn({
        messages,
        state: createInitialState(),
        config,
        tokenCount: 10_000,
    }).state;
    // First fold: tier-1 block (T2 mass ≈ 15K tokens).
    state = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00010", summary: "s".repeat(60_000) }],
        messages,
        state,
        config,
    }).state;
    // A tier-2 block over the same range (T3 mass ≈ 37K tokens > T2):
    // pendingByTier reads state.blocks by tier, so a synthetic distill
    // product is a faithful fixture for the decision under test.
    const b1 = state.blocks.find((b) => b.active && b.tier === 1)!;
    state.blocks.push({
        ...b1,
        blockId: "b3",
        tier: 2,
        summary: "t".repeat(150_000),
        createdAt: Date.now(),
    });
    assert.ok(state.blocks.some((b) => b.tier === 2 && b.active), "fixture has a tier-2 block");

    const turn = core.processTurn({
        messages,
        state,
        config,
        tokenCount: 145_000,
    });
    assert.equal(
        turn.nudge.shouldInject,
        true,
        `expected an escalation-band T3 nudge, got: ${turn.nudge.reason}`,
    );
    assert.equal(turn.nudge.tier, 3, `expected tier 3, reason: ${turn.nudge.reason}`);
    assert.equal(turn.nudge.breakdown.escalationBand, 1);
    assert.ok(turn.nudge.reason.startsWith("ESCALATION T3"), turn.nudge.reason);
});

// --- validateConfig guard (review fix) -------------------------------------
// The kernel is a library: a wiring bug that stamps bandBaseLimit below the
// reserved window (or with 0/NaN) must be LOUD, not a silent nudge blackout
// (usage pinned at 0 makes every percentage band inert).

test("#8153: validateConfig accepts a sane bandBaseLimit and rejects broken ones", () => {
    const base = buildConfig(BAND_BASE);
    assert.deepEqual(validateConfig(base), [], JSON.stringify(validateConfig(base)));

    const belowReserved = { ...base, bandBaseLimit: base.modelContextLimit - 1 };
    assert.ok(
        validateConfig(belowReserved).some((e) => e.includes("bandBaseLimit")),
        "a band base below the reserved window is a wiring error",
    );

    for (const bad of [0, -5, NaN, Number.POSITIVE_INFINITY]) {
        const cfg = { ...base, bandBaseLimit: bad };
        assert.ok(
            validateConfig(cfg).some((e) => e.includes("bandBaseLimit")),
            `bandBaseLimit=${String(bad)} must be rejected`,
        );
    }
});
