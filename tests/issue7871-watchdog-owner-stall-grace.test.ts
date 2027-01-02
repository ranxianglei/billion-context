// #7871: an owner that is ALIVE but stalled — every thread of the process
// frozen by OS-level starvation or a stop-the-world heap pause — sends no
// heartbeat for 24–30s while kill-0 keeps reading alive. The proxy's own loop
// is healthy in that shape, so #5152's loop-lag widening has no evidence to
// widen with, and the stale-heartbeat branch removed a live owner → proxy exit
// → every attached session ECONNREFUSED (#7871: OpenCode 28s; dsh 24s with a
// 1.5GB heap, same pid beating again two minutes later).
//
// Pinned here: the default window tolerates the measured stalls, a genuinely
// silent owner still dies, and the kill-0 axis is untouched.

import test from "node:test";
import assert from "node:assert/strict";
import { WATCHER_HEARTBEAT_GRACE_MS, tickWatchedPid } from "../src/server.ts";
import type { PidProbe } from "../src/instance.ts";

// Mirrors the watchdog's own cadence (src/server.ts WATCHER_TICK_MS /
// WATCHER_HEARTBEAT_CONFIRM_TICKS): 2s per tick, 5 agreeing ticks to confirm.
const TICK_MS = 2_000;
const CONFIRM_TICKS = 5;
const LAST_SEEN = 1_000_000;
const alive: PidProbe = { alive: true };

function staleRun(silenceMs: number, graceMs: number, ticks = CONFIRM_TICKS): { removed: boolean; staleHeartbeat: boolean } {
    let hbStreak: number | undefined;
    let removed = false;
    let staleHeartbeat = false;
    for (let i = 1; i <= ticks; i++) {
        const d = tickWatchedPid(alive, LAST_SEEN, LAST_SEEN + silenceMs + i * TICK_MS, undefined, hbStreak, { heartbeatGraceMs: graceMs, confirmTicks: 3, heartbeatConfirmTicks: CONFIRM_TICKS });
        hbStreak = d.hbStreak;
        removed = d.removed;
        staleHeartbeat = d.staleHeartbeat;
    }
    return { removed, staleHeartbeat };
}

test("#7871 the pre-fix 15s window removes a live owner after a 24s stall (repro)", () => {
    assert.equal(staleRun(24_000, 15_000).removed, true, "15s grace + 5 ticks confirms while the pid is alive — the reported false death");
});

test("#7871 the raised default tolerates the measured stalls", () => {
    for (const silence of [24_000, 28_000, 30_000, 61_000]) {
        assert.equal(staleRun(silence, WATCHER_HEARTBEAT_GRACE_MS).removed, false, `${silence}ms of silence is a busy owner, not a dead one`);
    }
});

test("#7871 the window covers at least 30 missed 5s beats", () => {
    assert.ok(WATCHER_HEARTBEAT_GRACE_MS >= 30 * 5_000, `grace is ${WATCHER_HEARTBEAT_GRACE_MS}ms`);
});

test("#7871 a genuinely silent owner still dies (#3544 anti-reuse guarantee)", () => {
    const d = staleRun(10 * 60_000, WATCHER_HEARTBEAT_GRACE_MS);
    assert.equal(d.removed, true, "silence past the window is still death");
    assert.equal(d.staleHeartbeat, true, "and it is attributed to the heartbeat branch, not a kill-0 failure");
});

test("#7871 the kill-0 axis is untouched by the window", () => {
    const dead: PidProbe = { alive: false, errCode: "ESRCH" };
    let streak: number | undefined;
    let removed = false;
    for (let i = 1; i <= 3; i++) {
        const d = tickWatchedPid(dead, LAST_SEEN, LAST_SEEN + i * TICK_MS, streak, undefined, { heartbeatGraceMs: WATCHER_HEARTBEAT_GRACE_MS, confirmTicks: 3, heartbeatConfirmTicks: CONFIRM_TICKS });
        streak = d.streak;
        removed = d.removed;
    }
    assert.equal(removed, true, "a real death is still retired in ~6s, independent of the heartbeat window");
});