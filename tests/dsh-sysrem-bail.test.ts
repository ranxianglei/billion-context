/**
 * Root-cause repro + fix pin for the dsh-responses egress_identity gate failure
 * (#26 / #8552 family).
 *
 * dsh injects runtime-context / skill / time-context reminders as USER-ROLE
 * `<system-reminder>` wire items that are *injected context, not necessarily
 * conversation messages* (see @deepseek-ai/dsh docs: config-catalog "sends each
 * as a user message wrapped in <system-reminder>", skills.md "durable user-role
 * <system-reminder>", time-context-reminder "so the model reads the reading as
 * injected context rather than user input"). The runtime-context snapshot is
 * ABSENT from `options.messages` (the store the resolver pairs against), so the
 * old positional walk found no candidate for it → null slot → all-or-nothing
 * bail → NO client ids → h_ content-hash fallback → the #8452 egress_identity
 * gate rejects the whole turn (400) and bricks the lane.
 *
 * Fix: an injected <system-reminder> user item is a candidate-aware "inj" slot —
 * it consumes a user candidate when one sits at the walk head (a durable carrier
 * that IS a store message: skill-catalog #2419 / instruction-baseline #2447),
 * else it stamps a derived `bilisrv-` id (a wire-only injection: the dsh
 * runtime-context snapshot). It never bails. These tests pin the mechanism
 * against the REAL resolver (no re-implementation).
 */
import assert from "node:assert";
import { test } from "node:test";
import { _envelopeMsgIdsForTest as resolve } from "../src/agent/dsh-native.js";

const sys = (content: string) => ({ id: "s0", role: "system", content, timestamp: 1 });
const user = (id: string, content: string) => ({ id, role: "user", content, timestamp: 1 });

// The captured dsh-responses conversation wire: a leading developer system item,
// the real user task, then an injected runtime-context <system-reminder> as a
// SECOND user-role item.
const reminderWire = {
    model: "fake-model",
    input: [
        { type: "message", role: "developer", content: "SYS" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "task" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "<system-reminder>runtime-context</system-reminder>" }] },
    ],
};

test("fix: wire-only <system-reminder> (absent from the store) → derived bilisrv id, no bail", () => {
    const host = [sys("SYS"), user("u1", "task")];
    const ids = resolve(reminderWire, host);
    assert.ok(Array.isArray(ids), "must not bail when the reminder is a wire-only injection");
    assert.deepStrictEqual(ids[0], "u1", "the real user message keeps its store id");
    assert.match(ids[1], /^bilisrv-[0-9a-f]{24}$/, "the reminder stamps a derived stable id");
});

test("control: the SAME wire pairs when the reminder is a store message (durable carrier)", () => {
    const host = [sys("SYS"), user("u1", "task"), user("u2", "<system-reminder>runtime-context</system-reminder>")];
    const ids = resolve(reminderWire, host);
    assert.ok(Array.isArray(ids), "must not bail when the store carries the reminder");
    assert.deepStrictEqual(ids, ["u1", "u2"], "the durable carrier consumes its own candidate");
});

test("guard: an ordinary user message is still a hard norm slot (no regression)", () => {
    const wire = {
        model: "fake-model",
        input: [
            { type: "message", role: "developer", content: "SYS" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
        ],
    };
    const ids = resolve(wire, [sys("SYS"), user("u1", "hello")]);
    assert.deepStrictEqual(ids, ["u1"]);
});

// issue-26 turn-2+ shape: an assistant entry that carries BOTH unsigned
// thinking (a reasoning item) AND tool calls (function_call items). The
// reasoning item consumes the assistant candidate and stamps its id; the
// function_call items used to re-stamp that SAME id via the fc budget, so the
// assistant id appeared N+1 times → coreAlignEnvelopeIds' uniqueness floor
// refused the whole envelope → the turn degraded to h_ → the #8452 egress gate
// rejected it (the dsh-responses red). Fix: continuation fc items get a derived
// unique id instead of colliding with the owner's stamp.
test("fix: reasoning + multiple function_calls → no duplicate ids, no bail (issue-26)", () => {
    const host = [
        sys("SYS"),
        user("u1", "task"),
        user("u2", "<system-reminder>runtime-context</system-reminder>"),
        {
            id: "a1",
            role: "assistant",
            content: [
                { type: "reasoning", text: "thinking" },
                { type: "tool-call", id: "call1", name: "f1" },
                { type: "tool-call", id: "call2", name: "f2" },
                { type: "tool-call", id: "call3", name: "f3" },
            ],
            timestamp: 1,
        },
        { id: "t1", role: "tool", content: "r1", toolCallId: "call1", timestamp: 1 },
        { id: "t2", role: "tool", content: "r2", toolCallId: "call2", timestamp: 1 },
        { id: "t3", role: "tool", content: "r3", toolCallId: "call3", timestamp: 1 },
    ];
    const wire = {
        model: "fake-model",
        input: [
            { type: "message", role: "developer", content: "SYS" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "task" }] },
            { type: "message", role: "user", content: [{ type: "input_text", text: "<system-reminder>runtime-context</system-reminder>" }] },
            { type: "reasoning", id: "rs1", summary: [] },
            { type: "function_call", call_id: "call1", name: "f1", arguments: "{}" },
            { type: "function_call", call_id: "call2", name: "f2", arguments: "{}" },
            { type: "function_call", call_id: "call3", name: "f3", arguments: "{}" },
            { type: "function_call_output", call_id: "call1", output: "r1" },
            { type: "function_call_output", call_id: "call2", output: "r2" },
            { type: "function_call_output", call_id: "call3", output: "r3" },
        ],
    };
    const ids = resolve(wire, host);
    assert.ok(Array.isArray(ids), "must not bail on reasoning + multiple function_calls");
    assert.strictEqual(ids[0], "u1", "the real user message keeps its store id");
    assert.strictEqual(ids[1], "u2", "the durable reminder carrier keeps its store id");
    assert.strictEqual(ids[2], "a1", "the reasoning item stamps the assistant's store id");
    for (let i = 3; i <= 5; i++) {
        assert.match(ids[i], /^bilisrv-[0-9a-f]{24}$/, `continuation fc item ${i} gets a derived unique id`);
    }
    assert.strictEqual(ids[6], "t1");
    assert.strictEqual(ids[7], "t2");
    assert.strictEqual(ids[8], "t3");
    assert.strictEqual(new Set(ids).size, ids.length, "no duplicate ids");
});

// issue-26 FINAL-ANSWER shape: the responses converter splits one assistant
// entry's thinking+text into a `reasoning` item followed by a `message`
// (role=assistant) item. The reasoning consumes the asst candidate; the
// trailing text message used to classify norm:1:asst and demand a SECOND asst
// candidate that does not exist → null slot → the whole turn bailed to h_ →
// the #8452 egress gate rejected it (the dsh-responses red; diagnostics
// nulls@=[13] on every request wire >= 15). Fix: a message item immediately
// following a reasoning item is the SAME assistant entry → derived stable id.
test("fix: final answer reasoning + assistant message → message gets derived id, no bail (issue-26)", () => {
    const host = [
        sys("SYS"),
        user("u1", "task"),
        {
            id: "a1",
            role: "assistant",
            content: [
                { type: "reasoning", text: "thinking" },
                { type: "text", text: "final answer" },
            ],
            timestamp: 1,
        },
    ];
    const wire = {
        model: "fake-model",
        input: [
            { type: "message", role: "developer", content: "SYS" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "task" }] },
            { type: "reasoning", id: "rs1", summary: [] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "final answer" }] },
        ],
    };
    const ids = resolve(wire, host);
    assert.ok(Array.isArray(ids), "must not bail on the final answer (reasoning + assistant message)");
    assert.strictEqual(ids[0], "u1", "the real user message keeps its store id");
    assert.strictEqual(ids[1], "a1", "the reasoning item stamps the assistant's store id");
    assert.match(ids[2], /^bilisrv-[0-9a-f]{24}$/, "the final-answer message gets a derived id (no second asst candidate demanded)");
    assert.strictEqual(new Set(ids).size, ids.length, "no duplicate ids");
});