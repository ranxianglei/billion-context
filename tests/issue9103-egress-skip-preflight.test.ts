import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";

process.env.NODE_ENV = "test";

import { createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import { type ProxyOptions } from "../src/config.js";
import { preflightCompressIfNeeded, isPreflightFailFast, type Prepared } from "../src/server.js";
import { getSession } from "../src/session.js";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { egressPlaneGateOn } from "../src/knobs.js";

// #9103 (owner decision): egress mode SKIPS the preflight fold gate. The
// server-side flow table is the sole content authority for egress-on
// sessions (ruling 7439-5); preflight explores folds on the inbound blind
// view (processTurn over originalMessages), mutates session.state in place
// with no snapshot/restore, and writes no egress ledger row — its fold
// decisions diverge from the flow-table ledger (#5974). The skip predicate
// matches the plane's established session predicate exactly (the
// egress-authority checks in the prepare/handle paths):
// metadata.egressAuthority === true AND egressPlaneGateOn(). A latch alone
// (plane gate off) or the gate alone (non-egress session) must NOT skip —
// both directions pinned below, plus the skip line's per-session dedup.
//
// Fixture shape mirrors the proven #5907/#4288 precondition: a stale usage
// baseline (300k) measured under a prior wider window trips the trigger on
// its own while the actual payload (~4k tokens) FITS the 40k window — so
// WITHOUT the skip, preflight runs its kernel walk (processTurn calls are
// counted here). On an egress session the walk must never run and the same
// Prepared object must pass through untouched.

_setStoreForTest(new SessionStore({ enabled: false }));

const savedPlaneEnv = process.env.BILI_ROLLOUT_EGRESS_PLANE;
afterEach(() => {
    if (savedPlaneEnv === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlaneEnv;
});

const WINDOW = 40_000;
const STALE_BASELINE = 300_000;

function fixture() {
    const session = getSession(`eg-skip-${randomUUID()}`);
    // The #4288 precondition, set explicitly: the trigger fires off the stale
    // high baseline alone; the payload itself fits (see WINDOW above).
    session.stats.lastInputTokens = STALE_BASELINE;
    session.stats.lastInputTokensSource = "usage";
    const core = createCore();
    const config = defaultConfig(WINDOW, { preserveRecentMessages: 0, preserveRecentTokens: 0 });
    const messages: CoreMessage[] = [
        { id: "first", role: "user", contentType: "text", text: "Keep the task goal and acceptance criteria." },
        { id: "large", role: "assistant", contentType: "text", text: "FILLER_".repeat(2000) },
        { id: "last", role: "user", contentType: "text", text: "Continue the task." },
    ];
    // The stale baseline must also drive the kernel's nudge view: without a
    // non-empty compressibleRanges list preflightCompressIfNeeded early-returns
    // on the "no compressible ranges" branch before ever reaching the walk
    // under test.
    const turn = core.processTurn({ messages, state: session.state, config, tokenCount: STALE_BASELINE, renderTags: "text-only" });
    assert.ok(turn.nudge && turn.nudge.compressibleRanges.length > 0, "kernel must see foldable ranges under the stale baseline");
    const prepared: Prepared = {
        body: JSON.stringify({ model: "test-model", stream: true, input: turn.messages.map(m => ({ role: m.role, content: m.text })) }),
        session, processedMessages: turn.messages, originalMessages: messages,
        protocol: "responses", stream: true, compressInjected: false, nudge: turn.nudge,
    };
    const req = new http.IncomingMessage(new net.Socket());
    req.method = "POST";
    req.url = "http://127.0.0.1:1/responses";
    req.headers = { "content-type": "application/json" };
    const res = new http.ServerResponse(req);
    const opts: ProxyOptions = {
        host: "127.0.0.1", port: 0, upstream: "http://127.0.0.1:1/responses", routes: {},
        proxy: "", proxyMode: "direct", proxySource: "direct",
        modelContextLimit: WINDOW, kernelConfig: config,
        compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" }, compat: { roles: {} },
        streamErrorShape: "protocol", sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, passthroughSource: null,
        autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest",
        advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    };
    const logs: string[] = [];
    const log = (_level: string, message: string) => { logs.push(message); };
    // Count kernel walks: preflight's blind-view walk runs processTurn; an
    // egress session must never reach it (#9103). The fixture's own build
    // call above happened BEFORE this wrap, so the counter starts clean.
    const realProcessTurn = core.processTurn.bind(core);
    let kernelWalks = 0;
    core.processTurn = (input: Parameters<typeof realProcessTurn>[0]) => { kernelWalks++; return realProcessTurn(input); };
    let reprepares = 0;
    const runPrepare = async (): Promise<Prepared> => {
        reprepares++;
        const t = core.processTurn({ messages, state: session.state, config, tokenCount: session.stats.lastInputTokens, renderTags: "text-only" });
        return { ...prepared, processedMessages: t.messages,
            body: JSON.stringify({ model: "test-model", stream: true, input: t.messages.map(m => ({ role: m.role, content: m.text })) }) };
    };
    return { session, core, config, prepared, req, res, opts, log, logs, kernelWalks: () => kernelWalks, reprepares: () => reprepares, runPrepare };
}

type Fixture = ReturnType<typeof fixture>;

function gate(f: Fixture) {
    return preflightCompressIfNeeded(f.prepared, f.runPrepare, f.req, Buffer.from(f.prepared.body), f.res,
        f.opts, f.core, f.config, f.config.modelContextLimit, "test-model", undefined, undefined, undefined, undefined, false, f.log, "eg-skip-test");
}

test("egress session: the preflight gate is skipped — same Prepared passes through, kernel never runs, skip line deduped per session", async () => {
    // Force the plane gate ON hermetically: the ambient config may carry an
    // explicit egressPlane:false (this is the env-force convention the
    // egress suites use — env "1" beats any config tier).
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const f = fixture();
    f.session.metadata["egressAuthority"] = true;
    const outcome = await gate(f);
    assert.equal(outcome, f.prepared, "egress mode must return the SAME Prepared object — no fold, no rebuild, no fail-fast (#9103)");
    assert.equal(f.kernelWalks(), 0, "preflight's blind-view kernel walk must not run on an egress session (#9103)");
    assert.equal(f.reprepares(), 0, "the skipped gate must not re-prepare either");
    const skipLogs = f.logs.filter(l => l.includes("#9103"));
    assert.equal(skipLogs.length, 1, `exactly one skip line per session, got: ${JSON.stringify(f.logs)}`);
    assert.match(skipLogs[0], /egress mode/);
    // Dedup: a second request from the SAME session must not log the line again.
    await gate(f);
    assert.equal(f.kernelWalks(), 0);
    assert.equal(f.logs.filter(l => l.includes("#9103")).length, 1, "the skip line is deduped per session");
});

test("egress latch set but plane gate OFF: preflight runs — the skip requires latch AND gate, exactly like the plane's session predicate", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const f = fixture();
    f.session.metadata["egressAuthority"] = true;
    const outcome = await gate(f);
    assert.equal(isPreflightFailFast(outcome), false, "gate off: preflight judges as before, no fail-fast from this fixture");
    assert.ok(f.kernelWalks() > 0, "gate off: the blind-view walk must run — the skip predicate requires egressPlaneGateOn(), the latch alone does not skip");
    assert.equal(f.logs.filter(l => l.includes("#9103")).length, 0, "no skip line when the plane gate is off");
});

test("non-egress session with the plane gate on (default): preflight runs unchanged — non-egress installs are unaffected", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    assert.ok(egressPlaneGateOn(), "the plane gate is ON — this case pins that the gate alone does not skip");
    const f = fixture();
    const outcome = await gate(f);
    assert.equal(isPreflightFailFast(outcome), false);
    assert.ok(f.kernelWalks() > 0, "non-egress sessions keep the preflight walk (#9103 scope note: 非 egress 模式不受影响)");
    assert.equal(f.logs.filter(l => l.includes("#9103")).length, 0);
});
