// #7478: the opencode plugin never forwarded the model's tool-call id (V2 read nothing, V1 read
// a field the host never sets), so every fold was recorded under a synthetic `plugin_<ts>` id
// that cannot match the compress call the host resends. stripKernelSummaries therefore never
// recognised that call as the summary's carrier and left the kernel anchor in: the model was
// sent each summary twice (anchor + the call's arguments). Real proxy + the real V2 plugin
// setup + a chat.completions upstream; the test plays the host (it executes the tool call the
// model asked for and resends the pair the way opencode does).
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

type Msg = Record<string, unknown>;
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type V2AddedTool = { name: string; execute: (input: Record<string, unknown>, ctx: { sessionID: string; id?: string }) => Promise<{ content: string }> };

const MARKER = "SUMMARYMARKER7478";
const ANCHOR = "[Compressed conversation section]";
const CALL_ID = "call_e2e_7478";
const SUMMARY = `${MARKER} the user asked two setup questions; both were answered, nothing was decided.`;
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

test("#7478: an opencode fold keyed on the host's real tool-call id sends its summary once", { timeout: 120_000 }, async (t) => {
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
                const messages = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Msg[] }).messages ?? [];
                captured.push(messages);
                const toolCall: ToolCall = {
                    id: CALL_ID, type: "function",
                    function: { name: "compress", arguments: JSON.stringify({ content: `m00001–m00003 setup questions\n${SUMMARY}` }) },
                };
                // the model compresses once the user asked for it, and only while that call is unanswered
                const compressNow = !messages.some((m) => m.role === "tool") && messages.some((m) => m.role === "user" && cstr(m.content).includes("COMPRESS_NOW"));
                const message = compressNow ? { role: "assistant", content: null, tool_calls: [toolCall] } : { role: "assistant", content: "ok" };
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: `resp_${captured.length}`, object: "chat.completion", created: 1, model: "gpt-test",
                    choices: [{ index: 0, message, finish_reason: compressNow ? "tool_calls" : "stop" }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                }));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const upstreamPort = (upstream.address() as { port: number }).port;

        _setStoreForTest(new SessionStore({ enabled: true }));
        setRegistryForTest({});
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
            routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: 200_000 } } } },
            modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
            compress: { injectTool: true, injectNudge: true, preserveRecentTokens: 0 },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: false, debug: false, passthrough: false,
            autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest", streamErrorShape: "protocol", passthroughSource: null,
            advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} }, mitm: { enabled: false, domains: [] },
        };
        proxy = await startServer(opts);
        await once(proxy, "listening");
        const proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
        const chatUrl = `${proxyOrigin}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`;

        process.env.BILLION_CONTEXT_PROXY = proxyOrigin;
        const fake = makeCtx();
        cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        const compress = fake.added.find((tool) => tool.name === "compress");
        assert.ok(compress, "the V2 setup did not register the compress tool");

        const playHost = async (conv: string, executeCtx: { sessionID: string; id?: string }, resendPair: boolean): Promise<Msg[]> => {
            const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "opencode", "x-bili-plugin-conversation": conv };
            const post = async (messages: Msg[]): Promise<{ choices: { message: { content?: string | null; tool_calls?: ToolCall[] } }[] }> => {
                const r = await fetch(chatUrl, { method: "POST", headers, body: JSON.stringify({ model: "gpt-test", stream: false, messages, tools: HOST_TOOLS }) });
                const raw = await r.text();
                assert.ok(r.ok, `${conv}: HTTP ${r.status}: ${raw.slice(0, 300)}`);
                return JSON.parse(raw) as { choices: { message: { content?: string | null; tool_calls?: ToolCall[] } }[] };
            };
            // u1/a1/u2 (m00001–m00003) are the fold range; later turns keep it outside the protected recent zone (last 3 messages).
            const hist: Msg[] = [{ role: "system", content: "You are a helpful assistant. #7478 carrier test." }];
            const before = captured.length;
            const ask = async (text: string): Promise<string> => {
                hist.push({ role: "user", content: text });
                const reply = await post(hist);
                return reply.choices[0]?.message.content ?? "ok";
            };
            hist.push({ role: "assistant", content: await ask(`first question ${FILLER}`) });
            hist.push({ role: "assistant", content: await ask(`second question ${FILLER}`) });
            hist.push({ role: "assistant", content: await ask(`third question: is the build green?`) });
            hist.push({ role: "user", content: "COMPRESS_NOW: fold the two setup questions, then continue." });
            const reply = await post(hist);
            const call = reply.choices[0]?.message.tool_calls?.[0];
            assert.ok(call && call.id === CALL_ID, `${conv}: the model's compress call did not reach the host`);
            const out = await compress.execute(JSON.parse(call.function.arguments), executeCtx);
            assert.match(out.content, /Compressed m00001–m00003 → 1 block/, `${conv}: the fold was not applied: ${out.content.slice(0, 200)}`);
            if (resendPair) {
                hist.push({ role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content: out.content });
            }
            hist.push({ role: "user", content: "continue" });
            await post(hist);
            assert.equal(captured.length, before + 5, `${conv}: expected five upstream requests`);
            return captured[captured.length - 1]!;
        };
        // tool results are the kernel's own receipts (they quote a summary preview), never a carrier
        const onTheWire = (messages: Msg[]): string[] => messages.filter((m) => m.role !== "tool").map((m) => JSON.stringify(m)).filter((s) => s.includes(MARKER));

        await t.test("host forwards the tool-call id and resends the pair: the call is the only carrier", async () => {
            const messages = await playHost("i7478-with-id", { sessionID: "i7478-with-id", id: CALL_ID }, true);
            const carriers = onTheWire(messages);
            assert.equal(carriers.length, 1, `expected the summary once, saw ${carriers.length}:\n${carriers.join("\n---\n").slice(0, 1500)}`);
            assert.ok(!carriers[0]!.includes(ANCHOR), `the kernel anchor is still on the wire:\n${carriers[0]!.slice(0, 300)}`);
            assert.ok(carriers[0]!.includes(`"id":"${CALL_ID}"`) && carriers[0]!.includes(MARKER), "the resent compress call is not the carrier");
            const call = (messages.find((m) => Array.isArray(m.tool_calls)) as { tool_calls?: ToolCall[] } | undefined)?.tool_calls?.[0];
            assert.equal(call?.id, CALL_ID);
            assert.ok(call?.function.arguments.includes(MARKER), "the tool-call arguments were rewritten");
        });

        // #9740: dropping the pair does NOT drop the summary from the wire —
        // the proxy's captured compress call stays in the flow as the sole
        // carrier (the kernel anchor stays suppressed: #4311 sees the call).
        await t.test("negative: same fold, but the host no longer resends the pair: the captured compress call stays the only carrier (#9740)", async () => {
            const messages = await playHost("i7478-no-pair", { sessionID: "i7478-no-pair", id: CALL_ID }, false);
            const carriers = onTheWire(messages);
            assert.equal(carriers.length, 1, `expected the summary once, saw ${carriers.length}`);
            assert.ok(!carriers[0]!.includes(ANCHOR), `the kernel anchor must stay suppressed — the captured call carries the summary (#4311):\n${carriers[0]!.slice(0, 300)}`);
            assert.ok(carriers[0]!.includes(`"id":"${CALL_ID}"`) && carriers[0]!.includes(MARKER), "the captured compress call is the carrier and carries the summary (#9740)");
        });

        await t.test("host forwards no id but resends the pair (a pre-#8072 opencode session): the legacy record is repaired, so the summary is sent once (#8082)", async () => {
            const messages = await playHost("i7478-no-id", { sessionID: "i7478-no-id" }, true);
            const carriers = onTheWire(messages);
            assert.equal(carriers.length, 1, `expected the summary once, saw ${carriers.length}`);
            assert.ok(!carriers[0]!.includes(ANCHOR), `the kernel anchor is still on the wire:\n${carriers[0]!.slice(0, 300)}`);
            assert.ok(carriers[0]!.includes(`"id":"${CALL_ID}"`) && carriers[0]!.includes(MARKER), "the resent call must be the untouched carrier");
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
