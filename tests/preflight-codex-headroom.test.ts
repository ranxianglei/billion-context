import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { tmpdir } from "node:os";

process.env.NODE_ENV = "test";
// Hermetic config: the Codex health bar these tests pin comes from
// codexCompactMode(), which reads BILI_CODEX_COMPACT first and otherwise falls
// through to the config file. Point BILI_CONFIG_FILE at an absent per-process
// file so a developer machine's billion-context.json (which could set
// codexCompact:"pass" and silently disarm the bar) can never change the result.
process.env.BILI_CONFIG_FILE = path.join(tmpdir(), "preflight-codex-headroom-absent-" + process.pid + ".json");

import type { CoreMessage } from "acp-kernel";
import { estimateCoreMessages } from "../src/preflight.ts";
import { isPreflightFailFast, type Prepared } from "../src/server.ts";
import { asciiConversation, installFoldTeardown, makeFoldHarness } from "./helpers/preflight-fold.ts";

// #9437: migrated from the e2e startServer+fetch shape to the shared
// preflight-fold harness. Under egress-plane ON (the default since 2026-12-09)
// a plain e2e request latches the session (metadata["egressAuthority"]) and the
// preflight fold gate is skipped by design (#9103), so these fold-mechanism
// tests can no longer observe the fold through the wire. The harness drives
// preflightCompressIfNeeded directly on a NON-LATCHED session with refs present,
// which is the sanctioned way to exercise the fold under eg-on (#9319).
//
// What each test pins is the MECHANISM, not the e2e transport: the Codex 90%
// health bar (CODEX_COMPACT_HEALTH_RATIO) makes preflight fold a request that
// already fits the hard window but misses the native-compact gate; the walk
// keeps folding across multiple ranges; protected recent content is never
// relaxed for headroom alone; and non-intercept / non-Codex hosts keep the
// plain hard-window threshold. The compaction_trigger / native-compaction
// round-trip that the old e2e also exercised is covered independently by
// tests/codex-compact-e2e.test.ts and tests/codex-compact.test.ts.

const LIMIT = 20_000;
const BAR = Math.round(LIMIT * 0.9); // 18_000 — the Codex native-compact health bar
const CODEX_UA = "codex_cli_rs/0.1.0 (linux x86_64)";
const SUMMARY =
    "HEADROOM-SUMMARY: preserved the completed investigation and decisions; the repeated historical payload is no longer needed for the current task.";

installFoldTeardown();

// The Codex bar only applies to the responses protocol (server.ts:
// protocol === "responses" && codexHealthBarApplies(headers)).
const RESPONSES = { protocol: "responses" as const, fixedWindow: LIMIT, configWindow: LIMIT };

interface HeadroomConfigOptions {
    preserveRecentMessages?: number;
    preserveRecentTokens?: number;
}

async function foldHeadroom(
    reqHeaders: Record<string, string>,
    messages: CoreMessage[],
    configOptions?: HeadroomConfigOptions,
    requireAdvertisedCandidate?: boolean,
) {
    const h = await makeFoldHarness({
        messages,
        mode: "overflow",
        ...RESPONSES,
        model: "gpt-resp",
        summaryText: SUMMARY,
        lastInputTokens: estimateCoreMessages(messages),
        reqHeaders,
        ...(configOptions ? { configOptions } : {}),
        ...(requireAdvertisedCandidate === false ? { requireAdvertisedCandidate: false } : {}),
    });
    try {
        const outcome = await h.run();
        return { h, outcome };
    } finally {
        await h.teardown();
    }
}

for (const plugin of [false, true]) {
    test("Codex intercept folds a fitting 90-100% request before native compact (plugin=" + plugin + ")", async () => {
        // ~19k tokens: fits the 20k window but clears the 18k health bar, so the
        // bar (not the hard window) is what forces a fold.
        const messages = asciiConversation(445, 10);
        const reqHeaders: Record<string, string> = plugin
            ? { "user-agent": CODEX_UA, "x-bili-plugin": "codex" }
            : { "user-agent": CODEX_UA };
        const { h, outcome } = await foldHeadroom(reqHeaders, messages);
        assert.equal(isPreflightFailFast(outcome), false, "a fitting payload must not be refused");
        assert.ok(h.summaryCalls() >= 1, "preflight must make room before the native 90% gate");
        const post = outcome as Prepared;
        const postFold = estimateCoreMessages(post.processedMessages);
        assert.ok(postFold < BAR, "post-fold " + postFold + " must clear the " + BAR + " bar");
        assert.ok(postFold < estimateCoreMessages(messages), "the fold must shrink the payload");
    });
}

test("Codex preflight keeps folding after fitting the hard window while missing headroom", async () => {
    // ~32k tokens: over the hard window AND the bar — the walk keeps folding
    // across multiple ranges until it clears the bar.
    const messages = asciiConversation(142, 50);
    const { h, outcome } = await foldHeadroom({ "user-agent": CODEX_UA }, messages);
    assert.equal(isPreflightFailFast(outcome), false);
    assert.ok(h.summaryCalls() >= 2, "preflight continues across multiple ranges (got " + h.summaryCalls() + ")");
    const post = outcome as Prepared;
    assert.ok(estimateCoreMessages(post.processedMessages) < BAR, "multi-range walk must clear the bar");
});

test("Codex forwards hard-fitting protected recent content without relaxing it for headroom", async () => {
    // Two messages, both inside the protected recent zone, payload below the
    // hard window. Headroom alone must NOT relax protection: no fold, forward.
    const messages = asciiConversation(2233, 2);
    const { h, outcome } = await foldHeadroom(
        { "user-agent": CODEX_UA },
        messages,
        { preserveRecentMessages: 2, preserveRecentTokens: 0 },
        false, // zero advertised candidates is the INTENDED geometry here
    );
    assert.equal(isPreflightFailFast(outcome), false, "protected recent content is forwarded, not refused");
    assert.equal(h.summaryCalls(), 0, "no summaries of protected recent content");
    // The 0-fold must be the protected zone doing its job, NOT the health bar
    // silently failing to arm: the payload is over the 90% bar, so the trigger
    // MUST fire and preflight MUST log reaching the target (the guard below
    // matches whichever path it takes — the walk, or the fit-forward early
    // return for a sub-window payload). Without this, a bar regression would
    // also show 0 summaries and pass vacuously.
    assert.ok(h.logs.some((l) => /target reached|compressing before forward|made no progress|forwarding as-is/.test(l)),
        "the health bar must arm the trigger (a bar regression must not pass as a silent 0-fold)");
    const post = outcome as Prepared;
    assert.equal(estimateCoreMessages(post.processedMessages), estimateCoreMessages(messages), "recent content remains intact");
});

for (const control of [
    { name: "Codex pass mode keeps the existing hard-window threshold", env: "pass", userAgent: CODEX_UA },
    { name: "non-Codex intercept mode keeps the existing hard-window threshold", env: undefined, userAgent: "other-client/1.0" },
]) {
    test(control.name, async () => {
        // No health bar applies, so a payload that fits the hard window (20k)
        // never trips preflight — the threshold stays at the window, not 90%.
        const prevCompact = process.env.BILI_CODEX_COMPACT;
        if (control.env === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = control.env;
        try {
            const messages = asciiConversation(445, 10);
            assert.ok(estimateCoreMessages(messages) > BAR,
                "the control payload must sit ABOVE the 90% bar, so a 0-fold is a threshold decision (bar disarmed) and not 'the payload simply fit'");
            const { h, outcome } = await foldHeadroom({ "user-agent": control.userAgent }, messages);
            assert.equal(isPreflightFailFast(outcome), false, "fitting control request forwards without preflight");
            assert.equal(h.summaryCalls(), 0, "no bar => no headroom fold");
        } finally {
            if (prevCompact === undefined) delete process.env.BILI_CODEX_COMPACT;
            else process.env.BILI_CODEX_COMPACT = prevCompact;
        }
    });
}
