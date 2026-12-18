// #8821 follow-up (owner decision 2026-12-18): the permissive record-only
// PROXY lane is retired. With the egress plane on, an ANONYMOUS client turn
// (no plugin identity resolved — wire header / affinity / pending register /
// sticky session.metadata.pluginAgent all absent, not a memory/qoder sidecar,
// not an explicit compression-proxy request) resends the full context with no
// plugin handshake and is now a HARD reject (EgressProxyLaneOfflineError,
// 403-class) instead of being recorded permissively. This forces the proxy
// lane onto the plugin channel — the full→incremental unification #8821 began
// on the record side.
//
// A turn that keeps a plugin identity stays served, INCLUDING the internal
// fallbacks that are record-only by design but are NOT anonymous clients:
// the pi subagent compression channel (#2268), the degraded zombie lane
// (#2155), the compression-proxy channel (#4855). Side requests (title-gen /
// compaction / tiny-budget) never enter the egress record path and stay
// exempt; with the plane off there is no egress lane to reject.
//
// This file unit-tests the pure guard `assertEgressProxyLaneOffline`. The
// end-to-end shape (anonymous → 403 proxy_lane_offline, plugin → 200 served)
// is exercised by the lane wiring in handle.ts + the four prepare-* lanes.
import { test } from "node:test";
import assert from "node:assert";
import { assertEgressProxyLaneOffline } from "../src/server/egress-lane-io.ts";
import { EgressProxyLaneOfflineError } from "../src/storage/egress-record.ts";

const SAVED_PLANE = process.env.BILI_ROLLOUT_EGRESS_PLANE;
test.afterEach(() => {
    if (SAVED_PLANE === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    else process.env.BILI_ROLLOUT_EGRESS_PLANE = SAVED_PLANE;
});

test("plane on + anonymous + not side → hard reject (EgressProxyLaneOfflineError)", () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    assert.throws(
        () => assertEgressProxyLaneOffline({ anonymousProxy: true, sideRequest: false, sessionId: "anon-1" }),
        (err: unknown) =>
            err instanceof EgressProxyLaneOfflineError &&
            /proxy lane is offline/.test((err as Error).message) &&
            /x-bili-plugin/.test((err as Error).message),
    );
});

test("plane on + plugin identity (not anonymous) → served, no throw", () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    // Covers the plugin lane AND the internal fallbacks that keep a plugin
    // identity (pi subagent #2268, degraded #2155, compression-proxy #4855):
    // handle.ts resolves anonymousProxy=false for all of them.
    assert.doesNotThrow(() =>
        assertEgressProxyLaneOffline({ anonymousProxy: false, sideRequest: false, sessionId: "plugin-1" }),
    );
});

test("plane on + side request → exempt even when the turn is otherwise anonymous", () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    // title-gen / compaction / tiny-budget never enter the record path.
    assert.doesNotThrow(() =>
        assertEgressProxyLaneOffline({ anonymousProxy: true, sideRequest: true, sessionId: "side-1" }),
    );
});

test("plane off + anonymous → exempt (no egress lane to reject)", () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    assert.doesNotThrow(() =>
        assertEgressProxyLaneOffline({ anonymousProxy: true, sideRequest: false, sessionId: "off-1" }),
    );
});

test("plane off + plugin identity → exempt (symmetry)", () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    assert.doesNotThrow(() =>
        assertEgressProxyLaneOffline({ anonymousProxy: false, sideRequest: false, sessionId: "off-2" }),
    );
});