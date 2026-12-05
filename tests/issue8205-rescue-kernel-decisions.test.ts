import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { breakerRescueGrant, withBreakerRescueSuffix, compressBreakerArmed } from "../src/stream.ts";
import { nudgeOn } from "../src/server/lane-decisions.ts";
import { parseCompressInput } from "../src/compress-tool.ts";

/**
 * #8205 — the one-shot rescue grant must follow `modelWantsIt`, not only the
 * host emergency arm.
 *
 * Incident (ses_dd2df…, 2026-12-03): the breaker armed at 68% usage; from 70%
 * on the KERNEL named the 42,042-token T2 distill pool on every request
 * (escalation band / OVER-LIMIT picks — `shouldInject: true`), but #8196's
 * grant was wired to `emergencyNudgeArmed` only, and `emergencyNudge()`
 * refuses to arm over a kernel decision by construction. 135
 * ARMED-SUPPRESSED, zero injections, session died on overflow. Fix:
 * `breakerRescueGrant(session, modelWantsIt)` in src/stream.ts + the four
 * prepare lanes hoisting `modelWantsIt` and passing the grant.
 *
 * This file pins the grant's unit semantics end-to-end through the real
 * failure loop (gate-rejected `applyRanges`), mirroring the #8193 scaffold.
 */
_setStoreForTest(new SessionStore({ enabled: false }));

const SUMMARY = "summary ".repeat(20);

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

function makeSession(): Session {
    return {
        id: `issue8205-${randomUUID()}`,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 15000, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

function makeCtx(messages: CoreMessage[], config?: Config): RewriteCtx & { session: Session; config: Config } {
    const session = makeSession();
    const res = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 });
    session.state.messageRefs = res.map;
    return { core: createCore(), config: config ?? defaultConfig(200000), messages, session, log: () => {} };
}

function fixtureMessages(): CoreMessage[] {
    const msgs: CoreMessage[] = [
        textMsg("raw_1", "assistant", "a".repeat(800)),
        textMsg("raw_2", "assistant", "b".repeat(800)),
    ];
    for (let i = 3; i <= 8; i++) msgs.push(textMsg(`raw_${i}`, "assistant", "x".repeat(5000)));
    return msgs;
}

// Three gate-rejected "too small" calls (COMPRESS_LOOP_THRESHOLD = 3) put
// the breaker in the armed, unspent state — the incident's 14:12:53 moment.
function armBreaker(ctx: RewriteCtx & { session: Session }): void {
    for (let i = 0; i < 3; i++) applyRanges(parseCompressInput(JSON.parse(JSON.stringify({ content: [{ startId: "m00001", endId: "m00001", summary: SUMMARY }] }))), ctx);
}

test("#8205: the rescue grant follows the kernel decision, is one-shot, and a sealed turn does not spend it", () => {
    const ctx = makeCtx(fixtureMessages());

    // Disarmed: no grant even with a kernel decision pending.
    assert.equal(compressBreakerArmed(ctx.session), false, "not armed before failures");
    assert.equal(breakerRescueGrant(ctx.session, true), false, "disarmed → no grant");
    assert.equal(withBreakerRescueSuffix(ctx.session, "hello"), "hello", "disarmed → wire text byte-identical");

    armBreaker(ctx);
    assert.equal(compressBreakerArmed(ctx.session), true, "armed after 3 gate rejections");

    // The incident shape: kernel named the T2 pool (modelWantsIt = true) while
    // armed → the one-shot rescue is granted.
    assert.equal(breakerRescueGrant(ctx.session, true), true, "armed + kernel decision → grant");

    // A turn where modelWantsIt is false (cadence idle) must NOT consume the
    // permission — the incident bled 135 sealed turns before anything could
    // have fired; spending the one-shot on a sealed turn would make the
    // guarantee worthless.
    assert.equal(breakerRescueGrant(ctx.session, false), false, "armed + no decision → no grant");
    assert.equal(breakerRescueGrant(ctx.session, true), true, "sealed turn did not spend the grant");

    // Consume it: the wire text carries the rescue suffix and the grant is
    // gone until a discharge reset.
    const wire = withBreakerRescueSuffix(ctx.session, "compress m00003–m00008");
    assert.ok(wire.startsWith("compress m00003–m00008 [BREAKER RESCUE:"), `suffix appended (got: ${wire.slice(0, 80)})`);
    assert.equal(breakerRescueGrant(ctx.session, true), false, "grant consumed by the wire injection");
    assert.equal(withBreakerRescueSuffix(ctx.session, "plain"), "plain", "consumed → subsequent wire text unmodified");
});

test("#8205: decay restarts the streak and hands out exactly one fresh grant", () => {
    const ctx = makeCtx(fixtureMessages());
    armBreaker(ctx);
    assert.equal(breakerRescueGrant(ctx.session, true), true, "armed → grant available");
    withBreakerRescueSuffix(ctx.session, "x");
    assert.equal(breakerRescueGrant(ctx.session, true), false, "consumed");

    // Simulate the 10-minute quiet: rewrite the streak past decay, disarmed
    // and unspent. The next failing call restarts at n=1, not armed.
    ctx.session.metadata["compressFailStreak"] = { n: 3, lastAt: Date.now() - 10 * 60 * 1000 - 1000 };
    applyRanges(parseCompressInput(JSON.parse(JSON.stringify({ content: [{ startId: "m00001", endId: "m00001", summary: SUMMARY }] }))), ctx);
    assert.equal(compressBreakerArmed(ctx.session), false, "decay + one failure → not armed yet");
    assert.equal(breakerRescueGrant(ctx.session, true), false, "not armed → no grant");

    // Re-arm: exactly one fresh grant again (the #8193 lifecycle, now for the
    // kernel-decision shape).
    applyRanges(parseCompressInput(JSON.parse(JSON.stringify({ content: [{ startId: "m00001", endId: "m00001", summary: SUMMARY }] }))), ctx);
    applyRanges(parseCompressInput(JSON.parse(JSON.stringify({ content: [{ startId: "m00001", endId: "m00001", summary: SUMMARY }] }))), ctx);
    assert.equal(compressBreakerArmed(ctx.session), true, "re-armed");
    assert.equal(breakerRescueGrant(ctx.session, true), true, "one fresh grant after re-arm");
    withBreakerRescueSuffix(ctx.session, "x");
    assert.equal(breakerRescueGrant(ctx.session, true), false, "…and exactly one");
});

test("#8205/#2432: a substrate-destruction-armed breaker refuses the rescue (the DSH 0.1.188 shape)", () => {
    const ctx = makeCtx(fixtureMessages());
    armBreaker(ctx);
    // The DSH 0.1.188 bug shape: host native compaction landed, the fold
    // substrate is destroyed, the same range stays un-anchorable — the
    // streak carries the substrate-destruction cause (compressFailureCause,
    // the prefix stays stable for startsWith matching).
    ctx.session.metadata["compressFailStreak"] = {
        n: 3,
        lastAt: Date.now(),
        cause: "substrate-destruction — host-native compaction or bulk client-side history rewrite landed outside bili's knowledge (#1729/#2193); structural, report it",
    };
    assert.equal(compressBreakerArmed(ctx.session), true, "still armed");
    assert.equal(breakerRescueGrant(ctx.session, true), false, "substrate cause → no rescue even with a kernel decision (#2432 core)");

    // Lane shape: the nudge gate sees armed + grant=false → sealed, exactly
    // the pre-#8196 behavior for this cause class. The recovery path stays
    // the receipt's acp_status + live-range steps (never collapsed).
    assert.equal(
        nudgeOn({
            injectNudge: true, hasNudgePlan: true, compressSurfaceOn: true,
            compactionTrigger: false, suppressionBypassed: true,
            breakerArmed: true,
            breakerRescue: breakerRescueGrant(ctx.session, true),
            autoFoldEngaged: false, growthFoldingArmed: false,
            modelWantsIt: true,
        }),
        false,
        "lane sealed for substrate-destruction — no compress prompt invites the un-anchorable range again",
    );
});
