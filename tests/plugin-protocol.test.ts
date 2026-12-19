import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";
// Owner ruling 2026-12-14: with the egress plane ON (the DEFAULT since the
// 2026-12-09 ruling), anonymous requests are refused (400) instead of being
// served on the #309 prefix-affinity lane. This suite exercises the legacy
// lane, so it pins the plane OFF (the plane-ON refusal surface is pinned by
// tests/egress-identity-required.test.ts).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { defaultConfig, type Config } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetPluginStateForTest, pluginReportedContextWindow, queuePluginRegister, takePendingPluginRegister } from "../src/plugin.ts";
import { clientConversationHeader } from "../src/session-id.ts";

interface Harness {
    proxyPort: number;
    upstreamPort: number;
    captured: { body: string; headers: Record<string, string | string[] | undefined> }[];
    close(): Promise<void>;
}

interface SseEvent {
    event: string;
    data: Record<string, unknown>;
}

const UPSTREAM_SYSTEM = "You are a test assistant.";

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function parseAnthropicSse(raw: string): SseEvent[] {
    const out: SseEvent[] = [];
    for (const block of raw.split("\n\n")) {
        let event = "";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        if (!event) continue;
        const jsonStr = dataLines.join("\n").trim();
        try {
            out.push({ event, data: jsonStr ? (JSON.parse(jsonStr) as Record<string, unknown>) : {} });
        } catch {
            out.push({ event, data: { _raw: jsonStr } });
        }
    }
    return out;
}

function textScript(): string[] {
    return [
        anthropicSse("message_start", {
            type: "message_start",
            message: { id: "msg_plug_1", role: "assistant", usage: { input_tokens: 55, cache_read_input_tokens: 11 } },
        }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "plain answer" } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}

function compressToolScript(summary = "plugin e2e compress summary with enough context about the folded range"): string[] {
    const compressArgs = JSON.stringify({ startId: "m00001", endId: "m00002", topic: "plugin-e2e-topic", summary });
    return [
        anthropicSse("message_start", {
            type: "message_start",
            message: { id: "msg_plug_2", role: "assistant", usage: { input_tokens: 55 } },
        }),
        anthropicSse("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_c_1", name: "compress", input: {} },
        }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: compressArgs } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}

async function startHarness(
    scripts: string[][],
    kernelConfig?: Config,
    // #1278: the user-facing `compress` block (loadOptions → opts.compress), distinct
    // from kernelConfig. Tests pass absorb/rules here to exercise the REAL path the
    // file config takes, not the kernelConfig shortcut the pre-fix manifest read.
    compress?: Partial<ProxyOptions["compress"]>,
): Promise<Harness> {
    const captured: { body: string; headers: Record<string, string | string[] | undefined> }[] = [];
    let call = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString();
            captured.push({ body, headers: { ...req.headers } });
            let wantsStream = true;
            try {
                wantsStream = (JSON.parse(body) as { stream?: boolean }).stream !== false;
            } catch { /* non-JSON probe */ }
            const script = scripts[Math.min(call, scripts.length - 1)]!;
            call += 1;
            if (!wantsStream) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "msg_plug_json", role: "assistant", content: [{ type: "text", text: "non-stream answer" }], usage: { input_tokens: 55, output_tokens: 9 } }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            for (const line of script) {
                res.write(line);
            }
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetPluginStateForTest();
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: 400_000 } } } },
        modelContextLimit: 400_000,
        kernelConfig: kernelConfig ?? defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true, ...compress },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    return {
        proxyPort,
        upstreamPort,
        captured,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            upstream.close();
            upstream.closeIdleConnections?.();
            await once(upstream, "close");
        },
    };
}

type AnthropicMessage = { role: string; content: string | Array<Record<string, unknown>> };

async function callPluginAnthropic(
    h: Harness,
    conversationId: string,
    messages: AnthropicMessage[],
    opts: { tools?: unknown[]; stream?: boolean; contextWindow?: number; compressionProxy?: boolean; agent?: string } = {},
): Promise<{ raw: string; events: SseEvent[]; json: Record<string, unknown> | undefined }> {
    const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-bili-plugin": opts.agent ?? "pi-plugin/0.0.1",
            "x-bili-plugin-conversation": conversationId,
            ...(opts.compressionProxy ? { "x-bili-plugin-compression": "proxy" } : {}),
            ...(opts.contextWindow !== undefined ? { "x-bili-plugin-context-window": String(opts.contextWindow) } : {}),
        },
        body: JSON.stringify({
            model: "claude-test",
            max_tokens: 1024,
            stream: opts.stream ?? true,
            system: UPSTREAM_SYSTEM,
            messages,
            ...(opts.tools ? { tools: opts.tools } : {}),
        }),
    });
    assert.equal(resp.status, 200);
    if ((opts.stream ?? true) === false) {
        const json = (await resp.json()) as Record<string, unknown>;
        return { raw: JSON.stringify(json), events: [], json };
    }
    let raw = "";
    for await (const chunk of resp.body!) {
        raw += Buffer.from(chunk).toString("utf8");
    }
    return { raw, events: parseAnthropicSse(raw), json: undefined };
}

async function claudeIdentityRequest(h: Harness, sessionId: string, messages: AnthropicMessage[]): Promise<number> {
    const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-claude-code-session-id": sessionId,
        },
        body: JSON.stringify({
            model: "claude-test",
            max_tokens: 1024,
            stream: true,
            system: UPSTREAM_SYSTEM,
            messages,
        }),
    });
    if (resp.body) for await (const _ of resp.body) {}
    return resp.status;
}

test("plugin manifest serves the exact wire tool schemas, headers and version", async () => {
    const h = await startHarness([textScript()]);
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/manifest`);
        assert.equal(resp.status, 200);
        const manifest = (await resp.json()) as {
            ok: boolean;
            protocolVersion: number;
            version: string;
            toolNames: string[];
            tools: Record<string, Array<Record<string, unknown>>>;
            headers: { agent: string; conversation: string };
            toolEndpoint: string;
        };
        assert.equal(manifest.ok, true);
        assert.equal(manifest.protocolVersion, 1);
        assert.ok(/^\d+\.\d+\.\d+/.test(manifest.version), `version looks wrong: ${manifest.version}`);
        // #1192: every extra tool (absorb, acp_rule) is opt-in and only advertised
        // when enabled — hosts register manifest tools verbatim, so a disabled
        // tool must not be listed. acp_cache stays in the base toolset.
        assert.deepEqual([...manifest.toolNames].sort(), ["acp_cache", "acp_read_original_image", "acp_status", "compress", "decompress", "search_context"]);
        const names = manifest.tools.anthropic!.map((t) => String(t.name)).sort();
        assert.deepEqual(names, ["acp_cache", "acp_read_original_image", "acp_status", "compress", "decompress", "search_context"]);
        assert.equal(manifest.tools.openai!.length, 6);
        assert.equal(manifest.tools.responses!.length, 6);
        // #841: search_context's conversation_id doubles as a cross-session
        // read-only search target — its param description must carry the
        // historical-search wording in every wire shape.
        const searchEntry = (shape: string): Record<string, unknown> | undefined =>
            manifest.tools[shape]!.find((t) => {
                const fn = t.function as { name?: unknown } | undefined;
                return t.name === "search_context" || (fn !== null && typeof fn === "object" && fn.name === "search_context");
            });
        const anthropicProps = ((searchEntry("anthropic")?.input_schema ?? {}) as { properties?: Record<string, unknown> }).properties;
        assert.equal(anthropicProps?.conversation_id, undefined, "#1685: no conversation_id advertised (anthropic)");
        const openaiProps = (((searchEntry("openai")?.function ?? {}) as { parameters?: { properties?: Record<string, unknown> } }).parameters?.properties);
        assert.equal(openaiProps?.conversation_id, undefined, "#1685: no conversation_id advertised (openai)");
        const responsesProps = ((searchEntry("responses")?.parameters ?? {}) as { properties?: Record<string, unknown> }).properties;
        assert.equal(responsesProps?.conversation_id, undefined, "#1685: no conversation_id advertised (responses)");
        assert.equal(manifest.headers.agent, "x-bili-plugin");
        assert.equal(manifest.headers.conversation, "x-bili-plugin-conversation");
        assert.equal(manifest.toolEndpoint, "/__bili/plugin/tool");
    } finally {
        await h.close();
    }
});

// #1192 (regression): with rules enabled in the base config the
// manifest advertises acp_rule again — enabling the feature must not
// shrink the toolset dsh/pi/omp/MCP shims register.
test("plugin manifest: acp_rule advertised when rules enabled in config", async () => {
    const h = await startHarness([textScript()], { ...defaultConfig(400_000), rules: { enabled: true } });
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/manifest`);
        assert.equal(resp.status, 200);
        const manifest = (await resp.json()) as { toolNames: string[]; tools: Record<string, Array<Record<string, unknown>>> };
        assert.deepEqual([...manifest.toolNames].sort(), ["acp_cache", "acp_read_original_image", "acp_rule", "acp_status", "compress", "decompress", "search_context"]);
        for (const shape of ["anthropic", "openai", "responses"] as const) {
            const listed = manifest.tools[shape]!.map((t) => {
                const fn = t.function as { name?: unknown } | undefined;
                return typeof t.name === "string" ? t.name : (typeof fn?.name === "string" ? fn.name : "");
            });
            assert.ok(listed.includes("acp_rule"), `${shape} has acp_rule`);
            assert.equal(listed.length, 7);
        }
    } finally {
        await h.close();
    }
});

// #1192 (regression): with absorb + rules enabled in the base config the
// manifest advertises all eight tools again — enabling the features must not
// shrink the toolset dsh/pi/omp/MCP shims register.
test("plugin manifest: absorb and acp_rule advertised when enabled in config", async () => {
    const h = await startHarness([textScript()], { ...defaultConfig(400_000), absorb: { enabled: true, toolName: "absorb", minToolTokens: 4000, contextThresholdPct: 0, excludeTools: [] }, rules: { enabled: true } });
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/manifest`);
        assert.equal(resp.status, 200);
        const manifest = (await resp.json()) as { toolNames: string[]; tools: Record<string, Array<Record<string, unknown>>> };
        assert.deepEqual([...manifest.toolNames].sort(), ["absorb", "acp_cache", "acp_read_original_image", "acp_rule", "acp_status", "compress", "decompress", "search_context"]);
        for (const shape of ["anthropic", "openai", "responses"] as const) {
            const listed = manifest.tools[shape]!.map((t) => {
                const fn = t.function as { name?: unknown } | undefined;
                return typeof t.name === "string" ? t.name : (typeof fn?.name === "string" ? fn.name : "");
            });
            assert.ok(listed.includes("absorb"), `${shape} has absorb`);
            assert.ok(listed.includes("acp_rule"), `${shape} has acp_rule`);
            assert.equal(listed.length, 8);
        }
    } finally {
        await h.close();
    }
});

// #1278 (regression): the pre-fix manifest read opts.kernelConfig (kernel defaults),
// so an absorb enabled in the user's GLOBAL compress block — where loadOptions puts
// the file config — was never advertised. Pi then registered no callable tool for the
// [ACP absorb] prompts the wire emits. Enabling via the global compress block (the real
// path) must now advertise absorb on every wire shape.
test("plugin manifest: absorb advertised when enabled in the global compress block", async () => {
    const h = await startHarness([textScript()], undefined, { absorb: { enabled: true } });
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/manifest`);
        assert.equal(resp.status, 200);
        const manifest = (await resp.json()) as { toolNames: string[]; tools: Record<string, Array<Record<string, unknown>>> };
        assert.deepEqual([...manifest.toolNames].sort(), ["absorb", "acp_cache", "acp_read_original_image", "acp_status", "compress", "decompress", "search_context"]);
        for (const shape of ["anthropic", "openai", "responses"] as const) {
            const listed = manifest.tools[shape]!.map((t) => {
                const fn = t.function as { name?: unknown } | undefined;
                return typeof t.name === "string" ? t.name : (typeof fn?.name === "string" ? fn.name : "");
            });
            assert.ok(listed.includes("absorb"), `${shape} has absorb`);
            assert.equal(listed.length, 7);
        }
    } finally {
        await h.close();
    }
});

// #1278: an explicit global disable keeps absorb out of the manifest (guards against
// flipping the logic to "advertise whenever an absorb key is present").
test("plugin manifest: absorb omitted when the global compress block disables it", async () => {
    const h = await startHarness([textScript()], undefined, { absorb: { enabled: false } });
    try {
        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/manifest`);
        assert.equal(resp.status, 200);
        const manifest = (await resp.json()) as { toolNames: string[] };
        assert.deepEqual([...manifest.toolNames].sort(), ["acp_cache", "acp_read_original_image", "acp_status", "compress", "decompress", "search_context"]);
    } finally {
        await h.close();
    }
});

test("plugin mode: no wire tool injection, philosophy still injected, native compress tool_use passes through untouched", async () => {
    const h = await startHarness([compressToolScript()]);
    try {
        const conv = "plug-conv-native-tool";
        const { events } = await callPluginAnthropic(h, conv, [
            { role: "user", content: "please compress the conversation now" },
        ], { tools: [{ name: "get_weather", description: "Get weather", input_schema: { type: "object", properties: {} } }] });

        assert.equal(h.captured.length, 1, `expected exactly 1 upstream call (no proxy re-request), got ${h.captured.length}`);
        const upstreamReq = JSON.parse(h.captured[0]!.body) as {
            tools?: Array<{ name: string }>;
            system?: string | Array<{ type: string; text?: string }>;
        };
        const upstreamToolNames = upstreamReq.tools?.map((t) => t.name) ?? [];
        assert.deepEqual(upstreamToolNames, ["get_weather"], `plugin mode must not inject wire tools: ${JSON.stringify(upstreamToolNames)}`);
        const sysText = typeof upstreamReq.system === "string" ? upstreamReq.system : (upstreamReq.system ?? []).map((b) => b.text ?? "").join("\n");
        assert.match(sysText, /test assistant/);
        assert.match(sysText, /compress/i);

        const clientToolUses = events.filter(
            (e) => e.event === "content_block_start" && (e.data.content_block as { type?: string; name?: string })?.type === "tool_use",
        );
        assert.equal(clientToolUses.length, 1, "the model's native compress tool_use must reach the client untouched");
        const block = clientToolUses[0]!.data.content_block as { id?: string; name?: string };
        assert.equal(block.id, "toolu_c_1");
        assert.equal(block.name, "compress");
        const jsonDeltas = events
            .filter((e) => e.event === "content_block_delta" && (e.data.delta as { type?: string })?.type === "input_json_delta")
            .map((e) => (e.data.delta as { partial_json?: string }).partial_json ?? "");
        assert.match(jsonDeltas.join(""), /plugin-e2e-topic/);
        assert.equal(events.filter((e) => e.event === "message_stop").length, 1);
    } finally {
        await h.close();
    }
});

test("plugin tool API executes compress under the session lock; next request folds the consumed range", async () => {
    const h = await startHarness([compressToolScript(), textScript()]);
    try {
        const conv = "plug-conv-tool-api";
        // Sizing vs kernel rules: the compressed head must exceed
        // minCompressibleChars (5000), while the protected-zone walk
        // (preserveRecentTokens=5000) must exhaust itself on the tail before
        // reaching back into the head. ~4 chars/token for latin filler.
        const headFiller = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ".repeat(28);
        const tailFiller = "enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate. ".repeat(28);
        const history: AnthropicMessage[] = [];
        for (let i = 1; i <= 2; i++) {
            history.push({ role: "user", content: `turn-${i}-marker question: ${headFiller}` });
            history.push({ role: "assistant", content: `turn-${i}-marker answer: ${headFiller}` });
        }
        for (let i = 3; i <= 5; i++) {
            history.push({ role: "user", content: `turn-${i} padding question: ${tailFiller}` });
            history.push({ role: "assistant", content: `turn-${i} padding answer: ${tailFiller}` });
        }
        await callPluginAnthropic(h, conv, history);

        const toolResp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: conv,
                tool: "compress",
                args: { content: [{ topic: "plugin-e2e-topic", startId: "m00001", endId: "m00002", summary: "plugin-side compress of the two early turns covering the lorem-ipsum questions and answers" }] },
            }),
        });
        assert.equal(toolResp.status, 200);
        const toolJson = (await toolResp.json()) as { ok: boolean; result: string };
        assert.equal(toolJson.ok, true);
        assert.ok(!/FAILED/i.test(toolJson.result), `compress tool reported failure: ${toolJson.result}`);

        await callPluginAnthropic(h, conv, [
            ...history,
            {
                role: "assistant",
                content: [
                    { type: "tool_use", id: "toolu_c_1", name: "compress", input: { startId: "m00001", endId: "m00002", topic: "plugin-e2e-topic", summary: "plugin-side compress of the two early turns covering the lorem-ipsum questions and answers" } },
                ],
            },
            {
                role: "user",
                content: [{ type: "tool_result", tool_use_id: "toolu_c_1", content: toolJson.result }],
            },
        ]);

        assert.equal(h.captured.length, 2);
        const foldedRaw = JSON.parse(h.captured[1]!.body) as { messages: Array<{ role: string; content: unknown }> };
        const folded = JSON.stringify(foldedRaw);
        // acp-kernel 0.0.32 (reverts #18): KEEP_LAST_ORPHANED=2 keeps the newest
        // two orphaned compress call+result pairs visible for failure observability.
        // The plugin-side block carries a plugin_<ts> callId (not the model's
        // tool_use id), so toolu_c_1 is orphaned and stays visible — not hidden.
        assert.ok(folded.includes("toolu_c_1"), `newest orphaned compress tool_use stays visible (KEEP_LAST_ORPHANED=2): ${folded.slice(0, 400)}`);
        assert.ok(foldedRaw.messages.length < 12, `history must shrink after folding: got ${foldedRaw.messages.length}`);
        assert.ok(!folded.includes("turn-1-marker answer"), "compressed range content must be folded away");
        // #1567: in plugin mode the client's own re-sent compress pair
        // (toolu_c_1 above) IS the summary carrier — the kernel's in-place
        // acp_summary anchor must be stripped, not coexist with it. Pre-fix,
        // stripKernelSummaries keyed on toolCallId === block.compressCallId,
        // which is unsatisfiable for plugin folds (synthetic plugin_<ts> id
        // the client can never echo), so the anchor rode every post-fold body
        // and the summary appeared twice per turn.
        assert.ok(
            !folded.includes("[Compressed conversation section] \u2014 plugin-e2e-topic"),
            "in-place acp_summary carrier must be stripped in plugin mode (#1567)",
        );

        // The summary text deliberately does NOT ride in the wire body
        // (stripKernelSummaries drops acp_summary_* messages — same as wire
        // mode); it lives in block state and must be retrievable via the
        // plugin tool API, which is what the model's search_context sees.
        const searchResp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: conv, tool: "search_context", args: { query: "plugin" } }),
        });
        assert.equal(searchResp.status, 200);
        const searchJson = (await searchResp.json()) as { ok: boolean; result: string };
        assert.equal(searchJson.ok, true);
        assert.match(searchJson.result, /\u3010plugin\u3011-side compress of the two early turns/, "block summary must be retrievable via search_context");
    } finally {
        await h.close();
    }
});

test("plugin status panel recomputes the nudge after a mid-turn compress (#387)", async () => {
    const h = await startHarness([compressToolScript(), textScript()]);
    try {
        const conv = "plug-conv-panel-fresh";
        // Same sizing as the tool-API test: the head exceeds
        // minCompressibleChars while the tail stays inside the
        // preserveRecentTokens protected zone.
        const headFiller = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ".repeat(28);
        const tailFiller = "enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate. ".repeat(28);
        const history: AnthropicMessage[] = [];
        for (let i = 1; i <= 2; i++) {
            history.push({ role: "user", content: `turn-${i}-marker question: ${headFiller}` });
            history.push({ role: "assistant", content: `turn-${i}-marker answer: ${headFiller}` });
        }
        for (let i = 3; i <= 5; i++) {
            history.push({ role: "user", content: `turn-${i} padding question: ${tailFiller}` });
            history.push({ role: "assistant", content: `turn-${i} padding answer: ${tailFiller}` });
        }
        await callPluginAnthropic(h, conv, history);

        const before = (await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=${conv}`)).json()) as { panel?: string };
        assert.match(before.panel ?? "", /m00001/, "pre-compress panel recommends the head range");

        // Compress the head through the plugin tool API — it mutates session
        // state WITHOUT re-running prepare, which is exactly the window where
        // the remembered prepare-time nudge goes stale: the old panel mixed
        // the (live) new block with (stale) already-compressed ranges.
        const toolResp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: conv,
                tool: "compress",
                args: { content: [{ topic: "panel-fresh-topic", startId: "m00001", endId: "m00002", summary: "panel freshness probe compressing the two early lorem-ipsum turns so the status nudge must be recomputed from live state" }] },
            }),
        });
        const toolJson = (await toolResp.json()) as { ok: boolean; result: string };
        assert.equal(toolJson.ok, true, `compress tool failed: ${toolJson.result}`);

        const after = (await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=${conv}`)).json()) as { panel?: string };
        const panel = after.panel ?? "";
        assert.match(panel, /panel-fresh-topic/, "live state: the new block is listed");
        assert.doesNotMatch(panel, /m00001\.\.m00002/, "fresh nudge: the just-compressed range is no longer recommended");
    } finally {
        await h.close();
    }
});

test("plugin tool API error paths: bad JSON, unknown tool, unknown conversation", async () => {
    const h = await startHarness([textScript()]);
    try {
        const badJson = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{not json",
        });
        assert.equal(badJson.status, 400);

        const { raw } = await callPluginAnthropic(h, "err-conv", [{ role: "user", content: "hello" }]);
        const badTool = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: "err-conv", tool: "rm-rf", args: {} }),
        });
        assert.equal(badTool.status, 400);

        const unknownConv = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: "never-seen", tool: "acp_status", args: {} }),
        });
        assert.equal(unknownConv.status, 404);
        const errJson = (await unknownConv.json()) as { ok: boolean; error: string };
        assert.equal(errJson.ok, false);
        assert.match(errJson.error, /unknown plugin conversation/i);
        // #656: a never-registered id must say so explicitly (stale shim id
        // after host resume) — not the generic wording.
        assert.match(errJson.error, /no model request has arrived/);
    } finally {
        await h.close();
    }
});

test("#8959: native caller with an unrecorded conversation id binds via the unique outbound witness", async () => {
    const h = await startHarness([compressToolScript()]);
    try {
        // Model traffic lands under a session key the host tool caller does
        // not know (dsh server lane: traffic reaches the proxy without the
        // plugin headers that record the host conversation id). The model
        // streams a native compress call, which the proxy witnesses.
        const headFiller = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ".repeat(28);
        const tailFiller = "enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate. ".repeat(28);
        const history: AnthropicMessage[] = [];
        for (let i = 1; i <= 2; i++) {
            history.push({ role: "user", content: `turn-${i}-marker question: ${headFiller}` });
            history.push({ role: "assistant", content: `turn-${i}-marker answer: ${headFiller}` });
        }
        for (let i = 3; i <= 5; i++) {
            history.push({ role: "user", content: `turn-${i} padding question: ${tailFiller}` });
            history.push({ role: "assistant", content: `turn-${i} padding answer: ${tailFiller}` });
        }
        await callPluginAnthropic(h, "plug-conv-server-lane", history);

        // The exact args the upstream script streamed (compressToolScript
        // defaults), so the outbound witness hash matches this POST.
        const args = {
            startId: "m00001",
            endId: "m00002",
            topic: "plugin-e2e-topic",
            summary: "plugin e2e compress summary with enough context about the folded range",
        };
        const post = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        });

        // Non-native caller: an explicit unknown id stays fail-closed even
        // with a unique witness (#4168 stale-shim discipline).
        const stale = await post({ conversationId: "dsh-host-sid-8959", tool: "compress", args });
        assert.equal(stale.status, 404, "non-native unknown id must not follow the witness");

        // Host-stamped native caller: the unique witness proves which
        // session minted the call, so it executes instead of 404ing.
        const bound = await post({ conversationId: "dsh-host-sid-8959", tool: "compress", args, nativeCaller: true });
        assert.equal(bound.status, 200, "native caller binds via the unique witness");
        const boundJson = (await bound.json()) as { ok: boolean; result: string };
        assert.equal(boundJson.ok, true);
        assert.ok(!/FAILED/i.test(boundJson.result), `compress tool reported failure: ${boundJson.result}`);

        // The binding is recorded: a later host-initiated call with no
        // witness of its own (acp_status) resolves under the host id.
        const status = await post({ conversationId: "dsh-host-sid-8959", tool: "acp_status", args: {}, nativeCaller: true });
        assert.equal(status.status, 200, "recorded binding serves later acp_status");
        const statusJson = (await status.json()) as { ok: boolean };
        assert.equal(statusJson.ok, true);
    } finally {
        await h.close();
    }
});

test("#656: status fallback=latest resolves the active conversation for a stale shim id, and the adopted id then works for tool calls", async () => {
    const h = await startHarness([textScript()]);
    try {
        const conv = "plug-conv-after-resume";
        // The host resumed and now sends traffic under a NEW id; the shim
        // still holds the pre-resume one ("stale-shim-id").
        await callPluginAnthropic(h, conv, [{ role: "user", content: "hello after resume" }]);

        // Shim adoption step 1: status asked with the stale id falls back to
        // the latest active conversation and reports the adoption.
        const statusResp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=stale-shim-id&fallback=latest`);
        assert.equal(statusResp.status, 200);
        const status = (await statusResp.json()) as { ok: boolean; conversationId: string; fallback?: boolean };
        assert.equal(status.ok, true);
        assert.equal(status.fallback, true);
        assert.equal(status.conversationId, conv);

        // Shim adoption step 2: the retry with the adopted id succeeds.
        const adopted = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: conv, tool: "acp_status", args: {} }),
        });
        assert.equal(adopted.status, 200);
        const adoptedJson = (await adopted.json()) as { ok: boolean };
        assert.equal(adoptedJson.ok, true);
    } finally {
        await h.close();
    }
});

test("#656 identity binding: a stale x-claude-code-session-id recovers via status fallback=latest", async () => {
    const h = await startHarness([textScript()]);
    try {
        const OLD = "claude-session-before-resume";
        const NEW = "claude-session-after-resume";
        // Identity binding (#162): the shell registers its captured id; after
        // a resume the host forks NEW and the shell re-registers it, leaving
        // the stale OLD id with no model traffic.
        queuePluginRegister(OLD, "mcp", true);
        queuePluginRegister(NEW, "mcp", true);
        assert.equal(await claudeIdentityRequest(h, NEW, [{ role: "user", content: "after resume" }]), 200);

        const toolOld = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: OLD, tool: "acp_status", args: {} }),
        });
        assert.equal(toolOld.status, 404);
        const toolOldJson = (await toolOld.json()) as { ok: boolean; error: string };
        assert.equal(toolOldJson.ok, false);
        assert.match(toolOldJson.error, /no model request has arrived/);

        // Adoption step 1: status with the stale id falls back to the latest
        // active conversation and reports NEW (the resolved id), not the stale one.
        const statusResp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=${OLD}&fallback=latest`);
        assert.equal(statusResp.status, 200);
        const status = (await statusResp.json()) as { ok: boolean; conversationId: string; fallback?: boolean };
        assert.equal(status.ok, true);
        assert.equal(status.fallback, true);
        assert.equal(status.conversationId, NEW);

        // Adoption step 2: the retry with the adopted id succeeds.
        const toolNew = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: NEW, tool: "acp_status", args: {} }),
        });
        assert.equal(toolNew.status, 200);
        const toolNewJson = (await toolNew.json()) as { ok: boolean };
        assert.equal(toolNewJson.ok, true);
    } finally {
        await h.close();
    }
});

test("plugin mode: streamed response forwards verbatim while usage is sniffed into session stats", async () => {
    const h = await startHarness([textScript()]);
    try {
        const conv = "plug-conv-usage";
        const { raw } = await callPluginAnthropic(h, conv, [{ role: "user", content: "hello" }]);
        assert.match(raw, /plain answer/);

        const stats = (await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/stats`)).json()) as {
            sessions?: Array<{ label?: string; inputTokens?: number; requests?: number }>;
        };
        const mine = (stats.sessions ?? []).find((s) => s.label === conv);
        assert.ok(mine, `session for plugin conversation not found: ${JSON.stringify(stats.sessions?.map((s) => s.label))}`);
        assert.equal(mine!.requests, 1);
        // inputTokens is the true TOTAL context (input_tokens + cache_read),
        // so cacheHitPct = cachedTokens/inputTokens is a meaningful ratio.
        assert.equal(mine!.inputTokens, 66, "message_start usage sniffed: total = input_tokens(55) + cache_read(11)");
    } finally {
        await h.close();
    }
});

test("plugin handoff includes the completed reply before another request", async () => {
    const h = await startHarness([textScript()]);
    try {
        const conv = "plug-handoff-latest";
        await callPluginAnthropic(h, conv, [{ role: "user", content: "hello" }]);
        const stats = await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/stats`)).json() as {
            sessions: Array<{ id: string; label?: string }>;
        };
        const id = stats.sessions.find((s) => s.label === conv)!.id;
        const detail = await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/sessions/${id}/detail`)).json() as { handoffMd: string; outputTokens: number };
        assert.match(detail.handoffMd, /### assistant\n\nplain answer/);
        assert.equal(detail.outputTokens, 7);
        await callPluginAnthropic(h, conv, [
            { role: "user", content: "hello" },
            { role: "assistant", content: "plain answer" },
            { role: "user", content: "continue" },
        ]);
        const next = await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/sessions/${id}/detail`)).json() as { handoffMd: string };
        assert.equal(next.handoffMd.split("plain answer").length - 1, 2, "one historical reply and one newly completed reply");
    } finally {
        await h.close();
    }
});

test("proxy handoff includes the completed reply for streaming and JSON requests", async () => {
    const h = await startHarness([textScript()]);
    try {
        for (const stream of [true, false]) {
            const id = `proxy-handoff-${stream}`;
            const response = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": id },
                body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream, messages: [{ role: "user", content: "hello" }] }),
            });
            assert.equal(response.status, 200);
            await response.text();
            const detailResponse = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/sessions/${id}/detail`);
            assert.equal(detailResponse.status, 200);
            const detail = await detailResponse.json() as { handoffMd: string };
            assert.match(detail.handoffMd, /### assistant\n/);
            assert.ok(detail.handoffMd.includes(stream ? "plain answer" : "non-stream answer"));
        }
    } finally {
        await h.close();
    }
});

test("plugin mode: relay-echoed message_delta input_tokens:0 must not zero the sniffed input", async () => {
    // Some relays echo a schema-shaped usage in message_delta with
    // input_tokens: 0 (the spec field is normally absent — message_start is
    // authoritative and the input is fixed within a turn). Merging the 0 used
    // to collapse lastInputTokens to the cached portion only (11 instead of
    // 66) — the nudge denominator then under-reported by ~6x.
    const zeroEchoScript = [
        ...textScript().slice(0, 4), // message_start + content block events
        anthropicSse("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 },
        }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
    const h = await startHarness([zeroEchoScript]);
    try {
        const conv = "plug-conv-delta-zero";
        await callPluginAnthropic(h, conv, [{ role: "user", content: "hello" }]);

        const stats = (await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/stats`)).json()) as {
            sessions?: Array<{ label?: string; inputTokens?: number; cachedTokens?: number }>;
        };
        const mine = (stats.sessions ?? []).find((s) => s.label === conv);
        assert.ok(mine, "session for plugin conversation not found");
        assert.equal(mine!.inputTokens, 66, "message_start total preserved despite the 0 echoed in message_delta");
        assert.equal(mine!.cachedTokens, 11, "cached portion preserved");
    } finally {
        await h.close();
    }
});

test("plugin mode: non-streaming JSON response passes through and usage is sniffed", async () => {
    const h = await startHarness([textScript()]);
    try {
        const conv = "plug-conv-json";
        const { json } = await callPluginAnthropic(h, conv, [{ role: "user", content: "hello" }], { stream: false });
        assert.equal((json as { content?: Array<{ text?: string }> }).content?.[0]?.text, "non-stream answer");

        const stats = (await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/stats`)).json()) as {
            sessions?: Array<{ label?: string; inputTokens?: number }>;
        };
        const mine = (stats.sessions ?? []).find((s) => s.label === conv);
        assert.ok(mine, "session for plugin conversation not found");
        assert.equal(mine!.inputTokens, 55);
    } finally {
        await h.close();
    }
});

test("plugin-protocol headers are honored only from requests announcing x-bili-plugin", () => {
    // x-bili-plugin-context-window: a plain client must not be able to
    // rewrite the nudge denominator by sending a plugin-protocol header.
    assert.equal(
        pluginReportedContextWindow({ "x-bili-plugin-context-window": "50000" }),
        undefined,
        "context-window header without the plugin marker is ignored",
    );
    assert.equal(
        pluginReportedContextWindow({ "x-bili-plugin": "pi-plugin/0.0.1", "x-bili-plugin-context-window": "50000" }),
        50000,
        "plugin marker + reported window is honored",
    );
    assert.equal(
        pluginReportedContextWindow({ "x-bili-plugin": "pi-plugin/0.0.1", "x-bili-plugin-context-window": "junk" }),
        undefined,
        "non-numeric reported window falls back to the cascade",
    );

    // x-bili-plugin-conversation: likewise gated on the marker, while the
    // legacy client headers keep working without any marker.
    assert.equal(
        clientConversationHeader({ "x-bili-plugin-conversation": "steal-me" }),
        undefined,
        "plugin conversation header without the marker is ignored",
    );
    assert.equal(
        clientConversationHeader({ "x-bili-plugin": "pi-plugin/0.0.1", "x-bili-plugin-conversation": "steal-me" }),
        "steal-me",
        "plugin conversation header honored with the marker",
    );
    assert.equal(
        clientConversationHeader({ "x-bili-plugin-conversation": "steal-me", "x-claude-code-session-id": "legacy-1" }),
        "legacy-1",
        "falls through to the legacy client header",
    );
    assert.equal(clientConversationHeader({ "x-session-id": "zcode-1" }), "zcode-1");
});

test("plugin-reported context window becomes the nudge denominator and is visible via status", async () => {
    const h = await startHarness([textScript()]);
    try {
        const conv = "plug-conv-window";
        // claude-test is configured at 400000 in the harness routes; the
        // plugin reports the agent's own 50000 window → must win over the
        // route value (authoritative native source).
        await callPluginAnthropic(h, conv, [{ role: "user", content: "hello" }], { contextWindow: 50000 });

        const missing = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status`);
        assert.equal(missing.status, 400);

        const unknown = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=never-seen`);
        assert.equal(unknown.status, 404);

        // fallback=latest: an unknown conversation resolves to the most
        // recently active session (opencode's thin plugin can't stamp headers,
        // so /acp rides the latest-session fallback).
        const fb = (await (await fetch(
            `http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=never-seen&fallback=latest`,
        )).json()) as { ok: boolean; fallback?: boolean; requests: number };
        assert.equal(fb.ok, true);
        assert.equal(fb.fallback, true);
        assert.ok(fb.requests >= 1);

        const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=${conv}`);
        assert.equal(resp.status, 200);
        const status = (await resp.json()) as {
            ok: boolean;
            contextLimit: number | null;
            contextTokens: number;
            requests: number;
            pluginAgent: string | null;
        };
        assert.equal(status.ok, true);
        assert.equal(status.contextLimit, 50000, "plugin-reported window must override the route-configured 400000");
        assert.equal(status.contextTokens, 66, "context level = input 55 + cached 11 (total prompt size the nudge sees)");
        assert.equal(status.requests, 1);
        assert.match(status.pluginAgent ?? "", /pi-plugin/);

        // Without the header the route-configured window (400000) applies.
        const conv2 = "plug-conv-window-default";
        await callPluginAnthropic(h, conv2, [{ role: "user", content: "hello" }]);
        const status2 = (await (await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=${conv2}`)).json()) as {
            contextLimit: number | null;
        };
        assert.equal(status2.contextLimit, 400000);
    } finally {
        await h.close();
    }
});

function sizedPluginHistory(): AnthropicMessage[] {
    const headFiller = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ".repeat(28);
    const tailFiller = "enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate. ".repeat(28);
    const history: AnthropicMessage[] = [];
    for (let i = 1; i <= 2; i++) {
        history.push({ role: "user", content: `turn-${i}-marker question: ${headFiller}` });
        history.push({ role: "assistant", content: `turn-${i}-marker answer: ${headFiller}` });
    }
    for (let i = 3; i <= 5; i++) {
        history.push({ role: "user", content: `turn-${i} padding question: ${tailFiller}` });
        history.push({ role: "assistant", content: `turn-${i} padding answer: ${tailFiller}` });
    }
    return history;
}

test("plugin-bound proxy compression continues the tool loop instead of ending on the marker", async () => {
    const h = await startHarness([compressToolScript(), textScript()], undefined, { visibilityMarkers: false });
    try {
        const { raw } = await callPluginAnthropic(h, "20261031_032204_cec004da", sizedPluginHistory(), {
            agent: "hermes",
            tools: ["tool_search", "tool_describe", "tool_call"].map((name) => ({
                name, description: `Hermes ${name}`, input_schema: { type: "object", properties: {} },
            })),
            compressionProxy: true,
        });

        assert.equal(h.captured.length, 2, `proxy compression must re-request the model after executing compress; raw=${raw}`);
        assert.ok(raw.includes("plain answer"), `expected the continued answer, got: ${raw}`);
    } finally {
        await h.close();
    }
});

test("a successful compression summary containing FAILED still continues with markers hidden", async () => {
    const summary = "summary records an earlier FAILED tool result while this compression itself succeeds";
    const h = await startHarness([compressToolScript(summary), textScript()], undefined, { visibilityMarkers: false });
    try {
        const { raw } = await callPluginAnthropic(h, "plug-conv-failed-in-summary", sizedPluginHistory(), {
            agent: "hermes",
            tools: ["tool_search", "tool_describe", "tool_call"].map((name) => ({
                name, description: `Hermes ${name}`, input_schema: { type: "object", properties: {} },
            })),
            compressionProxy: true,
        });

        assert.equal(h.captured.length, 2, `a success marker must not be classified by FAILED inside its summary; raw=${raw}`);
        assert.ok(raw.includes("plain answer"), `expected the continued answer, got: ${raw}`);
    } finally {
        await h.close();
    }
});

// Hermes defers plugin toolsets through tool_search, so a healthy plugin session sends requests
// whose tools array carries NONE of the ACP names. Those requests must still bind the plugin
// identity and budget (that is exactly what /acp reads) while compression falls back to the proxy —
// signalled by x-bili-plugin-compression: proxy. The pure plugin lane (no such header) keeps
// suppressing wire injection, and a plain client cannot reach the override without the agent marker.
test("x-bili-plugin-compression: proxy keeps plugin identity, moves compression server-side", async () => {
    const h = await startHarness([textScript(), textScript(), textScript(), textScript()]);
    try {
        const post = async (headers: Record<string, string>, tools: unknown[] | undefined): Promise<void> => {
            const resp = await fetch(`http://127.0.0.1:${h.proxyPort}/bili/http://127.0.0.1:${h.upstreamPort}/v1/messages`, {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify({
                    model: "claude-test",
                    max_tokens: 1024,
                    stream: true,
                    system: UPSTREAM_SYSTEM,
                    messages: [{ role: "user", content: "hello" }],
                    ...(tools ? { tools } : {}),
                }),
            });
            for await (const _ of resp.body ?? []) { /* drain */ }
            assert.equal(resp.status, 200);
        };
        const forwarded = (index: number): string[] => {
            const parsed = JSON.parse(h.captured[index]!.body) as { tools?: Array<Record<string, unknown>> };
            return (parsed.tools ?? []).map((t) => String(t.name ?? ""));
        };
        const roleTool = [{ name: "read_file", description: "read a file", input_schema: { type: "object" } }];
        const CORE = ["compress", "decompress", "acp_status"];

        // A: deferred toolset + override -> wire injection, plugin identity and budget intact.
        await post({
            "x-bili-plugin": "hermes",
            "x-bili-plugin-conversation": "sess-defer",
            "x-bili-plugin-compression": "proxy",
            "x-bili-plugin-context-window": "500000",
        }, roleTool);
        const a = forwarded(0);
        for (const name of CORE) assert.ok(a.includes(name), `proxy must inject ${name}; got ${a.join(",")}`);
        assert.ok(a.includes("read_file"), "the client's own tools survive");
        const status = (await (await fetch(
            `http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=sess-defer`,
        )).json()) as { ok: boolean; contextLimit: number | null; pluginAgent: string | null; requests: number };
        assert.equal(status.ok, true, "the hermes session id resolves — /acp works in fallback mode");
        assert.equal(status.pluginAgent, "hermes");
        // min semantics (gate S4, #8055): the plugin-reported window (500000) is capped by the
        // operator's per-model configured window (harness: claude-test context=400000) — the
        // lower of the two declarations sizes the budget. The uncapped plugin-wins case is pinned
        // in tests/configured-window-caps-plugin.test.ts.
        assert.equal(status.contextLimit, 400000, "the operator-configured window caps the plugin-reported window (min)");
        assert.equal(status.requests, 1);

        // B: partial snapshot (one ACP name present) — nothing is injected twice.
        await post({
            "x-bili-plugin": "hermes",
            "x-bili-plugin-conversation": "sess-defer-partial",
            "x-bili-plugin-compression": "proxy",
        }, [{ name: "compress", description: "x", input_schema: { type: "object" } }]);
        const b = forwarded(1);
        assert.equal(b.filter((n) => n === "compress").length, 1, "compress not duplicated");
        for (const name of ["decompress", "acp_status"]) assert.ok(b.includes(name), `${name} still injected`);

        // C: no override header -> pure plugin lane, unchanged (no injection).
        await post({
            "x-bili-plugin": "hermes",
            "x-bili-plugin-conversation": "sess-pure",
        }, roleTool);
        for (const name of CORE) assert.ok(!forwarded(2).includes(name), `pure plugin lane must not inject ${name}`);

        // D: the override without the agent marker is inert — an anonymous proxy-mode request (which
        // injects anyway) must not be bound to a plugin conversation by the header alone.
        await post({
            "x-bili-plugin-conversation": "sess-plain",
            "x-bili-plugin-compression": "proxy",
        }, roleTool);
        const plain = await fetch(`http://127.0.0.1:${h.proxyPort}/__bili/plugin/status?conversationId=sess-plain`);
        assert.equal(plain.status, 404, "marker-less conversation id is never bound");
    } finally {
        await h.close();
    }
});

test("headless launcher registrations expire after the TTL (no stale poisoning)", () => {
    _resetPluginStateForTest();
    const t0 = Date.now();
    const realNow = Date.now;
    try {
        Date.now = () => t0;
        queuePluginRegister("ttl-stale", "codex", false);
        Date.now = () => t0 + 11 * 60 * 1000;
        queuePluginRegister("ttl-fresh", "codex", false);
        assert.equal(takePendingPluginRegister()?.conversationId, "ttl-fresh", "expired registration dropped, fresh one bound");
        assert.equal(takePendingPluginRegister(), undefined, "queue drained");
    } finally {
        Date.now = realNow;
        _resetPluginStateForTest();
    }
});

test("headless launcher registration selection preserves unrelated non-MCP lanes", () => {
    queuePluginRegister("select-mcp", "mcp", false);
    queuePluginRegister("select-pi", "pi", false);
    const mcpFirst = takePendingPluginRegister((candidate) => candidate.agent === "mcp");
    assert.equal(mcpFirst?.conversationId, "select-mcp");
    const pi = takePendingPluginRegister((candidate) => candidate.agent !== "mcp");
    assert.equal(pi?.conversationId, "select-pi");
    assert.equal(takePendingPluginRegister(), undefined);
});
