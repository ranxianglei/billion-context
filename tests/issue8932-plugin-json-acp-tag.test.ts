/**
 * #8932 (JSON slice) — the plugin lane must carry the record-time acp tag
 * back on the wire, like the direct lane already does (relay.ts).
 *
 * pipePluginJson recorded the reply via reply.save() but never read
 * reply.citation(), so envelope hosts (dsh/pi/omp/opencode) received a
 * tag-free body and could not read the message rid #8915 positions by.
 * This drives the real pipe with a reply double whose save() mints the
 * citation, and asserts the tag rides at the head of the content — and
 * that a reply with no citation leaves the body byte-identical.
 *
 * Source rule: literal <acp / </acp> are written as \x3c / \x3e escapes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { pipePluginJson } from "../src/plugin.ts";
import type { HandoffReply } from "../src/server/handoff-response.ts";

const TAG = '\x3cacp tokens="42" type="text"\x3em00007\x3c/acp\x3e';

function makeRes(chunks: string[]) {
    return {
        write(b: Buffer | string) {
            chunks.push(typeof b === "string" ? b : b.toString("utf8"));
            return true;
        },
        end(b?: Buffer | string) {
            if (b !== undefined) chunks.push(typeof b === "string" ? b : b.toString("utf8"));
        },
        once() {},
        destroyed: false,
        writableEnded: false,
    } as unknown as import("node:http").ServerResponse;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });
}

/** Reply double: citation() is null until save() mints it, like the real one. */
function makeReply(tag: string | null, order: string[]): HandoffReply {
    let minted: string | null = null;
    return {
        replace() { order.push("replace"); },
        discard() { order.push("discard"); },
        save() { order.push("save"); minted = tag; return 7; },
        citation() { order.push("citation"); return minted; },
    } as unknown as HandoffReply;
}

test("#8932: plugin JSON (openai) prepends the record-time tag after save()", async () => {
    const out: string[] = [];
    const order: string[] = [];
    const body = JSON.stringify({
        id: "chatcmpl-x", object: "chat.completion", model: "qwen",
        choices: [{ index: 0, message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
    });
    await pipePluginJson(streamOf(body), makeRes(out), undefined, "openai", undefined, false, undefined, makeReply(TAG, order));
    const json = JSON.parse(out.join(""));
    assert.equal(json.choices[0].message.content, `${TAG}hi there`, "tag rides at the head of the content");
    assert.deepEqual(order, ["replace", "save", "citation"], "citation is read only after save() mints it");
});

test("#8932: plugin JSON (anthropic) prepends the record-time tag to the first text block", async () => {
    const out: string[] = [];
    const order: string[] = [];
    const body = JSON.stringify({
        id: "msg_x", type: "message", role: "assistant", model: "claude",
        content: [{ type: "text", text: "hi there" }],
        stop_reason: "end_turn",
    });
    await pipePluginJson(streamOf(body), makeRes(out), undefined, "anthropic", undefined, false, undefined, makeReply(TAG, order));
    const json = JSON.parse(out.join(""));
    assert.equal(json.content[0].text, `${TAG}hi there`, "tag rides at the head of the first text block");
});

test("#8932: no citation leaves the plugin JSON body byte-identical", async () => {
    const out: string[] = [];
    const order: string[] = [];
    const body = JSON.stringify({
        id: "chatcmpl-x", object: "chat.completion", model: "qwen",
        choices: [{ index: 0, message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
    }, null, 2);
    await pipePluginJson(streamOf(body), makeRes(out), undefined, "openai", undefined, false, undefined, makeReply(null, order));
    assert.equal(out.join(""), body, "tag-free reply forwards the upstream bytes untouched");
});
