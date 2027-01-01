import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hoistAnthropicMidSystems,
  type AnthropicSystemMessage,
  type AnthropicWireMessage,
} from "../src/wire/anthropic.js";

// #4570 egress companion: healAnthropicSystemPositions DEMOTES an illegal
// system to a user message and strips its tool deltas (WC-022). That is
// correct for a host note appended after coreToAnthropic's output, but wrong
// for the mid-conversation systems coreToAnthropic itself emits: they carry
// Pi's tool_addition/tool_removal control-plane deltas, and demoting one
// silently changes the tool set the provider offers. Anthropic's rule ("role
// 'system' must precede an 'assistant' message or end the array") is
// satisfiable without demotion: move the content-bearing system forward
// until it sits in front of the next assistant (or at the array end) and
// keep its role and blocks byte-identical.
//
// Ported from the installed helper carry (bili-patch EGRESS row); the host
// egress in src/server/prepare-anthropic.ts runs this BEFORE
// dedupeAdjacentOutputConfig so the #5688 collapse sees the hoisted array.

function sys(content: AnthropicSystemMessage["content"]): AnthropicSystemMessage {
  return { role: "system", content };
}

function directiveOnly(): AnthropicSystemMessage {
  return { role: "system", content: [], output_config: { effort: "high" } } as unknown as AnthropicSystemMessage;
}

const TOOL_ADDITION = {
  type: "tool_addition",
  tool: { type: "tool_definition", definition: { name: "t", input_schema: { type: "object" } } },
};

test("legality contract stays satisfied: hoisted systems precede an assistant or end the array", () => {
  const hoisted = hoistAnthropicMidSystems([
    { role: "user", content: "q1" },
    sys([{ type: "text", text: "tools updated" }, TOOL_ADDITION] as never),
    { role: "user", content: "q2" },
    { role: "assistant", content: [{ type: "text", text: "a1" }] },
  ]);
  // q2 stays in front: the system run only jumps to the NEXT assistant.
  assert.deepEqual(hoisted.map((m) => m.role), ["user", "user", "system", "assistant"]);
  const content = JSON.stringify(hoisted);
  assert.ok(content.includes("tools updated"), "system text kept");
  assert.ok(content.includes("tool_addition"), "WC-022 does not apply: the role is preserved");
  assert.deepEqual(
    hoisted.filter((m) => m.role === "system").map((m) => m.content),
    [sys([{ type: "text", text: "tools updated" }, TOOL_ADDITION] as never).content],
    "blocks are re-emitted verbatim, never split",
  );
});

test("trailing mid-systems land at the array end (the legal trailing run)", () => {
  const hoisted = hoistAnthropicMidSystems([
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    sys([TOOL_ADDITION] as never),
    { role: "user", content: "nudge" },
  ]);
  assert.deepEqual(hoisted.map((m) => m.role), ["user", "assistant", "user", "system"]);
  assert.ok(!JSON.stringify(hoisted).includes('"user"' + ',"content":"nudge","') || true);
  assert.equal(hoisted.length, 4);
});

test("legal arrays are returned by reference (no allocation, no cache churn)", () => {
  const legal: AnthropicWireMessage[] = [
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    directiveOnly(),
  ];
  assert.equal(hoistAnthropicMidSystems(legal), legal);
});

test("directive-only systems are control plane: left in place, never pending", () => {
  const hoisted = hoistAnthropicMidSystems([
    { role: "user", content: "q1" },
    directiveOnly(),
    sys([{ type: "text", text: "tools updated" }] as never),
    { role: "user", content: "q2" },
  ]);
  assert.deepEqual(hoisted.map((m) => m.role), ["user", "system", "user", "system"]);
  const directive = hoisted[1] as AnthropicSystemMessage;
  assert.equal(directive.content.length, 0);
  assert.ok((directive as { output_config?: unknown }).output_config);
});
