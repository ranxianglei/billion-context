// #10022: responses lane tag-filter held tail escaped AFTER the done frames.
// The tag-echo filter holds an ambiguous trailing prefix ("<") until a later
// push resolves it; flushFilter() only ran at the terminal response.completed
// branch, so the held bytes were emitted as a response.output_text.delta
// AFTER response.output_text.done / response.content_part.done /
// response.output_item.done — an illegal event order for the client's item
// assembler. Fix: settle the held tail BEFORE the done frames are forwarded
// (same placement as the anthropic adapter's content_block_stop flush).
// Both directions are pinned: a held tail lands before done (never a delta
// after done), and a stream with no held tail keeps its exact event order
// and bytes.
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";

import assert from "node:assert/strict";
import test from "node:test";
import { createResponsesAdapter } from "../src/loop/adapter-responses.ts";
import type { ParsedStreamEvent } from "../src/loop/core.ts";

function frame(event: Record<string, unknown>): string {
    return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
}

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            const enc = new TextEncoder();
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
        },
    });
}

async function parse(wire: string): Promise<ParsedStreamEvent[]> {
    const events: ParsedStreamEvent[] = [];
    for await (const ev of createResponsesAdapter().parseStream(streamOf(wire), 1)) events.push(ev);
    return events;
}

function eventTypeOf(ev: ParsedStreamEvent): string {
    if (ev.kind === "text") return "response.output_text.delta";
    if (ev.kind === "meta") {
        const m = /^event: ([^\n]+)/.exec(ev.chunk.toString("utf8"));
        return m ? m[1] : "meta";
    }
    return ev.kind;
}

function frameBytes(ev: ParsedStreamEvent): string {
    if (ev.kind === "text") return ev.raw ? ev.raw.toString("utf8") : "";
    if (ev.kind === "meta") return ev.chunk.toString("utf8");
    return "";
}

function textItemWire(opts: { delta: string; doneText: string; withTextDone: boolean }): { wire: string; frames: string[] } {
    const itemId = "msg_10022";
    const frames = [
        frame({ type: "response.created", response: { id: "resp_10022", object: "response", status: "in_progress", output: [] } }),
        frame({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: itemId, role: "assistant", content: [] } }),
        frame({ type: "response.content_part.added", item_id: itemId, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        frame({ type: "response.output_text.delta", item_id: itemId, output_index: 0, content_index: 0, delta: opts.delta }),
        ...(opts.withTextDone
            ? [
                frame({ type: "response.output_text.done", item_id: itemId, output_index: 0, content_index: 0, text: opts.doneText }),
                frame({ type: "response.content_part.done", item_id: itemId, output_index: 0, content_index: 0, part: { type: "output_text", text: opts.doneText } }),
            ]
            : []),
        frame({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: itemId, role: "assistant", content: [{ type: "output_text", text: opts.doneText }] } }),
        frame({ type: "response.completed", response: { id: "resp_10022", object: "response", status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2 } } }),
    ];
    return { wire: frames.join(""), frames };
}

test("#10022: responses held tag-filter tail settles before output_text.done (no delta after done)", async () => {
    const { wire } = textItemWire({ delta: "clean text <", doneText: "clean text <", withTextDone: true });
    const events = await parse(wire);
    const types = events.map(eventTypeOf);
    const textDeltas = events.filter((e) => e.kind === "text").map((e) => (e.kind === "text" ? e.delta : ""));
    assert.deepEqual(textDeltas, ["clean text ", "<"], "the held ambiguous prefix is still released (flush semantics kept)");
    const doneAt = types.indexOf("response.output_text.done");
    assert.ok(doneAt > 0, "output_text.done forwarded");
    const lastTextAt = types.lastIndexOf("response.output_text.delta");
    assert.ok(lastTextAt >= 0 && lastTextAt < doneAt, `held tail delta (index ${lastTextAt}) must precede output_text.done (index ${doneAt})`);
    for (let i = doneAt; i < events.length; i++) {
        assert.notEqual(events[i].kind, "text", `illegal text delta after done at index ${i}`);
    }
    assert.ok(types.includes("response.completed") === false, "completed frame is consumed into usage/done");
});

test("#10022: responses held tail settles before output_item.done when no output_text.done frame is sent", async () => {
    const { wire } = textItemWire({ delta: "clean text <", doneText: "clean text <", withTextDone: false });
    const events = await parse(wire);
    const itemDoneAt = events.findIndex((e) => eventTypeOf(e) === "response.output_item.done");
    assert.ok(itemDoneAt > 0, "output_item.done forwarded");
    const lastTextAt = events.reduce((acc, e, i) => (e.kind === "text" ? i : acc), -1);
    assert.ok(lastTextAt >= 0 && lastTextAt < itemDoneAt, `held tail delta (index ${lastTextAt}) must precede output_item.done (index ${itemDoneAt})`);
    for (let i = itemDoneAt; i < events.length; i++) {
        assert.notEqual(events[i].kind, "text", `illegal text delta after output_item.done at index ${i}`);
    }
});

test("#10022: clean responses stream (no held tail) keeps its exact event order and bytes", async () => {
    const { wire, frames } = textItemWire({ delta: "clean text", doneText: "clean text", withTextDone: true });
    const events = await parse(wire);
    assert.deepEqual(events.map(eventTypeOf), [
        "response.created",
        "response.output_item.added",
        "response.content_part.added",
        "response.output_text.delta",
        "response.output_text.done",
        "response.content_part.done",
        "response.output_item.done",
        "usage",
        "done",
    ]);
    const outBytes = events.map(frameBytes).join("");
    const inBytes = frames.slice(0, -1).join("");
    assert.equal(outBytes, inBytes, "nothing held ⇒ forwarded frame bytes are byte-identical to the upstream frames in order");
});
