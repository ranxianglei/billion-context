// #8812 — context_edit entries rewrite or remove an earlier model-visible
// entry. branchCandidates must mirror pi's buildSessionProjection and apply
// the latest edit per target before classifying candidates, otherwise the
// pool diverges from the outgoing wire and the lane bails.
import assert from "node:assert/strict";
import { test } from "node:test";

import { laneMsgIdsForOpenAiWire } from "../src/agent/pi-msgids.js";

const mUser = (id: string, content: unknown = "q") => ({
    type: "message",
    id,
    message: { role: "user", content },
});
const mAsst = (id: string, blocks: unknown[]) => ({
    type: "message",
    id,
    message: { role: "assistant", content: blocks },
});
const mTool = (id: string, callId: string) => ({
    type: "message",
    id,
    message: { role: "toolResult", toolCallId: callId, content: [{ type: "text", text: "ok" }] },
});
const edit = (id: string, targetId: string, replacement: unknown) => ({
    type: "context_edit",
    id,
    targetId,
    replacement,
});
const txt = (text: string) => ({ type: "text", text });
const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });

test("#8812 context_edit replacement:null omits target candidate", () => {
    const branch = [mUser("u1"), edit("e1", "u1", null), mAsst("a2", [txt("a")])];
    assert.deepEqual(laneMsgIdsForOpenAiWire([{ role: "assistant", content: "a" }], branch), ["a2"]);
});

test("#8812 context_edit rewrite removes tool call and its synthetic result", () => {
    const branch = [
        mUser("u1"),
        mAsst("a2", [txt("x"), call("c1")]),
        edit("e1", "a2", { content: [txt("y")] }),
        mUser("u4"),
    ];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "y" },
        { role: "user", content: "q" },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "u4"]);
});

test("#8812 context_edit rewrite to empty content drops openai assistant candidate", () => {
    const branch = [mUser("u1"), mAsst("a2", [txt("x")]), edit("e1", "a2", { content: [] }), mUser("u4")];
    const wire = [{ role: "user", content: "q" }, { role: "user", content: "q" }];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "u4"]);
});

test("#8812 context_edit omitted tool result still gets synthetic result", () => {
    const branch = [
        mUser("u1"),
        mAsst("a2", [txt("x"), call("c1")]),
        mTool("t3", "c1"),
        edit("e1", "t3", null),
        mUser("u4"),
    ];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "x", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "No result provided" },
        { role: "user", content: "q" },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "a2-sr0", "u4"]);
});

test("#8812 context_edit latest edit wins", () => {
    const removeLast = [mUser("u1"), edit("e1", "u1", { content: "changed" }), edit("e2", "u1", null), mAsst("a2", [txt("a")])];
    assert.deepEqual(laneMsgIdsForOpenAiWire([{ role: "assistant", content: "a" }], removeLast), ["a2"]);
    const restoreLast = [mUser("u1"), edit("e1", "u1", null), edit("e2", "u1", { content: "changed" }), mAsst("a2", [txt("a")])];
    assert.deepEqual(
        laneMsgIdsForOpenAiWire([{ role: "user", content: "changed" }, { role: "assistant", content: "a" }], restoreLast),
        ["u1", "a2"],
    );
});

test("#8812 context_edit custom_message rewritten to empty is dropped", () => {
    const branch = [
        { type: "custom_message", id: "cm1", content: "hi" },
        edit("e1", "cm1", { content: [] }),
        mAsst("a2", [txt("a")]),
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire([{ role: "assistant", content: "a" }], branch), ["a2"]);
});
