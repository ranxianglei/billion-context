// #8098 — positional (non-verification) walkers. The client sends its msgids
// directly, aligned by position; the old content-fingerprint bails that
// shipped the incident turns without ids (truncated stream, client-side
// rewrite, unenumerated transform) are gone, and what still bails is
// structural only (leftover journal, exhausted pool, no-journal-source
// element). A residual misalignment is now caught LOUD on the server by
// the #8098 ledger gates instead of silently re-hashing the session.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
    laneMsgIdsForOpenAiWire,
    laneMsgIdsForResponsesWire,
    laneMsgIdsForWire,
} from "../src/agent/pi-msgids.js";

const mUser = (id: string, text: string) => ({ type: "message", id, message: { role: "user", content: text } });
const mAsst = (id: string, blocks: unknown[]) => ({ type: "message", id, message: { role: "assistant", content: blocks } });
const mTool = (id: string, callId: string) => ({ type: "message", id, message: { role: "toolResult", toolCallId: callId, content: [{ type: "text", text: "ok" }] } });
const txt = (t: string) => ({ type: "text", text: t });
const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });

// --- openai chat wire ---------------------------------------------------

test("#8098 openai: truncated stream — journal and wire both lack the last response → full stamp", () => {
    // The client never received the model's final response (the upstream
    // died mid-stream): its journal stops at the tool result, and so does
    // the wire it builds. No leftover, no exhaustion → every id ships.
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("working"), call("c1")]), mTool("t3", "c1"), mUser("u4", "go on")];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "working", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
        { role: "user", content: "go on" },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "t3", "u4"]);
});

test("#8098 openai: incident shape — same ids, every byte rewritten → full stamp", () => {
    const branch = [mUser("u1", "original question"), mAsst("a2", [txt("original answer")])];
    const wire = [
        { role: "user", content: "rewritten question" },
        { role: "assistant", content: "rewritten answer" },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2"]);
});

test("#8098 openai: journal entry the wire cannot explain (leftover) → bail", () => {
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("a")]), mTool("t3", "c1")];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
    ];
    assert.equal(laneMsgIdsForOpenAiWire(wire, branch), undefined);
});

test("#8098 openai: synthetic bridge (no journal source) → pool exhausts → bail", () => {
    const branch = [mUser("u1", "q")];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "I have processed the tool results." },
    ];
    assert.equal(laneMsgIdsForOpenAiWire(wire, branch), undefined);
});

test("#8098 openai: mid-history system message → bail", () => {
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("a")])];
    const wire = [
        { role: "user", content: "q" },
        { role: "system", content: "injected" },
        { role: "assistant", content: "a" },
    ];
    assert.equal(laneMsgIdsForOpenAiWire(wire, branch), undefined);
});

test("#8098 openai: leading system runs → bili-ps slots, rest stamped", () => {
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("a")])];
    const wire = [
        { role: "system", content: "base" },
        { role: "developer", content: "extra" },
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["bili-ps-0", "bili-ps-1", "u1", "a2"]);
});

// --- anthropic wire -----------------------------------------------------

test("#8098 anthropic: merged tool_result element stamps its K entries (K-id tail-slice contract)", () => {
    const branch = [mTool("t1", "c1"), mTool("t2", "c2")];
    const wire = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "a" }, { type: "tool_result", tool_use_id: "c2", content: "b" }] }];
    assert.deepEqual(laneMsgIdsForWire(wire, branch), ["t1", "t2"]);
});

test("#8098 anthropic: K-part element with a non-toolres entry in the pool → bail", () => {
    const branch = [mTool("t1", "c1"), mUser("u2", "q")];
    const wire = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "a" }, { type: "tool_result", tool_use_id: "c2", content: "b" }] }];
    assert.equal(laneMsgIdsForWire(wire, branch), undefined);
});

// --- responses wire -----------------------------------------------------

test("#8098 responses: one entry splits into message + K function_call items → fc budget rides the entry", () => {
    const branch = [
        mUser("u1", "q"),
        mAsst("a2", [txt("a"), call("c1"), call("c2")]),
        mTool("t3", "c1"),
        mTool("t4", "c2"),
        mUser("u5", "n"),
    ];
    const wire = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "a" }] },
        { type: "function_call", name: "read", call_id: "c1" },
        { type: "function_call", name: "read", call_id: "c2" },
        { type: "function_call_output", call_id: "c1", output: "a" },
        { type: "function_call_output", call_id: "c2", output: "b" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "n" }] },
    ];
    assert.deepEqual(laneMsgIdsForResponsesWire(wire, branch), ["u1", "a2", "a2", "a2", "t3", "t4", "u5"]);
});

test("#8098 responses: call-only assistant entry → first function_call consumes the entry", () => {
    const branch = [mAsst("a1", [call("c1")]), mTool("t2", "c1")];
    const wire = [
        { type: "function_call", name: "read", call_id: "c1" },
        { type: "function_call_output", call_id: "c1", output: "a" },
    ];
    assert.deepEqual(laneMsgIdsForResponsesWire(wire, branch), ["a1", "t2"]);
});

test("#8098 responses: reasoning item rides ONLY a signature-bearing entry", () => {
    const signed = mAsst("a1", [{ type: "thinking", thinking: "t", thinkingSignature: "sig" }]);
    const unsigned = mAsst("a2", [{ type: "thinking", thinking: "t" }]);
    assert.deepEqual(laneMsgIdsForResponsesWire([{ type: "reasoning", summary: [] }], [signed]), ["a1"]);
    assert.equal(laneMsgIdsForResponsesWire([{ type: "reasoning", summary: [] }], [unsigned]), undefined);
});

// --- dsh flat entries ---------------------------------------------------

test("#8098 dsh: flat host entries (no nested pi shape quirks) walk the openai wire", () => {
    const entries = [
        { type: "message", id: "d1", message: { role: "user", content: "q" } },
        { type: "message", id: "d2", message: { role: "assistant", content: "a" } },
    ];
    const wire = [{ role: "user", content: "q-changed" }, { role: "assistant", content: "a-changed" }];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, entries), ["d1", "d2"]);
});

// --- T1 review findings (regression) ------------------------------------

test("#8098 responses: signed thinking+text entry splits into reasoning+message items → bail (unstampable by design — both id channels reject duplicate ids; T1 review finding 2)", () => {
    // pi-stable-ai splits one signed assistant entry into a reasoning item
    // AND a message item. Two items for one journal entry can never map to
    // unique ids (coreAlignEnvelopeIds and validateMsgIds both reject
    // duplicates), so the lane bails — same as the fingerprint era. The
    // server's hard gates then decide the turn's fate; the session is never
    // silently re-hashed.
    const signed = mAsst("a1", [{ type: "thinking", thinking: "t", thinkingSignature: "sig" }, txt("ok")]);
    const wire = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] },
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    ];
    assert.equal(laneMsgIdsForResponsesWire(wire, [mUser("u1", "q"), signed]), undefined);
});

test("#8098 degen: a thinking-only assistant entry (no text, no tool call) produces NO candidate (the openai-completions converter skips it — the t1-final silent h_ rebase)", () => {
    // The field incident: a degenerate thinking-only entry left a leftover
    // candidate the wire could not explain → the OLD walker bailed → the
    // whole request rode without host msgids → the kernel content-hashed the
    // conversation → a stamped session re-based to h_ ids. The converter
    // (openai-completions.js: "skip assistant messages that have no content
    // and no tool calls" — thinking is not content) never emits such a
    // message, so the walker must not expect a candidate for it either.
    const degen = mAsst("d1", [{ type: "thinking", thinking: "only thinking here" }]);
    const branch = [mUser("u1", "q"), degen, mUser("u2", "next")];
    const wire = [{ role: "user", content: "q" }, { role: "user", content: "next" }];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "u2"]);
    // ...and the signed thinking-only case is the SAME shape (the signature
    // changes nothing about the converter's skip rule):
    const signedDegen = mAsst("d2", [{ type: "thinking", thinking: "only thinking", thinkingSignature: "sig" }]);
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, [mUser("u1", "q"), signedDegen, mUser("u2", "next")]), ["u1", "u2"]);
});

test("#8098 guards: a non-object wire element bails instead of throwing (T1 review finding 6)", () => {
    assert.equal(laneMsgIdsForOpenAiWire([{ role: "user", content: "q" }, null], [mUser("u1", "q")]), undefined);
    assert.equal(laneMsgIdsForResponsesWire([{ type: "message", role: "user", content: [{ type: "input_text", text: "q" }] }, 42], [mUser("u1", "q")]), undefined);
    assert.equal(laneMsgIdsForWire([{ role: "user", content: "q" }, "oops"], [mUser("u1", "q")]), undefined);
});
