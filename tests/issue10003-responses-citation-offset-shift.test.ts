import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, createInitialState } from "acp-kernel";
import type { Config, CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { prependAcpTagToWire, prependResponsesTextTag, shiftResponsesCitation } from "../src/server/acp-tag-wire.ts";
import { runCompressLoop, createResponsesAdapter } from "../src/loop/index.ts";
import type { Session } from "../src/session.ts";
import type { createHandoffReply } from "../src/server/handoff-response.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue10003-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
setRegistryForTest({});
const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
_setStoreForTest(store);

const TAG = '\x3cacp dir="res" tokens="7" type="text"\x3em00007\x3c/acp\x3e';
const BODY = "こんにちは😀 world";
const URL_ANNOTATION = { type: "url_citation", start_index: 2, end_index: 8, url: "https://example.test", title: "Example" };
const CONTAINER_ANNOTATION = {
    type: "container_file_citation",
    start_index: 2,
    end_index: 8,
    container_id: "cntr_1",
    file_id: "file_1",
    filename: "a.txt",
};

test("#10003: prependResponsesTextTag shifts url_citation and container_file_citation offsets", () => {
    const part: Record<string, unknown> = {
        type: "output_text",
        text: BODY,
        annotations: [{ ...URL_ANNOTATION }, { ...CONTAINER_ANNOTATION }],
    };
    prependResponsesTextTag(part, TAG);
    assert.equal(part.text, TAG + BODY);
    const annotations = part.annotations as Array<Record<string, unknown>>;
    assert.equal(annotations[0].start_index, 2 + TAG.length);
    assert.equal(annotations[0].end_index, 8 + TAG.length);
    assert.equal(annotations[1].start_index, 2 + TAG.length);
    assert.equal(annotations[1].end_index, 8 + TAG.length);
    assert.equal(part.text.slice(annotations[0].start_index as number, annotations[0].end_index as number), BODY.slice(2, 8));
    assert.equal(part.text.slice(annotations[1].start_index as number, annotations[1].end_index as number), BODY.slice(2, 8));
});

test("#10003: non-offset annotation fields stay byte-for-byte unchanged", () => {
    const part: Record<string, unknown> = {
        type: "output_text",
        text: BODY,
        annotations: [{ ...URL_ANNOTATION }, { ...CONTAINER_ANNOTATION }],
    };
    prependResponsesTextTag(part, TAG);
    const annotations = part.annotations as Array<Record<string, unknown>>;
    assert.deepEqual(annotations[0], { ...URL_ANNOTATION, start_index: 2 + TAG.length, end_index: 8 + TAG.length });
    assert.deepEqual(annotations[1], { ...CONTAINER_ANNOTATION, start_index: 2 + TAG.length, end_index: 8 + TAG.length });
});

test("#10003: annotations without numeric offsets and absent annotations are left unchanged", () => {
    const filePath = { type: "file_path", file_id: "file_2", filename: "b.txt" };
    const malformed = { type: "container_file_citation", start_index: "2", end_index: 8 };
    const partNoAnnotations: Record<string, unknown> = { type: "output_text", text: BODY };
    prependResponsesTextTag(partNoAnnotations, TAG);
    assert.equal(partNoAnnotations.text, TAG + BODY);
    assert.equal("annotations" in partNoAnnotations, false);

    const emptyPart: Record<string, unknown> = { type: "output_text", text: "" };
    prependResponsesTextTag(emptyPart, TAG);
    assert.equal(emptyPart.text, TAG);
    assert.equal("annotations" in emptyPart, false);

    const part: Record<string, unknown> = {
        type: "output_text",
        text: BODY,
        annotations: [{ ...filePath }, { ...malformed }],
    };
    prependResponsesTextTag(part, TAG);
    assert.deepEqual(part.annotations, [filePath, malformed]);
    assert.equal(shiftResponsesCitation(null, 10), false);
    assert.equal(shiftResponsesCitation("url_citation", 10), false);
});

test("#10003: non-streaming relay response path shifts every indexed annotation", () => {
    const json = {
        output: [{
            type: "message",
            role: "assistant",
            id: "msg1",
            content: [{
                type: "output_text",
                text: BODY,
                annotations: [{ ...URL_ANNOTATION }, { ...CONTAINER_ANNOTATION }],
            }],
        }],
    };
    assert.equal(prependAcpTagToWire(json, "responses", TAG), true);
    const part = json.output[0].content[0];
    assert.equal(part.text, TAG + BODY);
    assert.deepEqual(part.annotations, [
        { ...URL_ANNOTATION, start_index: 2 + TAG.length, end_index: 8 + TAG.length },
        { ...CONTAINER_ANNOTATION, start_index: 2 + TAG.length, end_index: 8 + TAG.length },
    ]);
});

type MockReply = ReturnType<typeof createHandoffReply>;
function makeCtx(id: string, reply: MockReply): {
    core: ReturnType<typeof createCore>;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (m: string) => void;
    reply: MockReply;
} {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [],
        session: {
            id,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        } as unknown as Session,
        log: () => {},
        reply,
    };
}

const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
function responsesSse(): ReadableStream<Uint8Array> {
    const text = [
        ev("response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }),
        ev("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [] } }),
        ev("response.content_part.added", { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        ev("response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: BODY }),
        ev("response.output_text.annotation.added", { type: "response.output_text.annotation.added", item_id: "msg_1", output_index: 0, content_index: 0, annotation: URL_ANNOTATION }),
        ev("response.output_text.annotation.added", { type: "response.output_text.annotation.added", item_id: "msg_1", output_index: 0, content_index: 0, annotation: CONTAINER_ANNOTATION }),
        ev("response.output_text.done", { type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: BODY }),
        ev("response.content_part.done", { type: "response.content_part.done", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: BODY, annotations: [URL_ANNOTATION, CONTAINER_ANNOTATION] } }),
        ev("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: BODY, annotations: [URL_ANNOTATION, CONTAINER_ANNOTATION] }] } }),
        ev("response.completed", { type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: BODY, annotations: [URL_ANNOTATION, CONTAINER_ANNOTATION] }] }] } }),
    ].join("");
    return new Response(text, { status: 200 }).body!;
}

test("#10003: streaming annotation.added shifts container_file_citation like url_citation", async () => {
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => TAG, mintEarly: () => TAG, foldEarly: () => {}, anchorTag: () => null } as unknown as MockReply;
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(responsesSse(), makeCtx("s-10003-sse", reply), { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createResponsesAdapter())) {
        chunks.push(chunk);
    }
    const wire = Buffer.concat(chunks).toString("utf8");
    const frames = wire.split("\n\n").flatMap((frame) => {
        const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
        if (!data?.startsWith("{")) return [];
        return [JSON.parse(data) as Record<string, unknown>];
    });
    const added = frames.filter((f) => f.type === "response.output_text.annotation.added").map((f) => f.annotation as Record<string, unknown>);
    assert.equal(added.length, 2);
    assert.deepEqual(added[0], { ...URL_ANNOTATION, start_index: 2 + TAG.length, end_index: 8 + TAG.length });
    assert.deepEqual(added[1], { ...CONTAINER_ANNOTATION, start_index: 2 + TAG.length, end_index: 8 + TAG.length });
    const done = frames.find((f) => f.type === "response.output_text.done");
    assert.equal(done?.text, TAG + BODY);
});
