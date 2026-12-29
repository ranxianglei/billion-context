// Plugin envelope v5 — the WIRE ROUND-TRIP CONTRACT.
//
// v5 entries are OpenAI wire messages; the server canonicalizes them with
// openaiToCore and re-renders with coreToOpenai (prepare-openai splices the
// wire, then the existing pipeline converts). For the ledger's bytes to stay
// byte-exact across create/append/restart, the round trip must be a STABLE
// POINT: RT(RT(W)) === RT(W) for every wire shape the client can send —
// including the agentic shapes that broke v4 (reasoning + tool_calls +
// tool-results in one assistant element, image parts, mid-history system).
//
// This pins the kernel codec as the single source of truth the envelope
// relies on: if a future codec change breaks idempotency, the envelope's
// byte-exact ledger (and with it the zero-U steady state) breaks too.

import assert from "node:assert/strict";
import test from "node:test";
import { coreToOpenai, openaiToCore } from "acp-kernel/wire";

type WireMsg = Record<string, unknown>;

const RT = (messages: WireMsg[]): WireMsg[] => {
    const { msgs } = openaiToCore({ model: "m", messages } as never);
    return coreToOpenai(msgs);
};
const stablePoint = (label: string, messages: WireMsg[]): void => {
    const once = RT(messages);
    const twice = RT(once);
    assert.deepEqual(twice, once, `${label}: RT(RT(W)) !== RT(W)\nonce=${JSON.stringify(once)}\ntwice=${JSON.stringify(twice)}`);
    assert.ok(once.length > 0, `${label}: the round trip lost every message`);
};

test("round-trip is a stable point: plain text", () => {
    stablePoint("text", [
        { role: "system", content: "you are terse" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "again" },
    ]);
});

test("round-trip is a stable point: agentic assistant (reasoning + text + tool_calls)", () => {
    stablePoint("agentic assistant", [
        { role: "user", content: "read the file" },
        {
            role: "assistant",
            content: "I'll read it.",
            reasoning_content: "thinking about paths...",
            tool_calls: [
                { id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"x\"}" } },
                { id: "call_2", type: "function", function: { name: "grep", arguments: "{\"pattern\":\"y\"}" } },
            ],
        },
        { role: "tool", tool_call_id: "call_1", content: "file body" },
        { role: "tool", tool_call_id: "call_2", content: "match found" },
    ]);
});

test("round-trip is a stable point: tool_calls with null content", () => {
    stablePoint("null-content tool_calls", [
        {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"ls\"}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "ok" },
        { role: "assistant", content: "done" },
    ]);
});

test("round-trip is a stable point: reasoning-only assistant", () => {
    stablePoint("reasoning only", [
        { role: "user", content: "think" },
        { role: "assistant", content: "", reasoning_content: "deep thought" },
        { role: "user", content: "and now?" },
    ]);
});

test("round-trip is a stable point: user image parts", () => {
    stablePoint("image parts", [
        {
            role: "user",
            content: [
                { type: "text", text: "what is in this image?" },
                { type: "image_url", image_url: { url: "data:image/png;base64,aVZCb3J3" } },
            ],
        },
        { role: "assistant", content: "a cat" },
    ]);
});

test("round-trip is a stable point: multi-turn agentic session (mixed)", () => {
    stablePoint("mixed session", [
        { role: "system", content: "agent system" },
        { role: "user", content: "fix the bug" },
        {
            role: "assistant",
            content: null,
            reasoning_content: "locate it first",
            tool_calls: [{ id: "c1", type: "function", function: { name: "grep", arguments: "{\"pattern\":\"bug\"}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "src/a.ts:1: bug" },
        {
            role: "assistant",
            content: "Found it; patching.",
            tool_calls: [{ id: "c2", type: "function", function: { name: "edit", arguments: "{\"path\":\"src/a.ts\"}" } }],
        },
        { role: "tool", tool_call_id: "c2", content: "edited" },
        {
            role: "user",
            content: [{ type: "text", text: "screenshot" }, { type: "image_url", image_url: { url: "data:image/png;base64,aVZCb3J3" } }],
        },
        { role: "assistant", content: "fixed", reasoning_content: "verified by the screenshot" },
    ]);
});

test("round-trip is a stable point: mid-history system (verbatim sidecar)", () => {
    stablePoint("mid-history system", [
        { role: "system", content: "leading" },
        { role: "user", content: "one" },
        { role: "system", content: "a mid-history directive" },
        { role: "assistant", content: "two" },
    ]);
});

test("round-trip preserves element COUNT (ids are element-granular)", () => {
    // The envelope pins ONE client id per wire element; if the round trip
    // changed the element count between what the client sent and what the
    // ledger renders, the positional pin would drift.
    const corpus: WireMsg[] = [
        { role: "user", content: "read the file" },
        {
            role: "assistant",
            content: "I'll read it.",
            reasoning_content: "t",
            tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "body" },
        {
            role: "user",
            content: [{ type: "text", text: "and this" }, { type: "image_url", image_url: { url: "data:image/png;base64,aVZCb3J3" } }],
        },
        { role: "assistant", content: "done" },
    ];
    const once = RT(corpus);
    assert.equal(once.length, corpus.length, `element count must survive the round trip (sent ${corpus.length}, got ${once.length})`);
});
