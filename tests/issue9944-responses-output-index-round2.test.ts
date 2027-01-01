// #9944 regression: a responses re-request round restarts its upstream
// output_index at 0, which collided with the round-1 items and the
// proxy-minted marker items already on the client wire (round-2 raw frames —
// reasoning / function_call / custom_tool_call and their lifecycle frames —
// kept the upstream index). Round 1 must stay byte-identical in its indices;
// round >= 2 must lift every upstream index consistently so no two items
// share an output_index and every lifecycle frame matches its item.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { runCompressLoop, createResponsesAdapter } from "../src/loop/index.ts";

function sse(event: string, obj: Record<string, unknown>): string {
    return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...obj })}\n\n`;
}

function makeCtx(id: string) {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [] as CoreMessage[],
        session: {
            id,
            meta: {},
            stats: { requests: 0,  inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        } as unknown as Session,
        log: () => {},
        protocol: "responses" as const,
    };
}

interface OutEvent { event: string; data: Record<string, unknown> }

function parseOut(out: string): OutEvent[] {
    const events: OutEvent[] = [];
    for (const block of out.split("\n\n")) {
        let event = "";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        if (!event || dataLines.length === 0) continue;
        try {
            events.push({ event, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown> });
        } catch { }
    }
    return events;
}

async function runWithFetch(round1: string, round2: string, id: string): Promise<OutEvent[]> {
    let fetchCalls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
        fetchCalls++;
        return new Response(round2, { status: 200 });
    }) as typeof fetch;
    const chunks: Buffer[] = [];
    try {
        const ctx = makeCtx(id);
        for await (const chunk of runCompressLoop(
            new Response(round1, { status: 200 }).body!,
            ctx,
            { model: "gpt-5", input: [], stream: true },
            { url: "http://mock", headers: {} },
            createResponsesAdapter(),
        )) {
            chunks.push(chunk);
        }
    } finally {
        globalThis.fetch = orig;
    }
    assert.equal(fetchCalls, 1, "round 1 proxy tool triggers exactly one re-request");
    return parseOut(Buffer.concat(chunks).toString("utf8"));
}

function addedItems(events: OutEvent[]): Array<{ id: string; index: number; type: string }> {
    return events
        .filter((e) => e.event === "response.output_item.added")
        .map((e) => {
            const item = (e.data.item ?? {}) as Record<string, unknown>;
            return { id: String(item.id ?? ""), type: String(item.type ?? ""), index: Number(e.data.output_index) };
        });
}

test("#9944 negative: round 1 keeps the raw upstream output_index on every item and lifecycle frame", async () => {
    const msgId = "msg_upstream_r1";
    const fcId = "fc_native_r1";
    const args = '{"path":"a.txt"}';
    const round1 = [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: msgId, role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: msgId, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: msgId, output_index: 0, content_index: 0, delta: "hello" }),
        sse("response.output_text.done", { item_id: msgId, output_index: 0, content_index: 0, text: "hello" }),
        sse("response.content_part.done", { item_id: msgId, output_index: 0, content_index: 0, part: { type: "output_text", text: "hello" } }),
        sse("response.output_item.done", { output_index: 0, item: { type: "message", id: msgId, role: "assistant", content: [{ type: "output_text", text: "hello" }] } }),
        sse("response.output_item.added", { output_index: 1, item: { type: "function_call", id: fcId, call_id: "call_native_r1", name: "read", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: fcId, output_index: 1, delta: args }),
        sse("response.function_call_arguments.done", { item_id: fcId, output_index: 1, arguments: args }),
        sse("response.output_item.done", { output_index: 1, item: { type: "function_call", id: fcId, call_id: "call_native_r1", name: "read", arguments: args } }),
        sse("response.completed", { response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5 } } }),
    ].join("");

    const chunks: Buffer[] = [];
    const ctx = makeCtx("issue9944-round1");
    for await (const chunk of runCompressLoop(
        new Response(round1, { status: 200 }).body!,
        ctx,
        { model: "gpt-5", input: [], stream: true },
        { url: "http://mock", headers: {} },
        createResponsesAdapter(),
    )) {
        chunks.push(chunk);
    }
    const events = parseOut(Buffer.concat(chunks).toString("utf8"));

    const items = addedItems(events);
    assert.deepEqual(
        items.map((i) => [i.id, i.index, i.type]),
        [[msgId, 0, "message"], [fcId, 1, "function_call"]],
        "round 1 forwards upstream ids and raw output_index unchanged (no lifting, no id remap)",
    );
    const deltas = events.filter((e) => e.event === "response.output_text.delta");
    assert.equal(deltas.length, 1);
    assert.equal(deltas[0].data.output_index, 0);
    assert.equal(deltas[0].data.delta, "hello");
    const itemDones = events.filter((e) => e.event === "response.output_item.done");
    assert.deepEqual(itemDones.map((e) => e.data.output_index), [0, 1], "round-1 done frames keep upstream indices");
    const argDone = events.find((e) => e.event === "response.function_call_arguments.done")!;
    assert.equal(argDone.data.output_index, 1);
    assert.equal(argDone.data.arguments, args, "round-1 tool arguments forwarded verbatim");
});

test("#9944 positive: round >= 2 lifts every item and lifecycle frame past round-1/marker indices (no output_index collision)", async () => {
    const args = '{"path":"b.txt"}';
    const round1 = [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_r1", role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: "msg_r1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: "msg_r1", output_index: 0, content_index: 0, delta: "checking status" }),
        sse("response.output_text.done", { item_id: "msg_r1", output_index: 0, content_index: 0, text: "checking status" }),
        sse("response.content_part.done", { item_id: "msg_r1", output_index: 0, content_index: 0, part: { type: "output_text", text: "checking status" } }),
        sse("response.output_item.done", { output_index: 0, item: { type: "message", id: "msg_r1", role: "assistant", content: [{ type: "output_text", text: "checking status" }] } }),
        sse("response.output_item.added", { output_index: 1, item: { type: "function_call", id: "fc_acp", call_id: "call_acp", name: "acp_status", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: "fc_acp", output_index: 1, delta: "{}" }),
        sse("response.function_call_arguments.done", { item_id: "fc_acp", output_index: 1, arguments: "{}" }),
        sse("response.output_item.done", { output_index: 1, item: { type: "function_call", id: "fc_acp", call_id: "call_acp", name: "acp_status", arguments: "{}" } }),
        sse("response.completed", { response: { id: "resp_1", status: "completed", output: [] } }),
    ].join("");

    const upstreamR2MsgId = "msg_r2_upstream";
    const fcR2Id = "fc_native_r2";
    const round2 = [
        sse("response.created", { response: { id: "resp_2", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: fcR2Id, call_id: "call_native_r2", name: "read", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: fcR2Id, output_index: 0, delta: '{"path":' }),
        sse("response.function_call_arguments.delta", { item_id: fcR2Id, output_index: 0, delta: '"b.txt"}' }),
        sse("response.function_call_arguments.done", { item_id: fcR2Id, output_index: 0, arguments: args }),
        sse("response.output_item.done", { output_index: 0, item: { type: "function_call", id: fcR2Id, call_id: "call_native_r2", name: "read", arguments: args } }),
        sse("response.output_item.added", { output_index: 1, item: { type: "message", id: upstreamR2MsgId, role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: upstreamR2MsgId, output_index: 1, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: upstreamR2MsgId, output_index: 1, content_index: 0, delta: "after " }),
        sse("response.output_text.delta", { item_id: upstreamR2MsgId, output_index: 1, content_index: 0, delta: "status" }),
        sse("response.output_text.done", { item_id: upstreamR2MsgId, output_index: 1, content_index: 0, text: "after status" }),
        sse("response.content_part.done", { item_id: upstreamR2MsgId, output_index: 1, content_index: 0, part: { type: "output_text", text: "after status" } }),
        sse("response.output_item.done", { output_index: 1, item: { type: "message", id: upstreamR2MsgId, role: "assistant", content: [{ type: "output_text", text: "after status" }] } }),
        sse("response.completed", { response: { id: "resp_2", status: "completed", output: [], usage: { input_tokens: 20, output_tokens: 7 } } }),
    ].join("");

    const events = await runWithFetch(round1, round2, "issue9944-round2");

    const items = addedItems(events);
    // Every output item on the wire owns a distinct output_index: the round-1
    // message (0), the proxy marker message, the round-2 native function_call
    // and the round-2 remapped message.
    const indices = items.map((i) => i.index);
    assert.equal(new Set(indices).size, items.length, `no output_index collision across rounds; items=${JSON.stringify(items)}`);
    assert.equal(new Set(items.map((i) => i.id)).size, items.length, `no item id collision; items=${JSON.stringify(items)}`);

    const r1Item = items.find((i) => i.id === "msg_r1")!;
    assert.equal(r1Item.index, 0, "round-1 item keeps its upstream index");

    const fcR2 = items.find((i) => i.id === fcR2Id)!;
    assert.ok(fcR2, "round-2 native function_call added frame forwarded");
    assert.ok(fcR2.index > 0, `round-2 function_call lifted past round-1 indices; got ${fcR2.index}`);

    const msgR2 = items.find((i) => i.type === "message" && i.id.startsWith("msg-proxy-2-"))!;
    assert.ok(msgR2, "round-2 message item forwarded with remapped id (#212/#242)");
    assert.ok(msgR2.index > fcR2.index, `round-2 message takes a fresh slot after the function_call; got ${msgR2.index} vs ${fcR2.index}`);

    // Lifecycle frames must agree with their item's lifted index.
    const fcFrames = events.filter((e) =>
        e.event === "response.output_item.added" && (e.data.item as Record<string, unknown>)?.id === fcR2Id
        || e.event === "response.function_call_arguments.delta"
        || e.event === "response.function_call_arguments.done"
        || e.event === "response.output_item.done" && (e.data.item as Record<string, unknown>)?.id === fcR2Id);
    assert.ok(fcFrames.length >= 5, `function_call lifecycle frames present; got ${fcFrames.length}`);
    assert.deepEqual([...new Set(fcFrames.map((e) => e.data.output_index))], [fcR2.index],
        "all round-2 function_call lifecycle frames carry the lifted index");
    const argDeltas = events.filter((e) => e.event === "response.function_call_arguments.delta");
    assert.equal(argDeltas.map((e) => e.data.delta).join(""), args, "round-2 tool arguments survive the index remap verbatim");
    const argDone = events.find((e) => e.event === "response.function_call_arguments.done")!;
    assert.equal(argDone.data.arguments, args);
    assert.equal(argDone.data.output_index, fcR2.index);

    const msgFrames = events.filter((e) =>
        e.event === "response.output_item.added" || e.event === "response.content_part.added" || e.event === "response.content_part.done" || e.event === "response.output_text.done" || e.event === "response.output_item.done"
            ? ((e.data.item as Record<string, unknown> | undefined)?.id === msgR2.id || e.data.item_id === msgR2.id)
            : false);
    assert.ok(msgFrames.length >= 5, `round-2 message lifecycle frames present; got ${msgFrames.length}`);
    assert.deepEqual([...new Set(msgFrames.map((e) => e.data.output_index))], [msgR2.index],
        "all round-2 message lifecycle frames carry the remapped index");
    const textDeltas = events.filter((e) => e.event === "response.output_text.delta" && e.data.item_id === msgR2.id);
    assert.equal(textDeltas.map((e) => e.data.delta).join(""), "after status");
    assert.deepEqual([...new Set(textDeltas.map((e) => e.data.output_index))], [msgR2.index]);

    // No forwarded frame in round 2 may carry an upstream index that clashes
    // with a round-1 slot (0) or with the proxy marker's slot.
    const r2WireIndices = new Set([
        fcR2.index,
        msgR2.index,
    ]);
    const marker = items.find((i) => i.type === "message" && i.id !== "msg_r1" && !i.id.startsWith("msg-proxy-2-"));
    assert.ok(marker, `proxy marker message emitted between rounds; items=${JSON.stringify(items)}`);
    assert.ok(!r2WireIndices.has(marker.index), `marker occupies its own slot (not reused by round-2 items); items=${JSON.stringify(items)}`);
    assert.ok(marker.index > r1Item.index, `marker slot follows round-1 items; items=${JSON.stringify(items)}`);
    assert.ok(r2WireIndices.size === 2 && !r2WireIndices.has(r1Item.index), "round-2 slots never reuse the round-1 item index 0");
});
