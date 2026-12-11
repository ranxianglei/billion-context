// #8574: the base-less respawn wall must back off like the registration-streak
// back-off (#3380) does. Field: an unwritable state dir made every spawn land a
// proxy the launcher could not discover; the flat 10s retry spawned ~50
// proxies/hour (~100 MB each) with no visible signal.
import assert from "node:assert/strict";
import test from "node:test";

import { respawnBackoffMs } from "../src/agent/dsh-native.ts";

const SAVED = process.env.BILI_DSH_RETRY_INTERVAL_MS;

function withInterval(value: string | undefined): void {
    if (value === undefined) delete process.env.BILI_DSH_RETRY_INTERVAL_MS;
    else process.env.BILI_DSH_RETRY_INTERVAL_MS = value;
}

test("#8574 spawn back-off doubles from the retry interval", () => {
    withInterval("10000");
    try {
        assert.equal(respawnBackoffMs(0), 10_000);
        assert.equal(respawnBackoffMs(1), 20_000);
        assert.equal(respawnBackoffMs(2), 40_000);
        assert.equal(respawnBackoffMs(5), 320_000);
    } finally {
        withInterval(SAVED);
    }
});

test("#8574 spawn back-off is capped at ten minutes", () => {
    withInterval("10000");
    try {
        assert.equal(respawnBackoffMs(6), 600_000); // 640s → capped
        assert.equal(respawnBackoffMs(30), 600_000);
    } finally {
        withInterval(SAVED);
    }
});

test("#8574 default retry interval keeps the documented 10s base", () => {
    withInterval(undefined);
    try {
        assert.equal(respawnBackoffMs(0), 10_000);
        assert.equal(respawnBackoffMs(1), 20_000);
    } finally {
        withInterval(SAVED);
    }
});
