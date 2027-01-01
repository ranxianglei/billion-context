// #9436 review-fix pins: the decide side-body repair + strip on both wires.
//
// What this file pins (PR #9445 review fixes, both reviewers
// approve-with-minor-fixes):
//
// 1. The strict-echo MIRROR on both decide side bodies (#762/#1479): the
//    decision side call shares the main request's upstream, so it must carry
//    the same conversation-array repair the main toWire path applies. Pinned
//    at the converter level (direct buildDecideSideBody calls) rather than
//    e2e, because the nudge-decide e2e family is red on a clean baseline in
//    this environment (tests/nudge-model-decided.test.ts is 0/4 on upstream
//    master f12b71017: the kernel compression funnel reports zero
//    compressible ranges for any history size, so the tier-1 decide nudge
//    never arms and the side call never fires). That breakage predates and is
//    unrelated to this PR. The main repair itself IS e2e-pinned by
//    tests/loop-strict-echo.test.ts, tests/loop-strict-echo-responses.test.ts,
//    tests/reasoning-echo-400.test.ts and
//    tests/strict-echo-model-criterion.test.ts, and the mirror calls the exact
//    same two normalize functions.
//
// 2. The #3004 strip on both decide side bodies: a host top-level reasoning
//    knob riding the spread {...parsed} into the decision side call burns its
//    small output budget on reasoning mass, emptying the verdict and killing
//    the round. The responses strip was lost in the #9174 rewrite (the old
//    prepare-responses.ts carried it); restored and pinned here. The openai
//    strip (pre-existing since the #9174 rewrite) is pinned too.
import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import { openaiToCore, responsesToCore } from "acp-kernel/wire";
import { CONVERTERS } from "../src/server/lane-converters.ts";

// A client history whose assistant tool-call turn carries NO reasoning_content
// - the exact shape that earns a strict-echo upstream's 400 (#762).
const toolCallWireBody = {
  model: "deepseek-v4-flash",
  messages: [
    { role: "user", content: "check the weather" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "tc-c1", type: "function", function: { name: "get_weather", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "tc-c1", content: "sunny" },
  ],
};

const collectLogs = () => {
  const lines: string[] = [];
  return { log: (_level: string, msg: string) => { lines.push(msg); }, lines };
};

test("#9436: openai decide mirror injects the blank strict-echo token on the side body tool-call turn (#762)", () => {
  const { msgs: core } = openaiToCore(toolCallWireBody as never);
  const { log, lines } = collectLogs();
  const sideBody = CONVERTERS.openai.buildDecideSideBody!({
    parsed: { model: "deepseek-v4-flash" },
    core,
    tools: [],
    systemText: "sys",
    promptText: "decide?",
    maxTokens: 200,
    model: "deepseek-v4-flash",
    strictEchoArmed: true,
    log,
    sessionId: "mirror-openai",
  });
  const messages = sideBody.messages as Array<Record<string, unknown>>;
  const assistant = messages.find(
    (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && (m.tool_calls as unknown[]).length > 0,
  );
  assert.ok(assistant, "the assistant tool-call turn survives into the side body");
  assert.equal(assistant.reasoning_content, "", "the mirror injects the blank strict-echo token the upstream demands");
  assert.ok(
    lines.some((l) => l.includes("injected blank reasoning_content")),
    "the repair logs its diagnostic line (proves the mirror fired, not the codec)",
  );
});

test("#9436: responses decide mirror injects a blank reasoning item before the orphan tool-call run (#1479)", () => {
  // The Responses wire repair is gated on at least one reasoning item existing
  // anywhere in the input (normalizeStrictEchoResponsesInput leaves non-thinking
  // sessions untouched). So build a realistic thinking-mode history: a PRIOR
  // reasoning turn, kept apart from the orphan run by a user message (so the two
  // do not merge into one run), then the current orphan tool-call run. Routed
  // through responsesToCore so the prior reasoning survives the round trip as a
  // raw sidecar that coreToResponses re-emits verbatim.
  const responsesWireBody = {
    model: "deepseek-v4-flash",
    input: [
      { type: "reasoning", summary: [{ type: "summary_text", text: "pondering the weather" }] },
      { type: "message", role: "user", content: "check the weather" },
      { type: "function_call", call_id: "tc-c1", name: "get_weather", arguments: "{}" },
      { type: "function_call_output", call_id: "tc-c1", output: "sunny" },
    ],
  };
  const { msgs: core } = responsesToCore(responsesWireBody as never);
  const { log, lines } = collectLogs();
  const sideBody = CONVERTERS.responses.buildDecideSideBody!({
    parsed: { model: "deepseek-v4-flash" },
    core,
    tools: [],
    systemText: "sys",
    promptText: "decide?",
    maxTokens: 200,
    model: "deepseek-v4-flash",
    strictEchoArmed: true,
    log,
    sessionId: "mirror-responses",
  });
  const input = sideBody.input as Array<Record<string, unknown>>;
  const fcIndex = input.findIndex((it) => it.type === "function_call");
  assert.ok(fcIndex > 0, "the tool-call run survives into the side body");
  const before = input[fcIndex - 1] as { type: string; content?: unknown; summary?: Array<{ text?: string }> };
  assert.equal(before.type, "reasoning", "a blank reasoning item is injected before the run missing its echo");
  assert.equal(before.content, undefined, "the injected item carries no content");
  assert.ok(
    Array.isArray(before.summary) && before.summary.every((s) => (s.text ?? "").trim() === ""),
    "the injected reasoning item is a blank reasoning summary",
  );
  assert.ok(lines.some((l) => l.includes("injected")), "the repair logs its diagnostic line");
});

test("#9436: responses buildDecideSideBody strips the host top-level reasoning knob (#3004 reconnect)", () => {
  const { log } = collectLogs();
  const sideBody = CONVERTERS.responses.buildDecideSideBody!({
    parsed: {
      model: "deepseek-v4-flash",
      reasoning: { effort: "high", summary: "auto" },
      input: [{ type: "message", role: "user", content: "q" }],
    },
    core: [],
    tools: [],
    systemText: "sys",
    promptText: "decide?",
    maxTokens: 200,
    model: "deepseek-v4-flash",
    strictEchoArmed: false,
    log,
    sessionId: "mirror-strip-responses",
  });
  assert.equal(sideBody.reasoning, undefined, "the top-level reasoning knob must not ride into the decision side call");
  assert.equal(sideBody.max_output_tokens, 200);
  assert.equal(sideBody.stream, false);
  const input = sideBody.input as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(input), "input is an array");
  assert.equal(input.length, 2, "#9946: head system + prompt");
  assert.equal(input[0].role, "developer");
  assert.equal(input[0].content, "sys");
  assert.equal(input[1].role, "user");
  assert.equal(input[1].content, "decide?");
});

test("#9436: openai buildDecideSideBody strips the host top-level reasoning knobs (pre-existing strip, now pinned)", () => {
  const { log } = collectLogs();
  const sideBody = CONVERTERS.openai.buildDecideSideBody!({
    parsed: {
      model: "gpt-test",
      reasoning_effort: "high",
      reasoning: { effort: "high" },
      thinking: { type: "enabled" },
      messages: [{ role: "user", content: "q" }],
    },
    core: [],
    tools: [],
    systemText: "sys",
    promptText: "decide?",
    maxTokens: 200,
    model: "gpt-test",
    strictEchoArmed: false,
    log,
    sessionId: "mirror-strip-openai",
  });
  assert.equal(sideBody.reasoning_effort, undefined, "reasoning_effort must not ride into the decision side call");
  assert.equal(sideBody.reasoning, undefined, "reasoning must not ride into the decision side call");
  assert.equal(sideBody.thinking, undefined, "thinking must not ride into the decision side call");
  assert.equal(sideBody.max_tokens, 200);
  assert.equal(sideBody.stream, false);
  const messages = sideBody.messages as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(messages), "messages is an array");
  assert.equal(messages.length, 2, "#9946: head system + prompt");
  assert.equal(messages[0].role, "system");
  assert.equal(messages[0].content, "sys");
  assert.equal(messages[1].role, "user");
  assert.equal(messages[1].content, "decide?");
});
