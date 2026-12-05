// #4580: Claude Code Task subagents share ONE MCP shim process with their
// parent, so the shim's captured binding names the parent conversation while
// the subagent's traffic streams through a different proxy lane — its bili
// calls compressed the WRONG conversation (or died on the #2024/#4168
// witness 409). Claude Code ≥2.1.308 stamps every tools/call with the
// originating tool_use id at _meta["claudecode/toolUseId"]; this file pins
// the three layers of the fix:
//   1. recording — every response pipe that feeds the #1685 witness ring
//      also rings the tool_use id → session map (streaming anthropic/openai
//      chat, streaming responses, non-stream JSON for all protocols);
//   2. routing  — a tools/call POST whose toolCallId is known to the id ring
//      routes to the witnessing lane with host-stamped (#2024) authority,
//      skipping the witness-conflict 409 entirely; unknown/absent ids leave
//      the existing ladder untouched (fail-closed semantics unchanged);
//   3. shim     — mcp.ts forwards _meta["claudecode/toolUseId"] as body
//      toolCallId without touching any routing channel or the global
//      binding.
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Session } from "../src/session.ts";

const { pipePluginChatWithStrip, pipePluginJson, pipePluginResponsesWithStrip, _resetPluginStateForTest, handlePluginTool } = await import("../src/plugin.ts");
const { recordToolUseId, lookupToolUseIdSession, lookupToolWitness, resetToolRingForTest, _setToolRingClockForTest } = await import("../src/tool-ring.ts");
const { getSession } = await import("../src/session.ts");
const { createCore, defaultConfig } = await import("acp-kernel");
type PluginToolDeps = import("../src/plugin.ts").PluginToolDeps;

function makeSession(id: string): Session {
    return {
        id,
        protocol: "anthropic",
        upstreamOrigin: "http://127.0.0.1:9/v1",
        label: "test",
        createdAt: 0,
        lastUsedAt: 0,
        requests: 0,
        lastInputTokens: 0,
        stats: {},
        dirty: false,
    } as unknown as Session;
}

function makeRes(chunks: string[]) {
    return {
        write(b: Buffer | string) {
            chunks.push(typeof b === "string" ? b : b.toString("utf8"));
            return true;
        },
        end(b?: Buffer | string) {
            if (b !== undefined) chunks.push(typeof b === "string" ? b : b.toString("utf8"));
        },
        once() {},
        destroyed: false,
        writableEnded: false,
    } as unknown as import("node:http").ServerResponse;
}

function streamOf(events: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i < events.length) {
                controller.enqueue(enc.encode(events[i]));
                i += 1;
            } else {
                controller.close();
            }
        },
    });
}

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

const DONE = "data: [DONE]\n\n";

function anthropicToolUseTurn(id: string): string[] {
    return [
        sse("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant" } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "compress" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"startId":"m00001",' } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"endId":"m00009","summary":"4580 lane test"}' } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }),
        sse("message_stop", { type: "message_stop" }),
    ];
}

// ─────────────────── 1. recording: pipes ring the id → lane map ──────────────

describe("#4580 recording: response pipes ring tool_use ids per lane", () => {
    beforeEach(() => {
        resetToolRingForTest();
    });

    test("anthropic chat SSE: subagent lane's tool_use id maps to the lane session", async () => {
        await pipePluginChatWithStrip(streamOf(anthropicToolUseTurn("toolu_sub_1")), makeRes([]), "anthropic", makeSession("lane-sub"));
        assert.equal(lookupToolUseIdSession("toolu_sub_1"), "lane-sub");
    });

    test("openai chat SSE: tool_calls id maps to the lane session", async () => {
        const events = [
            `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_oai_1", type: "function", function: { name: "compress", arguments: '{"startId":"m00001","endId":"m00009","summary":"4580 lane test"}' } }] }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
            DONE,
        ];
        await pipePluginChatWithStrip(streamOf(events), makeRes([]), "openai", makeSession("lane-oai"));
        assert.equal(lookupToolUseIdSession("call_oai_1"), "lane-oai");
    });

    test("responses SSE: function_call item id maps to the lane session", async () => {
        const events = [
            sse("response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }),
            sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", name: "compress", arguments: "" } }),
            sse("response.function_call_arguments.done", { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: '{"startId":"m00001","endId":"m00009","summary":"4580 lane test"}' }),
            sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", name: "compress", arguments: '{"startId":"m00001","endId":"m00009","summary":"4580 lane test"}' } }),
            sse("response.completed", { type: "response.completed", response: { id: "resp_1", status: "completed" } }),
        ];
        await pipePluginResponsesWithStrip(streamOf(events), makeRes([]), makeSession("lane-resp"));
        assert.equal(lookupToolUseIdSession("fc_1"), "lane-resp");
    });

    test("non-stream anthropic JSON: tool_use id maps to the lane session", async () => {
        const json = { content: [{ type: "tool_use", id: "toolu_json_1", name: "compress", input: { startId: "m00001", endId: "m00009", summary: "4580 lane test" } }] };
        await pipePluginJson(streamOf([JSON.stringify(json)]), makeRes([]), makeSession("lane-json"), "anthropic");
        assert.equal(lookupToolUseIdSession("toolu_json_1"), "lane-json");
    });

    test("two lanes, two ids: the parent's id and the subagent's id map apart", async () => {
        await pipePluginChatWithStrip(streamOf(anthropicToolUseTurn("toolu_parent")), makeRes([]), "anthropic", makeSession("lane-parent"));
        await pipePluginChatWithStrip(streamOf(anthropicToolUseTurn("toolu_sub_2")), makeRes([]), "anthropic", makeSession("lane-sub2"));
        assert.equal(lookupToolUseIdSession("toolu_parent"), "lane-parent");
        assert.equal(lookupToolUseIdSession("toolu_sub_2"), "lane-sub2");
    });

    test("TTL: an id older than ten minutes stops naming a lane", () => {
        let clock = 1_000_000;
        _setToolRingClockForTest(() => clock);
        try {
            recordToolUseId("toolu_old", "lane-old");
            clock += 10 * 60 * 1000 + 1;
            assert.equal(lookupToolUseIdSession("toolu_old"), undefined);
        } finally {
            _setToolRingClockForTest(undefined);
        }
    });

    test("malformed ids are ignored (never recorded, never resolved)", () => {
        recordToolUseId("", "lane-x");
        recordToolUseId("x".repeat(513), "lane-x");
        assert.equal(lookupToolUseIdSession(""), undefined);
        assert.equal(lookupToolUseIdSession("x".repeat(513)), undefined);
    });

    test("capacity eviction drops the least-recently-seen id, not the first-inserted", () => {
        // Re-recording an old ID makes it recent regardless of its first insertion.
        let clock = 2_000_000;
        _setToolRingClockForTest(() => clock);
        try {
            const anchor = "toolu_anchor";
            recordToolUseId(anchor, "lane-anchor"); // slot 1
            clock += 1;
            for (let i = 0; i < 1023; i++) { // slots 2..1024 → exactly at cap
                recordToolUseId(`toolu_fill_${i}`, "lane-fill");
                clock += 1;
            }
            clock += 1000;
            recordToolUseId(anchor, "lane-anchor"); // re-record: newest observation
            recordToolUseId("toolu_newest", "lane-newest"); // overflows the cap → one eviction
            assert.equal(lookupToolUseIdSession(anchor), "lane-anchor", "re-recorded anchor survives: it is the newest by time");
            assert.equal(lookupToolUseIdSession("toolu_fill_0"), undefined, "true oldest entry (by time) is evicted");
            assert.equal(lookupToolUseIdSession("toolu_newest"), "lane-newest");
        } finally {
            _setToolRingClockForTest(undefined);
        }
    });

    test("capacity remains bounded while the wall clock moves backwards", () => {
        let clock = 3_000_000;
        _setToolRingClockForTest(() => clock);
        try {
            for (let i = 0; i < 2048; i++) {
                clock--;
                recordToolUseId(`clock-${i}`, "lane-clock");
            }
            const retained = Array.from({ length: 2048 }, (_, i) => lookupToolUseIdSession(`clock-${i}`))
                .filter(id => id !== undefined);
            assert.equal(retained.length, 1024);
            assert.equal(lookupToolUseIdSession("clock-1023"), undefined);
            assert.equal(lookupToolUseIdSession("clock-1024"), "lane-clock");
            assert.equal(lookupToolUseIdSession("clock-2047"), "lane-clock");
        } finally {
            _setToolRingClockForTest(undefined);
        }
    });

    test("anthropic SSE mid-stream: compress block 0 is ringed BEFORE block 1 finishes streaming", async () => {
        const enc = new TextEncoder();
        let releaseRest!: () => void;
        const restGate = new Promise<void>((r) => { releaseRest = r; });
        let sawStop0!: () => void;
        const stop0Seen = new Promise<void>((r) => { sawStop0 = r; });

        const compressArgs = '{"content":"m00001–m00009 mid-stream\\nsummary"}';
        const firstHalf = [
            sse("message_start", { type: "message_start", message: { id: "msg_mid", role: "assistant" } }),
            sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_mid_compress", name: "compress" } }),
            sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: compressArgs } }),
            sse("content_block_stop", { type: "content_block_stop", index: 0 }),
            sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_mid_second", name: "mcp__other__slow_tool" } }),
        ];
        const secondHalf = [
            sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"invoke"}' } }),
            sse("content_block_stop", { type: "content_block_stop", index: 1 }),
            sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }),
            sse("message_stop", { type: "message_stop" }),
        ];

        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                for (const ev of firstHalf) controller.enqueue(enc.encode(ev));
                await restGate;
                for (const ev of secondHalf) controller.enqueue(enc.encode(ev));
                controller.close();
            },
        });
        const chunks: string[] = [];
        const res = {
            write(b: Buffer | string) {
                const s = typeof b === "string" ? b : b.toString("utf8");
                chunks.push(s);
                if (s.includes('"content_block_stop"') && s.includes('"index":0')) sawStop0();
                return true;
            },
            end(b?: Buffer | string) { if (b !== undefined) chunks.push(typeof b === "string" ? b : b.toString("utf8")); },
            once() {},
            destroyed: false,
            writableEnded: false,
        } as unknown as import("node:http").ServerResponse;

        const pipeDone = pipePluginChatWithStrip(stream, res, "anthropic", makeSession("lane-mid-stream"));
        await stop0Seen;
        try {
            // Host dispatches block 0 IMMEDIATELY on content_block_stop while block 1 is still streaming.
            assert.equal(lookupToolUseIdSession("toolu_mid_compress"), "lane-mid-stream");
            assert.ok(lookupToolWitness("compress", JSON.parse(compressArgs)).has("lane-mid-stream"));
        } finally {
            releaseRest();
            await pipeDone;
        }
        assert.equal(lookupToolUseIdSession("toolu_mid_second"), "lane-mid-stream");
    });

    test("anthropic SSE mid-stream: non-compress tool block 0 is ringed BEFORE stream ends", async () => {
        const enc = new TextEncoder();
        let releaseRest!: () => void;
        const restGate = new Promise<void>((r) => { releaseRest = r; });
        let sawStop0!: () => void;
        const stop0Seen = new Promise<void>((r) => { sawStop0 = r; });

        const imgArgs = '{"ref":"m00012"}';
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(enc.encode(sse("message_start", { type: "message_start", message: { id: "msg_img", role: "assistant" } })));
                controller.enqueue(enc.encode(sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_mid_img", name: "mcp__bili__acp_read_original_image" } })));
                controller.enqueue(enc.encode(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: imgArgs } })));
                controller.enqueue(enc.encode(sse("content_block_stop", { type: "content_block_stop", index: 0 })));
                await restGate;
                controller.enqueue(enc.encode(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } })));
                controller.enqueue(enc.encode(sse("message_stop", { type: "message_stop" })));
                controller.close();
            },
        });
        const res = {
            write(b: Buffer | string) {
                const s = typeof b === "string" ? b : b.toString("utf8");
                if (s.includes('"content_block_stop"') && s.includes('"index":0')) sawStop0();
                return true;
            },
            end() {},
            once() {},
            destroyed: false,
            writableEnded: false,
        } as unknown as import("node:http").ServerResponse;

        const pipeDone = pipePluginChatWithStrip(stream, res, "anthropic", makeSession("lane-sub-img"));
        await stop0Seen;
        try {
            assert.equal(lookupToolUseIdSession("toolu_mid_img"), "lane-sub-img");
            assert.ok(lookupToolWitness("acp_read_original_image", { ref: "m00012" }).has("lane-sub-img"));
        } finally {
            releaseRest();
            await pipeDone;
        }
    });

    test("anthropic SSE multi-tool turn: eager ringing does not double-push and evict early witnesses", async () => {
        const enc = new TextEncoder();
        const events = [
            sse("message_start", { type: "message_start", message: { id: "msg_burst", role: "assistant" } }),
        ];
        for (let i = 0; i < 20; i++) {
            events.push(
                sse("content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_burst_${i}`, name: "mcp__bili__search_context" } }),
                sse("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify({ query: `q_${i}` }) } }),
                sse("content_block_stop", { type: "content_block_stop", index: i }),
            );
        }
        events.push(
            sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }),
            sse("message_stop", { type: "message_stop" }),
        );
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                for (const ev of events) controller.enqueue(enc.encode(ev));
                controller.close();
            },
        });
        const res = {
            write() { return true; },
            end() {},
            once() {},
            destroyed: false,
            writableEnded: false,
        } as unknown as import("node:http").ServerResponse;

        await pipePluginChatWithStrip(stream, res, "anthropic", makeSession("lane-burst"));
        // Ring capacity is 32; 20 distinct calls must ALL survive after stream-end settleWitnesses.
        assert.ok(lookupToolWitness("search_context", { query: "q_0" }).has("lane-burst"));
        assert.ok(lookupToolWitness("search_context", { query: "q_19" }).has("lane-burst"));
    });

    test("responses SSE mid-stream: function_call item 0 is ringed BEFORE response.completed", async () => {
        const enc = new TextEncoder();
        let releaseRest!: () => void;
        const restGate = new Promise<void>((r) => { releaseRest = r; });
        let sawArgsDone!: () => void;
        const argsDoneSeen = new Promise<void>((r) => { sawArgsDone = r; });

        const fcArgs = '{"content":"m00001–m00005\\nresp mid"}';
        const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
                controller.enqueue(enc.encode(sse("response.created", { type: "response.created", response: { id: "resp_mid", status: "in_progress" } })));
                controller.enqueue(enc.encode(sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_mid_1", call_id: "call_mid_1", name: "compress", arguments: "" } })));
                controller.enqueue(enc.encode(sse("response.function_call_arguments.done", { type: "response.function_call_arguments.done", item_id: "fc_mid_1", output_index: 0, arguments: fcArgs })));
                await restGate;
                controller.enqueue(enc.encode(sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_mid_1", call_id: "call_mid_1", name: "compress", arguments: fcArgs } })));
                controller.enqueue(enc.encode(sse("response.completed", { type: "response.completed", response: { id: "resp_mid", status: "completed" } })));
                controller.close();
            },
        });
        const res = {
            write(b: Buffer | string) {
                const s = typeof b === "string" ? b : b.toString("utf8");
                if (s.includes('"response.function_call_arguments.done"')) sawArgsDone();
                return true;
            },
            end() {},
            once() {},
            destroyed: false,
            writableEnded: false,
        } as unknown as import("node:http").ServerResponse;

        const pipeDone = pipePluginResponsesWithStrip(stream, res, makeSession("lane-resp-mid"));
        await argsDoneSeen;
        try {
            assert.equal(lookupToolUseIdSession("fc_mid_1"), "lane-resp-mid");
            assert.equal(lookupToolUseIdSession("call_mid_1"), "lane-resp-mid");
            assert.ok(lookupToolWitness("compress", JSON.parse(fcArgs)).has("lane-resp-mid"));
        } finally {
            releaseRest();
            await pipeDone;
        }
    });
});

// ─────────────────── 2. routing: the id outranks a stale binding ─────────────

describe("#4580 routing: host-stamped toolCallId routes to the witnessing lane", () => {
    let deps: PluginToolDeps;
    let logs: string[];

    beforeEach(() => {
        _resetPluginStateForTest();
        resetToolRingForTest();
        logs = [];
        deps = { core: createCore(), config: defaultConfig(400_000), log: (_lvl: string, msg: string) => { logs.push(msg); } };
    });

    async function post(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
        let outBody = "";
        let status = 0;
        const res = {
            writeHead: (code: number) => { status = code; return undefined; },
            end: (chunk: unknown) => { outBody = String(chunk ?? ""); },
        } as unknown as import("node:http").ServerResponse;
        await handlePluginTool(JSON.stringify(body), res, deps);
        return { status, json: JSON.parse(outBody) as Record<string, unknown> };
    }

    function executedOn(): string[] {
        return logs.filter((m) => m.includes("executed via plugin")).map((m) => m.split("]")[0]?.slice(1) ?? "");
    }

    test("subagent call: stale parent binding + sub lane id → executes on the sub lane", async () => {
        const parent = getSession("t4580-parent");
        const sub = getSession("t4580-sub");
        parent.lastSeen = Date.now();
        sub.lastSeen = Date.now();
        // The shim's binding names the parent; the proxy witnessed this exact
        // tool_use in the SUB lane's stream (see the recording tests above).
        recordToolUseId("toolu_sub_route", sub.id);
        const r = await post({ conversationId: parent.id, tool: "acp_status", args: {}, toolCallId: "toolu_sub_route" });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [sub.id]);
        assert.ok(logs.some((m) => m.includes("routed by host call id (#4580)") && m.includes(sub.id)), "must log the id-routed lane");
    });

    for (const rollback of [false, true]) test(`refreshed host ID still routes to its subagent after ring overflow (clock rollback=${rollback})`, async () => {
        const parent = getSession("recency-parent");
        const sub = getSession("recency-sub");
        parent.lastSeen = sub.lastSeen = Date.now();
        let clock = 4_000_000;
        _setToolRingClockForTest(() => clock);
        try {
            recordToolUseId("recent-sub-call", sub.id);
            for (let i = 0; i < 1023; i++) recordToolUseId(`fill-${i}`, parent.id);
            if (rollback) clock -= 10_000;
            recordToolUseId("recent-sub-call", sub.id);
            if (rollback) clock++;
            recordToolUseId("another-call", parent.id);
            const result = await post({ conversationId: parent.id, tool: "acp_status", args: {}, toolCallId: "recent-sub-call" });
            assert.equal(result.status, 200);
            assert.deepEqual(executedOn(), [sub.id]);
            assert.equal(lookupToolUseIdSession("fill-0"), undefined);
            assert.equal(lookupToolUseIdSession("another-call"), parent.id);
        } finally {
            _setToolRingClockForTest(undefined);
        }
    });

    test("id ring miss: identical POST without a known id keeps the legacy ladder (no silent fallback)", async () => {
        const parent = getSession("t4580-parent2");
        const sub = getSession("t4580-sub2");
        recordToolUseId("toolu_other", sub.id); // a DIFFERENT id — no hit
        const r = await post({ conversationId: parent.id, tool: "acp_status", args: {}, toolCallId: "toolu_never_seen" });
        // Legacy ladder: body id resolves the parent — unchanged behavior.
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [parent.id]);
        assert.ok(!logs.some((m) => m.includes("#4580")), "a ring miss must not claim id routing");
    });

    test("empty or oversized toolCallId: rejected as INVALID_REQUEST (parity with the existing validation)", async () => {
        const r1 = await post({ conversationId: "x", tool: "acp_status", args: {}, toolCallId: "" });
        assert.equal(r1.status, 400);
        assert.equal(r1.json.code, "INVALID_REQUEST");
        const r2 = await post({ conversationId: "x", tool: "acp_status", args: {}, toolCallId: "y".repeat(513) });
        assert.equal(r2.status, 400);
        assert.equal(r2.json.code, "INVALID_REQUEST");
    });

    test("id routing is not fooled by a witness conflict: hash ladder stays untouched for id-less calls", async () => {
        const parent = getSession("t4580-parent3");
        const sub = getSession("t4580-sub3");
        // Same (name, args) witnessed ONLY in the sub lane: an id-less POST
        // carrying the parent's id must keep failing closed with the #4168
        // 409 (single named witness), not execute anywhere.
        recordToolUseId("toolu_unused", sub.id);
        const { recordToolWitness } = await import("../src/tool-ring.ts");
        recordToolWitness(sub.id, "acp_status", {});
        const r = await post({ conversationId: parent.id, tool: "acp_status", args: {} });
        assert.equal(r.status, 409);
        assert.equal(r.json.code, "TOOL_CONVERSATION_CONFLICT");
        assert.deepEqual(executedOn(), []);
    });
});

// ─────────────────── 3. shim: _meta → body toolCallId ────────────────────────

describe("#4580 shim: claudecode/toolUseId forwards as body toolCallId", () => {
    test("forwardTool carries the id next to the routing channel", async () => {
        const posts: Array<Record<string, unknown>> = [];
        const server = (await import("node:http")).createServer((req, res) => {
            let raw = "";
            req.on("data", (c) => { raw += c; });
            req.on("end", () => {
                posts.push(JSON.parse(raw) as Record<string, unknown>);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, result: "done", outcome: "success" }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;
        process.env.BILI_MCP_PROXY = `http://127.0.0.1:${port}`;
        try {
            const { forwardTool: shimForward } = await import("../src/mcp.ts");
            const out = await shimForward("acp_status", {}, 2_000, "conv-bound-root", false, "toolu_fwd_1");
            assert.equal(out.failed, false);
            assert.equal(posts.length, 1);
            assert.equal(posts[0]?.toolCallId, "toolu_fwd_1");
            assert.equal(posts[0]?.conversationId, "conv-bound-root");
            assert.equal(posts[0]?.nativeCaller, undefined, "id forwarding alone must not claim native authority");
        } finally {
            delete process.env.BILI_MCP_PROXY;
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});
