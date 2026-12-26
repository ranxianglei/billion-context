// #9436 review-fix pins: the decide side-body strip on both wires.
//
// What this file pins (PR #9445 review fixes, both reviewers
// approve-with-minor-fixes):
// - the responses buildDecideSideBody lost the stripDecisionReasoningFields
//   call the old prepare-responses.ts carried (#3004 mechanism: a host
//   top-level `reasoning` knob rides {...parsed} into the decision side
//   call and burns its 200-token budget on reasoning mass -> empty verdict
//   -> dead round). Restored here; pinned below.
// - the openai buildDecideSideBody strip (pre-existing since the #9174
//   rewrite) pinned here too, so both wires' decide side bodies are covered.
//
// Why there is NO e2e pin for the decide-side strict-echo mirror
// (lane-run.ts): the whole nudge-decide e2e family is red on a clean
// baseline in this environment - tests/nudge-model-decided.test.ts is 0/4
// on upstream master (f12b71017, verified by checking out the baseline
// commit) because the kernel's compression funnel reports zero compressible
// ranges (pendingT1=0) for any history size (probed up to 320k chars), so
// the tier-1 decide nudge never arms and the side call never fires. That
// breakage predates and is unrelated to this PR. The mirror wiring therefore
// ships with the coverage reviewer-2 accepted as the alternative to an e2e
// case: the mirror calls the exact same two normalize functions
// (normalizeStrictEchoReasoning / normalizeStrictEchoResponsesInput) as the
// main repair, which IS e2e-pinned by tests/loop-strict-echo.test.ts,
// tests/loop-strict-echo-responses.test.ts, tests/reasoning-echo-400.test.ts
// and tests/strict-echo-model-criterion.test.ts (69 assertions green), plus
// the library's own unit tests in tests/reasoning-echo.test.ts (63 green).
import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import { CONVERTERS } from "../src/server/lane-converters.ts";

test("#9436: responses buildDecideSideBody strips the host's top-level reasoning knob (#3004 reconnect)", () => {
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
  });
  assert.equal(sideBody.reasoning, undefined, "the top-level reasoning knob must not ride into the decision side call");
  assert.equal(sideBody.max_output_tokens, 200);
  assert.equal(sideBody.stream, false);
  const input = sideBody.input as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(input), "input is an array");
  assert.equal(input.length, 1, "empty core + prompt -> a single prompt item");
  assert.equal(input[0].role, "user");
  assert.equal(input[0].content, "decide?");
});

test("#9436: openai buildDecideSideBody strips the host's top-level reasoning knobs (pre-existing strip, now pinned)", () => {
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
  });
  assert.equal(sideBody.reasoning_effort, undefined, "reasoning_effort must not ride into the decision side call");
  assert.equal(sideBody.reasoning, undefined, "reasoning must not ride into the decision side call");
  assert.equal(sideBody.thinking, undefined, "thinking must not ride into the decision side call");
  assert.equal(sideBody.max_tokens, 200);
  assert.equal(sideBody.stream, false);
  const messages = sideBody.messages as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(messages), "messages is an array");
  assert.equal(messages.length, 1, "empty core + prompt -> a single prompt message");
  assert.equal(messages[0].role, "user");
  assert.equal(messages[0].content, "decide?");
});
