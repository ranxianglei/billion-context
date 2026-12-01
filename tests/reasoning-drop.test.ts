import { test } from "node:test";
import assert from "node:assert/strict";
import { dropCompressReasoning, resolveReasoningDrop, DEFAULT_COMPRESS_REASONING, type CompressReasoningConfig } from "../src/reasoning-drop.ts";
import { mergeCompress } from "../src/compress-settings.ts";
import type { BiliMessage } from "acp-kernel/wire";
import { openaiToCore, coreToOpenai, type OpenAIRequestBody } from "acp-kernel/wire";
import { planReasoningDrop, applyReasoningDrop } from "../src/server.ts";

const R = (text: string, id = "r"): BiliMessage => ({ id, role: "assistant", contentType: "reasoning", text });
const CALL = (toolName = "compress", toolCallId = "t1"): BiliMessage => ({ id: "c", role: "assistant", contentType: "tool-call", toolName, toolCallId, text: "{}" });
const RESULT = (toolCallId = "t1"): BiliMessage => ({ id: "res", role: "user", contentType: "tool-result", toolName: "compress", toolCallId, text: "ok" });
const USER = (text = "hi"): BiliMessage => ({ id: "u", role: "user", contentType: "text", text });
const TEXT = (text = "hm"): BiliMessage => ({ id: "txt", role: "assistant", contentType: "text", text });

test("default: drops oversized reasoning run before a closed compress call", () => {
    const msgs = [R("x".repeat(3000)), CALL(), RESULT(), USER("next")];
    const out = dropCompressReasoning(msgs);
    assert.equal(out.length, 3);
    assert.ok(!out.some((m) => m.contentType === "reasoning"));
    assert.ok(out.some((m) => m.contentType === "tool-call" && m.toolName === "compress"));
});

test("#348 twin: closes WITHOUT any user message — assistant continuation is round evidence", () => {
    const msgs = [R("x".repeat(3000)), CALL(), RESULT(), TEXT("carrying on"), CALL("bash", "t2")];
    const out = dropCompressReasoning(msgs);
    assert.equal(out.length, 4);
    assert.ok(!out.some((m) => m.contentType === "reasoning"));
});

test("in flight: result still the last message → never touched", () => {
    const msgs = [USER("q"), R("x".repeat(3000)), CALL(), RESULT()];
    assert.equal(dropCompressReasoning(msgs).length, 4);
});

test("result pending (call without any result) → never touched", () => {
    const msgs = [R("x".repeat(3000)), CALL(), TEXT("next round already started")];
    assert.equal(dropCompressReasoning(msgs).length, 3);
});

test("result for a different toolCallId does not close the round", () => {
    const msgs = [R("x".repeat(3000)), CALL("compress", "a"), RESULT("b"), USER("next")];
    assert.equal(dropCompressReasoning(msgs).length, 4);
});

test("result BEFORE the call does not close the round", () => {
    const msgs = [RESULT(), R("x".repeat(3000)), CALL("compress", "t1"), USER("next")];
    assert.equal(dropCompressReasoning(msgs).length, 4);
});

test("small reasoning survives the default threshold", () => {
    const msgs = [R("x".repeat(1000)), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(msgs).length, 4);
});

test("exactly-threshold reasoning is kept (strictly-greater gate)", () => {
    const msgs = [R("x".repeat(DEFAULT_COMPRESS_REASONING.threshold)), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(msgs).length, 4);
});

test("only compress calls select the drop — other tool calls keep their reasoning", () => {
    const msgs = [R("x".repeat(3000)), CALL("read", "t1"), RESULT("t1"), USER("next")];
    assert.ok(dropCompressReasoning(msgs).some((m) => m.contentType === "reasoning"));
});

test("multi-message reasoning run is summed before the gate", () => {
    const msgs = [R("x".repeat(1200), "a"), R("y".repeat(1200), "b"), CALL(), RESULT(), USER("next")];
    const out = dropCompressReasoning(msgs);
    assert.equal(out.length, 3);
    assert.ok(!out.some((m) => m.contentType === "reasoning"));
});

test("non-contiguous reasoning is not attributed to the compress call", () => {
    const msgs = [R("x".repeat(1200)), TEXT(), R("y".repeat(1200)), CALL(), RESULT(), USER("next")];
    const out = dropCompressReasoning(msgs);
    assert.equal(out.length, 6);
});

// A compress turn arrives as [reasoning][assistant text][compress call][result] on
// every wire (openai order: reasoning → text → tool_calls): the text core sits
// between the run and the call and used to hide the whole run from the drop.
test("assistant text between the reasoning and the compress call does not hide the run", () => {
    const msgs = [USER("q"), R("x".repeat(3000), "r1"), TEXT("folding now"), CALL(), RESULT(), USER("next")];
    const out = dropCompressReasoning(msgs);
    assert.deepEqual(out.map((m) => `${m.role}:${m.contentType}`), ["user:text", "assistant:text", "assistant:tool-call", "user:tool-result", "user:text"]);
    assert.ok(out.some((m) => m.role === "assistant" && m.text === "folding now"));
});

test("only the reasoning inside the compress turn is attributed — an earlier round's run survives", () => {
    const msgs = [USER("q"), R("x".repeat(3000), "r1"), CALL("bash", "t0"), RESULT("t0"), R("y".repeat(3000), "r2"), TEXT("folding now"), CALL(), RESULT(), USER("next")];
    const out = dropCompressReasoning(msgs);
    assert.ok(out.some((m) => m.id === "r1"));
    assert.ok(!out.some((m) => m.id === "r2"));
});

test("negative: a user message between the reasoning and the call is not stepped over", () => {
    const msgs = [R("x".repeat(3000)), USER("interjection"), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(msgs).length, 5);
});

test("negative: a closed tool round between the reasoning and the compress call ends the turn", () => {
    const msgs = [R("x".repeat(3000)), CALL("bash", "t0"), RESULT("t0"), TEXT("folding now"), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(msgs).length, 7);
});

test("size gate is unchanged with assistant text in between (strictly greater)", () => {
    const at = [R("x".repeat(DEFAULT_COMPRESS_REASONING.threshold)), TEXT("hm"), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(at).length, 5);
    const over = [R("x".repeat(DEFAULT_COMPRESS_REASONING.threshold + 1)), TEXT("hm"), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(over).length, 4);
});

test("in flight with assistant text in between: result still the last message → never touched", () => {
    const msgs = [USER("q"), R("x".repeat(3000)), TEXT("hm"), CALL(), RESULT()];
    assert.equal(dropCompressReasoning(msgs).length, 5);
});

test("the run is still not summed across an earlier turn's text core", () => {
    const msgs = [R("x".repeat(1200), "r1"), TEXT("answer"), R("y".repeat(1200), "r2"), TEXT("folding now"), CALL(), RESULT(), USER("next")];
    const out = dropCompressReasoning(msgs);
    assert.equal(out.length, 7);
    assert.ok(out.some((m) => m.id === "r1") && out.some((m) => m.id === "r2"));
});

test("tail:on steps over assistant text cores the same way", () => {
    const msgs = [USER("q"), R("x".repeat(3000), "r"), TEXT("part one"), TEXT("part two"), USER("next")];
    const out = dropCompressReasoning(msgs, { tail: true });
    assert.ok(!out.some((m) => m.id === "r"));
    assert.equal(out.filter((m) => m.role === "assistant" && m.contentType === "text").length, 2);
});

test("threshold 0 drops any non-empty run", () => {
    const msgs = [R("tiny"), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(msgs, { threshold: 0 }).length, 3);
});

test("drop:false is a kill-switch", () => {
    const msgs = [R("x".repeat(3000)), CALL(), RESULT(), USER("next")];
    assert.equal(dropCompressReasoning(msgs, { drop: false }).length, 4);
});

test("purity: the input array is never mutated", () => {
    const msgs = [R("x".repeat(3000)), CALL(), RESULT(), USER("next")];
    const snapshot = JSON.stringify(msgs);
    dropCompressReasoning(msgs);
    assert.equal(JSON.stringify(msgs), snapshot);
});

test("idempotence: a second pass changes nothing", () => {
    const msgs = [R("x".repeat(3000)), CALL(), RESULT(), USER("next")];
    const once = dropCompressReasoning(msgs);
    assert.equal(dropCompressReasoning(once).length, once.length);
});

test("resolveReasoningDrop: defaults, validation, and passthrough", () => {
    assert.deepEqual(resolveReasoningDrop(undefined), { drop: true, threshold: 2048, tail: false });
    assert.deepEqual(resolveReasoningDrop({}), { drop: true, threshold: 2048, tail: false });
    assert.deepEqual(resolveReasoningDrop({ drop: false, threshold: 0 }), { drop: false, threshold: 0, tail: false });
    assert.deepEqual(resolveReasoningDrop({ threshold: -3 }), { drop: true, threshold: 2048, tail: false });
    assert.deepEqual(resolveReasoningDrop({ threshold: 512.9 }), { drop: true, threshold: 512, tail: false });
    assert.deepEqual(resolveReasoningDrop({ tail: true }), { drop: true, threshold: 2048, tail: true });
    assert.deepEqual(resolveReasoningDrop({ tail: "yes" as unknown as boolean }), { drop: true, threshold: 2048, tail: false });
});

// ---- (#7144 follow-up) tail scope: any closed round, not only compress turns ----

test("tail:off (default) keeps non-compress closed rounds' reasoning", () => {
    const msgs = [R("x".repeat(3000)), CALL("read", "t1"), RESULT("t1"), USER("next")];
    assert.ok(dropCompressReasoning(msgs).some((m) => m.contentType === "reasoning"));
});

test("tail:on drops a closed non-compress tool-call round's reasoning", () => {
    const msgs = [R("x".repeat(3000)), CALL("read", "t1"), RESULT("t1"), USER("next")];
    const out = dropCompressReasoning(msgs, { tail: true });
    assert.equal(out.length, 3);
    assert.ok(!out.some((m) => m.contentType === "reasoning"));
});

test("tail:on drops a closed assistant text round's reasoning", () => {
    const msgs = [R("x".repeat(3000), "r1"), TEXT("final answer"), USER("next q")];
    const out = dropCompressReasoning(msgs, { tail: true });
    assert.equal(out.length, 2);
    assert.ok(!out.some((m) => m.contentType === "reasoning"));
});

test("tail:on in-flight call (no result) is never touched", () => {
    const msgs = [R("x".repeat(3000)), CALL("read", "t1"), TEXT("next round already started")];
    assert.equal(dropCompressReasoning(msgs, { tail: true }).length, 3);
});

test("tail:on result still the last message is never touched", () => {
    const msgs = [USER("q"), R("x".repeat(3000)), CALL("read", "t1"), RESULT("t1")];
    assert.equal(dropCompressReasoning(msgs, { tail: true }).length, 4);
});

test("tail:on text turn that IS the last message is never touched (active round)", () => {
    const msgs = [R("x".repeat(3000)), TEXT("answering...")];
    assert.equal(dropCompressReasoning(msgs, { tail: true }).length, 2);
});

test("tail:on respects the threshold gate (strictly greater)", () => {
    const keep = [R("x".repeat(2048)), CALL("read", "t1"), RESULT("t1"), USER("n")];
    assert.equal(dropCompressReasoning(keep, { tail: true }).length, 4);
    const drop = [R("x".repeat(2049)), CALL("read", "t1"), RESULT("t1"), USER("n")];
    assert.equal(dropCompressReasoning(drop, { tail: true }).length, 3);
});

test("tail:on drop:false kill-switch disables both scopes", () => {
    const msgs = [R("x".repeat(3000), "r1"), CALL(), RESULT(), R("y".repeat(3000), "r2"), CALL("bash", "t2"), RESULT("t2"), USER("n")];
    assert.equal(dropCompressReasoning(msgs, { drop: false, tail: true }).length, 7);
});

test("tail:on closed agentic chain without any user message", () => {
    const msgs = [
        R("a".repeat(3000), "r1"), CALL("read", "c1"), RESULT("c1"),
        R("b".repeat(3000), "r2"), CALL("bash", "c2"), RESULT("c2"),
        R("c".repeat(3000), "r3"), CALL("bash", "c3"),
    ];
    const out = dropCompressReasoning(msgs, { tail: true });
    // r1, r2 dropped (closed rounds); r3 kept (in-flight c3): 8 - 2 = 6
    assert.equal(out.length, 6);
    assert.ok(out.some((m) => m.id === "r3"));
    assert.ok(!out.some((m) => m.id === "r1" || m.id === "r2"));
});

test("tail:on idempotence and purity", () => {
    const msgs = [R("x".repeat(3000), "r1"), CALL("read", "t1"), RESULT("t1"), TEXT("more"), R("y".repeat(3000), "r2"), TEXT("end"), USER("n")];
    const once = dropCompressReasoning(msgs, { tail: true });
    assert.equal(dropCompressReasoning(once, { tail: true }).length, once.length);
    assert.equal(msgs.length, 7);
});

test("multiple closed compress rounds all get stripped (distinct toolCallIds)", () => {
    const msgs = [
        R("a".repeat(3000), "r1"), CALL("compress", "c1"), RESULT("c1"),
        R("b".repeat(3000), "r2"), CALL("compress", "c2"), RESULT("c2"),
        USER("next"),
    ];
    const out = dropCompressReasoning(msgs);
    assert.equal(out.length, 5);
    assert.ok(!out.some((m) => m.contentType === "reasoning"));
});

test("multiple agentic compress rounds close without any user message", () => {
    const msgs = [
        R("a".repeat(3000), "r1"), CALL("compress", "c1"), RESULT("c1"),
        R("b".repeat(3000), "r2"), CALL("compress", "c2"), RESULT("c2"),
        CALL("bash", "t9"),
    ];
    const out = dropCompressReasoning(msgs);
    assert.equal(out.length, 5);
    assert.ok(!out.some((m) => m.contentType === "reasoning"));
});

// Field shape (opencode host, qwen model): a compress turn is ONE assistant wire
// message = long reasoning_content + a few chars of content + the compress
// tool_call. 29 such closed turns were re-sent whole (≈40K tokens per
// request) because the content part sat between the reasoning and the call.
test("openai wire: [reasoning_content][content][compress tool_call] loses only its reasoning once the round closed", () => {
    const compressCall = { id: "call_2", type: "function" as const, function: { name: "compress", arguments: JSON.stringify({ content: "m00001–m00061 topic\nsummary" }) } };
    const readTurn: OpenAIRequestBody["messages"][number] = { role: "assistant", content: "reading", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] };
    const readResult: OpenAIRequestBody["messages"][number] = { role: "tool", tool_call_id: "call_1", content: "file" };
    const compressResult: OpenAIRequestBody["messages"][number] = { role: "tool", tool_call_id: "call_2", content: "[Compressed m00001 → m00061 → 1 block(s), ~38472 tokens saved.]" };
    const body: OpenAIRequestBody = {
        model: "m",
        messages: [
            { role: "system", content: "sys" },
            { role: "user", content: "do the task" },
            readTurn,
            readResult,
            { role: "assistant", reasoning_content: "x".repeat(3707), content: "folding now", tool_calls: [compressCall] },
            compressResult,
            { role: "assistant", content: "done" },
        ],
    };
    const { msgs } = openaiToCore(body);
    const lines: string[] = [];
    const plan = planReasoningDrop(msgs, undefined, false);
    const out = applyReasoningDrop(msgs, plan, (_level, msg) => lines.push(msg), "s1");
    assert.equal(plan.size, 1);
    assert.match(lines.join("\n"), /compress-reasoning: dropped 1 reasoning message\(s\) from closed compress turns/);
    assert.equal(out.filter((m) => m.contentType === "reasoning").length, 0);
    const wire = coreToOpenai(out);
    const turn = wire.find((m) => m.tool_calls?.some((t) => t.id === "call_2"));
    assert.equal(turn?.reasoning_content, undefined);
    assert.equal(turn?.content, "folding now");
    assert.deepEqual(turn?.tool_calls, [compressCall]);
    assert.deepEqual(wire.find((m) => m.tool_calls?.some((t) => t.id === "call_1")), readTurn);
    assert.deepEqual(wire.filter((m) => m.role === "tool"), [readResult, compressResult]);
    assert.deepEqual(wire.at(-1), body.messages.at(-1));
});

test("mergeCompress merges reasoning sub-field-wise across levels", () => {
    assert.deepEqual(mergeCompress({ reasoning: { threshold: 1024 } }, undefined, { reasoning: { drop: false } }).reasoning, { threshold: 1024, drop: false });
    assert.equal(mergeCompress(undefined, undefined, undefined).reasoning, undefined);
    assert.deepEqual(mergeCompress({ reasoning: { threshold: 100 } }, { reasoning: { threshold: 200 } }, undefined).reasoning, { threshold: 200 });
    assert.deepEqual(mergeCompress({ reasoning: { drop: true } }, undefined, { reasoning: { tail: true } }).reasoning, { drop: true, tail: true });
});

test("empty input and empty config short-circuit", () => {
    assert.deepEqual(dropCompressReasoning([]), []);
    const cfg: CompressReasoningConfig = {};
    assert.equal(dropCompressReasoning([R("x"), CALL(), RESULT(), USER()], cfg).length, 4);
});
