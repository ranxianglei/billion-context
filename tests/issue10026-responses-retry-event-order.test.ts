// #10026 regression: a Responses round-1 degenerate retry re-fetches WITHIN
// the same round, so the dead attempt's `response.created` was already on the
// client wire — the retry must not mint a second response identity, and its
// upstream output_index (which restarts at 0) must be lifted onto the adapter's
// running cursor so no item slot is reused. Normal single-round and multi-round
// event order stays byte-identical.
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
            stats: { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0 },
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

async function runWithFetch(round1: string, retryStream: string, id: string): Promise<{ out: string; events: OutEvent[]; fetchCalls: number }> {
    let fetchCalls = 0;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
        fetchCalls++;
        return new Response(retryStream, { status: 200 });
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
    const out = Buffer.concat(chunks).toString("utf8");
    return { out, events: parseOut(out), fetchCalls };
}

function addedItems(events: OutEvent[]): Array<{ id: string; index: number; type: string }> {
    return events
        .filter((e) => e.event === "response.output_item.added")
        .map((e) => {
            const item = (e.data.item ?? {}) as Record<string, unknown>;
            return { id: String(item.id ?? ""), type: String(item.type ?? ""), index: Number(e.data.output_index) };
        });
}

test("#10026 positive: round-1 degenerate retry emits one response.created and lifts retry output_index past the dead attempt", async () => {
    // Attempt 1 (round 1): reasoning-only terminal turn — zero visible text,
    // zero tool calls → the loop re-fetches once inside the SAME round with the
    // continuation nudge. Its `response.created`/`in_progress` already reached
    // the client, and its reasoning item occupied output_index 0.
    const attempt1 = [
        sse("response.created", { response: { id: "resp_degenerate_1", status: "in_progress", output: [] } }),
        sse("response.in_progress", { response: { id: "resp_degenerate_1", status: "in_progress", output: [] } }),
        sse("response.reasoning_summary_part.added", { item_id: "rs_deg_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }),
        sse("response.reasoning_summary_text.delta", { item_id: "rs_deg_1", output_index: 0, summary_index: 0, delta: "silent thought" }),
        sse("response.completed", { response: { id: "resp_degenerate_1", status: "completed", output: [] } }),
    ].join("");

    // Attempt 2 (the retry): upstream restarts its indices at 0 and sends a
    // fresh response identity.
    const attempt2 = [
        sse("response.created", { response: { id: "resp_retry_2", status: "in_progress", output: [] } }),
        sse("response.in_progress", { response: { id: "resp_retry_2", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_retry", role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: "msg_retry", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: "msg_retry", output_index: 0, content_index: 0, delta: "recovered after nudge" }),
        sse("response.output_text.done", { item_id: "msg_retry", output_index: 0, content_index: 0, text: "recovered after nudge" }),
        sse("response.content_part.done", { item_id: "msg_retry", output_index: 0, content_index: 0, part: { type: "output_text", text: "recovered after nudge" } }),
        sse("response.output_item.done", { output_index: 0, item: { type: "message", id: "msg_retry", role: "assistant", content: [{ type: "output_text", text: "recovered after nudge" }] } }),
        sse("response.completed", { response: { id: "resp_retry_2", status: "completed", output: [] } }),
    ].join("");

    const { out, events, fetchCalls } = await runWithFetch(attempt1, attempt2, "issue10026-positive");
    assert.equal(fetchCalls, 1, "the degenerate round-1 turn triggers exactly one retry fetch");

    const created = events.filter((e) => e.event === "response.created");
    assert.equal(created.length, 1, `exactly one response.created on the wire; got ${created.length}`);
    assert.equal((created[0].data.response as Record<string, unknown>).id, "resp_degenerate_1", "the already-forwarded created frame is the identity kept");
    const inProgress = events.filter((e) => e.event === "response.in_progress");
    assert.equal(inProgress.length, 1, "retry in_progress framing is suppressed alongside created");

    const items = addedItems(events);
    assert.deepEqual(items.map((i) => [i.id, i.index, i.type]), [["msg_retry", 1, "message"]],
        "retry item is lifted past the dead attempt's slot (index 1, not 0)");

    const retryFrames = events.filter((e) =>
        e.event === "response.output_item.added" && (e.data.item as Record<string, unknown>)?.id === "msg_retry"
        || e.data.item_id === "msg_retry");
    assert.ok(retryFrames.length >= 5, `retry message lifecycle frames present; got ${retryFrames.length}`);
    assert.deepEqual([...new Set(retryFrames.map((e) => Number(e.data.output_index)))], [1],
        "all retry message lifecycle frames share the lifted index");

    const allIndices = events
        .filter((e) => typeof e.data.output_index === "number")
        .map((e) => Number(e.data.output_index));
    assert.deepEqual(allIndices, [0, 0, 1, 1, 1, 1, 1, 1],
        "dead attempt frames keep 0; every retry frame is lifted to 1 (no reuse of 0)");

    assert.ok(out.includes("recovered after nudge"), "the retried turn's content reached the client");
    const completed = events.filter((e) => e.event === "response.completed");
    assert.equal(completed.length, 1, "one terminal completion frame");
});

test("#10026 negative: normal single-round Responses stream is byte-identical", async () => {
    const round1 = [
        sse("response.created", { response: { id: "resp_n1", status: "in_progress", output: [] } }),
        sse("response.in_progress", { response: { id: "resp_n1", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_n1", role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: "msg_n1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: "msg_n1", output_index: 0, content_index: 0, delta: "hello" }),
        sse("response.output_text.done", { item_id: "msg_n1", output_index: 0, content_index: 0, text: "hello" }),
        sse("response.content_part.done", { item_id: "msg_n1", output_index: 0, content_index: 0, part: { type: "output_text", text: "hello" } }),
        sse("response.output_item.done", { output_index: 0, item: { type: "message", id: "msg_n1", role: "assistant", content: [{ type: "output_text", text: "hello" }] } }),
        sse("response.completed", { response: { id: "resp_n1", status: "completed", output: [] } }),
    ].join("");
    const expected = `${round1.slice(0, round1.lastIndexOf("event: response.completed"))}event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_n1", status: "completed", output: [], usage: {} } })}\n\n`;

    const { out, fetchCalls } = await runWithFetch(round1, "", "issue10026-single-round");
    assert.equal(fetchCalls, 0, "no retry on a normal completed turn");
    assert.equal(out, expected, "single-round event order and bytes are unchanged");
});

test("#10026 negative: normal multi-round Responses sequence is unchanged", async () => {
    const round1 = [
        sse("response.created", { response: { id: "resp_m1", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "acp_status", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 0, delta: "{}" }),
        sse("response.function_call_arguments.done", { item_id: "fc_1", output_index: 0, arguments: "{}" }),
        sse("response.output_item.done", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "acp_status", arguments: "{}" } }),
        sse("response.completed", { response: { id: "resp_m1", status: "completed", output: [] } }),
    ].join("");
    const round2 = [
        sse("response.created", { response: { id: "resp_m2", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_r2_up", role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: "msg_r2_up", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: "msg_r2_up", output_index: 0, content_index: 0, delta: "after compress" }),
        sse("response.output_text.done", { item_id: "msg_r2_up", output_index: 0, content_index: 0, text: "after compress" }),
        sse("response.content_part.done", { item_id: "msg_r2_up", output_index: 0, content_index: 0, part: { type: "output_text", text: "after compress" } }),
        sse("response.output_item.done", { output_index: 0, item: { type: "message", id: "msg_r2_up", role: "assistant", content: [{ type: "output_text", text: "after compress" }] } }),
        sse("response.completed", { response: { id: "resp_m2", status: "completed", output: [] } }),
    ].join("");

    const { out, events, fetchCalls } = await runWithFetch(round1, round2, "issue10026-multi-round");
    assert.equal(fetchCalls, 1, "the round-1 proxy tool triggers exactly one re-request");

    assert.ok(out.startsWith(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_m1", status: "in_progress", output: [] } })}\n\n`),
        "round-1 created frame is forwarded byte-identically");
    assert.equal(events.filter((e) => e.event === "response.created").length, 1,
        "round-2 created stays suppressed by firstRoundOnly");

    const items = addedItems(events);
    assert.equal(items.length, 2, `marker + round-2 message items; got ${JSON.stringify(items)}`);
    assert.notEqual(items[0].index, items[1].index, "marker and round-2 message occupy distinct output_index slots");
    assert.equal(new Set(items.map((i) => i.id)).size, 2, "distinct item ids");
    assert.ok(out.includes("after compress"), "round-2 content delivered");
    assert.equal(events.filter((e) => e.event === "response.completed").length, 1, "one terminal completion frame");
});
