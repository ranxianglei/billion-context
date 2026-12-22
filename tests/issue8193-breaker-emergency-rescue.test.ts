import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { breakerRescueAvailable, markBreakerRescued, withBreakerRescueSuffix, compressBreakerArmed } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";

_setStoreForTest(new SessionStore({ enabled: false }));

const SUMMARY = "summary ".repeat(20);

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

function makeSession(): Session {
    return {
        id: `issue8193-${randomUUID()}`,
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

function makeCtx(messages: CoreMessage[], config?: Config, logs?: string[]): RewriteCtx & { session: Session; config: Config } {
    const session = makeSession();
    const res = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 });
    session.state.messageRefs = res.map;
    return { core: createCore(), config: config ?? defaultConfig(200000), messages, session, log: logs ? (m) => logs.push(m) : () => {} };
}

// Two small messages (800 chars — strictly under the 5000-char range minimum,
// so a single-message range over either is the incident's "too small" gate
// verdict) plus six 5000-char messages (a 6-message range that clears the
// gate and folds substantial mass — the rescue shape).
function fixtureMessages(): CoreMessage[] {
    const msgs: CoreMessage[] = [
        textMsg("raw_1", "assistant", "a".repeat(800)),
        textMsg("raw_2", "assistant", "b".repeat(800)),
    ];
    for (let i = 3; i <= 8; i++) msgs.push(textMsg(`raw_${i}`, "assistant", "x".repeat(5000)));
    return msgs;
}

function validArgs(startId: string, endId: string) {
    return JSON.parse(JSON.stringify({ content: [{ startId, endId, summary: SUMMARY }] }));
}

// The incident shape (ses_dd2df…, 146× "too small" over a protected
// frontier): one gate-rejected range, re-issued every round.
const GATE_REJECT_SPEC = () => parseCompressInput(validArgs("m00001", "m00001"));

test("#8193: gate-rejected receipts collapse to the short refusal past the arm moment (the 146-failure bleed path)", () => {
    const logs: string[] = [];
    const ctx = makeCtx(fixtureMessages(), undefined, logs);

    const f1 = applyRanges(GATE_REJECT_SPEC(), ctx).text;
    assert.ok(f1.startsWith("[Compression FAILED:"), `failure 1 (got: ${f1.slice(0, 120)})`);
    assert.match(f1, /too small/, "failure 1 carries the kernel gate verdict");
    assert.ok(!f1.includes("CIRCUIT BREAKER"), "failure 1 not armed");

    const f2 = applyRanges(GATE_REJECT_SPEC(), ctx).text;
    assert.ok(f2.startsWith("[Compression FAILED:"), "failure 2 full receipt");
    assert.ok(!f2.includes("CIRCUIT BREAKER"), "failure 2 not armed");

    // arm moment (n == threshold): verbatim paragraph AND the full kernel
    // verdict stay — the #4812 invariant, now covering the gate path too.
    const f3 = applyRanges(GATE_REJECT_SPEC(), ctx).text;
    assert.match(f3, /COMPRESS CIRCUIT BREAKER: 3 consecutive/, "arm-moment paragraph rides the gate receipt");
    assert.match(f3, /too small/, "arm-moment receipt keeps the full gate verdict");

    // n > threshold: the ~300–500 tok diagnostic bleed stops.
    const f4 = applyRanges(GATE_REJECT_SPEC(), ctx).text;
    assert.ok(f4.startsWith("[Compression refused:"), `failure 4 collapses (got: ${f4.slice(0, 120)})`);
    assert.match(f4, /still armed \(4 consecutive failures\)/, "names the armed count");
    assert.match(f4, /this range folded nothing/, "states the gate outcome without the verdict detail");
    assert.doesNotMatch(f4, /too small/, "no re-broadcast kernel diagnostics");
    assert.doesNotMatch(f4, /Combine more messages/, "no retry bait (the incident's slide trigger)");
    assert.doesNotMatch(f4, /acp_status/, "no contradictory order beside the stop (#2360)");
    assert.doesNotMatch(f4, /m\d{5}/, "no refs to echo (#2146 echo channel stays dead)");
    assert.match(f4, /one substantial fold clears the breaker \(a trivial one that saves almost nothing does not count\) or 10 minutes/, "states the disarm conditions (#7300)");
    assert.match(f4, /If an emergency nudge has named a larger compressible range, fold that one instead/, "points at the rescue channel conditionally (no phantom claim)");
    assert.ok(f4.length < 700, `short refusal stays small (got ${f4.length} chars)`);

    const f5 = applyRanges(GATE_REJECT_SPEC(), ctx).text;
    assert.match(f5, /still armed \(5 consecutive failures\)/, "count keeps climbing while refused");

    const streak = ctx.session.metadata["compressFailStreak"] as { n: number };
    assert.equal(streak.n, 5, "refused gate calls keep counting (hammering cannot ride out the decay)");
    assert.ok(logs.some((l) => l.includes("gate-rejected receipt collapsed to short refusal")), "operator log carries the collapse line");
});

test("#8193: a valid big range still compresses while armed and discharges the breaker", () => {
    const ctx = makeCtx(fixtureMessages());
    for (let i = 0; i < 4; i++) applyRanges(GATE_REJECT_SPEC(), ctx);
    assert.ok(compressBreakerArmed(ctx.session), "armed before the rescue fold");
    const ok = applyRanges(parseCompressInput(validArgs("m00003", "m00008")), ctx).text;
    assert.ok(ok.startsWith("[Compressed "), `big range compresses while armed (got: ${ok.slice(0, 120)})`);
    assert.equal(ctx.session.metadata["compressFailStreak"], undefined, "substantial success clears the streak");
});

test("#8193: substrate-destruction streak cause never collapses (the #2432 recovery step must stay visible)", () => {
    const ctx = makeCtx(fixtureMessages());
    ctx.session.metadata["compressFailStreak"] = { n: 3, lastAt: Date.now(), cause: "substrate-destruction — host-native compaction landed outside bili's knowledge (#1729/#2193); structural, report it" };
    const f4 = applyRanges(GATE_REJECT_SPEC(), ctx).text;
    assert.ok(!f4.startsWith("[Compression refused:"), `substrate cause stays on the full receipt (got: ${f4.slice(0, 120)})`);
    assert.match(f4, /too small/, "kernel verdict still shown to the model");
    assert.match(f4, /COMPRESS CIRCUIT BREAKER: 4 consecutive/, "count keeps climbing on the full receipt");
});

test("#8193: the one-shot rescue permission — issue, consume, no re-issue, restart with a fresh streak", () => {
    const ctx = makeCtx(fixtureMessages());

    // disarmed: the wrapper is a no-op (same string, no metadata)
    const plain = "nudge text";
    assert.equal(withBreakerRescueSuffix(ctx.session, plain), plain, "disarmed → text untouched");
    assert.equal(ctx.session.metadata["compressFailStreak"], undefined, "disarmed → no metadata written");
    assert.equal(breakerRescueAvailable(ctx.session), false, "disarmed → no permission");
    markBreakerRescued(ctx.session);
    assert.equal(ctx.session.metadata["compressFailStreak"], undefined, "markBreakerRescued is a no-op while disarmed");

    // arm by 3 real gate failures
    for (let i = 0; i < 3; i++) applyRanges(GATE_REJECT_SPEC(), ctx);
    assert.equal(breakerRescueAvailable(ctx.session), true, "armed + fresh streak → permission available");

    // the wire wrapper consumes it
    const wired = withBreakerRescueSuffix(ctx.session, plain);
    assert.ok(wired.startsWith(plain), "original nudge text stays intact");
    assert.match(wired, /BREAKER RESCUE/, "rescue framing appended");
    assert.match(wired, /overrides its STOP order for ONE call/, "states the one-call override");
    assert.match(wired, /One substantial fold clears the breaker/, "states the discharge condition");
    assert.equal(breakerRescueAvailable(ctx.session), false, "permission consumed — no second injection this streak");
    const s = ctx.session.metadata["compressFailStreak"] as unknown as { n: number; rescued?: boolean };
    assert.equal(s.rescued, true, "flag persists on the streak");

    // failures keep counting and the flag survives them (no re-arm of the permission)
    applyRanges(GATE_REJECT_SPEC(), ctx);
    assert.equal((ctx.session.metadata["compressFailStreak"] as unknown as { n: number; rescued?: boolean }).rescued, true, "rescued flag carries across in-streak failures");
    assert.equal(breakerRescueAvailable(ctx.session), false, "still no second injection");

    // decay restarts the streak fresh — permission returns with the next arm
    ctx.session.metadata["compressFailStreak"] = { n: 5, lastAt: Date.now() - 11 * 60 * 1000, rescued: true };
    applyRanges(GATE_REJECT_SPEC(), ctx);
    const fresh = ctx.session.metadata["compressFailStreak"] as { n: number; rescued?: boolean };
    assert.equal(fresh.n, 1, "decayed streak restarts at n=1");
    assert.equal(fresh.rescued, undefined, "rescue flag dies with the old streak");
});

test("#8193: preflight lane (loopTracking:false) gate failures never collapse", () => {
    const ctx = makeCtx(fixtureMessages());
    for (let i = 0; i < 5; i++) {
        const out = applyRanges(GATE_REJECT_SPEC(), ctx, { loopTracking: false }).text;
        assert.ok(out.startsWith("[Compression FAILED:"), "internal lane keeps the full gate receipt");
        assert.match(out, /too small/, "no collapse — internal lane never arms");
    }
    assert.equal(ctx.session.metadata["compressFailStreak"], undefined, "streak untouched across 5 internal failures");
});
