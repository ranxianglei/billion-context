// #9339: an explicit session-targeted POST /__bili/plugin/tool call — the
// manual `acp_status` diagnosis / `compress` repair flow, addressed by
// conversationId alone — must NOT claim the session's tool-delivery ownership.
//
// #760b treated ANY successful tool execution as proof that the session's host
// owns the bili compression tools, so one management call on a headerless proxy
// session stamped session.metadata.pluginAgent = "mcp". The next ordinary proxy
// request then read pluginMode and silently stopped injecting
// compress/decompress/search_context/acp_status/acp_cache even though the
// client never declared any bili tool. Pinned here, one facet per test:
//   - acp_status (read-only diagnostic) stays non-binding on its own;
//   - compress (a real fold) stays non-binding on its own while the committed
//     block, the session identity and the original window stay untouched;
//   - the next headerless proxy request still carries the injected ACP tools;
//   - a host-stamped native caller (nativeCaller, #2072/#2024) keeps the
//     original ownership flip, so its plugin-bound next request is NOT given
//     duplicate wire tools;
//   - no silent history rewrite: a session already stamped "mcp" by an older
//     build keeps its sticky binding (the existing #2155 self-heal degrades a
//     genuinely tool-less bound session; pinned in issue2155-self-heal.test.ts).
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";
// Legacy (non-egress) lane: the ownership flip is lane-agnostic, and the legacy
// lane keeps the fixture deterministic without the #8452 anonymous-refusal gate.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { listSessions, peekSession, _resetSessionsForTest } from "../src/session.ts";
import type { Session } from "../src/session.ts";
import { SELF_HEAL_WINDOW, evaluateSelfHealRound, pluginLaneDegraded } from "../src/session-self-heal.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";

const MODEL = "gpt-9339";
const WINDOW = 400_000;

// Client-declared tool: proves the proxy keeps the client's own tool table
// intact while it injects (or stops injecting) the ACP tools around it.
const CLIENT_TOOLS = [
    { type: "function", function: { name: "lookup_weather", description: "client-owned tool", parameters: { type: "object", properties: {}, required: [] } } },
];
const ACP_TOOL_NAMES_INJECTED = ["compress", "decompress", "search_context", "acp_status", "acp_cache"];

function sseText(): string {
    return [
        `data: ${JSON.stringify({ id: "c9339", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "c9339", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 120, completion_tokens: 3, total_tokens: 123 } })}\n\n`,
        "data: [DONE]\n\n",
    ].join("");
}

interface Rig {
    base: string;
    upstreamUrl: string;
    forwarded: Record<string, unknown>[];
    close(): Promise<void>;
}

async function startRig(): Promise<Rig> {
    const forwarded: Record<string, unknown>[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(sseText());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();

    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { [MODEL]: { context: WINDOW } } } },
        modelContextLimit: WINDOW,
        kernelConfig: defaultConfig(WINDOW),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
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
    } as ProxyOptions);
    await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    return {
        base,
        upstreamUrl,
        forwarded,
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

// One ORDINARY headerless proxy turn: no x-bili-plugin header, no native bili tool
// declarations — the shape the #9339 report replayed. `tools: null` sends no
// tools array at all ("the client declares none").
async function proxyTurn(rig: Rig, sid: string, messages: Array<{ role: string; content: string }>, tools: unknown[] | null = CLIENT_TOOLS): Promise<void> {
    const r = await fetch(`${rig.base}/bili/${rig.upstreamUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": sid },
        body: JSON.stringify({ model: MODEL, stream: true, max_tokens: 4096, messages, ...(tools === null ? {} : { tools }) }),
    });
    const text = await r.text();
    assert.equal(r.status, 200, `model turn failed: ${text.slice(0, 300)}`);
}

async function pluginTool(rig: Rig, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
    const r = await fetch(`${rig.base}/__bili/plugin/tool`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

async function pluginStatus(rig: Rig, conversationId: string): Promise<Record<string, unknown>> {
    const r = await fetch(`${rig.base}/__bili/plugin/status?conversationId=${encodeURIComponent(conversationId)}`);
    return (await r.json()) as Record<string, unknown>;
}

function toolNames(body: Record<string, unknown>): string[] {
    const tools = body["tools"];
    if (!Array.isArray(tools)) return [];
    return tools.map((t) => {
        const rec = t as { name?: string; function?: { name?: string } };
        return rec.function?.name ?? rec.name ?? "";
    });
}

function assertInjected(tools: string[], label: string, expectClientTool = true): void {
    for (const name of ACP_TOOL_NAMES_INJECTED) {
        assert.ok(tools.includes(name), `${label}: injected ${name} missing (got ${tools.join(",")})`);
    }
    if (expectClientTool) assert.ok(tools.includes("lookup_weather"), `${label}: client-owned tool must survive (got ${tools.join(",")})`);
}

// Mirrors tests/plugin-protocol.test.ts's proven foldable sizing: the head
// exceeds minCompressibleChars while the protected tail stays intact.
const HEAD_FILLER = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ".repeat(28);
const TAIL_FILLER = "enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate. ".repeat(28);

function compressHistory(): Array<{ role: string; content: string }> {
    const history: Array<{ role: string; content: string }> = [];
    for (let i = 1; i <= 2; i++) {
        history.push({ role: "user", content: `turn-${i}-marker question: ${HEAD_FILLER}` });
        history.push({ role: "assistant", content: `turn-${i}-marker answer: ${HEAD_FILLER}` });
    }
    for (let i = 3; i <= 5; i++) {
        history.push({ role: "user", content: `turn-${i} padding question: ${TAIL_FILLER}` });
        history.push({ role: "assistant", content: `turn-${i} padding answer: ${TAIL_FILLER}` });
    }
    return history;
}

test("#9339: acp_status on a headerless proxy session is read-only and does not claim tool-delivery ownership", async () => {
    const rig = await startRig();
    try {
        const sid = "sess-9339-status";
        await proxyTurn(rig, sid, [{ role: "user", content: "diagnose this proxy session" }]);
        assertInjected(toolNames(rig.forwarded[0]!), "first proxy request");
        const before = peekSession(sid);
        assert.ok(before, "the headerless proxy session exists");
        assert.equal(before.metadata.pluginAgent, undefined, "precondition: a headerless proxy session starts unbound");
        assert.equal((await pluginStatus(rig, sid)).pluginAgent, null, "status reports no pluginAgent before the call");

        const r = await pluginTool(rig, { conversationId: sid, tool: "acp_status", args: {} });
        assert.equal(r.status, 200, `acp_status failed: ${JSON.stringify(r.json)}`);
        assert.equal(r.json.ok, true);
        assert.match(String(r.json.result ?? ""), /CONTEXT BREAKDOWN/, "the diagnostic really queried the live session");

        assert.equal(peekSession(sid)?.metadata.pluginAgent, undefined, "a conversationId-only acp_status call must not claim ownership");
        assert.equal((await pluginStatus(rig, sid)).pluginAgent, null, "status still reports no pluginAgent after the diagnostic");

        await proxyTurn(rig, sid, [{ role: "user", content: "diagnose this proxy session" }], null);
        assertInjected(toolNames(rig.forwarded[1]!), "headerless request after the diagnostic (client declares no tools)", false);
        assert.equal(listSessions().filter((x) => x.id === sid).length, 1, "session identity unchanged");
        assert.equal(peekSession(sid)?.stats.requests, 2, "the same session served both model turns");
    } finally {
        await rig.close();
    }
});

test("#9339: compress on a headerless proxy session folds but does not claim ownership; block, identity and original text stay intact", async () => {
    const rig = await startRig();
    try {
        const sid = "sess-9339-compress";
        const history = compressHistory();
        await proxyTurn(rig, sid, history);
        assertInjected(toolNames(rig.forwarded[0]!), "first proxy request");
        const session = peekSession(sid);
        assert.ok(session, "the headerless proxy session exists");
        assert.equal(session.metadata.pluginAgent, undefined, "precondition: a headerless proxy session starts unbound");
        const refs = Object.keys(session.state.messageRefs.byRef).filter((r) => /^m\d+$/.test(r)).sort();
        assert.deepEqual(refs.slice(0, 2), ["m00001", "m00002"], `early turns hold the first refs (got ${refs.slice(0, 4).join(",")})`);
        const originalBefore = (session.transient?.pluginMessages?.original ?? []).map((m) => m.text ?? "").join("\n");
        assert.ok(originalBefore.includes("turn-1-marker question"), "precondition: the raw window is remembered for the tool channel");
        const blocksBefore = session.state.blocks.length;
        assert.equal(blocksBefore, 0, "precondition: no committed block yet");

        const summary = "The two early lorem-ipsum turns covered the 9339 fixture setup; block b1 holds their summary while the tail turns continue from turn 3.";
        const r = await pluginTool(rig, {
            conversationId: sid,
            tool: "compress",
            args: { content: [{ topic: "9339-repair", startId: "m00001", endId: "m00002", summary }] },
        });
        assert.equal(r.status, 200, `compress failed: ${JSON.stringify(r.json)}`);
        assert.equal(r.json.ok, true);
        assert.equal(r.json.outcome, "applied", `the fold must really apply: ${JSON.stringify(r.json)}`);
        assert.equal(r.json.blocksCreated, 1);

        const after = peekSession(sid);
        assert.ok(after, "session still resident under the same id");
        assert.equal(after.metadata.pluginAgent, undefined, "a conversationId-only compress call must not claim ownership");
        assert.equal(listSessions().filter((x) => x.id === sid).length, 1, "session identity unchanged");
        assert.equal(after.state.blocks.length, blocksBefore + 1, "exactly one committed block landed");
        const block = after.state.blocks[blocksBefore]!;
        assert.equal(block.active, true, "the committed block is active");
        assert.equal(block.summary, summary, "committed block content is the submitted summary");
        assert.equal(block.startRef, "m00001", "committed block keeps its start ref");
        assert.equal(block.endRef, "m00002", "committed block keeps its end ref");
        const originalAfter = (after.transient?.pluginMessages?.original ?? []).map((m) => m.text ?? "").join("\n");
        assert.equal(originalAfter, originalBefore, "original window bytes unchanged by the non-binding fold");
        assert.ok(originalAfter.includes("turn-1-marker answer"), "folded originals stay retrievable");

        await proxyTurn(rig, sid, history);
        assertInjected(toolNames(rig.forwarded[1]!), "headerless request after compress");
    } finally {
        await rig.close();
    }
});

test("#9339: a host-stamped native caller keeps claiming ownership, so the next plugin-bound request gets no duplicate tools", async () => {
    const rig = await startRig();
    try {
        const sid = "sess-9339-native";
        await proxyTurn(rig, sid, [{ role: "user", content: "native lane handshake" }]);
        assertInjected(toolNames(rig.forwarded[0]!), "first proxy request");

        // Same tool, but with the host-stamped per-call identity real native
        // lanes send (#2072/#2024): this IS host tool-delivery evidence.
        const r = await pluginTool(rig, { conversationId: sid, tool: "acp_status", args: {}, nativeCaller: true });
        assert.equal(r.status, 200, `native acp_status failed: ${JSON.stringify(r.json)}`);
        assert.equal(r.json.ok, true);
        assert.equal(peekSession(sid)?.metadata.pluginAgent, "mcp", "host identity keeps the #760b ownership flip");

        await proxyTurn(rig, sid, [{ role: "user", content: "native lane handshake" }]);
        const next = toolNames(rig.forwarded[1]!);
        assert.ok(!next.includes("compress"), `plugin-bound native session must NOT get duplicate wire tools (got ${next.join(",")})`);
        assert.ok(next.includes("lookup_weather"), "the client's own tool table is untouched");
    } finally {
        await rig.close();
    }
});

test("#9339: no silent history rewrite — a session an older build stamped mcp stays sticky (recovery is the #2155 self-heal)", async () => {
    const rig = await startRig();
    try {
        const sid = "sess-9339-legacy";
        await proxyTurn(rig, sid, [{ role: "user", content: "legacy stamped session" }]);
        const session = peekSession(sid)!;
        // Exactly what the pre-fix build wrote after a conversationId-only call.
        session.metadata.pluginAgent = "mcp";
        const r = await pluginTool(rig, { conversationId: sid, tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.equal(peekSession(sid)?.metadata.pluginAgent, "mcp", "the fix never clears or rewrites a persisted binding");
        assert.equal(listSessions().filter((x) => x.id === sid).length, 1, "session identity unchanged");
    } finally {
        await rig.close();
    }
});

test("#9339: a legacy mcp-stamped session is covered by the existing #2155 degrade-to-proxy remedy (no silent reset needed)", () => {
    const session = {
        id: "sess-9339-legacy-unit",
        metadata: { pluginAgent: "mcp" },
        state: { nextBlockId: 1 },
        lastCompress: undefined,
    } as unknown as Session;
    for (let i = 0; i < SELF_HEAL_WINDOW; i++) {
        evaluateSelfHealRound(
            session,
            { pluginHeaderPresent: false, biliToolsDeclared: false, nudgeActive: true, biliToolUses: 0, degradeAvailable: true },
            () => {},
        );
    }
    assert.equal(pluginLaneDegraded(session), true, "a headerless plugin-bound session with no declared bili tools degrades to proxy mode after the window");
    assert.equal(session.metadata.pluginAgent, "mcp", "the sticky binding survives the degrade — tools come back by flipping the lane, not by rewriting identity");
});
