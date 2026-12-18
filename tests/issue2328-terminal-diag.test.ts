import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerResponse } from "node:http";
import { pipePluginChatWithStrip, pipePluginResponsesWithStrip } from "../src/plugin.ts";
import { absorbAbortedTurnGrowth, createSession } from "../src/session.ts";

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

function streamOf(events: string[], failure?: Error): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let index = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index < events.length) controller.enqueue(encoder.encode(events[index++]!));
            else if (failure) controller.error(failure);
            else controller.close();
        },
    });
}

function truncationErrorFrame(writes: string[]): Record<string, unknown> {
    for (const frame of writes.join("").split("\n\n")) {
        const dataLine = frame.split(/\r?\n/).find((line) => line.startsWith("data: "));
        const data = dataLine?.slice("data: ".length);
        if (!data || data === "[DONE]") continue;
        try {
            const event = JSON.parse(data) as Record<string, unknown>;
            const error = event["error"] as Record<string, unknown> | undefined;
            const nestedError = error?.["error"] as Record<string, unknown> | undefined;
            if (event["code"] === "upstream_stream_truncated" || error?.["code"] === "upstream_stream_truncated" || error?.["status"] === "UNAVAILABLE" || nestedError?.["code"] === "upstream_stream_truncated") return event;
        } catch {
            continue;
        }
    }
    throw new Error("Expected an upstream truncation SSE frame");
}

function diagFromLogs(logs: string[]): Record<string, unknown> {
    const line = logs.find((entry) => entry.includes("upstream stream truncated"));
    const serialized = line?.match(/; diag=(\{.*\})\]$/)?.[1];
    if (!serialized) throw new Error("Expected truncation diagnostics in local logs");
    return JSON.parse(serialized) as Record<string, unknown>;
}

const openaiChunk = (text: string) => `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`;

test("OpenAI truncation keeps transport causes and trace IDs in local logs only", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    const socketError = Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" });
    const failure = new TypeError("terminated", { cause: socketError });

    await pipePluginChatWithStrip(
        streamOf([openaiChunk("partial")], failure),
        makeRes(writes),
        "openai",
        undefined,
        (line) => logs.push(line),
        undefined,
        undefined,
        undefined,
        undefined,
        {
            status: 200,
            contentType: "text/event-stream",
            requestId: "01a1bf31-7f88-7c2c-a1b8-62b2ecd1d3a5",
            opencodeLogId: "log-7f88",
            cfRay: "a57b139e8f1bb5af-LHR",
        },
    );

    const event = truncationErrorFrame(writes);
    const error = event["error"] as Record<string, unknown>;
    assert.equal(error["code"], "upstream_stream_truncated");
    assert.equal(error["meta"], undefined);
    assert.ok(!writes.join("").includes("other side closed"));

    const diag = diagFromLogs(logs);
    assert.deepEqual(diag["readErrorCause"], [{ name: "SocketError", code: "UND_ERR_SOCKET" }]);
    assert.equal(diag["upstreamRequestId"], "01a1bf31-7f88-7c2c-a1b8-62b2ecd1d3a5");
    assert.equal(diag["upstreamLogId"], "log-7f88");
    assert.equal(diag["upstreamCfRay"], "a57b139e8f1bb5af-LHR");
    assert.equal(diag["upstreamStatus"], 200);
    assert.equal(diag["upstreamContentType"], "text/event-stream");
    assert.ok(!JSON.stringify(diag).includes("other side closed"));
});

test("Responses EOF records classification locally and emits no diagnostic metadata", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    const sse = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

    await pipePluginResponsesWithStrip(
        streamOf([
            sse("response.created", { response: { id: "resp_1" } }),
            sse("response.output_text.delta", { output_index: 0, delta: "hi" }),
        ]),
        makeRes(writes),
        undefined,
        (line) => logs.push(line),
    );

    const event = truncationErrorFrame(writes);
    assert.equal(event["code"], "upstream_stream_truncated");
    assert.equal(event["meta"], undefined);
    const diag = diagFromLogs(logs);
    assert.equal(diag["classification"], "no-terminal-seen");
    assert.equal(diag["cause"], "eof");
});

test("Google truncation retains its protocol error shape without exposing diagnostics", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    await pipePluginChatWithStrip(
        streamOf([`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "hi" }] } }] })}\n\n`]),
        makeRes(writes),
        "google",
        undefined,
        (line) => logs.push(line),
    );

    const event = truncationErrorFrame(writes);
    const error = event["error"] as Record<string, unknown>;
    assert.equal(error["code"], 503);
    assert.equal(error["status"], "UNAVAILABLE");
    assert.equal(error["meta"], undefined);
    assert.equal(diagFromLogs(logs)["classification"], "no-terminal-seen");
});

test("Anthropic truncation keeps provider error shape without client diagnostics", async () => {
    const writes: string[] = [];
    const logs: string[] = [];
    await pipePluginChatWithStrip(
        streamOf([`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } })}\n\n`]),
        makeRes(writes),
        "anthropic",
        undefined,
        (line) => logs.push(line),
    );

    const event = truncationErrorFrame(writes);
    const error = event["error"] as Record<string, unknown>;
    assert.equal(error["code"], "upstream_stream_truncated");
    assert.equal(error["meta"], undefined);
    const diag = diagFromLogs(logs);
    assert.equal(diag["protocol"], "anthropic");
    assert.equal(diag["cause"], "eof");
});

const sseEvent = (type: string, data: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

for (const wire of ["anthropic", "responses"] as const) {
    const partial = wire === "anthropic"
        ? sseEvent("message_start", { message: { id: "msg_test", model: "test-model", role: "assistant", content: [], usage: { input_tokens: 42_000 } } })
            + sseEvent("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_test", name: "local_tool", input: {} } })
            + sseEvent("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{}" } })
        : sseEvent("response.output_text.delta", { output_index: 0, delta: "hello" });
    const terminalType = wire === "anthropic" ? "message_stop" : "response.completed";
    const terminal = wire === "anthropic"
        ? sseEvent("content_block_stop", { index: 0 })
            + sseEvent("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }) + sseEvent(terminalType)
        : sseEvent(terminalType, { response: { id: "resp_test", status: "completed" } });

    for (const disconnect of ["before terminal", "on terminal write", "after terminal"] as const) {
        test(`#8202 ${wire}: client disconnect ${disconnect} only re-anchors growth if the reply is partial`, async () => {
            const writes: string[] = [];
            const logs: string[] = [];
            const res = makeRes(writes);
            const failedRead = new Error("transport aborted");
            const write = res.write.bind(res);
            res.write = (chunk: Buffer | string) => {
                if (disconnect === "on terminal write" && chunk.toString().includes(`event: ${terminalType}\n`)) {
                    res.destroyed = true;
                    throw failedRead;
                }
                return write(chunk);
            };
            const firstChunk = Buffer.from(partial + (disconnect === "before terminal" ? "" : terminal));
            let sent = false;
            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (!sent) {
                        sent = true;
                        controller.enqueue(firstChunk);
                    } else {
                        res.destroyed = true;
                        controller.error(failedRead);
                    }
                },
            }, { highWaterMark: 0 });
            const session = createSession(`${wire}-${disconnect}`);
            session.stats.lastInputTokens = 42_000;
            session.state.nudge.lastPerMessageNudgeTokens = 40_000;
            const log = (line: string) => logs.push(line);

            if (wire === "anthropic") await pipePluginChatWithStrip(stream, res, wire, session, log);
            else await pipePluginResponsesWithStrip(stream, res, session, log);

            const partialReply = disconnect !== "after terminal";
            assert.equal(writes.join("").includes(`event: ${terminalType}\n`), !partialReply);
            assert.equal(session.transient?.abortReanchor?.anchor, partialReply ? 42_000 : undefined);
            assert.equal(logs.includes("client aborted mid-stream"), partialReply);
            absorbAbortedTurnGrowth(session, 45_000);
            assert.equal(session.state.nudge.lastPerMessageNudgeTokens, partialReply ? 45_000 : 40_000);
        });
    }
}
