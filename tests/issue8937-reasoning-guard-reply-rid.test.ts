import assert from "node:assert";
import http from "node:http";
import test from "node:test";

process.env.NODE_ENV = "test";

import { runReasoningGuard, type SseSink } from "../src/reasoning-guard.ts";

const TAG = "<acp tokens=\"4\">m00042</acp> ";

function sse(events: Array<Record<string, unknown>>): string {
    return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
}

function round(o: {
    reasoningTokens: number;
    encrypted: string;
    summary?: string;
    message?: { deltas: string[]; annotations?: Array<Record<string, unknown>> };
    terminal?: string;
}): string {
    const events: Array<Record<string, unknown>> = [
        { type: "response.created", response: { id: "resp_x", status: "in_progress", model: "gpt-5.5" } },
        { type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", status: "in_progress", summary: [] } },
    ];
    if (o.summary) {
        events.push({ type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } });
        events.push({ type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: o.summary });
        events.push({ type: "response.reasoning_summary_text.done", output_index: 0, summary_index: 0, text: o.summary });
        events.push({ type: "response.reasoning_summary_part.done", output_index: 0, summary_index: 0, part: { type: "summary_text", text: o.summary } });
    }
    events.push({
        type: "response.output_item.done",
        output_index: 0,
        item: {
            id: "rs_1",
            type: "reasoning",
            status: "completed",
            encrypted_content: o.encrypted,
            summary: o.summary ? [{ type: "summary_text", text: o.summary }] : [],
        },
    });
    if (o.message) {
        const text = o.message.deltas.join("");
        const part: Record<string, unknown> = { type: "output_text", text, annotations: o.message.annotations ?? [] };
        events.push({ type: "response.output_item.added", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } });
        events.push({ type: "response.content_part.added", output_index: 1, content_index: 0, item_id: "msg_1", part: { type: "output_text", text: "", annotations: [] } });
        for (const delta of o.message.deltas) {
            events.push({ type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: "msg_1", delta });
        }
        events.push({ type: "response.output_text.done", output_index: 1, content_index: 0, item_id: "msg_1", text });
        events.push({ type: "response.content_part.done", output_index: 1, content_index: 0, item_id: "msg_1", part });
        events.push({
            type: "response.output_item.done",
            output_index: 1,
            item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [part] },
        });
    }
    const terminal = o.terminal ?? "response.completed";
    events.push({
        type: terminal,
        response: {
            id: "resp_x",
            status: terminal === "response.completed" ? "completed" : "incomplete",
            model: "gpt-5.5",
            output: [],
            usage: {
                input_tokens: 100,
                output_tokens: o.reasoningTokens + 10,
                total_tokens: 110 + o.reasoningTokens,
                output_tokens_details: { reasoning_tokens: o.reasoningTokens },
            },
        },
    });
    return sse(events);
}

function streamFrom(text: string): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(enc.encode(text));
            controller.close();
        },
    });
}

function makeSink(): { sink: SseSink; events: () => Array<Record<string, unknown>> } {
    const frames: string[] = [];
    const sink: SseSink = {
        headersSent: false,
        writableEnded: false,
        writeHead() {
            sink.headersSent = true;
        },
        write(chunk) {
            frames.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
            return true;
        },
        end() {
            sink.writableEnded = true;
        },
        once() {
            return undefined;
        },
    };
    const events = () =>
        frames
            .join("")
            .split("\n\n")
            .map((f) => f.trim())
            .filter((f) => f.startsWith("data:"))
            .map((f) => f.slice(5).trim())
            .filter((f) => f && f !== "[DONE]")
            .map((f) => JSON.parse(f) as Record<string, unknown>);
    return { sink, events };
}

function makeReply() {
    const appended: Array<{ key: string; contentType: string; text: string }> = [];
    const tools: Array<{ key: string; name: string; id: string; text: string }> = [];
    let saves = 0;
    return {
        appended,
        tools,
        saves: () => saves,
        reply: {
            append(key: string, contentType: "text" | "reasoning", text: string) {
                appended.push({ key, contentType, text });
            },
            tool(key: string, name: string, id: string, text: string) {
                tools.push({ key, name, id, text });
            },
            save() {
                saves++;
            },
            citation() {
                return TAG;
            },
        },
    };
}

test("#8937: guard captures only the selected round and tags first prose plus snapshots", async () => {
    const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
                round({
                    reasoningTokens: 900,
                    encrypted: "enc-final",
                    summary: "final thinking",
                    message: {
                        deltas: ["The ", "answer."],
                        annotations: [{ type: "url_citation", start_index: 4, end_index: 10, url: "https://example.com" }],
                    },
                }),
            );
        });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;
    try {
        const { sink, events } = makeSink();
        const cap = makeReply();
        await runReasoningGuard({
            firstResponse: new Response(
                streamFrom(
                    round({
                        reasoningTokens: 516,
                        encrypted: "enc-discarded",
                        summary: "discarded thinking",
                        message: { deltas: ["discarded prose"] },
                    }),
                ),
                { headers: { "content-type": "text/event-stream" } },
            ),
            clearFirstTimer: () => {},
            upstreamUrl: `http://127.0.0.1:${port}/v1/responses`,
            reqHeaders: { "content-type": "application/json" },
            originalBody: JSON.stringify({ model: "gpt-5.5", stream: true, input: [{ type: "message", role: "user", content: "hi" }] }),
            signal: new AbortController().signal,
            res: sink,
            config: { enabled: true },
            log: () => {},
            reply: cap.reply,
        });

        const evs = events();
        // Discarded retry prose is neither emitted nor captured.
        assert.ok(!JSON.stringify(evs).includes("discarded prose"));
        assert.deepStrictEqual(
            cap.appended.map((a) => [a.contentType, a.text]),
            [
                ["reasoning", "discarded thinking"],
                ["reasoning", "final thinking"],
                ["text", "The answer."],
            ],
        );
        assert.strictEqual(cap.saves(), 1);

        const deltas = evs.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta);
        assert.deepStrictEqual(deltas, [`${TAG}The `, "answer."]);

        const textDone = evs.find((e) => e.type === "response.output_text.done");
        assert.strictEqual(textDone?.text, `${TAG}The answer.`);

        const partDone = evs.find((e) => e.type === "response.content_part.done");
        const part = partDone?.part as Record<string, unknown>;
        assert.strictEqual(part.text, `${TAG}The answer.`);
        const ann = (part.annotations as Array<Record<string, unknown>>)[0];
        assert.strictEqual(ann.start_index, 4 + TAG.length);
        assert.strictEqual(ann.end_index, 10 + TAG.length);

        const itemDone = evs.filter((e) => e.type === "response.output_item.done" && (e.item as Record<string, unknown>)?.type === "message");
        assert.strictEqual(itemDone.length, 1);
        const itemPart = ((itemDone[0].item as Record<string, unknown>).content as Array<Record<string, unknown>>)[0];
        assert.strictEqual(itemPart.text, `${TAG}The answer.`);

        const terminal = evs.find((e) => e.type === "response.completed");
        const output = (terminal?.response as Record<string, unknown>).output as Array<Record<string, unknown>>;
        const msg = output.find((it) => it.type === "message");
        const termPart = (msg?.content as Array<Record<string, unknown>>)[0];
        assert.strictEqual(termPart.text, `${TAG}The answer.`);
        // Encrypted reasoning is byte-identical, never tagged or rewritten.
        const reasoning = output.filter((it) => it.type === "reasoning").map((it) => it.encrypted_content);
        assert.deepStrictEqual(reasoning, ["enc-discarded", "enc-final"]);
    } finally {
        server.close();
    }
});

test("#8937: incomplete terminal prose is not captured or tagged", async () => {
    const { sink, events } = makeSink();
    const cap = makeReply();
    await runReasoningGuard({
        firstResponse: new Response(
            streamFrom(
                round({
                    reasoningTokens: 800,
                    encrypted: "enc1",
                    message: { deltas: ["partial"] },
                    terminal: "response.incomplete",
                }),
            ),
            { headers: { "content-type": "text/event-stream" } },
        ),
        clearFirstTimer: () => {},
        upstreamUrl: "http://127.0.0.1:1/v1/responses",
        reqHeaders: { "content-type": "application/json" },
        originalBody: JSON.stringify({ model: "gpt-5.5", stream: true, input: [] }),
        signal: new AbortController().signal,
        res: sink,
        config: { enabled: true },
        log: () => {},
        reply: cap.reply,
    });
    assert.deepStrictEqual(cap.appended, []);
    assert.strictEqual(cap.saves(), 0);
    assert.ok(!JSON.stringify(events()).includes(TAG));
});
