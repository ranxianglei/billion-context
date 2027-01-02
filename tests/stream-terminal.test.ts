import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createResponsesAdapter } from "../src/loop/adapter-responses.ts";
import { pipePluginResponsesWithStrip } from "../src/plugin.ts";
import type { ServerResponse } from "node:http";
import { boundResponsesBody, observeResponsesTerminalState } from "../src/stream-terminal.ts";

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(controller) {
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
        },
    });
}

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

test("SSE: response.completed terminal event → completed", async () => {
    const stream = sseStream([
        sse("response.created", { type: "response.created", response: { id: "r1" } }),
        sse("response.output_item.added", { type: "response.output_item.added", item: { type: "compaction" } }),
        sse("response.completed", { type: "response.completed", response: { id: "r1", status: "completed" } }),
    ]);
    assert.equal(await observeResponsesTerminalState(stream, true), "completed");
});

test("SSE: response.failed → failed", async () => {
    const stream = sseStream([
        sse("response.created", { type: "response.created", response: { id: "r1" } }),
        sse("response.failed", { type: "response.failed", response: { status: "failed", error: { code: "boom" } } }),
    ]);
    assert.equal(await observeResponsesTerminalState(stream, true), "failed");
});

test("SSE: response.incomplete → failed", async () => {
    const stream = sseStream([
        sse("response.incomplete", { type: "response.incomplete", response: { status: "incomplete" } }),
    ]);
    assert.equal(await observeResponsesTerminalState(stream, true), "failed");
});

test("SSE: stream ends without terminal event (truncation) → unknown", async () => {
    const stream = sseStream([
        sse("response.created", { type: "response.created", response: { id: "r1" } }),
        sse("response.output_item.added", { type: "response.output_item.added", item: { type: "message" } }),
    ]);
    assert.equal(await observeResponsesTerminalState(stream, true), "unknown");
});

test("SSE: empty stream → unknown", async () => {
    assert.equal(await observeResponsesTerminalState(sseStream([]), true), "unknown");
});

test("SSE: data-line type fallback when event: lines are stripped", async () => {
    const stream = sseStream([
        `data: ${JSON.stringify({ type: "response.created", response: { id: "r1" } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.completed", response: { id: "r1" } })}\n\n`,
    ]);
    assert.equal(await observeResponsesTerminalState(stream, true), "completed");
    const failed = sseStream([`data: ${JSON.stringify({ type: "response.failed", response: {} })}\n\n`]);
    assert.equal(await observeResponsesTerminalState(failed, true), "failed");
});

test("SSE: CRLF endings and events split across chunks", async () => {
    const full = sse("response.created", { type: "response.created" }) + sse("response.completed", { type: "response.completed" });
    const crlf = full.replace(/\n/g, "\r\n");
    const mid = Math.floor(crlf.length / 2);
    assert.equal(await observeResponsesTerminalState(sseStream([crlf.slice(0, mid), crlf.slice(mid)]), true), "completed");
});

test("SSE: terminal event wins even if more events follow", async () => {
    const stream = sseStream([
        sse("response.completed", { type: "response.completed", response: { id: "r1" } }),
        sse("response.output_item.added", { type: "response.output_item.added", item: {} }),
    ]);
    assert.equal(await observeResponsesTerminalState(stream, true), "completed");
});

test("SSE: non-JSON data lines are ignored, not fatal", async () => {
    const stream = sseStream([
        "data: [DONE]\n\n",
        sse("response.completed", { type: "response.completed", response: { id: "r1" } }),
    ]);
    assert.equal(await observeResponsesTerminalState(stream, true), "completed");
});

test("JSON: output array present → completed", async () => {
    const stream = sseStream([JSON.stringify({ id: "r1", status: "completed", output: [{ type: "compaction", encrypted_content: "x" }], usage: {} })]);
    assert.equal(await observeResponsesTerminalState(stream, false), "completed");
});

test("JSON: error field present → failed", async () => {
    const stream = sseStream([JSON.stringify({ error: { message: "compact failed" } })]);
    assert.equal(await observeResponsesTerminalState(stream, false), "failed");
});

for (const status of ["failed", "incomplete", "cancelled"]) {
    test(`JSON: ${status} output never permits a native-compaction rebase`, async () => {
        const stream = sseStream([JSON.stringify({ status, output: [{ type: "compaction" }] })]);
        assert.equal(await observeResponsesTerminalState(stream, false), "failed");
    });
}

for (const status of ["queued", "in_progress", "future_status", null, 1]) {
    test(`JSON: nonterminal or unknown status ${JSON.stringify(status)} stays unknown`, async () => {
        const stream = sseStream([JSON.stringify({ status, output: [] })]);
        assert.equal(await observeResponsesTerminalState(stream, false), "unknown");
    });
}

test("JSON: completed output with a null error is successful", async () => {
    const stream = sseStream([JSON.stringify({ status: "completed", error: null, output: [] })]);
    assert.equal(await observeResponsesTerminalState(stream, false), "completed");
});

test("JSON: a completed claim carrying a real error still fails", async () => {
    const stream = sseStream([JSON.stringify({ status: "completed", error: { message: "boom" }, output: [] })]);
    assert.equal(await observeResponsesTerminalState(stream, false), "failed");
});

test("JSON: incomplete_details prevents rebase even with a success status", async () => {
    const stream = sseStream([JSON.stringify({ status: "completed", incomplete_details: { reason: "max_output_tokens" }, output: [] })]);
    assert.equal(await observeResponsesTerminalState(stream, false), "failed");
});

test("JSON: compact endpoint output without a status remains supported", async () => {
    const stream = sseStream([JSON.stringify({ object: "response.compaction", output: [] })]);
    assert.equal(await observeResponsesTerminalState(stream, false), "completed");
});

test("JSON: unparseable body → unknown", async () => {
    assert.equal(await observeResponsesTerminalState(sseStream(["<html>502 bad gateway</html>"]), false), "unknown");
});

test("JSON: non-object body → unknown", async () => {
    assert.equal(await observeResponsesTerminalState(sseStream(["42"]), false), "unknown");
});

test("JSON: empty body → unknown", async () => {
    assert.equal(await observeResponsesTerminalState(sseStream([]), false), "unknown");
});

test("JSON: body without output field → unknown", async () => {
    assert.equal(await observeResponsesTerminalState(sseStream([JSON.stringify({ id: "r1", status: "completed" })]), false), "unknown");
});

test("JSON: oversized body → unknown (safe default)", async () => {
    const big = JSON.stringify({ output: ["x".repeat((16 << 20) + 1)] });
    assert.equal(await observeResponsesTerminalState(sseStream([big]), false), "unknown");
});

const COMPLETED = sse("response.completed", { response: { id: "resp_done", status: "completed", output: [] } });

async function parse(stream: ReadableStream<Uint8Array>, adapter = createResponsesAdapter(), round = 1) {
    const events = [];
    for await (const event of adapter.parseStream(stream, round)) events.push(event);
    return events;
}

// Keep HTTP open after the last packet. A watchdog releases regressions so
// they fail on the missing cancellation rather than hanging the test suite.
function openResponses(...packets: string[]) {
    let cancelled = false;
    let watchdog: NodeJS.Timeout;
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const packet of packets) controller.enqueue(Buffer.from(packet));
            watchdog = setTimeout(() => controller.close(), 1000);
        },
        cancel() {
            clearTimeout(watchdog);
            cancelled = true;
        },
    });
    return {
        body,
        checkReleased() {
            assert.ok(cancelled, "Responses reader waited for HTTP EOF");
            assert.equal(body.locked, false);
        },
    };
}

test("Responses closes on a split CR-only terminal and a retry cannot reuse its success", async () => {
    const first = openResponses(COMPLETED.replaceAll("\n", "\r").slice(0, -1), "\r");
    const adapter = createResponsesAdapter();
    const events = await parse(first.body, adapter);
    first.checkReleased();
    assert.equal(events.filter(e => e.kind === "done" && e.finishReason === "completed").length, 1);
    const second = openResponses("data: [DONE]\n\n");
    const retry = await parse(second.body, adapter, 2);
    second.checkReleased();
    assert.ok(retry.some(e => e.kind === "done" && e.truncated));
    assert.match(adapter.emitCompletion({ finishReason: "failed" }).toString(), /response\.failed/);
});

test("Responses read error cannot flush an unterminated completion", async () => {
    const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(Buffer.from(COMPLETED.trimEnd())); },
        pull(controller) { controller.error(new Error("upstream reset")); },
    });
    const events = await parse(body);
    assert.ok(events.some(e => e.kind === "done" && e.truncated));
});

test("Responses conflicting completion claims do not hide the actual failure", async () => {
    const failure = sse("response.failed", { response: { status: "failed", error: { message: "upstream failed" } } });
    const raw = openResponses(
        sse("response.completed", { response: { status: "incomplete" } }),
        sse("response.completed", { response: { error: { message: "upstream error" } } }),
        sse("response.completed", { type: "response.output_text.delta", delta: "not terminal" }),
        failure + COMPLETED,
    );
    const adapter = createResponsesAdapter();
    const events = await parse(raw.body, adapter);
    raw.checkReleased();
    assert.deepEqual(events.filter(e => e.kind === "done").map(e => e.finishReason), ["failed"]);
    assert.match(adapter.emitCompletion().toString(), /upstream failed/);
});

test("Responses dump finishes even when the parsed tee exits early and HTTP stays open", async () => {
    const usage = 'data: {"type":"response.usage","usage":{"output_tokens":7}}\n\n';
    const raw = openResponses(COMPLETED, usage);
    const [branch, dump] = boundResponsesBody(raw.body).tee();
    const events = await parse(branch);
    assert.ok(events.some(e => e.kind === "done" && e.finishReason === "completed"));
    assert.equal(await new Response(dump).text(), COMPLETED + usage);
    raw.checkReleased();
});

test("Responses tail prefetch limit preserves a later usage frame and sentinel on demand", async () => {
    const large = ":" + "x".repeat(64 * 1024) + "\n\n";
    const usage = 'data: {"type":"response.usage","usage":{"output_tokens":7}}\n\n';
    const end = "data: [DONE]\n\n";
    const raw = openResponses(COMPLETED, large, usage, end);
    const bounded = boundResponsesBody(raw.body);
    await new Promise<void>(resolve => setImmediate(resolve));
    const text = await new Response(bounded).text();
    assert.equal(text.slice(COMPLETED.length + large.length), usage + end);
    assert.equal(text, COMPLETED + large + usage + end);
    raw.checkReleased();
});

test("Responses raw [DONE] split across CRLF packets releases a stalled consumer with the original bytes", async () => {
    const wire = "data: [DONE]\r\n\r\n";
    const raw = openResponses(COMPLETED, wire.slice(0, -1), wire.slice(-1));
    const bounded = boundResponsesBody(raw.body);
    await new Promise<void>(resolve => setImmediate(resolve));
    raw.checkReleased();
    assert.equal(await new Response(bounded).text(), COMPLETED + wire);
});

test("Responses plugin releases an open retry and preserves separately packetized usage and [DONE]", async () => {
    const retry = openResponses(COMPLETED, 'data: {"type":"response.usage","usage":{"output_tokens":7}}\n\n', "data: [DO", "NE]\n\n");
    const output: string[] = [];
    const res = Object.assign(new EventEmitter(), {
        write(bytes: Buffer) { output.push(bytes.toString()); return true; },
        end() {},
    });
    await pipePluginResponsesWithStrip(new Response("").body!, res as unknown as ServerResponse, undefined, undefined, async () => retry.body);
    retry.checkReleased();
    assert.match(output.join(""), /response\.completed[\s\S]*response\.usage[\s\S]*\[DONE\]/);
});
