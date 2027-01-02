// #9923: the Responses reasoning/thinking channel is byte-verbatim (KDD #10).
// stripResponsesText used to treat every item's content[] as prose, so a
// reasoning item's content[].text (reasoning_text parts) was rewritten while
// the streaming response.reasoning* frames rode verbatim — output_item.done /
// response.completed disagreed with the deltas. Contract pinned here:
//   1. reasoning summary/content plaintext is byte-identical across delta,
//      output_item.added/done and response.completed (markers/render tags
//      included — never stripped);
//   2. items carrying encrypted_content are never rewritten (KDD #10
//      symmetry, mirrors src/marker/engine.ts:139-142);
//   3. discrimination is by item.type / part.type — prose message items keep
//      stripping as before;
//   4. direct stripResponsesText calls agree, and tool-call arguments stay
//      untouched (#1039).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createResponsesAdapter } from "../src/loop/index.ts";
import type { CompressLoopAdapter, ParsedStreamEvent } from "../src/loop/index.ts";
import { stripResponsesText } from "../src/loop/tag-echo-filter.ts";

const TAG = "\x3cacp tokens=\"2\" type=\"text\"\x3em00001\x3c/acp\x3e";
const MARKER = "📦 [ACP] Compressed 3 messages (saved 1.2K tokens)";
const SUMMARY = `${MARKER} summary ${TAG}`;
const CONTENT = `${TAG} reasoning content\n${MARKER}`;
const PROSE = `${TAG}${MARKER}\nkept prose`;

interface ContentPart { type?: string; text?: string }
interface Item { type?: string; id?: string; role?: string; name?: string; summary?: ContentPart[]; content?: ContentPart[]; arguments?: string; encrypted_content?: string }
interface WireEvent { type?: string; delta?: string; text?: string; part?: ContentPart; item?: Item; response?: { id?: string; status?: string; output?: Item[]; usage?: unknown } }

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

async function collect(adapter: CompressLoopAdapter, body: string): Promise<ParsedStreamEvent[]> {
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(new Response(body, { status: 200 }).body!, 1)) events.push(ev);
    return events;
}

function parseWire(events: ParsedStreamEvent[]): WireEvent[] {
    const out: WireEvent[] = [];
    for (const e of events) {
        const b = e as { raw?: Buffer; chunk?: Buffer };
        const buf = b.raw ?? b.chunk;
        if (!buf) continue;
        for (const line of buf.toString("utf8").split("\n")) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data.length === 0) continue;
            out.push(JSON.parse(data) as WireEvent);
        }
    }
    return out;
}

function parseSseBuffer(buf: Buffer): WireEvent[] {
    return parseWire([{ kind: "meta", chunk: buf } as ParsedStreamEvent]);
}

function byType(events: WireEvent[], type: string): WireEvent {
    const hit = events.find((e) => e.type === type);
    assert.ok(hit, `missing event ${type}; got: ${events.map((e) => e.type).join(", ")}`);
    return hit;
}

test("#9923 responses adapter: reasoning plaintext byte-identical across delta, output_item.added/done and response.completed", async () => {
    const adapter = createResponsesAdapter(false);
    const reasoningItem: Item = {
        type: "reasoning",
        id: "rs_1",
        summary: [{ type: "summary_text", text: SUMMARY }],
        content: [{ type: "reasoning_text", text: CONTENT }],
    };
    const events = await collect(
        adapter,
        sse({ type: "response.output_item.added", output_index: 0, item: reasoningItem }) +
            sse({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: SUMMARY }) +
            sse({ type: "response.reasoning_summary_part.done", item_id: "rs_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: SUMMARY } }) +
            sse({ type: "response.reasoning_text.delta", item_id: "rs_1", output_index: 0, content_index: 0, delta: CONTENT }) +
            sse({ type: "response.reasoning_text.done", item_id: "rs_1", output_index: 0, content_index: 0, text: CONTENT }) +
            sse({ type: "response.content_part.done", item_id: "rs_1", output_index: 0, content_index: 0, part: { type: "reasoning_text", text: CONTENT } }) +
            sse({ type: "response.output_item.done", output_index: 0, item: reasoningItem }) +
            sse({
                type: "response.completed",
                response: {
                    id: "r_1",
                    status: "completed",
                    output: [
                        reasoningItem,
                        { type: "message", id: "msg_1", content: [{ type: "output_text", text: PROSE }] },
                    ],
                    usage: { input_tokens: 1, output_tokens: 1 },
                },
            }),
    );
    const wire = parseWire(events);
    assert.equal(byType(wire, "response.output_item.added").item!.summary![0].text, SUMMARY, "added summary verbatim");
    assert.equal(byType(wire, "response.output_item.added").item!.content![0].text, CONTENT, "added content verbatim");
    assert.equal(byType(wire, "response.reasoning_summary_text.delta").delta, SUMMARY, "summary delta verbatim");
    assert.equal(byType(wire, "response.reasoning_summary_part.done").part!.text, SUMMARY, "summary part.done verbatim");
    assert.equal(byType(wire, "response.reasoning_text.delta").delta, CONTENT, "content delta verbatim");
    assert.equal(byType(wire, "response.reasoning_text.done").text, CONTENT, "content done verbatim");
    assert.equal(byType(wire, "response.content_part.done").part!.text, CONTENT, "content part.done verbatim");
    const done = byType(wire, "response.output_item.done").item!;
    assert.equal(done.summary![0].text, SUMMARY, "output_item.done summary verbatim");
    assert.equal(done.content![0].text, CONTENT, "output_item.done content verbatim");

    const completedEvents = parseSseBuffer(adapter.emitCompletion({ finishReason: "completed" }));
    const output = byType(completedEvents, "response.completed").response!.output!;
    const completedReasoning = output.find((it) => it.type === "reasoning")!;
    assert.equal(completedReasoning.summary![0].text, SUMMARY, "response.completed summary verbatim");
    assert.equal(completedReasoning.content![0].text, CONTENT, "response.completed content verbatim");
    const completedMessage = output.find((it) => it.type === "message")!;
    const proseText = completedMessage.content![0].text!;
    assert.ok(!proseText.includes(TAG), `prose channel still strips render tags, got: ${proseText}`);
    assert.ok(!proseText.includes(MARKER), `prose channel still strips marker lines, got: ${proseText}`);
    assert.ok(proseText.includes("kept prose"), `prose survives, got: ${proseText}`);
});

test("#9923 responses adapter: output_item.done prose message still strips while reasoning item keeps bytes", async () => {
    const adapter = createResponsesAdapter(false);
    const events = await collect(
        adapter,
        sse({ type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", content: [{ type: "reasoning_text", text: CONTENT }] } }) +
            sse({ type: "response.output_item.done", output_index: 1, item: { type: "message", id: "msg_1", content: [{ type: "output_text", text: PROSE }] } }) +
            sse({ type: "response.completed", response: { id: "r_1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } }),
    );
    const wire = parseWire(events).filter((e) => e.type === "response.output_item.done");
    assert.equal(wire.length, 2);
    assert.equal(wire[0].item!.content![0].text, CONTENT, "reasoning item verbatim");
    assert.ok(!wire[1].item!.content![0].text!.includes(TAG), "prose item stripped");
    assert.ok(wire[1].item!.content![0].text!.includes("kept prose"), "prose kept");
});

test("#9923 stripResponsesText direct: reasoning verbatim, encrypted_content verbatim, prose stripped, tool args intact", () => {
    const encryptedReasoning: Item = {
        type: "reasoning",
        id: "rs_enc",
        encrypted_content: "gAAAA-encrypted-blob",
        summary: [{ type: "summary_text", text: SUMMARY }],
        content: [{ type: "reasoning_text", text: CONTENT }],
    };
    const encryptedMessage: Item = {
        type: "message",
        id: "msg_enc",
        encrypted_content: "gAAAA-encrypted-blob-2",
        content: [{ type: "output_text", text: PROSE }],
    };
    const toolArgs = JSON.stringify({ text: `${TAG}${CONTENT}` });
    const body: { type: string; response: { id: string; output: Item[] } } = {
        type: "response.completed",
        response: {
            id: "r_1",
            output: [
                { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: SUMMARY }], content: [{ type: "reasoning_text", text: CONTENT }] },
                encryptedReasoning,
                encryptedMessage,
                { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: PROSE }] },
                { type: "function_call", id: "fc_1", name: "write", arguments: toolArgs },
            ],
        },
    };
    const out = stripResponsesText(body, true, undefined, false);
    const output = out.response.output;
    assert.equal(output[0].content![0].text, CONTENT, "reasoning item content verbatim");
    assert.equal(output[0].summary![0].text, SUMMARY, "reasoning item summary verbatim");
    assert.deepEqual(output[1], encryptedReasoning, "encrypted_content reasoning item untouched");
    assert.deepEqual(output[2], encryptedMessage, "encrypted_content item untouched");
    const prose = output[3].content![0].text!;
    assert.ok(!prose.includes(TAG) && !prose.includes(MARKER), `prose stripped, got: ${prose}`);
    assert.ok(prose.includes("kept prose"), "prose kept");
    assert.equal(output[4].arguments, toolArgs, "tool-call arguments byte-identical (#1039)");
});

test("#9923 stripResponsesText direct: reasoning event payloads and parts verbatim, prose parts stripped", () => {
    const reasoningDone = stripResponsesText({ type: "response.reasoning_summary_text.done", text: SUMMARY }, true);
    assert.equal(reasoningDone.text, SUMMARY, "reasoning_*.done text verbatim");
    const reasoningContentDone = stripResponsesText({ type: "response.reasoning_text.done", text: CONTENT }, true);
    assert.equal(reasoningContentDone.text, CONTENT, "reasoning_text.done verbatim");
    const reasoningPartDone = stripResponsesText(
        { type: "response.reasoning_summary_part.done", part: { type: "summary_text", text: SUMMARY } },
        true,
    );
    assert.equal(reasoningPartDone.part!.text, SUMMARY, "reasoning summary part verbatim");
    const reasoningContentPart = stripResponsesText(
        { type: "response.content_part.done", part: { type: "reasoning_text", text: CONTENT } },
        true,
    );
    assert.equal(reasoningContentPart.part!.text, CONTENT, "reasoning_text content part verbatim");
    const prosePart = stripResponsesText(
        { type: "response.content_part.done", part: { type: "output_text", text: PROSE } },
        true,
    );
    assert.ok(!prosePart.part!.text!.includes(TAG), `prose content part stripped, got: ${prosePart.part!.text}`);
    assert.ok(prosePart.part!.text!.includes("kept prose"), "prose content part kept");
});
