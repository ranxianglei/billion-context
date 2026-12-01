import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerResponse } from "node:http";
import { pipePluginChatWithStrip, pipePluginResponsesWithStrip } from "../src/plugin.ts";

function makeRes(writes: string[]): ServerResponse {
    return {
        write(chunk: Buffer | string) {
            writes.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
            return true;
        },
        end(chunk?: Buffer | string) {
            if (chunk !== undefined) writes.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
        },
        once() {},
        destroyed: false,
        writableEnded: false,
    } as unknown as ServerResponse;
}

function streamOf(events: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let index = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index < events.length) controller.enqueue(encoder.encode(events[index++]!));
            else controller.close();
        },
    });
}

function diagFromLogs(logs: string[]): Record<string, unknown> {
    const line = logs.find((entry) => entry.includes("upstream stream truncated"));
    const serialized = line?.match(/; diag=(\{.*\})\]$/)?.[1];
    if (!serialized) throw new Error("Expected truncation diagnostics in local logs");
    return JSON.parse(serialized) as Record<string, unknown>;
}

const openaiChunk = (text: string) => `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`;
const sse = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

// #8075: a gateway that refuses an oversized body INSIDE a 200/SSE stream
// (SSE error frame, then EOF) — the truncation diag must name the refusal
// instead of a bare no-terminal-seen.
test("#8075: an in-band gateway size refusal on the openai wire is named in the truncation diag", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    const refusal = `data: ${JSON.stringify({ error: { code: "413", message: "413 PAYLOAD_TOO_LARGE [TM.00009999]" } })}\n\n`;

    await pipePluginChatWithStrip(streamOf([openaiChunk("partial"), refusal]), makeRes(writes), "openai", undefined, (line) => logs.push(line));

    const diag = diagFromLogs(logs);
    assert.equal(diag["classification"], "no-terminal-seen");
    assert.equal(diag["cause"], "eof");
    assert.deepEqual(diag["replyError"], { code: "413", message: "413 PAYLOAD_TOO_LARGE [TM.00009999]" });
    // The upstream frame is still forwarded verbatim (existing behavior); the
    // proxy's own truncation frame must not carry the upstream payload.
    const all = writes.join("");
    assert.ok(all.includes("TM.00009999"));
    const truncFrame = all.split("\n\n").find((f) => f.includes("upstream_stream_truncated"));
    assert.ok(truncFrame !== undefined && !truncFrame.includes("TM.00009999"));
});

test("#8075: a plain openai cut without an in-band error frame carries no replyError field", async () => {
    const writes: string[] = [];
    const logs: string[] = [];

    await pipePluginChatWithStrip(streamOf([openaiChunk("partial")]), makeRes(writes), "openai", undefined, (line) => logs.push(line));

    const diag = diagFromLogs(logs);
    assert.equal(diag["classification"], "no-terminal-seen");
    assert.equal(diag["replyError"], undefined);
});

test("#8075: an anthropic in-band error frame is named in the truncation diag", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    const errorFrame = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "gateway body limit exceeded" } })}\n\n`;

    await pipePluginChatWithStrip(streamOf([errorFrame]), makeRes(writes), "anthropic", undefined, (line) => logs.push(line));

    const diag = diagFromLogs(logs);
    assert.equal(diag["classification"], "no-terminal-seen");
    assert.deepEqual(diag["replyError"], { code: "overloaded_error", message: "gateway body limit exceeded" });
});

test("#8075: a bare in-band error frame on the responses wire is named in the truncation diag", async () => {
    const writes: string[] = [];
    const logs: string[] = [];

    await pipePluginResponsesWithStrip(
        streamOf([
            sse("response.created", { response: { id: "resp_1" } }),
            sse("response.output_text.delta", { output_index: 0, delta: "hi" }),
            sse("error", { code: "413", message: "413 PAYLOAD_TOO_LARGE [TM.00009999]" }),
        ]),
        makeRes(writes),
        undefined,
        (line) => logs.push(line),
    );

    const diag = diagFromLogs(logs);
    assert.equal(diag["classification"], "no-terminal-seen");
    assert.equal(diag["cause"], "eof");
    assert.deepEqual(diag["replyError"], { code: "413", message: "413 PAYLOAD_TOO_LARGE [TM.00009999]" });
});

test("#8075: a plain responses cut without an in-band error frame carries no replyError field", async () => {
    const writes: string[] = [];
    const logs: string[] = [];

    await pipePluginResponsesWithStrip(
        streamOf([
            sse("response.created", { response: { id: "resp_1" } }),
            sse("response.output_text.delta", { output_index: 0, delta: "hi" }),
        ]),
        makeRes(writes),
        undefined,
        (line) => logs.push(line),
    );

    const diag = diagFromLogs(logs);
    assert.equal(diag["classification"], "no-terminal-seen");
    assert.equal(diag["replyError"], undefined);
});

test("#8075: an in-band error frame with no parseable code/message gets the fallback diag text", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    // An error object carrying neither code/type nor message — the diag must
    // still name that an in-band error frame was seen, not drop the field.
    const opaque = `data: ${JSON.stringify({ error: { opaque: true } })}\n\n`;

    await pipePluginChatWithStrip(streamOf([openaiChunk("partial"), opaque]), makeRes(writes), "openai", undefined, (line) => logs.push(line));

    const diag = diagFromLogs(logs);
    assert.equal(diag["classification"], "no-terminal-seen");
    assert.deepEqual(diag["replyError"], { message: "in-band error frame (no parseable code/message)" });
});
