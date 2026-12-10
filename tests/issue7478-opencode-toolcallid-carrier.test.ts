// #7478: a fold records which compress call carries its summary (block.compressCallId). When the host
// resends that call, its wire id is what lets the proxy drop the kernel anchor — no matching id, and
// the model is sent each summary twice (anchor + the call's arguments). Two lanes never delivered the
// id: the opencode plugin (V2 read nothing, V1 read a field the host never sets) and every MCP host
// (codex / zcode / kimi hand the shim no call id at all). Real proxy + a chat.completions upstream
// for the opencode lane and a Responses upstream for the MCP lane; the test plays the host (it
// executes the tool call the model asked for and resends the pair the way the host does).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import biliOpencodePlugin from "../src/agent/opencode.ts";
import { ACP_TOOLS_OPENAI } from "../src/compress-tool.ts";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { forwardTool as mcpForwardTool } from "../src/mcp.ts";

type Msg = Record<string, unknown>;
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type V2AddedTool = { name: string; execute: (input: Record<string, unknown>, ctx: { sessionID: string; id?: string }) => Promise<{ content: string }> };

const MARKER = "SUMMARYMARKER7478";
const ANCHOR = "[Compressed conversation section]";
const CALL_ID = "call_e2e_7478";
const MCP_TOOL = "mcp__bili__compress";
// codex's own tools sit beside the MCP one on the Responses wire (all-bili tools = the #1897 leak shape)
const RESPONSES_TOOLS = [
    { type: "function", name: "shell", description: "run a shell command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } },
    { type: "function", name: MCP_TOOL, description: "fold older history", parameters: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } },
];
const summaryFor = (tag: string): string => `${MARKER} ${tag}: the user asked two setup questions; both were answered, nothing was decided.`;
// opencode sends its own tools next to the bili ones; an all-bili tools array is the #1897 leak shape (side lane).
const HOST_TOOLS = [...ACP_TOOLS_OPENAI, { type: "function", function: { name: "read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } }];
const FILLER = Array.from({ length: 120 }, (_, i) => `Paragraph ${i}: the build pipeline ran cleanly and the integration suite reported no regressions across all four regions. `).join("");

const cstr = (c: unknown): string => (typeof c === "string" ? c : JSON.stringify(c ?? ""));
const count = (hay: string, needle: string): number => hay.split(needle).length - 1;
const rmrf = (p: string): void => { fs.rmSync(p, { recursive: true, force: true }); };

function makeCtx(): { ctx: Record<string, unknown>; added: V2AddedTool[] } {
    const added: V2AddedTool[] = [];
    const ctx = {
        session: { hook: async () => ({ dispose() {} }), synthetic: async () => ({}) },
        tool: {
            transform: async (cb: (e: { add: (t: V2AddedTool) => void }) => void) => {
                cb({ add: (t) => added.push(t) });
                return { dispose() {} };
            },
        },
        command: { transform: async () => ({ dispose() {} }) },
        event: {
            subscribe: (opts?: { signal?: AbortSignal }) => ({
                [Symbol.asyncIterator]: (): AsyncIterator<{ done: true; value: undefined }> => ({
                    next: () => new Promise((resolve) => {
                        if (opts?.signal?.aborted) resolve({ done: true, value: undefined });
                        else opts?.signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
                    }),
                }),
            }),
        },
    };
    return { ctx, added };
}

test("#7478: a fold keyed on a real tool-call id sends its summary once — opencode plugin lane and the MCP shim", { timeout: 120_000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "i7478-carrier-"));
    process.env.XDG_STATE_HOME = tmp;
    process.env.XDG_CACHE_HOME = tmp;
    process.env.XDG_DATA_HOME = tmp;
    process.env.XDG_CONFIG_HOME = tmp;
    delete process.env.ACP_DUMP_BODY;
    const savedProxyEnv = process.env.BILLION_CONTEXT_PROXY;
    const savedPluginEnv = process.env.BILLION_CONTEXT_PLUGIN;
    delete process.env.BILLION_CONTEXT_PLUGIN;

    let proxy: http.Server | undefined;
    let upstream: http.Server | undefined;
    let cleanup: (() => void) | undefined;
    const closeServer = (s: http.Server | undefined): Promise<void> => s ? new Promise<void>((resolve, reject) => {
        s.closeAllConnections?.();
        s.close((e) => (e ? reject(e) : resolve()));
    }) : Promise.resolve();

    try {
        const captured: Msg[][] = [];
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const body = JSON.parse(raw) as { messages?: Msg[]; input?: Msg[] };
                const responses = req.url?.endsWith("/responses") === true;
                const items = (responses ? body.input : body.messages) ?? [];
                captured.push(items);
                // One conversation per run, and each gets its own summary text: the outbound witness is keyed by
                // (tool name, args), so identical calls in sibling conversations would make the routing ambiguous.
                const tag = raw.match(/\[conv:([a-z0-9-]+)\]/)?.[1] ?? "none";
                const args = JSON.stringify({ content: `m00001–m00003 setup questions\n${summaryFor(tag)}` });
                // the model compresses once the user asked for it, and only while that call is unanswered
                const compressNow = !items.some((m) => (responses ? m.type === "function_call_output" : m.role === "tool"))
                    && items.some((m) => JSON.stringify(m.content ?? "").includes("COMPRESS_NOW"));
                const rid = `resp_${captured.length}`;
                if (!responses) {
                    const message = compressNow
                        ? { role: "assistant", content: null, tool_calls: [{ id: CALL_ID, type: "function", function: { name: "compress", arguments: args } }] }
                        : { role: "assistant", content: "ok" };
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify({
                        id: rid, object: "chat.completion", created: 1, model: "gpt-test",
                        choices: [{ index: 0, message, finish_reason: compressNow ? "tool_calls" : "stop" }],
                        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                    }));
                    return;
                }
                const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
                const item = compressNow
                    ? { type: "function_call", id: "fc_7478", call_id: CALL_ID, name: MCP_TOOL, arguments: args }
                    : { type: "message", id: "msg_7478", role: "assistant", content: [{ type: "output_text", text: "ok" }] };
                const events = compressNow
                    ? [
                        { type: "response.created", response: { id: rid } },
                        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
                        { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: args },
                        { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: args },
                        { type: "response.output_item.done", output_index: 0, item },
                        { type: "response.completed", response: { id: rid, usage } },
                    ]
                    : [
                        { type: "response.created", response: { id: rid } },
                        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
                        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "ok" },
                        { type: "response.output_item.done", output_index: 0, item },
                        { type: "response.completed", response: { id: rid, usage } },
                    ];
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n");
            });
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const upstreamPort = (upstream.address() as { port: number }).port;

        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
            routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: 200_000 } } } },
            modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
            compress: { injectTool: true, injectNudge: true, preserveRecentTokens: 0 },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: true, debug: false, passthrough: false,
            autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest", streamErrorShape: "protocol", passthroughSource: null,
            advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} }, mitm: { enabled: false, domains: [] },
        };
        proxy = await startServer(opts);
        await once(proxy, "listening");
        const proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
        process.env.BILI_MCP_PROXY = proxyOrigin;
        const chatUrl = `${proxyOrigin}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
        const responsesUrl = `${proxyOrigin}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`;

        process.env.BILLION_CONTEXT_PROXY = proxyOrigin;
        const fake = makeCtx();
        cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        const compress = fake.added.find((tool) => tool.name === "compress");
        assert.ok(compress, "the V2 setup did not register the compress tool");

        // execute = "plugin": the host runs the call through the plugin tool (what opencode/pi/dsh do).
        // execute = "mcp": the real MCP shim (src/mcp.ts forwardTool, as codex / zcode / kimi reach it) —
        // the host hands it no tool-call id.
        // execute = "raw": an id-less POST to /__bili/plugin/tool for a call whose args the
        // proxy never streamed (summary differs by one space) — no outbound witness exists for it.
        const playHost = async (conv: string, wire: "chat" | "responses", execute: "plugin" | "mcp" | "raw", executeCtx: { sessionID: string; id?: string }, resendPair: boolean): Promise<Msg[]> => {
            // chat: the plugin stamps its lane headers. responses: the MCP shell registered this
            // conversation (identity binding) and the request itself declares the bili MCP tool —
            // the proxy binds plugin mode from that registration, exactly as for codex.
            const headers: Record<string, string> = wire === "chat"
                ? { "content-type": "application/json", "x-bili-plugin": "opencode", "x-bili-plugin-conversation": conv }
                : { "content-type": "application/json", "x-acp-session": conv };
            const user = (text: string): Msg => (wire === "chat" ? { role: "user", content: text } : { type: "message", role: "user", content: [{ type: "input_text", text }] });
            const assistant = (text: string): Msg => (wire === "chat" ? { role: "assistant", content: text } : { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
            const post = async (history: Msg[]): Promise<{ text: string; call: ToolCall | undefined }> => {
                const body = wire === "chat"
                    ? { model: "gpt-test", stream: false, messages: history, tools: HOST_TOOLS }
                    : { model: "gpt-test", stream: true, instructions: "You are a helpful assistant. #7478 carrier test.", input: history, tools: RESPONSES_TOOLS, store: false };
                const r = await fetch(wire === "chat" ? chatUrl : responsesUrl, { method: "POST", headers, body: JSON.stringify(body) });
                const raw = await r.text();
                assert.ok(r.ok, `${conv}: HTTP ${r.status}: ${raw.slice(0, 300)}`);
                if (wire === "chat") {
                    const reply = JSON.parse(raw) as { choices: { message: { content?: string | null; tool_calls?: ToolCall[] } }[] };
                    return { text: reply.choices[0]?.message.content ?? "", call: reply.choices[0]?.message.tool_calls?.[0] };
                }
                let text = "";
                let call: ToolCall | undefined;
                for (const line of raw.split("\n")) {
                    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
                    const ev = JSON.parse(line.slice(6)) as { type: string; item?: Msg; delta?: string };
                    if (ev.type === "response.output_text.delta") text += ev.delta ?? "";
                    if (ev.type === "response.output_item.done" && ev.item?.type === "function_call") {
                        call = { id: String(ev.item.call_id), type: "function", function: { name: String(ev.item.name), arguments: String(ev.item.arguments) } };
                    }
                }
                return { text, call };
            };
            if (wire === "responses") {
                const reg = await fetch(`${proxyOrigin}/__bili/plugin/register`, {
                    method: "POST", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ conversationId: conv, agent: "mcp", identity: true }),
                });
                assert.ok(reg.ok, `${conv}: MCP registration HTTP ${reg.status}`);
            }
            const hist: Msg[] = wire === "chat" ? [{ role: "system", content: "You are a helpful assistant. #7478 carrier test." }] : [];
            const before = captured.length;
            const ask = async (text: string): Promise<void> => {
                hist.push(user(text));
                hist.push(assistant((await post(hist)).text || "ok"));
            };
            // u1/a1/u2/a2/u3/a3 (m00001–m00003 are the first three) are the fold range; the later turns keep it outside the protected recent zone.
            await ask(`first question [conv:${conv}] ${FILLER}`);
            await ask(`second question ${FILLER}`);
            await ask(`third question: is the build green?`);
            hist.push(user("COMPRESS_NOW: fold the two setup questions, then continue."));
            const reply = await post(hist);
            const call = reply.call;
            assert.ok(call && call.id === CALL_ID, `${conv}: the model's compress call did not reach the host`);
            const parsedArgs = JSON.parse(call.function.arguments) as { content: string };
            const out = execute === "plugin"
                ? await compress.execute(parsedArgs, executeCtx)
                : execute === "mcp"
                    ? await mcpForwardTool("compress", parsedArgs, 20_000, wire === "responses" ? conv : undefined).then((r) => {
                        assert.ok(!r.failed, `${conv}: the shim reported a failed tool: ${r.text.slice(0, 200)}`);
                        return { content: r.text };
                    })
                    : await (async () => {
                        const r = await fetch(`${proxyOrigin}/__bili/plugin/tool`, {
                            method: "POST", headers: { "content-type": "application/json" },
                            body: JSON.stringify({ conversationId: conv, tool: "compress", args: { content: `${parsedArgs.content} ` } }),
                        });
                        const raw = await r.text();
                        assert.ok(r.ok, `${conv}: plugin tool HTTP ${r.status}: ${raw.slice(0, 300)}`);
                        return { content: String((JSON.parse(raw) as { result?: unknown }).result ?? raw) };
                    })();
            assert.match(out.content, /Compressed m00001–m00003 → 1 block/, `${conv}: the fold was not applied: ${out.content.slice(0, 200)}`);
            if (resendPair) {
                hist.push(
                    wire === "chat"
                        ? { role: "assistant", content: null, tool_calls: [call] }
                        : { type: "function_call", id: "fc_7478", call_id: call.id, name: call.function.name, arguments: call.function.arguments },
                    wire === "chat"
                        ? { role: "tool", tool_call_id: call.id, content: out.content }
                        : { type: "function_call_output", call_id: call.id, output: out.content },
                );
            }
            hist.push(user("continue"));
            await post(hist);
            assert.equal(captured.length, before + 5, `${conv}: expected five upstream requests`);
            return captured[captured.length - 1]!;
        };
        // tool results are the kernel's own receipts (they quote a summary preview), never a carrier
        const onTheWire = (messages: Msg[]): string[] => messages.filter((m) => m.role !== "tool" && m.type !== "function_call_output").map((m) => JSON.stringify(m)).filter((s) => s.includes(MARKER));
        const expectOneCarrier = (messages: Msg[], callIdKey: "id" | "call_id"): void => {
            const carriers = onTheWire(messages);
            assert.equal(carriers.length, 1, `expected the summary once, saw ${carriers.length}:\n${carriers.join("\n---\n").slice(0, 1500)}`);
            assert.ok(!carriers[0]!.includes(ANCHOR), `the kernel anchor is still on the wire:\n${carriers[0]!.slice(0, 300)}`);
            assert.ok(carriers[0]!.includes(`"${callIdKey}":"${CALL_ID}"`) && carriers[0]!.includes(MARKER), "the resent compress call is not the carrier");
        };

        await t.test("opencode lane, host forwards the tool-call id and resends the pair: the call is the only carrier", async () => {
            const messages = await playHost("i7478-with-id", "chat", "plugin", { sessionID: "i7478-with-id", id: CALL_ID }, true);
            expectOneCarrier(messages, "id");
            const call = (messages.find((m) => Array.isArray(m.tool_calls)) as { tool_calls?: ToolCall[] } | undefined)?.tool_calls?.[0];
            assert.equal(call?.id, CALL_ID);
            assert.ok(call?.function.arguments.includes(MARKER), "the tool-call arguments were rewritten");
        });

        await t.test("negative: same fold, but the host no longer resends the pair: the anchor stays as the only carrier", async () => {
            const messages = await playHost("i7478-no-pair", "chat", "plugin", { sessionID: "i7478-no-pair", id: CALL_ID }, false);
            const carriers = onTheWire(messages);
            assert.equal(carriers.length, 1, `expected the summary once, saw ${carriers.length}`);
            assert.ok(carriers[0]!.includes(ANCHOR), `without the call on the wire the kernel anchor must carry the summary:\n${carriers[0]!.slice(0, 300)}`);
            assert.ok(!messages.some((m) => Array.isArray(m.tool_calls)), "no compress call should be on the wire");
        });

        await t.test("host forwards no id but names the conversation: the proxy's own record of the streamed call supplies the wire id — still one carrier", async () => {
            expectOneCarrier(await playHost("i7478-no-id", "chat", "plugin", { sessionID: "i7478-no-id" }, true), "id");
        });

        await t.test("codex protocol: Responses wire, MCP registration, the real shim, no tool-call id — one carrier", async () => {
            expectOneCarrier(await playHost("i7478-mcp", "responses", "mcp", { sessionID: "i7478-mcp" }, true), "call_id");
        });

        await t.test("no id and no outbound witness: no witness to supply, but the legacy record is still repaired on the wire, so one carrier (#8082)", async () => {
            expectOneCarrier(await playHost("i7478-unwitnessed", "chat", "raw", { sessionID: "i7478-unwitnessed" }, true), "id");
        });
    } finally {
        cleanup?.();
        await closeServer(proxy);
        await closeServer(upstream);
        if (savedProxyEnv === undefined) delete process.env.BILLION_CONTEXT_PROXY;
        else process.env.BILLION_CONTEXT_PROXY = savedProxyEnv;
        if (savedPluginEnv === undefined) delete process.env.BILLION_CONTEXT_PLUGIN;
        else process.env.BILLION_CONTEXT_PLUGIN = savedPluginEnv;
        rmrf(tmp);
    }
});
