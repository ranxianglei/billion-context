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
    const ids = laneMsgIdsForResponsesWire(wire, branch)!;
    assert.deepEqual(ids.slice(0, 2), ["u1", "a2"]);
    assert.match(ids[2], /^bilisrv-[0-9a-f]{24}$/);
    assert.match(ids[3], /^bilisrv-[0-9a-f]{24}$/);
    assert.deepEqual(ids.slice(4), ["t3", "t4", "u5"]);
    assert.equal(new Set(ids).size, ids.length);
});

test("#8098 responses: call-only assistant entry → first function_call consumes the entry", () => {
    const branch = [mAsst("a1", [call("c1")]), mTool("t2", "c1")];
    const wire = [
        { type: "function_call", name: "read", call_id: "c1" },
        { type: "function_call_output", call_id: "c1", output: "a" },
    ];
    assert.deepEqual(laneMsgIdsForResponsesWire(wire, branch), ["a1", "t2"]);
});

// #8552 follow-up: pairing is positional now (the needSig signature gate is
// gone — it false-positived on models emitting unsigned thinking). The
// unsigned case still bails, but STRUCTURALLY: an unsigned thinking-only
// entry yields no candidate under keepSigned, so the pool is exhausted. The
// assertions stand; the mechanism changed.
test("#8098 responses: reasoning item stamps the positional candidate; unsigned thinking-only entry → no candidate (structural bail)", () => {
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

test("#8098 responses: signed thinking+text entry splits into reasoning+message items → message rides a derived id, no bail (issue-26 / #IR-CB fcx)", () => {
    // pi-stable-ai splits one signed assistant entry into a reasoning item
    // AND a message item. The #8098 era bailed here ("two items for one
    // journal entry can never map to unique ids; T1 review finding 2"), but
    // that bail is exactly what the #8452 egress gate then rejects — the turn
    // degrades to h_ and bricks the dsh-responses lane (issue-26). The #IR-CB
    // srv / fc-continuation contract gives the trailing message a DERIVED
    // stable id (unique per item, content-stable, NOT a re-hash): the entry
    // stamps once (reasoning → a1) and the message rides its own derived id —
    // no duplicate, no bail, no silent re-hash.
    const signed = mAsst("a1", [{ type: "thinking", thinking: "t", thinkingSignature: "sig" }, txt("ok")]);
    const wire = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] },
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    ];
    const ids = laneMsgIdsForResponsesWire(wire, [mUser("u1", "q"), signed]);
    assert.ok(Array.isArray(ids), "must not bail — the trailing message rides a derived id");
    assert.strictEqual(ids[0], "u1", "the user message keeps its store id");
    assert.strictEqual(ids[1], "a1", "the reasoning stamps the assistant's store id");
    assert.match(ids[2], /^bilisrv-[0-9a-f]{24}$/, "the trailing message gets a derived stable id");
    assert.strictEqual(new Set(ids).size, ids.length, "no duplicate ids");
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

// --- #8452-restart: pi mid-turn kill leaves an orphaned toolCall ------------
// pi's transformMessages synthesizes a "No result provided" toolResult for any
// assistant toolCall with no journal toolResult (pi-ai transform-messages.js:
// 125-184). The wire carries it; the candidate pool must too, or the walk bails
// the whole turn to h_ (a hard 400 under #8452 — the restart lane's P0/P1/P2).

const mAsstStop = (id: string, blocks: unknown[], stopReason: string) => ({
    type: "message", id, message: { role: "assistant", content: blocks, stopReason },
});
const asstCall = (id: string) => ({ role: "assistant", content: "working", tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }] });
const toolEl = (id: string, content = "ok") => ({ role: "tool", tool_call_id: id, content });

test("#8452-restart openai: orphaned toolCall at branch end (host killed mid-tool) → synthetic toolres rides a derived id, no bail", () => {
    // Journal: user + assistant(toolCall c1) with NO toolResult (kill mid-turn).
    // Wire: pi synthesized the tool result → [user, assistant, tool].
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("working"), call("c1")])];
    const wire = [
        { role: "user", content: "q" },
        asstCall("c1"),
        toolEl("c1", "No result provided"),
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "a2-sr0"]);
});

test("#8452-restart openai: orphaned toolCall before the resume user turn → synthetic slot sits between them", () => {
    // Resume appends a fresh user message after the orphaned turn.
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("working"), call("c1")]), mUser("u3", "Reply with the single word DONE.")];
    const wire = [
        { role: "user", content: "q" },
        asstCall("c1"),
        toolEl("c1", "No result provided"),
        { role: "user", content: "Reply with the single word DONE." },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "a2-sr0", "u3"]);
});

test("#8452-restart openai: a journal toolResult fulfills the call → NO synthetic slot (control)", () => {
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("working"), call("c1")]), mTool("t3", "c1")];
    const wire = [
        { role: "user", content: "q" },
        asstCall("c1"),
        toolEl("c1", "ok"),
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "t3"]);
});

test("#8452-restart openai: two toolCalls, one answered one orphaned → only the orphan synthesizes, ordinal preserved", () => {
    // c1 answered by t3; c2 orphaned. pi order: assistant, tool(c1), tool(synth c2).
    const branch = [mUser("u1", "q"), mAsst("a2", [call("c1"), call("c2")]), mTool("t3", "c1")];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "", tool_calls: [
            { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
            { id: "c2", type: "function", function: { name: "read", arguments: "{}" } },
        ] },
        toolEl("c1", "ok"),
        toolEl("c2", "No result provided"),
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "t3", "a2-sr1"]);
});

test("#8452-restart openai: errored/aborted assistant is skipped by pi → no candidate AND no synthetic for its calls", () => {
    // pi transform-messages.js:159-160 skips error/aborted assistants entirely;
    // their toolCalls are never tracked, so no synthetic result is synthesized.
    const branch = [mUser("u1", "q"), mAsstStop("a2", [call("c1")], "aborted"), mUser("u3", "n")];
    const wire = [
        { role: "user", content: "q" },
        { role: "user", content: "n" },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "u3"]);
});

test("#8452-restart responses: orphaned toolCall → function_call_output rides the derived synthetic id", () => {
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("a"), call("c1")])];
    const wire = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "a" }] },
        { type: "function_call", name: "read", call_id: "c1" },
        { type: "function_call_output", call_id: "c1", output: "No result provided" },
    ];
    const ids = laneMsgIdsForResponsesWire(wire, branch)!;
    assert.deepEqual(ids.slice(0, 2), ["u1", "a2"]);
    assert.match(ids[2], /^bilisrv-[0-9a-f]{24}$/);
    assert.match(ids[3], /^a2-sr0$/);
    assert.equal(new Set(ids).size, ids.length);
});

test("#8452-restart anthropic: orphaned toolCall → merged tool_result element stamps the derived synthetic id", () => {
    // Full resumed wire (pi replays the whole branch): user → assistant(tool_use)
    // → user(tool_result synthesized by pi for the orphaned call). The walker
    // maps user→u1, assistant→a2, and the synthesized tool_result rides the
    // derived id (a2-sr0) instead of bailing to "no ids" (→ h_ → #8452 400).
    const branch = [mUser("u1", "q"), mAsst("a2", [call("c1")])];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "No result provided" }] },
    ];
    assert.deepEqual(laneMsgIdsForWire(wire, branch), ["u1", "a2", "a2-sr0"]);
});
