import assert from "node:assert/strict";
import test from "node:test";
import { nudgeOn, suppressionBypassedFor, type NudgeGateInputs } from "../src/server/lane-decisions.ts";

const base: Omit<NudgeGateInputs, "suppressionBypassed"> = {
    injectNudge: true,
    hasNudgePlan: true,
    compressSurfaceOn: true,
    compactionTrigger: false,
    breakerArmed: false,
    autoFoldEngaged: false,
    growthFoldingArmed: false,
    modelWantsIt: true,
};

test("suppressionBypassedFor keeps normal and host-bar nudges suppressed under selfHeal", () => {
    assert.equal(suppressionBypassedFor(true, false, 0), false);
    assert.equal(suppressionBypassedFor(true, false, undefined), false);
    assert.equal(nudgeOn({ ...base, suppressionBypassed: suppressionBypassedFor(true, false, 0) }), false);
});

test("suppressionBypassedFor allows kernel emergencyOverride === 1 (>=95% overflow) through selfHeal suppression", () => {
    assert.equal(suppressionBypassedFor(true, false, 1), true);
    assert.equal(nudgeOn({ ...base, suppressionBypassed: suppressionBypassedFor(true, false, 1) }), true);
});

test("suppressionBypassedFor preserves unsuppressed and decide-fallback behavior", () => {
    assert.equal(suppressionBypassedFor(false, false, 0), true);
    assert.equal(suppressionBypassedFor(true, true, 0), true);
});
