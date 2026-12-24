import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { getSession, resetSessionCompression } from "../src/session.ts";
import { evaluateSelfHealRound, nudgeSuppressed } from "../src/session-self-heal.ts";
import { emergencyNudgeArmed } from "../src/server/budget.ts";

test("resetSessionCompression clears selfHeal latch + streak counters, emergencyNudgeGate, compressLoopStreak, and foldEpochConfirmPending", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const s = getSession(`compaction-clear-${randomUUID()}`);
    for (let i = 0; i < 5; i++) {
        evaluateSelfHealRound(s, {
            nudgeActive: true,
            pluginHeaderPresent: false,
            biliToolsDeclared: true,
            biliToolUses: 0,
            degradeAvailable: false,
        }, () => {});
    }
    assert.equal(nudgeSuppressed(s), true, "precondition: selfHeal suppress-nudge latched");

    const fakeEmergency = {
        shouldNudge: false,
        usageRatio: 0.72,
        pendingT1: 30_000,
        pendingT2: 0,
        pendingT3: 0,
        compressibleRanges: [{ startRef: "m00001", endRef: "m00010", chars: 40_000, tokens: 10_000, tier: 1 }],
        reason: "test",
    } as never;
    assert.equal(emergencyNudgeArmed(s, fakeEmergency, 5_000, 180_000, 50_000, 0.75), true);
    assert.equal(emergencyNudgeArmed(s, fakeEmergency, 5_000, 180_000, 50_000, 0.75), false);
    s.metadata.compressFailStreak = 5;
    s.metadata.compressLoopStreak = 5;
    s.metadata.foldEpochConfirmPending = true;

    resetSessionCompression(s);

    assert.equal(nudgeSuppressed(s), false, "selfHeal must be cleared after compaction rebase");
    assert.equal(emergencyNudgeArmed(s, fakeEmergency, 5_000, 145_000, 50_000, 0.75), true, "emergencyNudgeGate must re-arm after compaction rebase");
    assert.equal(s.metadata.compressFailStreak, undefined);
    assert.equal(s.metadata.compressLoopStreak, undefined);
    assert.equal(s.metadata.foldEpochConfirmPending, undefined);
});
