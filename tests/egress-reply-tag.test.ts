/**
 * #8751 step ③/④ — the server-issued rid is rendered into the reply as an acp
 * tag and stamped onto the WIRE response body (prefixed to the assistant text),
 * so the client (bili adapter) can read the rid back out and report {rid, msgid}
 * for the future backfill. The recorded flow bytes stay raw; the tag is wire-only.
 *
 * Format is the kernel's acpTag shape: `<acp tokens="N" type="text">m{rid}</acp>`
 * (kernel keeps acpTag private, so stampEgressReplyTag reproduces the pure string
 * render). These tests pin the exact rendered bytes for every wire protocol and
 * the no-op guards (rid null/<=0, unknown protocol, missing fields).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { stampEgressReplyTag } from "../src/server/handoff-response.ts";

// Exact rendered tag, hardcoded as the oracle (NOT recomputed from the impl).
// `<acp tokens="{tok}" type="text">m{rid padStart 5}</acp>`; tokens = max(1, ceil(len/4)),
// formatted <1000 raw / <10000 (n/1000).toFixed(1)+"K" / >=10000 round(n/1000)+"K".
const tag = (tok: string, rid: number) => `<acp tokens="${tok}" type="text">m${String(rid).padStart(5, "0")}</acp>`;

test("openai: string content gets the tag prefixed, original text preserved after a newline", () => {
    const json: Record<string, unknown> = { choices: [{ message: { content: "hello" } }] };
    stampEgressReplyTag(json, "openai", 42);
    // "hello".length=5 -> tokens=ceil(5/4)=2 -> "2"
    assert.equal((json.choices as any)[0].message.content, tag("2", 42) + "\n" + "hello");
});

test("openai: array content stamps only the text part, sibling parts untouched", () => {
    const json: Record<string, unknown> = {
        choices: [{ message: { content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "x" } }] } }],
    };
    stampEgressReplyTag(json, "openai", 7);
    const content = (json.choices as any)[0].message.content;
    // "hi".length=2 -> tokens=max(1,ceil(2/4)=1)=1 -> "1"
    assert.equal(content[0].text, tag("1", 7) + "\n" + "hi");
    assert.deepEqual(content[1], { type: "image_url", image_url: { url: "x" } }, "the image_url part is not touched");
});

test("anthropic: the first text block is stamped", () => {
    const json: Record<string, unknown> = { content: [{ type: "text", text: "yo" }] };
    stampEgressReplyTag(json, "anthropic", 123);
    assert.equal((json.content as any)[0].text, tag("1", 123) + "\n" + "yo");
});

test("responses: the first output_text part is stamped (only once)", () => {
    const json: Record<string, unknown> = { output: [{ content: [{ type: "output_text", text: "hey" }] }] };
    stampEgressReplyTag(json, "responses", 999);
    assert.equal((json.output as any)[0].content[0].text, tag("1", 999) + "\n" + "hey");
});

test("responses: stamps the first output_text across items and stops (later items untouched)", () => {
    const json: Record<string, unknown> = {
        output: [
            { content: [{ type: "output_text", text: "first" }] },
            { content: [{ type: "output_text", text: "second" }] },
        ],
    };
    stampEgressReplyTag(json, "responses", 5);
    // "first".length=5 -> tokens=ceil(5/4)=2 -> "2"
    assert.equal((json.output as any)[0].content[0].text, tag("2", 5) + "\n" + "first");
    assert.equal((json.output as any)[1].content[0].text, "second", "the loop breaks after the first stamped part");
});

test("google: the first text part is stamped", () => {
    const json: Record<string, unknown> = { candidates: [{ content: { parts: [{ text: "greetings" }] } }] };
    stampEgressReplyTag(json, "google", 1);
    // "greetings".length=9 -> tokens=ceil(9/4)=3 -> "3"
    assert.equal((json.candidates as any)[0].content.parts[0].text, tag("3", 1) + "\n" + "greetings");
});

test("token formatting matches the kernel: <1000 raw, <10000 one-decimal K, >=10000 rounded K", () => {
    // length 4000 -> tokens=1000 -> "1.0K"
    const a: Record<string, unknown> = { choices: [{ message: { content: "a".repeat(4000) } }] };
    stampEgressReplyTag(a, "openai", 1);
    assert.ok((a.choices as any)[0].message.content.startsWith(tag("1.0K", 1) + "\n"), "1000 tokens -> 1.0K");
    // length 6000 -> tokens=1500 -> "1.5K"
    const b: Record<string, unknown> = { choices: [{ message: { content: "a".repeat(6000) } }] };
    stampEgressReplyTag(b, "openai", 1);
    assert.ok((b.choices as any)[0].message.content.startsWith(tag("1.5K", 1) + "\n"), "1500 tokens -> 1.5K");
    // length 40000 -> tokens=10000 -> round(10000/1000)=10 -> "10K"
    const c: Record<string, unknown> = { choices: [{ message: { content: "a".repeat(40000) } }] };
    stampEgressReplyTag(c, "openai", 1);
    assert.ok((c.choices as any)[0].message.content.startsWith(tag("10K", 1) + "\n"), "10000 tokens -> 10K");
});

test("no-op: rid null / 0 / negative leaves the body untouched", () => {
    for (const rid of [null, undefined, 0, -5]) {
        const json: Record<string, unknown> = { choices: [{ message: { content: "keep" } }] };
        stampEgressReplyTag(json, "openai", rid);
        assert.equal((json.choices as any)[0].message.content, "keep", `rid=${String(rid)} must not stamp`);
    }
});

test("no-op: unknown protocol and missing wire fields never throw and never stamp", () => {
    const unknown: Record<string, unknown> = { choices: [{ message: { content: "x" } }] };
    stampEgressReplyTag(unknown, "mcp", 3);
    assert.equal((unknown.choices as any)[0].message.content, "x");

    const empty: Record<string, unknown> = {};
    assert.doesNotThrow(() => stampEgressReplyTag(empty, "openai", 3));
    const noChoices: Record<string, unknown> = { foo: 1 };
    assert.doesNotThrow(() => stampEgressReplyTag(noChoices, "openai", 3));
    const anthropicNoText: Record<string, unknown> = { content: [{ type: "image", source: {} }] };
    stampEgressReplyTag(anthropicNoText, "anthropic", 3);
    assert.deepEqual((anthropicNoText.content as any)[0], { type: "image", source: {} });
});

test("empty text still stamps a tag (tokens floored at 1)", () => {
    const json: Record<string, unknown> = { choices: [{ message: { content: "" } }] };
    stampEgressReplyTag(json, "openai", 8);
    assert.equal((json.choices as any)[0].message.content, tag("1", 8) + "\n");
});