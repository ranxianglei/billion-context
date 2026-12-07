import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { listSessions, REF_FLOOR_RAW_ID, _resetSessionsForTest } from "../src/session.ts";
import { setLogCapture, muteStderrLeg } from "../src/logger.ts";
import { PROXY_TOOL_NAMES } from "../src/compress-tool.ts";

/**
 * #8416: a fork child's FIRST request is often a short SIDE request — a
 * title-gen sidecar, an auto-review blob, a leaked-bili-tools utility call
 * (1 message, small budget). Pre-fix the inheritance machinery (#1486
 * transcript/prefix match, the #4264 skip log, the #1333 declared-fork link)
 * ran on it: the 1-msg body overlaps no tracked chain, yet derivedFromSessionId
 * was still set — and the first REAL turn was then skipped (#4264 lockout), so
 * the child started at zero blocks and replayed its whole raw history upstream
 * ("prompt is too long"). Side requests ride the #388 passthrough (stats.requests
 * stays 0), so the gate would re-fire on the next real turn IF it is not run on
 * the side request at all. The fix defers all three gates past side requests
 * (sideRequestForInheritance); the register is non-destructive (LRU refresh), so
 * a deferred link lands on the first real turn.
 *
 * Each test reverts ONE part of the fix and must fail — the draft's revert
 * evidence: full revert 6/7 fail, #1486-gate-only 3/7, #4264-only 3/7,
 * #1333-only 2/7. Test 3 (main turn first) passes with or without the fix.
 */

const FILLER = "the quick brown fox jumps over the lazy dog again and again. ";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function sseLine(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

// ============================================ Harness A — transcript fork (claude / anthropic wire)

function mkConfigDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-side-cfg-"));
}

function writeTranscript(configDir: string, project: string, sessionId: string, lines: unknown[]): void {
    const dir = path.join(configDir, "projects", project);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

function forkLine(parent: string): Record<string, unknown> {
    return {
        type: "user",
        uuid: randomUUID(),
        parentUuid: null,
        forkedFrom: { sessionId: parent, messageUuid: randomUUID() },
        message: { role: "user", content: "hi" },
    };
}

type Msg = { role: "user" | "assistant"; content: string };

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicStream(text: string): string {
    return (
        anthropicSse("message_start", { type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 42 } } }) +
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }) +
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
        anthropicSse("message_stop", { type: "message_stop" })
    );
}

interface TranscriptRig {
    sendBody(sessionId: string, body: Record<string, unknown>, header?: string): Promise<void>;
    send(sessionId: string, messages: Msg[], header?: string): Promise<string>;
    closeAll(): Promise<void>;
}

async function startTranscriptRig(): Promise<TranscriptRig> {
    let n = 0;
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            n += 1;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(anthropicStream(`reply ${n}: ${FILLER.repeat(6)}`));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const prevXdg = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fork-side-lineage-"));
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetPluginStateForTest();

    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: 1_000_000 } } } },
        modelContextLimit: 1_000_000,
        kernelConfig: defaultConfig(1_000_000, { preserveRecentMessages: 2, preserveRecentTokens: 400 }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        resumeInheritance: true,
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`;
    const parseSse = (raw: string): string => {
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
        async sendBody(sessionId, body, header = "x-claude-code-session-id") {
            const res = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", "x-api-key": "test", [header]: sessionId },
                body: JSON.stringify(body),
            });
            const raw = await res.text();
            assert.equal(res.status, 200, raw.slice(0, 300));
        },
        async send(sessionId, messages, header = "x-claude-code-session-id") {
            const res = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", "x-api-key": "test", [header]: sessionId },
                body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: true, messages }),
            });
            const raw = await res.text();
            assert.equal(res.status, 200, raw.slice(0, 300));
            return parseSse(raw);
        },
        closeAll: async () => {
            await close(proxy);
            await close(upstream);
            if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
            else process.env.XDG_STATE_HOME = prevXdg;
        },
    };
}

async function growParent(rig: TranscriptRig, parentId: string, turns: number): Promise<Msg[]> {
    const history: Msg[] = [];
    let last: Msg[] = [];
    for (let i = 1; i <= turns; i++) {
        history.push({ role: "user", content: `${parentId} user turn ${i}: ${FILLER.repeat(12)}` });
        last = [...history];
        const reply = await rig.send(parentId, history);
        history.push({ role: "assistant", content: reply });
    }
    return last;
}

function redecorate(lastRequest: Msg[]): Msg[] {
    const out = lastRequest.map((m) => ({ ...m }));
    const tail = out[out.length - 1]!;
    tail.content = `${tail.content}\n<system-reminder>The session context was re-read.</system-reminder>`;
    return out;
}

/** A short tool-less side request (title-gen shape): budget <= 200, no tools. */
function titleSideRequestBody(): Record<string, unknown> {
    return {
        model: "claude-test",
        max_tokens: 100,
        stream: true,
        messages: [{ role: "user", content: "Title this session in three words." }],
    };
}

// ---------------------------------------------------- tests 1-4 (transcript fork)

test("transcript fork: a title side request first does not lock out the real turn (#8416)", async () => {
    const cfg = mkConfigDir();
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const rig = await startTranscriptRig();
    try {
        const parentId = randomUUID();
        const childId = randomUUID();
        const lastRequest = await growParent(rig, parentId, 8);
        const parent = listSessions().find((s) => s.id === parentId);
        assert.ok(parent, "parent session exists");
        const parentByRaw = { ...parent.state.messageRefs.byRaw };
        assert.ok(Object.keys(parentByRaw).length >= 5, "parent numbered its history");

        writeTranscript(cfg, "-home-user-proj", childId, [forkLine(parentId)]);

        // The child's FIRST request is a short title side request: it must NOT
        // run the inheritance machinery (no lineage set, no counted request).
        await rig.sendBody(childId, titleSideRequestBody());
        const afterSide = listSessions().find((s) => s.id === childId);
        assert.ok(afterSide, "side request resolves the child session");
        assert.equal(afterSide!.metadata.derivedFromSessionId, undefined, "side request must not set the lineage");
        assert.equal(afterSide!.stats.requests, 0, "side request rides the #388 passthrough (no counted request)");

        // The REAL first turn now inherits from the transcript parent.
        await rig.send(childId, redecorate(lastRequest));
        const child = listSessions().find((s) => s.id === childId);
        assert.ok(child, "child session exists");
        assert.equal(child!.metadata.derivedFromSessionId, parentId, "real turn inherits the transcript parent");
        const shared = Object.entries(parentByRaw).filter(([raw]) => raw !== REF_FLOOR_RAW_ID && child!.state.messageRefs.byRaw[raw] !== undefined);
        assert.ok(shared.length >= 5, `real turn must inherit parent refs (got ${shared.length})`);
        for (const [raw, ref] of shared) assert.equal(child!.state.messageRefs.byRaw[raw], ref);
    } finally {
        await rig.closeAll();
        if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    }
});

test("a title side request alone leaves the child unlinked and uncounted (#8416)", async () => {
    const cfg = mkConfigDir();
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const rig = await startTranscriptRig();
    try {
        const parentId = randomUUID();
        const childId = randomUUID();
        await growParent(rig, parentId, 8);
        writeTranscript(cfg, "-home-user-proj", childId, [forkLine(parentId)]);

        await rig.sendBody(childId, titleSideRequestBody());
        const child = listSessions().find((s) => s.id === childId);
        assert.ok(child, "side request resolves the child session");
        assert.equal(child!.metadata.derivedFromSessionId, undefined, "side request must not set the lineage");
        assert.equal(child!.stats.requests, 0, "side request rides the #388 passthrough");
    } finally {
        await rig.closeAll();
        if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    }
});

test("a main turn first inherits; a starved main turn carrying tools still inherits (#546, #8416)", async () => {
    const cfg = mkConfigDir();
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const rig = await startTranscriptRig();
    try {
        // 3a: main turn first (baseline — the pre-#8416 behavior, unchanged).
        const parentIdA = randomUUID();
        const childIdA = randomUUID();
        const lastA = await growParent(rig, parentIdA, 8);
        writeTranscript(cfg, "-home-user-proj", childIdA, [forkLine(parentIdA)]);
        await rig.send(childIdA, redecorate(lastA));
        const childA = listSessions().find((s) => s.id === childIdA);
        assert.ok(childA, "3a child session exists");
        assert.equal(childA!.metadata.derivedFromSessionId, parentIdA, "3a: main turn first must inherit");

        // 3b: starved main turn WITH tools — the #546 tools rung keeps it a
        // main turn even at a tiny budget, so the gate still runs and inherits.
        const parentIdB = randomUUID();
        const childIdB = randomUUID();
        await growParent(rig, parentIdB, 8);
        writeTranscript(cfg, "-home-user-proj", childIdB, [forkLine(parentIdB)]);
        await rig.sendBody(childIdB, {
            model: "claude-test",
            max_tokens: 100,
            stream: true,
            messages: [{ role: "user", content: "Continue." }],
            tools: [{ name: "bash", description: "Run a shell command.", input_schema: { type: "object", properties: {} } }],
        });
        const childB = listSessions().find((s) => s.id === childIdB);
        assert.ok(childB, "3b child session exists");
        assert.equal(childB!.metadata.derivedFromSessionId, parentIdB, "3b: starved main turn with tools must inherit");
    } finally {
        await rig.closeAll();
        if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    }
});

test("a larger-budget claude-code title sidecar first does not lock out the real turn (#8416)", async () => {
    const cfg = mkConfigDir();
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const rig = await startTranscriptRig();
    try {
        const parentId = randomUUID();
        const childId = randomUUID();
        const lastRequest = await growParent(rig, parentId, 8);
        writeTranscript(cfg, "-home-user-proj", childId, [forkLine(parentId)]);

        // The claude-code title sidecar: ONE user entry tagged <session>, no
        // tools, budget past the <=200 rung — recognized by ccTitleSidecar
        // (sideRequestLike), so the budget rung alone would NOT catch it.
        await rig.sendBody(childId, {
            model: "claude-test",
            max_tokens: 1024,
            stream: true,
            system: "Generate a concise title for an AI coding-assistant session.",
            messages: [{ role: "user", content: "<session>\nSummarize this session in a short title." }],
        });
        const afterSide = listSessions().find((s) => s.id === childId);
        assert.ok(afterSide, "title sidecar resolves the child session");
        assert.equal(afterSide!.metadata.derivedFromSessionId, undefined, "title sidecar must not set the lineage");
        assert.equal(afterSide!.stats.requests, 0, "title sidecar rides the #388 passthrough");

        await rig.send(childId, redecorate(lastRequest));
        const child = listSessions().find((s) => s.id === childId);
        assert.ok(child, "child session exists");
        assert.equal(child!.metadata.derivedFromSessionId, parentId, "real turn inherits after the title sidecar");
    } finally {
        await rig.closeAll();
        if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    }
});

// ============================================ Harness B — declared fork (register / openai wire)

type ChatMsg = { role: string; content: string };
type RelayState = { upstreamReqs: string[]; compressed: boolean };

function parseRefIds(body: string): string[] {
    const ids: string[] = [];
    const re = /<(?:acp|dcp-message-id)[^>]*>\s*(m\d+)\s*<\/(?:acp|dcp-message-id)>/g;
    let m: RegExpExecArray | null = null;
    while ((m = re.exec(body)) !== null) ids.push(m[1]!);
    return ids;
}

function startMockUpstream(state: RelayState): http.Server {
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            state.upstreamReqs.push(body);
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const refIds = parseRefIds(body);
            if (!state.compressed && refIds.length >= 5) {
                state.compressed = true;
                const from = refIds[1]!;
                const to = refIds[refIds.length - 3]!;
                res.write(
                    sseLine({
                        id: "c1",
                        object: "chat.completion.chunk",
                        choices: [
                            {
                                index: 0,
                                delta: {
                                    role: "assistant",
                                    content: null,
                                    tool_calls: [
                                        {
                                            index: 0,
                                            id: "call_compress_1",
                                            type: "function",
                                            function: {
                                                name: "compress",
                                                arguments: JSON.stringify({
                                                    content: [
                                                        {
                                                            startId: from,
                                                            endId: to,
                                                            topic: "derived inheritance fixture",
                                                            summary: `folded early turns of the #8416 fixture conversation: the user asked numbered questions, the assistant answered with filler prose, and several exchanges accumulated before the context was folded. No decisions were made; the content is early-session chatter. Range ${from}..${to}.`,
                                                        },
                                                    ],
                                                }),
                                            },
                                        },
                                    ],
                                },
                            },
                        ],
                    }),
                );
                res.write(sseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 500, completion_tokens: 2 } }));
            } else {
                let lastUser = "";
                try {
                    const parsed = JSON.parse(body) as { messages?: Array<{ role: string; content: string }> };
                    const msgs = parsed.messages ?? [];
                    for (let i = msgs.length - 1; i >= 0; i--) {
                        if (msgs[i]!.role === "user") {
                            lastUser = msgs[i]!.content;
                            break;
                        }
                    }
                } catch {
                    /* fall through with empty echo */
                }
                const text = `reply ${state.upstreamReqs.length} to <${lastUser.slice(0, 48)}>: ${FILLER.repeat(10)}`;
                res.write(sseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text } }] }));
                res.write(sseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 500, completion_tokens: 50 } }));
            }
            res.write("data: [DONE]\n\n");
            res.end();
        });
    });
    server.listen(0, "127.0.0.1");
    return server;
}

function proxyOpts(relayPort: number): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {} as ProxyOptions["routes"],
        modelContextLimit: 1_000_000,
        kernelConfig: defaultConfig(1_000_000, {
            preserveRecentMessages: 2,
            preserveRecentTokens: 400,
            compress: { minCompressRange: 200, minSummaryLength: 20, maxSummaryLength: 5000 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        compat: { roles: {} },
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        forkAdoption: false,
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        streamErrorShape: "protocol",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
}

async function chat(url: string, messages: ChatMsg[], conversation: string, extraHeaders: Record<string, string> = {}, maxTokens?: number): Promise<string> {
    const headers: Record<string, string> = { "content-type": "application/json", ...extraHeaders };
    if (conversation) headers["x-acp-session"] = conversation;
    const body: Record<string, unknown> = { model: "gpt-test", stream: true, messages };
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) assert.fail(`HTTP ${res.status}: ${await res.text()}`);
    let raw = "";
    for await (const chunk of res.body!) raw += Buffer.from(chunk).toString("utf8");
    let reply = "";
    for (const line of raw.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
            const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
            reply += parsed.choices?.[0]?.delta?.content ?? "";
        } catch {
            /* ignore keepalives */
        }
    }
    return reply;
}

interface RegisterRig {
    url: string;
    proxyPort: number;
    closeAll(): Promise<void>;
}

async function startRegisterRig(): Promise<RegisterRig> {
    _resetSessionsForTest();
    _resetPluginStateForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const state: RelayState = { upstreamReqs: [], compressed: false };
    const relay = startMockUpstream(state);
    await listen(relay);
    const relayPort = (relay.address() as { port: number }).port;
    const proxy = await startServer(proxyOpts(relayPort));
    await listen(proxy);
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${relayPort}/v1/chat/completions`;
    return {
        url,
        proxyPort,
        closeAll: async () => {
            await close(proxy);
            await close(relay);
        },
    };
}

async function registerChild(proxyPort: number, childConv: string, parentConv: string): Promise<void> {
    const reg = await fetch(`http://127.0.0.1:${proxyPort}/__bili/plugin/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: childConv, agent: "pi", identity: true, parentConversationId: parentConv }),
    });
    assert.ok(reg.ok, "register must succeed");
}

async function growParentRegister(rig: RegisterRig, parentConv: string, run: string): Promise<string> {
    const preExisting = new Set(listSessions().map((s) => s.id));
    const history: ChatMsg[] = [];
    for (let i = 1; i <= 8; i++) {
        history.push({ role: "user", content: `run ${run} parent turn ${i}: ${FILLER.repeat(12)}` });
        const reply = await chat(rig.url, history, parentConv);
        assert.ok(reply.length > 0, `parent turn ${i} must produce a reply`);
        history.push({ role: "assistant", content: reply });
    }
    const parent = listSessions().filter((s) => !preExisting.has(s.id))[0];
    assert.ok(parent, "parent session must exist");
    return parent.id;
}

// ---------------------------------------------------- tests 5-6 (declared fork / register)

test("declared fork: a title side request first defers the #1333 link to the real turn (#8416)", async () => {
    const rig = await startRegisterRig();
    const run = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const parentConv = `fsi-parent-${run}`;
    const childConv = `fsi-child-${run}`;
    try {
        const parentId = await growParentRegister(rig, parentConv, run);

        await registerChild(rig.proxyPort, childConv, parentConv);

        // The child's FIRST request is a short title side request: the #1333
        // link must be DEFERRED (no lineage yet), not burned on a 1-msg body.
        await chat(rig.url, [{ role: "user", content: "Title this session in three words." }], childConv, {}, 100);
        let child = listSessions().find((s) => s.id !== parentId && s.metadata.derivedFrom === undefined && s.metadata.derivedFromSessionId === undefined);
        const sideChild = listSessions().filter((s) => s.id !== parentId);
        assert.ok(sideChild.length >= 1, "side request resolves the child session");
        for (const s of sideChild) {
            assert.equal(s.metadata.derivedFromSessionId, undefined, "side request must defer the #1333 link");
        }

        // The REAL first turn now links the parent.
        await chat(rig.url, [{ role: "user", content: `run ${run} child first turn: ${FILLER.repeat(12)}` }], childConv);
        child = listSessions().find((s) => s.id !== parentId && s.metadata.derivedFromSessionId !== undefined);
        assert.ok(child, "real turn must link the parent");
        assert.equal(child!.metadata.derivedFromSessionId, parentId, "real turn records the parent session link");
        assert.equal(child!.metadata.derivedFrom, parentConv, "real turn records the parent conversation id");
    } finally {
        await rig.closeAll();
    }
});

test("declared fork: a bound-plugin leaked-tools sidecar first defers the #1333 link (#8416)", async () => {
    const rig = await startRegisterRig();
    const run = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const parentConv = `fsi2-parent-${run}`;
    const childConv = `fsi2-child-${run}`;
    try {
        const parentId = await growParentRegister(rig, parentConv, run);

        await registerChild(rig.proxyPort, childConv, parentConv);

        // The child's FIRST request carries ONLY bili's own tools (a leaked
        // bili-tools utility call) with NO live plugin header — the bound-plugin
        // leg (sticky pluginAgent from the register) must catch it as a side
        // request, deferring the #1333 link.
        const leakedTools = [...PROXY_TOOL_NAMES].map((name) => ({
            type: "function",
            function: { name, description: `${name} tool`, parameters: { type: "object", properties: {} } },
        }));
        const res = await fetch(rig.url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": childConv },
            body: JSON.stringify({ model: "gpt-test", stream: true, max_tokens: 1024, tools: leakedTools, messages: [{ role: "user", content: "hi" }] }),
        });
        assert.ok(res.ok, `leaked-tools side request must succeed: HTTP ${res.status}`);
        await res.text();

        const sideChild = listSessions().filter((s) => s.id !== parentId);
        assert.ok(sideChild.length >= 1, "sidecar resolves the child session");
        for (const s of sideChild) {
            assert.equal(s.metadata.derivedFromSessionId, undefined, "leaked-tools sidecar must defer the #1333 link");
        }

        // The REAL first turn now links the parent.
        await chat(rig.url, [{ role: "user", content: `run ${run} child first turn: ${FILLER.repeat(12)}` }], childConv);
        const child = listSessions().find((s) => s.id !== parentId && s.metadata.derivedFromSessionId !== undefined);
        assert.ok(child, "real turn must link the parent");
        assert.equal(child!.metadata.derivedFromSessionId, parentId, "real turn records the parent session link");
        assert.equal(child!.metadata.derivedFrom, parentConv, "real turn records the parent conversation id");
    } finally {
        await rig.closeAll();
    }
});

// ============================================ Harness C — gate skip log (#4264)

function startGateSkipUpstream(): http.Server {
    const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(sseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] }));
            res.write(sseLine({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } }));
            res.write("data: [DONE]\n\n");
            res.end();
        });
    });
    server.listen(0, "127.0.0.1");
    return server;
}

function gateSkipProxyOpts(): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {} as ProxyOptions["routes"],
        modelContextLimit: 1_000_000,
        kernelConfig: defaultConfig(1_000_000, {
            preserveRecentMessages: 2,
            preserveRecentTokens: 400,
            compress: { minCompressRange: 200, minSummaryLength: 20, maxSummaryLength: 5000 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        forkAdoption: true,
        resumeInheritance: false,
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
    };
}

// ---------------------------------------------------- test 7 (#4264 skip log)

test("the #4264 skip log stays silent on a side request and fires once on the real turn (#8416)", async () => {
    muteStderrLeg();
    process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "fsi-gate-"));
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetPluginStateForTest();
    const relay = startGateSkipUpstream();
    await listen(relay);
    const relayPort = (relay.address() as { port: number }).port;
    const proxy = await startServer(gateSkipProxyOpts());
    await listen(proxy);
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${relayPort}/v1/chat/completions`;
    const sessionId = `fsi-gate-${randomUUID()}`;
    const captured: Array<{ level: string; msg: string }> = [];
    try {
        setLogCapture((level, msg) => captured.push({ level, msg }));
        // Side request first: the #4264 skip log must stay SILENT (the gate
        // deferring past a side request is the intended path, not a skip).
        await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-claude-code-session-id": sessionId },
            body: JSON.stringify({ model: "gpt-test", stream: true, max_tokens: 100, messages: [{ role: "user", content: "Title this session in three words." }] }),
        });
        const afterSide = captured.filter(({ msg }) => msg.includes("[resume-inheritance] skipped"));
        assert.equal(afterSide.length, 0, "side request must not emit the #4264 skip line");

        // The REAL turn: exactly one skip line, naming resumeInheritance=false.
        await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "x-claude-code-session-id": sessionId },
            body: JSON.stringify({ model: "gpt-test", stream: true, messages: [{ role: "user", content: "first real turn" }] }),
        });
        const skipLines = captured.filter(({ msg }) => msg.includes("[resume-inheritance] skipped"));
        assert.equal(skipLines.length, 1, "the skip line fires once, on the real turn");
        assert.equal(skipLines[0]!.level, "debug", "skip observability stays debug-level");
        assert.match(skipLines[0]!.msg, new RegExp(`\\[${sessionId}\\] \\[resume-inheritance\\] skipped: resumeInheritance=false \\(#4264\\)`));
    } finally {
        setLogCapture(null);
        await close(proxy);
        await close(relay);
    }
});