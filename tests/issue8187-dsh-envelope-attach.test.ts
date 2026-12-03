/**
 * #8187 P1: dsh openai-wire envelope attach — the client-side attach path
 * (attachDshEnvelope in src/agent/dsh-native.ts) that replaces the legacy
 * biliMsgIds stamp with the minimal x_bili_env body when the turn
 * qualifies. The state machine (ack tracking, create/append shaping,
 * malformed-disable) lives in envelope-client.ts and is pinned by
 * tests/envelope-client.test.ts — these tests pin the DSH-specific
 * attach: the openai-only gate, the lead-system skip, the minimal-body
 * contract (no vendor messages, no biliMsgIds), and the bail matrix.
 *
 * The shared envelopeClient instance (envelope-shared.ts) is used, so each
 * test uses a UNIQUE sid to avoid cross-test ack leakage.
 */
import assert from "node:assert";
import { test } from "node:test";
import { _attachDshEnvelopeForTest as attach } from "../src/agent/dsh-native.js";
import { envelopeClient } from "../src/agent/envelope-shared.js";
import type { EnvPayload } from "../src/agent/envelope-client.js";

// dsh host messages = pi-ai Message shape (id added by the host).
const sys = (content: string) => ({ id: "s0", role: "system", content, timestamp: 1 });
const user = (id: string, content: string | unknown[]) => ({ id, role: "user", content, timestamp: 1 });
const text = (t: string) => ({ type: "text", text: t });
const oai = (messages: unknown[]): Record<string, unknown> => ({ model: "fake-model", messages });
// attach() returns Record<string, unknown> | undefined — the x_bili_env field
// is typed unknown; cast once per assertion site to the payload shape.
const envOf = (b: Record<string, unknown>): EnvPayload => b["x_bili_env"] as EnvPayload;

test("openai: leading system + conversation → minimal body (x_bili_env + x_bili_system, NO messages/biliMsgIds)", () => {
    const wire = oai([
        { role: "system", content: "S" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
    ]);
    const host = [sys("S"), user("u1", "hello"), { id: "a1", role: "assistant", content: [text("hi")], timestamp: 1 }];
    const ids = ["u1", "a1"];
    const body = attach(wire, "sid-attach-1", ids);
    assert.notStrictEqual(body, undefined);
    // The envelope + the system + the model scalar are present.
    assert.deepStrictEqual(body!.x_bili_env, { v: 1, cmd: "create", entries: [
        { id: "u1", msg: { role: "user", content: "hello" } },
        { id: "a1", msg: { role: "assistant", content: "hi" } },
    ] });
    assert.strictEqual(body!.x_bili_system, "S");
    assert.strictEqual(body!.model, "fake-model");
    // The vendor messages array + the legacy biliMsgIds field are GONE.
    assert.ok(!("messages" in body!));
    assert.ok(!("biliMsgIds" in body!));
});

test("openai: no leading system → minimal body without x_bili_system", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "user", content: "b" }]);
    const host = [user("u1", "a"), user("u2", "b")];
    const body = attach(wire, "sid-attach-2", ["u1", "u2"]);
    assert.notStrictEqual(body, undefined);
    assert.ok(!("x_bili_system" in body!));
    assert.strictEqual(envOf(body!).cmd, "create");
    assert.strictEqual(envOf(body!).entries.length, 2);
    assert.ok(!("messages" in body!));
});

test("non-openai wire (anthropic) → undefined (legacy biliMsgIds path)", () => {
    const wire = { model: "fake-model", max_tokens: 100, system: "S", messages: [{ role: "user", content: "hi" }] };
    assert.strictEqual(attach(wire, "sid-attach-3", ["u1"]), undefined);
});

test("non-openai wire (responses) → undefined", () => {
    const wire = { model: "fake-model", input: [{ role: "user", content: "hi" }] };
    assert.strictEqual(attach(wire, "sid-attach-4", ["u1"]), undefined);
});

test("length mismatch (ids vs non-system wire) → undefined", () => {
    const wire = oai([{ role: "system", content: "S" }, { role: "user", content: "a" }, { role: "user", content: "b" }]);
    // ids has 1 entry but the non-system wire has 2 elements.
    assert.strictEqual(attach(wire, "sid-attach-5", ["u1"]), undefined);
});

test("empty non-system wire → undefined", () => {
    const wire = oai([{ role: "system", content: "S" }]);
    assert.strictEqual(attach(wire, "sid-attach-6", []), undefined);
});

test("exotic system (tool-bearing, uncarriable) → undefined (keep full body)", () => {
    // A system message whose content is NOT plain text (a tool-bearing
    // system) — extractSystemContent returns "" → bail.
    const wire = oai([
        { role: "system", content: [{ type: "tool", tool: "x" }] },
        { role: "user", content: "a" },
    ]);
    assert.strictEqual(attach(wire, "sid-attach-7", ["u1"]), undefined);
});

test("append after a 200 + x-bili-ack (shared instance state, anchor mid-branch)", () => {
    const sid = "sid-attach-8";
    // Turn 1: a 3-entry branch (so the ack anchor sits mid-branch on turn 2,
    // not at index 0 — index 0 has no prefix proof and re-creates).
    const wire1 = oai([
        { role: "system", content: "S" },
        { role: "user", content: "a" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "b" },
    ]);
    const body1 = attach(wire1, sid, ["u1", "a1", "u2"]);
    assert.notStrictEqual(body1, undefined);
    assert.strictEqual(envOf(body1!).cmd, "create");
    // The server acks the tail: 200 + x-bili-ack "<seq>,<count>". The anchor
    // is the last entry the client sent (u2).
    envelopeClient.noteResponse(sid, 200, { "x-bili-ack": "1,3" });
    // Turn 2: the branch grew by one (a2). The anchor (u2) is at index 2
    // (mid-branch) → append (anchorId + only the new tail).
    const wire2 = oai([
        { role: "system", content: "S" },
        { role: "user", content: "a" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "b" },
        { role: "assistant", content: "yo" },
    ]);
    const body2 = attach(wire2, sid, ["u1", "a1", "u2", "a2"]);
    assert.notStrictEqual(body2, undefined);
    assert.strictEqual(envOf(body2!).cmd, "append");
    assert.strictEqual(envOf(body2!).anchorId, "u2");
    assert.deepStrictEqual(envOf(body2!).entries, [{ id: "a2", msg: { role: "assistant", content: "yo" } }]);
});

test("400 + envelope_malformed → sid permanently disabled (subsequent attach → undefined)", () => {
    const sid = "sid-attach-9";
    const wire1 = oai([{ role: "system", content: "S" }, { role: "user", content: "a" }]);
    const body1 = attach(wire1, sid, ["u1"]);
    assert.notStrictEqual(body1, undefined);
    // The server rejects the payload as malformed (version skew).
    envelopeClient.noteResponse(sid, 400, { "x-bili-env-fault": "envelope_malformed" });
    // Subsequent turns: the sid is disabled → attach bails (legacy path).
    const wire2 = oai([{ role: "system", content: "S" }, { role: "user", content: "a" }, { role: "assistant", content: "hi" }]);
    assert.strictEqual(attach(wire2, sid, ["u1", "a1"]), undefined);
});

test("minimal body keeps the vendor scalars (tools / tool_choice / temperature)", () => {
    const wire = oai([
        { role: "system", content: "S" },
        { role: "user", content: "a" },
    ]);
    wire.tools = [{ type: "function", function: { name: "f", parameters: {} } }];
    wire.tool_choice = "auto";
    wire.temperature = 0.7;
    wire.stream = true;
    const body = attach(wire, "sid-attach-10", ["u1"]);
    assert.notStrictEqual(body, undefined);
    assert.deepStrictEqual(body!.tools, wire.tools);
    assert.strictEqual(body!.tool_choice, "auto");
    assert.strictEqual(body!.temperature, 0.7);
    assert.strictEqual(body!.stream, true);
    assert.ok(!("messages" in body!));
});
