import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest, resolveConversation } from "../src/plugin.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions, REF_FLOOR_RAW_ID } from "../src/session.ts";
import { setLogCapture, muteStderrLeg } from "../src/logger.ts";
import { rmrf } from "./tmp-rm.ts";

// #388/#2157 follow-up: side requests under a PUBLIC-FORK child must ride the
// #388 passthrough, never the full pipeline. #2157 keyed side requests
// verbatim (sideRequestLike) but left the lane's !publicForkPrefix veto in
// place, so a full-history-replaying title-gen under an anchored fork child
// ran processTurn on the child's MAIN session: junk turns into the snapshot,
// usage-baseline pollution (#1916 class), stats inflation. Pre-#2157 the same
// request forked onto an isolated `|sub:<fp>` junk session (ugly but clean).
// dsh title-gen is the realistic trigger: the host resends the ENTIRE current
// history plus the title instruction (so the inherited-prefix receipt always
// matches), on the anthropic wire (top-level system, messages replay raw).
process.env.NODE_ENV = "test";
const testRoot = mkdtempSync(join(tmpdir(), "bili-fork-side-"));
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

async function harness() {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    const store = new SessionStore({ dir: dir + "/sessions", enabled: false, debounceMs: 60000 });
    _setStoreForTest(store);
    _setForTest({});
    const forwarded: Record<string, unknown>[] = [];
    const upstream = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(req.url?.endsWith("/chat/completions")
                    ? { id: "chat_test", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 10000, completion_tokens: 10, total_tokens: 10010 } }
                    : { id: "msg_test", role: "assistant", content: [{ type: "text", text: "answer" }], usage: { input_tokens: 10000, output_tokens: 10 } }));
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: async () => { server.close(); } }));
    });
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstream.url, routes: { [upstream.url]: { models: { "claude-test": { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: true, injectNudge: true, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const request = async (path: string, body?: unknown) => {
        const r = await fetch(origin + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    const messages = [
        { role: "user", content: "first original ".repeat(250) },
        { role: "assistant", content: "second original ".repeat(250) },
        { role: "user", content: "tail original" },
    ];
    // seed the parent on the ANTHROPIC wire (/v1/messages, top-level system) — dsh plugin lane
    const r = await fetch(`${origin}/bili/${upstream.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "parent", "x-bili-plugin-agent": "main" }, body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: false, system: "MAIN OPERATING SYSTEM", messages }) });
    assert.equal(r.status, 200);
    await r.text();
    // dsh-shaped request sender (anthropic wire: system is TOP-LEVEL, messages replay the raw conversation)
    const dshSend = async (conversationId: string, msgs: unknown[], agent: string, system: string, maxTokens = 1024) => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-acp-session": conversationId, "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversationId, "x-bili-plugin-agent": agent };
        const response = await fetch(`${origin}/bili/${upstream.url}/v1/messages`, { method: "POST", headers, body: JSON.stringify({ model: "claude-test", max_tokens: maxTokens, stream: false, system, messages: msgs }) });
        assert.equal(response.status, 200, await response.text());
    };
    return { request, messages, forwarded, dshSend, upstreamUrl: upstream.url, origin, close: async () => { store.cancelAll(); proxy.close(); upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

test("fork-child title-gen rides the #388 passthrough and never pollutes the child's main session", async () => {
    const h = await harness();
    try {
        // 1. fork parent -> child at the full 3-message prefix
        const snapshot = (await h.request("/__bili/plugin/snapshot?conversationId=parent")).body as { status: string; parentRevision: string; orderedMessages: unknown[] };
        assert.ok(snapshot.status !== "error");
        const orderedMessages = snapshot.orderedMessages.slice(0, 3);
        const fork = await h.request("/__bili/plugin/fork", { protocolVersion: 1, parentConversationId: "parent", childConversationId: "forkchild", parentRevision: snapshot.parentRevision, branchPoint: { messageCount: 3, orderHash: hash(orderedMessages) }, orderedMessages, idempotencyKey: "fork-title-1" });
        assert.equal(fork.status, 201, JSON.stringify(fork.body));

        // 2. first child MAIN turn (dsh main persona) — anchors the child id with the main system
        const history = [...h.messages, { role: "assistant", content: "child continuation" }, { role: "user", content: "next question" }];
        await h.dshSend("forkchild", history, "main", "MAIN OPERATING SYSTEM", 256);
        const session = resolveConversation("forkchild").session!;
        assert.ok(session, "child session exists");
        assert.ok(session.metadata.publicForkReceipt !== undefined, "fork receipt recorded on the child session");
        const requestsBefore = session.stats.requests;
        const revBefore = ((await h.request("/__bili/plugin/snapshot?conversationId=forkchild")).body as { parentRevision: string }).parentRevision;
        const statusBefore = (await h.request("/__bili/plugin/status?conversationId=forkchild")).body as { contextTokens: number | null; inputTokens: number };

        // 3. title-gen under the SAME fork child (dsh side persona), replaying the
        //    FULL current child history + title instruction (realistic dsh shape).
        const titleMessages = [...history, { role: "user", content: "Generate a title." }];
        const upstreamHitsBefore = h.forwarded.length;
        await h.dshSend("forkchild", titleMessages, "title", "You generate short titles.", 1024);
        assert.equal(h.forwarded.length, upstreamHitsBefore + 1, "title request still reaches the upstream");

        const requestsAfter = session.stats.requests;
        const revAfter = ((await h.request("/__bili/plugin/snapshot?conversationId=forkchild")).body as { parentRevision: string }).parentRevision;
        const statusAfter = (await h.request("/__bili/plugin/status?conversationId=forkchild")).body as { contextTokens: number | null; inputTokens: number };
        assert.equal(requestsAfter, requestsBefore, `title-gen must not count as a fork-child main request (${requestsBefore} -> ${requestsAfter})`);
        assert.equal(revAfter, revBefore, `title-gen must not grow the fork-child session snapshot (${revBefore} -> ${revAfter})`);
        assert.equal(statusAfter.inputTokens, statusBefore.inputTokens, "title-gen must not touch the fork-child usage baseline");
        assert.equal(statusAfter.contextTokens, statusBefore.contextTokens, "title-gen must not touch the fork-child context estimate");
        assert.ok(!JSON.stringify(session.pluginSnapshot).includes("Generate a title."), "title instruction never lands in the child's kernel session");
        const titleForward = h.forwarded.at(-1)! as { messages?: { content: unknown }[] };
        assert.ok(titleForward.messages?.some((m) => JSON.stringify(m.content).includes("Generate a title.")), "the forwarded title request carries the title instruction");

        // 4. the child's NEXT main turn still runs the full pipeline (no over-diversion):
        //    agent=main is never side, so the fork child keeps compressing normally.
        await h.dshSend("forkchild", [...titleMessages, { role: "assistant", content: "A Title" }, { role: "user", content: "continue working" }], "main", "MAIN OPERATING SYSTEM", 256);
        assert.equal(session.stats.requests, requestsBefore + 1, "the next main turn DOES count as a fork-child main request");
    } finally {
        await h.close();
    }
});

test("an advisory-adopted first request that is a declared side request still rides the #388 passthrough (#3741)", async () => {
    const h = await harness();
    try {
        // 1. fork parent -> child at the full 3-message prefix
        const snapshot = (await h.request("/__bili/plugin/snapshot?conversationId=parent")).body as { status: string; parentRevision: string; orderedMessages: unknown[] };
        assert.ok(snapshot.status !== "error");
        const orderedMessages = snapshot.orderedMessages.slice(0, 3);
        const fork = await h.request("/__bili/plugin/fork", { protocolVersion: 1, parentConversationId: "parent", childConversationId: "forkchild", parentRevision: snapshot.parentRevision, branchPoint: { messageCount: 3, orderHash: hash(orderedMessages) }, orderedMessages, idempotencyKey: "fork-title-adopted" });
        assert.equal(fork.status, 201, JSON.stringify(fork.body));
        const revBefore = ((await h.request("/__bili/plugin/snapshot?conversationId=forkchild")).body as { parentRevision: string }).parentRevision;

        // 2. FIRST child request is a dsh title-gen shape (agent=title) whose replayed history
        //    DRIFTS from the inherited prefix. Pre-#3757 this 409'd forever; now the advisory gate
        //    adopts it — and declared side intent must STILL divert it to the #388 passthrough
        //    (publicForkPrefix stays false on mismatch, so the lane heuristics keep their say).
        const driftedHistory = h.messages.map((m, i) => i === 0 ? { ...m, content: "drifted first message" } : m);
        const titleMessages = [...driftedHistory, { role: "assistant", content: "child continuation" }, { role: "user", content: "Generate a title." }];
        const upstreamHitsBefore = h.forwarded.length;
        await h.dshSend("forkchild", titleMessages, "title", "You generate short titles.", 1024);
        assert.equal(h.forwarded.length, upstreamHitsBefore + 1, "adopted side request still reaches the upstream");

        const session = resolveConversation("forkchild").session!;
        assert.ok(session.metadata.publicForkReceipt !== undefined, "fork receipt recorded on the child session");
        assert.equal(session.stats.requests, 0, "a declared side request never counts as a fork-child main request, even when adopted");
        const revAfter = ((await h.request("/__bili/plugin/snapshot?conversationId=forkchild")).body as { parentRevision: string }).parentRevision;
        assert.equal(revAfter, revBefore, "adopted title-gen must not grow the fork-child session snapshot");
        assert.ok(!JSON.stringify(session.pluginSnapshot).includes("Generate a title."), "title instruction never lands in the child's kernel session");
        const titleForward = h.forwarded.at(-1)! as { messages?: { content: unknown }[] };
        assert.ok(titleForward.messages?.some((m) => JSON.stringify(m.content).includes("Generate a title.")), "the forwarded title request carries the title instruction");

        // 3. the child's first MAIN turn afterwards still runs the full pipeline normally:
        //    the adoption was one-shot advisory signal, not a lane reclassification.
        await h.dshSend("forkchild", [...titleMessages, { role: "assistant", content: "A Title" }, { role: "user", content: "continue working" }], "main", "MAIN OPERATING SYSTEM", 256);
        assert.equal(session.stats.requests, 1, "the next main turn counts as a fork-child main request");
    } finally {
        await h.close();
    }
});

// #8416: a fork child's FIRST request is often a short title side request.
// #1486 resume-inheritance (and the #1333/#2807 derived link) must defer past
// it: running on the 1-msg body inherits nothing, sets derivedFromSessionId,
// and the first real turn then skips (#4264) — child 0 blocks, full replay.

const FILLER = "the quick brown fox jumps over the lazy dog again and again. ";

type Msg = { role: "user" | "assistant"; content: string };

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

function parseRefIds(body: string): string[] {
    const ids: string[] = [];
    const re = /<(?:acp|dcp-message-id)[^>]*>\s*(m\d+)\s*<\/(?:acp|dcp-message-id)>/g;
    let m: RegExpExecArray | null = null;
    while ((m = re.exec(body)) !== null) ids.push(m[1]!);
    return ids;
}

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicTextStream(text: string): string {
    return (
        anthropicSse("message_start", { type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 500 } } }) +
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 50 } }) +
        anthropicSse("message_stop", { type: "message_stop" })
    );
}

function anthropicCompressStream(from: string, to: string): string {
    const inputJson = JSON.stringify({
        content: [{ startId: from, endId: to, topic: "folded", summary: `summary covering ${from}..${to} of the conversation history` }],
    });
    return (
        anthropicSse("message_start", { type: "message_start", message: { id: "m_cmp", role: "assistant", usage: { input_tokens: 500 } } }) +
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_compress_1", name: "compress", input: {} } }) +
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: inputJson } }) +
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 50 } }) +
        anthropicSse("message_stop", { type: "message_stop" })
    );
}

function openaiSseLine(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function writeForkTranscript(configDir: string, childId: string, parentId: string): void {
    const dir = path.join(configDir, "projects", "-proj-fork");
    fs.mkdirSync(dir, { recursive: true });
    const line = {
        type: "user",
        uuid: randomUUID(),
        parentUuid: null,
        forkedFrom: { sessionId: parentId, messageUuid: randomUUID() },
        message: { role: "user", content: "hi" },
    };
    fs.writeFileSync(path.join(dir, `${childId}.jsonl`), `${JSON.stringify(line)}\n`);
}

function makeProxyOpts(upstreamPort: number, overrides: Partial<ProxyOptions> = {}): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "test-model": { context: 1_000_000 } } } },
        modelContextLimit: 1_000_000,
        kernelConfig: defaultConfig(1_000_000, {
            preserveRecentMessages: 2,
            preserveRecentTokens: 400,
            compress: { minCompressRange: 200, minSummaryLength: 20, maxSummaryLength: 5000 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        forkAdoption: true,
        resumeInheritance: true,
        sessionHeader: "x-claude-code-session-id",
        log: true,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
        ...overrides,
    };
}

interface AnthropicRig {
    origin: string;
    send(sessionId: string, body: Record<string, unknown>, extraHeaders?: Record<string, string>): Promise<string>;
    growParent(parentId: string, turns?: number): Promise<Msg[]>;
    closeAll(): Promise<void>;
}

async function startAnthropicRig(optsOverrides: Partial<ProxyOptions> = {}): Promise<AnthropicRig> {
    let n = 0;
    let compressed = false;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const refIds = parseRefIds(raw);
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (!compressed && refIds.length >= 5) {
                compressed = true;
                res.end(anthropicCompressStream(refIds[1]!, refIds[refIds.length - 3]!));
            } else {
                n += 1;
                res.end(anthropicTextStream(`reply ${n}: ${FILLER.repeat(10)}`));
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const xdgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-side-anth-"));
    const prevXdg = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = xdgDir;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetPluginStateForTest();

    const proxy = await startServer(makeProxyOpts(upstreamPort, optsOverrides));
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${proxyPort}`;
    const url = `${origin}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`;

    const send = async (sessionId: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<string> => {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-api-key": "test",
                "x-claude-code-session-id": sessionId,
                ...extraHeaders,
            },
            body: JSON.stringify({ model: "test-model", stream: true, ...body }),
        });
        const raw = await res.text();
        assert.equal(res.status, 200, raw.slice(0, 300));
        let text = "";
        for (const line of raw.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try {
                const ev = JSON.parse(line.slice(5)) as { type?: string; delta?: { type?: string; text?: string } };
                if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") text += ev.delta.text ?? "";
            } catch {
                /* keepalive */
            }
        }
        return text;
    };

    return {
        origin,
        send,
        async growParent(parentId: string, turns = 8): Promise<Msg[]> {
            const history: Msg[] = [];
            for (let i = 1; i <= turns; i++) {
                history.push({ role: "user", content: `${parentId} user turn ${i}: ${FILLER.repeat(12)}` });
                const reply = await send(parentId, { max_tokens: 1024, messages: history });
                assert.ok(reply.length > 0);
                history.push({ role: "assistant", content: reply });
            }
            const parent = listSessions().find((s) => s.id === parentId);
            assert.ok(parent, "parent session must exist");
            assert.ok(parent.state.blocks.some((b) => b.active), "parent must have folded a block");
            return history;
        },
        async closeAll(): Promise<void> {
            await closeServer(proxy);
            await closeServer(upstream);
            if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
            else process.env.XDG_STATE_HOME = prevXdg;
            rmrf(xdgDir);
        },
    };
}

interface OpenaiRig {
    origin: string;
    send(sessionId: string, body: Record<string, unknown>, extraHeaders?: Record<string, string>): Promise<string>;
    growParent(parentId: string, turns?: number): Promise<Msg[]>;
    registerFork(childId: string, parentId: string, agent: string): Promise<void>;
    closeAll(): Promise<void>;
}

async function startOpenaiRig(optsOverrides: Partial<ProxyOptions> = {}): Promise<OpenaiRig> {
    let n = 0;
    let compressed = false;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const refIds = parseRefIds(raw);
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            if (!compressed && refIds.length >= 5) {
                compressed = true;
                const from = refIds[1]!;
                const to = refIds[refIds.length - 3]!;
                res.write(openaiSseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }));
                res.write(openaiSseLine({
                    id: "c1",
                    object: "chat.completion.chunk",
                    choices: [{
                        index: 0,
                        delta: {
                            tool_calls: [{
                                index: 0,
                                id: "call_compress_1",
                                type: "function",
                                function: { name: "compress", arguments: JSON.stringify({ content: [{ startId: from, endId: to, topic: "folded", summary: `summary covering ${from}..${to} of the conversation history` }] }) },
                            }],
                        },
                    }],
                }));
                res.write(openaiSseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
            } else {
                n += 1;
                const text = `reply ${n}: ${FILLER.repeat(10)}`;
                res.write(openaiSseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text } }] }));
                res.write(openaiSseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 500, completion_tokens: 50 } }));
            }
            res.write("data: [DONE]\n\n");
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const xdgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-side-oai-"));
    const prevXdg = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = xdgDir;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetPluginStateForTest();

    const proxy = await startServer(makeProxyOpts(upstreamPort, optsOverrides));
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${proxyPort}`;
    const url = `${origin}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`;

    const send = async (sessionId: string, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}): Promise<string> => {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-claude-code-session-id": sessionId,
                ...extraHeaders,
            },
            body: JSON.stringify({ model: "test-model", stream: true, ...body }),
        });
        const raw = await res.text();
        assert.equal(res.status, 200, raw.slice(0, 300));
        let reply = "";
        for (const line of raw.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") continue;
            try {
                const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
                reply += parsed.choices?.[0]?.delta?.content ?? "";
            } catch {
                /* keepalive */
            }
        }
        return reply;
    };

    return {
        origin,
        send,
        async growParent(parentId: string, turns = 8): Promise<Msg[]> {
            const history: Msg[] = [];
            for (let i = 1; i <= turns; i++) {
                history.push({ role: "user", content: `${parentId} user turn ${i}: ${FILLER.repeat(12)}` });
                const reply = await send(parentId, { messages: history });
                assert.ok(reply.length > 0);
                history.push({ role: "assistant", content: reply });
            }
            const parent = listSessions().find((s) => s.id === parentId);
            assert.ok(parent, "parent session must exist");
            assert.ok(parent.state.blocks.some((b) => b.active), "parent must have folded a block");
            return history;
        },
        async registerFork(childId: string, parentId: string, agent: string): Promise<void> {
            const res = await fetch(`${origin}/__bili/plugin/register`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ conversationId: childId, agent, identity: true, parentConversationId: parentId }),
            });
            assert.ok(res.ok, `register failed: HTTP ${res.status}`);
        },
        async closeAll(): Promise<void> {
            await closeServer(proxy);
            await closeServer(upstream);
            if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
            else process.env.XDG_STATE_HOME = prevXdg;
            rmrf(xdgDir);
        },
    };
}

function assertInheritedFromParent(parentId: string, childId: string): void {
    const parent = listSessions().find((s) => s.id === parentId);
    const child = listSessions().find((s) => s.id === childId);
    assert.ok(parent, "parent session must exist");
    assert.ok(child, "child session must exist");
    assert.equal(child.metadata.derivedFromSessionId, parentId, "child lineage must point at parent");
    const parentBlocks = parent.state.blocks.filter((b) => b.active).map((b) => b.blockId);
    assert.ok(parentBlocks.length >= 1, "parent must have active blocks");
    const adopted = parentBlocks.filter((id) => child.state.blocks.some((b) => b.blockId === id && b.active));
    assert.equal(adopted.length, parentBlocks.length, "child must inherit all parent active blocks");
    for (const [raw, ref] of Object.entries(parent.state.messageRefs.byRaw)) {
        if (raw === REF_FLOOR_RAW_ID) continue;
        assert.equal(child.state.messageRefs.byRaw[raw], ref, `parent ref ${ref} must survive into fork child`);
    }
}

test("client fork: title side request (max_tokens<=200) first, then main turn inherits parent blocks", async () => {
    muteStderrLeg();
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-cfg-"));
    const prevCfg = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    const rig = await startAnthropicRig();
    const captured: Array<{ level: string; msg: string }> = [];
    try {
        const parentId = randomUUID();
        const childId = randomUUID();
        const history = await rig.growParent(parentId);
        writeForkTranscript(cfgDir, childId, parentId);

        setLogCapture((level, msg) => captured.push({ level, msg }));

        // First request on the fork child is a short title side request.
        await rig.send(childId, {
            max_tokens: 100,
            messages: [{ role: "user", content: "Generate a short 3-word title for this session." }],
        });

        const childAfterSide = listSessions().find((s) => s.id === childId);
        assert.ok(childAfterSide, "child session exists after title side request");
        assert.equal(childAfterSide.metadata.derivedFromSessionId, undefined, "title side request must not set derivedFromSessionId");
        assert.equal(childAfterSide.stats.requests, 0, "side passthrough keeps stats.requests at 0");
        assert.equal(childAfterSide.state.suppressMintingOnce, undefined, "side request must not arm suppressMintingOnce");
        const sideLogs = captured.filter((l) => l.msg.includes(childId) && l.msg.includes("[resume-inheritance]"));
        assert.equal(sideLogs.length, 0, `side request must not run or log skipped for #1486, got: ${JSON.stringify(sideLogs)}`);

        // Second request is the real first main turn with copied parent history.
        const forkHistory: Msg[] = [...history, { role: "user", content: `fork child turn 1: ${FILLER.repeat(12)}` }];
        await rig.send(childId, { max_tokens: 1024, messages: forkHistory });

        assertInheritedFromParent(parentId, childId);
        const skippedLogs = captured.filter((l) => l.msg.includes(childId) && l.msg.includes("[resume-inheritance] skipped:"));
        assert.equal(skippedLogs.length, 0, "main turn must run inheritance rather than skipping");
    } finally {
        setLogCapture(null);
        await rig.closeAll();
        if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevCfg;
        rmrf(cfgDir);
    }
});

test("client fork: title side request alone leaves derivedFromSessionId unset", async () => {
    muteStderrLeg();
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-cfg-"));
    const prevCfg = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    const rig = await startAnthropicRig();
    const captured: Array<{ level: string; msg: string }> = [];
    try {
        const parentId = randomUUID();
        const childId = randomUUID();
        await rig.growParent(parentId);
        writeForkTranscript(cfgDir, childId, parentId);

        setLogCapture((level, msg) => captured.push({ level, msg }));
        await rig.send(childId, {
            max_tokens: 64,
            messages: [{ role: "user", content: "Summarize title in 5 words." }],
        });

        const child = listSessions().find((s) => s.id === childId);
        assert.ok(child, "child session exists");
        assert.equal(child.metadata.derivedFromSessionId, undefined, "derivedFromSessionId must stay undefined after side request alone");
        assert.equal(child.stats.requests, 0, "stats.requests must stay 0");
        assert.equal(child.state.blocks.length, 0, "no blocks touched on side request");
        assert.equal(
            captured.filter((l) => l.msg.includes(childId) && l.msg.includes("[resume-inheritance]")).length,
            0,
            "no [resume-inheritance] log emitted on side request alone",
        );
    } finally {
        setLogCapture(null);
        await rig.closeAll();
        if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevCfg;
        rmrf(cfgDir);
    }
});

test("client fork: main turn first (including starved tool-carrying main turn) still inherits unchanged", async () => {
    muteStderrLeg();
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-cfg-"));
    const prevCfg = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    const rig = await startAnthropicRig();
    try {
        const parentId = randomUUID();
        const childNormalId = randomUUID();
        const childStarvedToolId = randomUUID();
        const history = await rig.growParent(parentId);
        writeForkTranscript(cfgDir, childNormalId, parentId);
        writeForkTranscript(cfgDir, childStarvedToolId, parentId);

        const forkHistory: Msg[] = [...history, { role: "user", content: `direct main turn: ${FILLER.repeat(12)}` }];
        await rig.send(childNormalId, { max_tokens: 1024, messages: forkHistory });
        assertInheritedFromParent(parentId, childNormalId);

        // Negative direction (#546): max_tokens<=200 WITH tools is a starved main turn, not a side request.
        await rig.send(childStarvedToolId, {
            max_tokens: 100,
            tools: [{ name: "run_shell", description: "run", input_schema: { type: "object", properties: {} } }],
            messages: forkHistory,
        });
        assertInheritedFromParent(parentId, childStarvedToolId);
    } finally {
        await rig.closeAll();
        if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevCfg;
        rmrf(cfgDir);
    }
});

test("client fork: larger-budget session-tag title sidecar first, then main turn inherits parent blocks", async () => {
    muteStderrLeg();
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-cfg-"));
    const prevCfg = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    const rig = await startAnthropicRig();
    try {
        const parentId = randomUUID();
        const childId = randomUUID();
        const history = await rig.growParent(parentId);
        writeForkTranscript(cfgDir, childId, parentId);

        // Title sidecar with max_tokens > 200 (caught by ccTitleSidecar, not <=200 budget).
        await rig.send(childId, {
            max_tokens: 1024,
            system: "Generate a concise title for the session.",
            messages: [{ role: "user", content: "\x3csession\x3efirst user prompt\x3c/session\x3e" }],
        });

        const childAfterSide = listSessions().find((s) => s.id === childId);
        assert.ok(childAfterSide);
        assert.equal(childAfterSide.metadata.derivedFromSessionId, undefined, "larger-budget title sidecar must not set derivedFromSessionId");

        const forkHistory: Msg[] = [...history, { role: "user", content: `main turn after large-budget title: ${FILLER.repeat(12)}` }];
        await rig.send(childId, { max_tokens: 1024, messages: forkHistory });
        assertInheritedFromParent(parentId, childId);
    } finally {
        await rig.closeAll();
        if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevCfg;
        rmrf(cfgDir);
    }
});

test("declared client fork: title side request first does not trigger #1333 early; main turn inherits blocks", async () => {
    muteStderrLeg();
    const rig = await startOpenaiRig();
    try {
        const parentId = `decl-parent-${randomUUID().slice(0, 8)}`;
        const childId = `decl-child-${randomUUID().slice(0, 8)}`;
        const history = await rig.growParent(parentId);
        await rig.registerFork(childId, parentId, "claude");

        // Title side request arrives before the first main turn.
        await rig.send(childId, {
            max_tokens: 100,
            messages: [{ role: "user", content: "Generate a short title." }],
        });

        const childAfterSide = listSessions().find((s) => s.id === childId);
        assert.ok(childAfterSide);
        assert.equal(childAfterSide.metadata.derivedFromSessionId, undefined, "#1333 must not set derivedFromSessionId on a side request");
        assert.equal(childAfterSide.stats.requests, 0);

        const forkHistory: Msg[] = [...history, { role: "user", content: `declared fork main turn: ${FILLER.repeat(12)}` }];
        await rig.send(childId, { messages: forkHistory });
        assertInheritedFromParent(parentId, childId);
    } finally {
        await rig.closeAll();
    }
});

test("bound-plugin leaked-tools title sidecar (no live plugin header) defers inheritance to main turn", async () => {
    muteStderrLeg();
    const rig = await startOpenaiRig();
    try {
        const parentId = `bound-parent-${randomUUID().slice(0, 8)}`;
        const childId = `bound-child-${randomUUID().slice(0, 8)}`;
        const history = await rig.growParent(parentId);
        await rig.registerFork(childId, parentId, "omp");

        // No live x-bili-plugin header, max_tokens > 200, only bili's own tool leaked.
        // Missed by pre-session sideRequestLike, caught by post-session bound-plugin leg.
        await rig.send(childId, {
            max_tokens: 1024,
            tools: [{ type: "function", function: { name: "compress", parameters: { type: "object", properties: {} } } }],
            messages: [{ role: "user", content: "Generate a concise title for this session." }],
        });

        const childAfterSide = listSessions().find((s) => s.id === childId);
        assert.ok(childAfterSide);
        assert.equal(childAfterSide.metadata.derivedFromSessionId, undefined, "bound-plugin leaked-tools sidecar must not set derivedFromSessionId");
        assert.equal(childAfterSide.stats.requests, 0);

        const forkHistory: Msg[] = [...history, { role: "user", content: `bound fork main turn: ${FILLER.repeat(12)}` }];
        await rig.send(childId, {
            tools: [{ type: "function", function: { name: "host_bash", parameters: { type: "object", properties: {} } } }],
            messages: forkHistory,
        });
        assertInheritedFromParent(parentId, childId);
    } finally {
        await rig.closeAll();
    }
});

test("pi subagent-channel child with leaked non-injectable bili tool first still inherits on main turn", async () => {
    muteStderrLeg();
    const rig = await startOpenaiRig();
    try {
        const parentId = `pisub-parent-${randomUUID().slice(0, 8)}`;
        const childId = `pisub-child-${randomUUID().slice(0, 8)}`;
        const history = await rig.growParent(parentId);
        await rig.registerFork(childId, parentId, "pi");

        // Leaked-tools-only, but the pi-subagents child marker + no injectable
        // ACP tool flips pluginMode off (#2268): the side passthrough does NOT
        // demote this, so the full pipeline counts it. Inheritance must run here.
        await rig.send(childId, {
            max_tokens: 1024,
            tools: [{ type: "function", function: { name: "acp_read_original_image", parameters: { type: "object", properties: {} } } }],
            messages: [
                { role: "system", content: '\x3cactive_agent name="scout"/\x3e You are scout.' },
                ...history,
                { role: "user", content: `pi child first turn: ${FILLER.repeat(12)}` },
            ],
        });
        assertInheritedFromParent(parentId, childId);
    } finally {
        await rig.closeAll();
    }
});

test("#4264 skip log: silent on title side request, still logs real skip once on first main turn", async () => {
    muteStderrLeg();
    const rig = await startOpenaiRig({ resumeInheritance: false });
    const captured: Array<{ level: string; msg: string }> = [];
    try {
        const sessionId = `skip-side-${randomUUID().slice(0, 8)}`;
        setLogCapture((level, msg) => captured.push({ level, msg }));

        await rig.send(sessionId, {
            max_tokens: 100,
            messages: [{ role: "user", content: "Generate a short title." }],
        });
        assert.equal(
            captured.filter((l) => l.msg.includes(sessionId) && l.msg.includes("[resume-inheritance]")).length,
            0,
            "side request must not emit a misleading #4264 skip log",
        );

        await rig.send(sessionId, {
            messages: [{ role: "user", content: "first real turn" }],
        });
        const lines = captured.filter((l) => l.msg.includes(sessionId) && l.msg.includes("[resume-inheritance]"));
        assert.equal(lines.length, 1, "real first turn still emits the single #4264 skip line");
        assert.equal(lines[0]!.level, "debug");
        assert.match(lines[0]!.msg, /\[resume-inheritance\] skipped: resumeInheritance=false \(#4264\)/);
    } finally {
        setLogCapture(null);
        await rig.closeAll();
    }
});
