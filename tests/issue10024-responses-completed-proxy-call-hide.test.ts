import { test } from "node:test";
import assert from "node:assert/strict";
import { createResponsesAdapter } from "../src/loop/index.ts";
import type { ParsedStreamEvent } from "../src/loop/index.ts";

function sse(event: string, obj: Record<string, unknown> = {}): string {
    return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...obj })}\n\n`;
}

const messageItem = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    content: [{ type: "output_text", text: "checking" }],
};
const compressItem = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_cmp_1",
    name: "compress",
    arguments: JSON.stringify({ start: 1 }),
};
const readFileItem = {
    type: "function_call",
    id: "fc_2",
    call_id: "call_read_1",
    name: "read_file",
    arguments: JSON.stringify({ path: "a.ts" }),
};

function messageLifecycle(index: number): string[] {
    return [
        sse("response.output_item.added", { output_index: index, item: { type: "message", id: messageItem.id, role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: messageItem.id, output_index: index, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: messageItem.id, output_index: index, content_index: 0, delta: "checking" }),
        sse("response.output_text.done", { item_id: messageItem.id, output_index: index, content_index: 0, text: "checking" }),
        sse("response.content_part.done", { item_id: messageItem.id, output_index: index, content_index: 0, part: { type: "output_text", text: "checking" } }),
        sse("response.output_item.done", { output_index: index, item: messageItem }),
    ];
}

function functionCallLifecycle(index: number, item: { type: string; id: string; call_id: string; name: string; arguments: string }): string[] {
    return [
        sse("response.output_item.added", { output_index: index, item: { type: "function_call", id: item.id, call_id: item.call_id, name: item.name, arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: item.id, output_index: index, delta: item.arguments }),
        sse("response.function_call_arguments.done", { item_id: item.id, output_index: index, arguments: item.arguments }),
        sse("response.output_item.done", { output_index: index, item }),
    ];
}

async function runAdapter(wire: string): Promise<{ events: ParsedStreamEvent[]; terminal: string }> {
    const adapter = createResponsesAdapter();
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(new Response(wire, { status: 200 }).body!, 1)) events.push(ev);
    const terminal = adapter.emitCompletion({ finishReason: "completed" }).toString("utf8");
    return { events, terminal };
}

function chunkText(events: ParsedStreamEvent[]): string {
    return events
        .map((ev) => ("chunk" in ev && Buffer.isBuffer(ev.chunk) ? ev.chunk.toString("utf8") : ""))
        .join("");
}

function parseTerminal(terminal: string): Record<string, unknown> {
    const data = terminal
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
    return JSON.parse(data) as Record<string, unknown>;
}

test("#10024 mixed turn: completed.output drops withheld proxy tool_call, keeps real items in order", async () => {
    const completedResponse = {
        id: "resp_1",
        status: "completed",
        output: [messageItem, compressItem, readFileItem],
        usage: { input_tokens: 10, output_tokens: 5 },
    };
    const wire = [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        ...messageLifecycle(0),
        ...functionCallLifecycle(1, compressItem),
        ...functionCallLifecycle(2, readFileItem),
        sse("response.completed", { response: completedResponse }),
    ].join("");

    const { events, terminal } = await runAdapter(wire);
    const chunks = chunkText(events);

    assert.ok(!chunks.includes('"id":"fc_1"'), "proxy item frames never streamed to the client");
    assert.ok(!chunks.includes("call_cmp_1"), "proxy call id never streamed to the client");

    const toolCalls = events.filter((ev) => ev.kind === "tool_call") as Array<{ name: string; callId: string }>;
    assert.ok(toolCalls.some((c) => c.name === "compress" && c.callId === "call_cmp_1"), "proxy call still intercepted internally");

    const parsed = parseTerminal(terminal);
    assert.equal(parsed.type, "response.completed");
    const response = parsed.response as Record<string, unknown>;
    const output = response.output as Array<Record<string, unknown>>;
    assert.deepEqual(output.map((it) => it.id), ["msg_1", "fc_2"], "only non-proxy items survive, original order kept");
    assert.deepEqual(output.map((it) => it.name ?? null), [null, "read_file"]);
    assert.ok(!terminal.includes("call_cmp_1"), "completed frame carries no trace of the withheld proxy call");
    assert.deepEqual(response.usage, { input_tokens: 10, output_tokens: 5 }, "unrelated response fields preserved");
});

test("#10024 proxy call matched by name alone is dropped from completed.output", async () => {
    const wire = [
        sse("response.created", { response: { id: "resp_2", status: "in_progress", output: [] } }),
        ...messageLifecycle(0),
        sse("response.completed", {
            response: {
                id: "resp_2",
                status: "completed",
                output: [messageItem, { type: "function_call", id: "fc_unseen", call_id: "call_unseen", name: "acp_status", arguments: "{}" }],
            },
        }),
    ].join("");

    const { terminal } = await runAdapter(wire);
    const output = (parseTerminal(terminal).response as Record<string, unknown>).output as Array<Record<string, unknown>>;
    assert.deepEqual(output.map((it) => it.id), ["msg_1"]);
});

test("#10024 pure real-call/text turn: completed frame bytes are unchanged", async () => {
    const completedResponse = {
        id: "resp_3",
        status: "completed",
        output: [messageItem, readFileItem],
        usage: { input_tokens: 7, output_tokens: 3 },
    };
    const wire = [
        sse("response.created", { response: { id: "resp_3", status: "in_progress", output: [] } }),
        ...messageLifecycle(0),
        ...functionCallLifecycle(1, readFileItem),
        sse("response.completed", { response: completedResponse }),
    ].join("");

    const { terminal } = await runAdapter(wire);
    const expected = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completedResponse })}\n\n`;
    assert.equal(terminal, expected, "no proxy call withheld → completed frame is byte-identical");
});

test("#10024 raw incomplete/failed terminal frames drop withheld proxy calls", async () => {
    for (const [eventType, extra] of [
        ["response.incomplete", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }],
        ["response.failed", { status: "failed", error: { code: "server_error", message: "boom" } }],
    ] as const) {
        const terminalResponse = {
            id: "resp_4",
            output: [messageItem, compressItem, readFileItem],
            ...extra,
        };
        const wire = [
            sse("response.created", { response: { id: "resp_4", status: "in_progress", output: [] } }),
            ...messageLifecycle(0),
            ...functionCallLifecycle(1, compressItem),
            ...functionCallLifecycle(2, readFileItem),
            sse(eventType, { response: terminalResponse }),
        ].join("");

        const { terminal } = await runAdapter(wire);
        assert.ok(terminal.startsWith(`event: ${eventType}\ndata: `), `${eventType} frame stays a raw terminal frame`);
        const parsed = parseTerminal(terminal);
        const response = parsed.response as Record<string, unknown>;
        const output = response.output as Array<Record<string, unknown>>;
        assert.deepEqual(output.map((it) => it.id), ["msg_1", "fc_2"], `${eventType}: proxy item dropped, real items kept in order`);
        assert.ok(!terminal.includes("call_cmp_1"), `${eventType}: withheld proxy call never echoed`);
        assert.equal(JSON.stringify({ ...response, output: undefined }), JSON.stringify({ ...terminalResponse, output: undefined }), `${eventType}: sibling fields preserved`);
    }
});

test("#10024 raw failed terminal frame with no withheld proxy call is byte-identical", async () => {
    const failedFrame = sse("response.failed", {
        response: { id: "resp_5", status: "failed", output: [messageItem, readFileItem], error: { code: "server_error", message: "boom" } },
    });
    const wire = [
        sse("response.created", { response: { id: "resp_5", status: "in_progress", output: [] } }),
        ...messageLifecycle(0),
        ...functionCallLifecycle(1, readFileItem),
        failedFrame,
    ].join("");

    const { terminal } = await runAdapter(wire);
    assert.equal(terminal, failedFrame, "no proxy call withheld → raw terminal frame is byte-identical");
});
