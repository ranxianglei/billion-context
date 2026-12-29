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