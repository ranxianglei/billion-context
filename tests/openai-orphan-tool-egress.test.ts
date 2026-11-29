import { test } from "node:test";
import assert from "node:assert/strict";
import { dropOrphanedOpenaiToolResults } from "../src/util.ts";

// #7960: a stale fastpath seed (or any view bug) can render a `role:"tool"`
// result whose tool_call_id matches no preceding assistant tool_calls —
// upstream rejects the orphan with 400 ("Messages with role 'tool' must be a
// response to a preceding message with 'tool_calls'"). The egress guard drops
// the orphan; a legal view is a no-op.

type WireMsg = { role: string; content?: unknown; tool_call_id?: string; tool_calls?: Array<{ id?: string; type?: string; function?: { name: string; arguments: string } }> };

test("egress: orphaned tool result (no preceding tool_calls) is dropped", () => {
    const msgs: WireMsg[] = [
        { role: "user", content: "hi" },
        { role: "tool", content: "orphan result", tool_call_id: "call_00_orphan" },
    ];
    const out = dropOrphanedOpenaiToolResults(msgs);
    assert.equal(out.length, 1);
    assert.equal(out[0]?.role, "user");
});

test("egress: legal tool result (preceding assistant tool_calls) is kept", () => {
    const msgs: WireMsg[] = [
        { role: "user", content: "weather?" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_00_w", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", content: "72F", tool_call_id: "call_00_w" },
    ];
    const out = dropOrphanedOpenaiToolResults(msgs);
    assert.equal(out.length, 3, "all three kept");
    assert.equal(out[2]?.role, "tool");
    assert.equal(out[2]?.tool_call_id, "call_00_w");
});

test("egress: tool result with missing/empty tool_call_id is dropped", () => {
    const msgs: WireMsg[] = [
        { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", content: "no id" },
        { role: "tool", content: "empty id", tool_call_id: "" },
    ];
    const out = dropOrphanedOpenaiToolResults(msgs);
    assert.equal(out.length, 1, "both no-id tool results dropped");
    assert.equal(out[0]?.role, "assistant");
});

test("egress: multiple calls, only the unmatched result dropped", () => {
    const msgs: WireMsg[] = [
        { role: "assistant", content: "", tool_calls: [
            { id: "call_a", type: "function", function: { name: "a", arguments: "{}" } },
            { id: "call_b", type: "function", function: { name: "b", arguments: "{}" } },
        ] },
        { role: "tool", content: "A", tool_call_id: "call_a" },
        { role: "tool", content: "B", tool_call_id: "call_b" },
        { role: "tool", content: "C", tool_call_id: "call_c" },
    ];
    const out = dropOrphanedOpenaiToolResults(msgs);
    assert.equal(out.length, 3, "call_c result dropped, a+b kept");
    assert.deepEqual(out.map((m) => m.role), ["assistant", "tool", "tool"]);
});

test("egress: tool_calls declared AFTER a tool result do not satisfy it (order matters)", () => {
    const msgs: WireMsg[] = [
        { role: "tool", content: "early", tool_call_id: "call_late" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_late", type: "function", function: { name: "f", arguments: "{}" } }] },
    ];
    const out = dropOrphanedOpenaiToolResults(msgs);
    assert.equal(out.length, 1, "the tool result precedes its call → orphan");
    assert.equal(out[0]?.role, "assistant");
});

test("egress: no-op for a fully legal view (plugin-mode agent history)", () => {
    const msgs: WireMsg[] = [
        { role: "system", content: "you are helpful" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", content: "ok", tool_call_id: "call_1" },
        { role: "assistant", content: "done" },
    ];
    const out = dropOrphanedOpenaiToolResults(msgs);
    assert.equal(out.length, msgs.length, "nothing dropped");
    assert.deepEqual(out.map((m) => m.role), msgs.map((m) => m.role));
});

test("egress: empty list stays empty", () => {
    assert.deepEqual(dropOrphanedOpenaiToolResults([]), []);
});

// The #7960 repro shape: the stale fastpath seed carries the one-shot
// injection at the slot where the host now put the assistant tool-call, so the
// rendered view is  … user(injection) → tool(result)  with the call missing.
// The guard drops the orphaned result; the model loses the result but the
// request is legal (no 400).
test("egress: #7960 repro — stale-seed view (injection + orphaned tool) drops the result", () => {
    const msgs: WireMsg[] = [
        { role: "user", content: "pi-lens one-shot injection (623 chars…)" },
        { role: "tool", content: "tool result for call_00_WdLKh", tool_call_id: "call_00_WdLKh" },
    ];
    const logs: string[] = [];
    const out = dropOrphanedOpenaiToolResults(msgs, (level, msg) => { logs.push(`${level}: ${msg}`); }, "test-session");
    assert.equal(out.length, 1, "orphaned tool result dropped");
    assert.equal(out[0]?.role, "user");
    assert.equal(logs.length, 1, "one warn logged");
    assert.match(logs[0] ?? "", /orphaned role:"tool"/);
    assert.match(logs[0] ?? "", /call_00_WdLKh/);
});
