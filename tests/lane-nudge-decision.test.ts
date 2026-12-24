import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultConfig, type Config, type NudgeBreakdown, type NudgeDecision } from "acp-kernel";
import { computeNudgeDecision, type LaneDecisions } from "../src/server/lane-decisions.js";
import { ANONYMOUS } from "../src/host-profiles.js";
import type { DecideConfig } from "../src/nudge-decide.js";
import type { Session } from "../src/session.js";

// #9174 layer-2: computeNudgeDecision folds the nudge decision block that the
// four lanes (openai/anthropic/google/responses) carried verbatim into ONE
// shared function. The two deliberate responses-side differences
// (compactionTrigger, codex health window) are now explicit inputs. The core
// admission gate (nudgeOn) is already pinned bit-for-bit by the boolean cube in
// lane-decisions-b-class.test.ts; THIS file pins the decision block's OWN
// computations — the responses-only suppression, the decide-ladder arm/fallback,
// and emergency-pressure recognition — so a refactor that moves the block cannot
// silently change a verdict.

function mkNudge(over: Partial<NudgeDecision> = {}): NudgeDecision {
    const breakdown = {
        usage: 0, growth: 0, growthReference: 0, effectiveThreshold: 0,
        nudgeGrowthTokens: 0, growthFloor: 0, hasPendingNudge: 0, overLimit: 0,
        emergencyOverride: 0, pendingT1: 0, pendingT2: 0, pendingT3: 0,
    } as NudgeBreakdown;
    return { shouldInject: false, reason: "test", compressibleRanges: [], contextUsage: 0, tier: null, breakdown, ...over };
}

function mkSession(metadata: Record<string, unknown> = {}): Session {
    // computeNudgeDecision reads session.metadata (nudgeSuppressed /
    // compressBreakerArmed / autoFold* / emergencyNudgeArmed / ladderMode) and
    // session.state.nextBlockId (reductionKeyOf, the emergency-backoff key).
    // Nothing else off the session is touched.
    return { metadata, state: { nextBlockId: 0 } } as unknown as Session;
}

function mkLane(compressSurfaceOn: boolean): LaneDecisions {
    return {
        compressSurfaceOn, compressSurfaceOff: !compressSurfaceOn,
        toolsReachable: { compress: compressSurfaceOn }, mcpDialect: false,
        billingBlockWanted: false, profile: ANONYMOUS, observed: {},
    } as unknown as LaneDecisions;
}

function mkConfig(): Config {
    return defaultConfig(200_000);
}

test("legacy cadence: the kernel says inject → the advisory reaches the model", () => {
    const r = computeNudgeDecision({
        nudge: mkNudge({ shouldInject: true }), injectNudge: true, laneDecisions: mkLane(true),
        session: mkSession(), loopConfig: mkConfig(), tokenCount: 1000,
        nudgeHeldAfterReject: false, decide: undefined,
    });
    assert.equal(r.modelWantsIt, true);
    assert.equal(r.willInjectNudge, true);
    assert.equal(r.emergencyPressureHeld, false);
});

test("model veto: shouldInject=false with no emergency pressure → nothing injected", () => {
    const r = computeNudgeDecision({
        nudge: mkNudge({ shouldInject: false, contextUsage: 0.1 }), injectNudge: true,
        laneDecisions: mkLane(true), session: mkSession(), loopConfig: mkConfig(),
        tokenCount: 1000, nudgeHeldAfterReject: false, decide: undefined,
    });
    assert.equal(r.modelWantsIt, false);
    assert.equal(r.willInjectNudge, false);
    assert.equal(r.emergencyPressureHeld, false);
});

test("responses: a compaction trigger keeps the surface but suppresses the injection", () => {
    const base = {
        nudge: mkNudge({ shouldInject: true }), injectNudge: true, laneDecisions: mkLane(true),
        session: mkSession(), loopConfig: mkConfig(), tokenCount: 1000,
        nudgeHeldAfterReject: false, decide: undefined,
    };
    // The other three wires pass compactionTrigger=false → it injects.
    assert.equal(computeNudgeDecision({ ...base }).willInjectNudge, true);
    // responses' compaction-trigger request → the gate suppresses the injection.
    assert.equal(computeNudgeDecision({ ...base, compactionTrigger: true }).willInjectNudge, false);
});

test("decide ladder: a tier-1 arm punches through suppression only in fallback mode", () => {
    const decide: DecideConfig = { maxTokens: 1000 };
    const nudge = mkNudge({ shouldInject: false, tier: 1 }); // breakdown.emergencyOverride=0 (≠1)
    // #3004: three consecutive decide failures latch ladderMode=fallback.
    const fb = computeNudgeDecision({
        nudge, injectNudge: true, laneDecisions: mkLane(true),
        session: mkSession({ nudgeDecideFails: 3 }), loopConfig: mkConfig(),
        tokenCount: 1000, nudgeHeldAfterReject: false, decide,
    });
    assert.equal(fb.decideTier1Arm, true);
    assert.equal(fb.decideFallbackOverride, true);
    // Healthy ladder (try mode): the arm is set, but there is no fallback override.
    const tryMode = computeNudgeDecision({
        nudge, injectNudge: true, laneDecisions: mkLane(true),
        session: mkSession({ nudgeDecideFails: 0 }), loopConfig: mkConfig(),
        tokenCount: 1000, nudgeHeldAfterReject: false, decide,
    });
    assert.equal(tryMode.decideTier1Arm, true);
    assert.equal(tryMode.decideFallbackOverride, false);
});

test("emergency pressure: recognized by the pure check and armed on first sight", () => {
    // shouldInject=false but usage past the escalation line + a compressible
    // range → emergencyNudgeForConfig (pure) is true; a fresh session (no gate)
    // arms on first sight, so the emergency advisory does reach the model.
    const r = computeNudgeDecision({
        nudge: mkNudge({ shouldInject: false, contextUsage: 0.8, compressibleRanges: [{ startRef: "m1", endRef: "m2", count: 2, tokens: 5000, toolPct: 0, textPct: 100, chars: 20000 }] }),
        injectNudge: true, laneDecisions: mkLane(true), session: mkSession(), loopConfig: mkConfig(),
        tokenCount: 1000, nudgeHeldAfterReject: false, decide: undefined,
    });
    assert.equal(r.emergencyPressureHeld, true);
    assert.equal(r.nudgeEmergency, true);
    assert.equal(r.modelWantsIt, true);
    assert.equal(r.willInjectNudge, true);
});
