import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import type { ProxyOptions } from "../src/config.ts";

process.env.NODE_ENV = "test";

// #971: launcher env channel for max output — set before the dynamic imports
// below (the server module freezes it at load, mirroring
// LAUNCHER_MODEL_WINDOWS).
process.env.BILI_LAUNCHER_MODEL_MAX_OUTPUTS = JSON.stringify({
    "headroom-launch-model": 80_000,
    "headroom-rank-model": 10_000,
});

const { defaultConfig } = await import("acp-kernel");
const { startServer } = await import("../src/server.ts");
const { SessionStore, _setStoreForTest } = await import("../src/persist.ts");
const { _setForTest: setRegistryForTest } = await import("../src/registry.ts");
const { listSessions } = await import("../src/session.ts");

// #924: harnesses that omit every output-budget field (Codex native Responses
// sends no max_output_tokens) previously got NO headroom reservation at all —
// the fallback chain (per-route ModelEntry.output → models.dev registry
// ceiling — the BUILD-TIME snapshot floor since #8093 → 0) must stand in for
// the missing budget through the SAME capped reservation.
//
// #8153 RE-POINT: the nudge percentage bands now judge against the UNRESERVED
// (band) window — the output reservation no longer pulls the 70%/75% lines
// down (measured incident: 145K input read 67% of a reserved 212992 window
// and tripped the host's 70% escalation nudge while everyone else saw ~55%
// of the declared 262144). These e2e tests keep every reservation SOURCE
// (configured output / registry ceiling / launcher env / plugin header) but
// their nudge observation now pins the band basis: 120k input is 80% of the
// reserved 150k (old: nudge, 31) but only 60% of the full 200k band
// (new: silent, 30). The pressure nudge still fires at the full-window
// percentage — see the band-crossing case below. Same observation technique
// as fallback-window-floor.test.ts.
//
// #8153 OBSERVATION SHIFT: the band-basis nudge count is IDENTICAL for every
// reserved size (120k/200k = 60% whether 50k, 10k or 0k is reserved), so the
// AMOUNT each reservation source produces can no longer be read off the
// count. Each scenario pins it via `expectReserved` on the #4205 metadata
// caliber (reservedContextLimit) — without that assertion a source regressing
// to no-reservation would leave every count green.

function okJson(promptTokens: number): string {
    return JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 3, total_tokens: promptTokens + 3 },
    });
}

function turn2Messages(): { role: "user" | "assistant"; content: string }[] {
    const longText = "x".repeat(20_000);
    const filler: { role: "user" | "assistant"; content: string }[] = [];
    for (let i = 1; i <= 12; i++) {
        filler.push({ role: "user", content: `q${i} ` + "f".repeat(997) });
        filler.push({ role: "assistant", content: `a${i} ` + "e".repeat(997) });
    }
    // The long text sits OUTSIDE both protected zones (preserveRecentMessages=5
    // and the preserveRecentTokens=5000 tail walk) so the OVER-LIMIT nudge has
    // viable compressible content to point at.
    return [
        { role: "user", content: "hello" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "continue" },
        { role: "assistant", content: longText },
        ...filler,
        { role: "user", content: "now summarize" },
    ];
}

type Scenario = {
    session: string;
    model: string;
    models?: Record<string, { context?: number; output?: number }>;
    registry?: Record<string, { limit?: { context?: number; output?: number } }>;
    // Authoritative operator window (compress.modelContextLimit). Needed when
    // the scenario has NO route model entry AND no runtime-registry context:
    // otherwise the window falls to the async registry fallback (bundled
    // snapshot floor, e.g. 400k for gpt-5.1) and the headroom math runs
    // against that instead of the 200k the tests are written for.
    window?: number;
    maxTokens?: number;
    headers?: Record<string, string>;
    // #4998: ACP tool names this round declares on the wire (plugin-lane
    // compress reachability is observed per request).
    tools?: string[];
    // Input tokens the turn-2 usage report claims (default 120_000).
    input?: number;
    // #8153: the reservation AMOUNT this scenario's source must produce
    // (window − reserved), pinned on the #4205 metadata caliber because the
    // band-basis nudge count no longer discriminates reserved sizes.
    expectReserved?: number;
};

async function turn2MessageCount(s: Scenario): Promise<number> {
    const input = s.input ?? 120_000;
    const received: unknown[][] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            received.push(body.messages ?? []);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(okJson(input));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest(s.registry ?? {});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: s.models ? { [`http://127.0.0.1:${upstreamPort}`]: { models: s.models } } : {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true, ...(s.window !== undefined ? { modelContextLimit: s.window } : {}) },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        chainContentDetection: false,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: true,
        releaseNotesCheck: true,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
        const headers = { "content-type": "application/json", "x-acp-session": s.session, ...(s.headers ?? {}) };
        const budget = s.maxTokens !== undefined ? { max_tokens: s.maxTokens } : {};
        // #4998: plugin-lane reachability is observed per request — declare the ACP tools
        // (plus a regular host tool to stay off #1897's bili-only side-request demotion).
        const tools = s.tools ? { tools: s.tools.map((name) => ({ type: "function", function: { name, description: "d", parameters: { type: "object", properties: {} } } })) } : {};
        const r1 = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ model: s.model, ...budget, ...tools, messages: [{ role: "user", content: "hello" }] }),
        });
        assert.equal(r1.status, 200);
        await r1.text();
        const r2 = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify({ model: s.model, ...budget, ...tools, messages: turn2Messages() }),
        });
        assert.equal(r2.status, 200);
        await r2.text();
        assert.equal(received.length, 2, "both turns reached the upstream");
        assert.equal(received[0].length, 2, "turn 1 forwards system + the single user message");
        if (s.expectReserved !== undefined) {
            // #8153 observation shift: the band-basis count no longer moves
            // with the reserved size, so the reservation AMOUNT is pinned on
            // the #4205 metadata caliber (issue4205-output-headroom-caliber
            // pattern).
            const meta = (listSessions().find((x) => x.id === s.session)?.metadata ?? {}) as {
                reservedContextLimit?: number;
            };
            assert.equal(meta.reservedContextLimit, s.expectReserved, `#${s.session} reservation amount via #4205 caliber`);
        }
        return (received[1] as unknown[]).length;
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
}

test("e2e #924+#8153: configured ModelEntry.output reserves, but the nudge band stays on the full window", async () => {
    // Reservation source still works (min(80k, 0.25×200k)=50k reserved →
    // absolute budgets judge 150k), but the nudge % bands judge the band:
    // 120k / 200k = 60% < 75% → no nudge (30). Pre-#8153 the same reading
    // was 80% of the reserved 150k → nudge (31).
    assert.equal(await turn2MessageCount({
        session: "hf-cfg",
        model: "headroom-model-a",
        models: { "headroom-model-a": { context: 200_000, output: 80_000 } },
        expectReserved: 150_000, // min(80k, 0.25×200k)=50k reserved → 150k
    }), 30);
});

test("e2e #924+#8153: registry output ceiling stands in when nothing is configured", async () => {
    // The registry tier reads the BUILD-TIME snapshot floor (#8093), so the
    // runtime cache stays EMPTY (fresh install / offline / fetch not landed):
    // bundled openai/gpt-5.1 declares output 128000 (relay host unlisted →
    // cross-provider suffix scan) → reserved min(128k, 0.25×200k)=50k.
    // Band basis (#8153): 120k / 200k = 60% < 75% → no nudge (30).
    assert.equal(await turn2MessageCount({
        session: "hf-reg",
        model: "gpt-5.1",
        registry: {},
        window: 200_000,
        expectReserved: 150_000, // snapshot-floor output 128k → min(128k, 50k) = 50k reserved
    }), 30);
});

test("e2e #8093+#8153: a live-upgraded runtime registry must not flip the reservation off", async () => {
    // #8093: loadRegistry() upgrades the runtime cache asynchronously after
    // the live models.dev fetch lands; a cross-provider max output ceiling
    // at/above the locally configured window (1M here vs the 200k harness
    // window) tripped reserveOutputHeadroom's degenerate cliff — no
    // reservation at all. The fallback now reads the build-time floor
    // (bundled openai/gpt-5.1 output 128000), identical in every fetch state
    // → 50k reserved in every state. #8153: the nudge observation is
    // fetch-stable on the band basis too (120k / 200k = 60% → no nudge, 30).
    assert.equal(await turn2MessageCount({
        session: "hf-8093-live",
        model: "gpt-5.1",
        registry: { "openai/gpt-5.1": { limit: { context: 200_000, output: 1_000_000 } } },
        window: 200_000,
        expectReserved: 150_000, // the #8093 flip (ceiling 1M ≥ window → NO reservation)
        // is exactly what the band-basis count can no longer see — this is
        // the scenario the metadata assertion keeps alive.
    }), 30);
});

test("e2e #924: unknown model keeps today's no-reservation behavior", async () => {
    // No configured output, empty registry, not in the built-in table →
    // budget stays 0 → effective window stays the full 200k → 60% → no nudge.
    assert.equal(await turn2MessageCount({
        session: "hf-unknown",
        model: "zzz-unlisted-model",
        window: 200_000,
        expectReserved: 200_000, // no budget anywhere → no reservation → reserved == declared
    }), 30);
});

test("e2e #924: an explicit request budget outranks the configured output", async () => {
    // max_tokens=10k beats the configured 80k: reserved min(10k, 50k)=10k →
    // reserved window 190k. Band basis (#8153): 120k/200k = 60% either way →
    // no nudge (30) whether the explicit budget wins or the fallback
    // clobbers it — the OUTRANK ordering itself is pinned by expectReserved
    // (190k explicit vs 150k configured) on the #4205 metadata caliber.
    assert.equal(await turn2MessageCount({
        session: "hf-explicit",
        model: "headroom-model-a",
        models: { "headroom-model-a": { context: 200_000, output: 80_000 } },
        maxTokens: 10_000,
        expectReserved: 190_000,
    }), 30);
});

test("e2e #971+#8153: launcher-env max output reserves, band stays on the full window", async () => {
    // BILI_LAUNCHER_MODEL_MAX_OUTPUTS carries 80k for this model (set before
    // the server import above): reserved min(80k, 50k)=50k. #8153: the nudge
    // band judges the full 200k → 120k/200k = 60% → no nudge (30), identical
    // in every reservation state — the reservation now only moves absolute
    // budgets, not the % lines.
    assert.equal(await turn2MessageCount({
        session: "hf-launcher",
        model: "headroom-launch-model",
        expectReserved: 150_000, // launcher-env 80k → min(80k, 50k) = 50k reserved
    }), 30);
});

test("e2e #971+#8153: runtime-info headers outrank the launcher env", async () => {
    // Plugin headers report 180k while the launcher env carries 10k for the
    // SAME model. The plugin is the per-request truth (its number is what the
    // client actually asks the upstream for): reserved min(180k, 50k)=50k.
    // #8153: band basis → 120k/200k = 60% → no nudge (30) — and the
    // band-crossing case below is what proves the pressure path still fires
    // at full-window percentages. If the launcher env wrongly won, reserved
    // 10k → 190k — the count stays 30, the expectReserved caliber catches it.
    // #4998: this models a healthy steady-state pi round, which declares its ACP
    // tools on the wire — without them the compress surface (including the
    // standing prompt that contributes to this count) stays silent by design.
    assert.equal(await turn2MessageCount({
        session: "hf-rank",
        model: "headroom-rank-model",
        headers: {
            "x-bili-plugin": "pi",
            "x-bili-plugin-model": "headroom-rank-model",
            "x-bili-plugin-max-output": "180000",
        },
        tools: ["compress", "read_file"],
        // Plugin 180k outranks the launcher env's 10k: min(180k, 50k)=50k
        // reserved. If the rank regressed to the launcher value the reserved
        // window would be 190k — the count stays 30, the caliber catches it.
        expectReserved: 150_000,
    }), 30);
});

test("e2e #8153: crossing the FULL-window pressure line still nudges", async () => {
    // 160k / 200k band = 80% ≥ 75% → OVER-LIMIT pressure nudge (+1 message).
    // The reservation (50k) must not move this line: pre-#8153 it would have
    // judged 160k/150k (already past the old line) — post-#8153 the line is
    // 75% of 200k = 150k, and 160k clears it on the declared window.
    assert.equal(await turn2MessageCount({
        session: "hf-band-cross",
        model: "headroom-model-a",
        models: { "headroom-model-a": { context: 200_000, output: 80_000 } },
        input: 160_000,
    }), 31);
});

test("e2e #8153: in-band (70–75%) with no distill tier — the host ESC still guards the band", async () => {
    // 145k / 200k band = 72.5% — inside the escalation band, but the session
    // has no standing summary blocks (no T2/T3 mass) for the kernel to name.
    // The host's pre-existing emergency-escalation nudge (70% line, #2104/
    // #3006) still fires with a generic compressible-range nudge — this is
    // the incident's INJECT-ESC behavior, preserved ON THE BAND BASIS
    // (pre-#8153 the 70% line sat at 105k of the reserved window, not 140k
    // of the declared one).
    assert.equal(await turn2MessageCount({
        session: "hf-band-quiet",
        model: "headroom-model-a",
        models: { "headroom-model-a": { context: 200_000, output: 80_000 } },
        input: 145_000,
    }), 31);
});

test("e2e #8153: below the 70% escalation band nothing fires", async () => {
    // 135k / 200k band = 67.5% — below the 70% line, below 75%, growth
    // mass (120k since turn 1) has no tier to route to: fully quiet (30).
    assert.equal(await turn2MessageCount({
        session: "hf-sub-band",
        model: "headroom-model-a",
        models: { "headroom-model-a": { context: 200_000, output: 80_000 } },
        input: 135_000,
    }), 30);
});
