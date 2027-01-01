// #9946: the nudge-decide side body must carry the SAME system carrier the
// main lane carries on openai/responses:
//   * openai  — systemToUser(core) + injectOpenaiSystem head (main :460-463)
//   * responses — systemToUser(core) + developer head message, no instructions
//   * "" systemText injects no head (flow-table truth: no system)
//   * anthropic side body is unchanged (system: systemText)
import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import { CONVERTERS } from "../src/server/lane-converters.ts";

const noopLog = () => {};
const sessionId = "s-9946";

const summaryCore = [
  { id: "acp_summary_b1", role: "system", contentType: "text", text: "folded summary" },
  { id: "u1", role: "user", contentType: "text", text: "hello" },
] as never;

function sideBody(protocol: "openai" | "responses" | "anthropic", systemText: string, core: unknown = []) {
  return CONVERTERS[protocol].buildDecideSideBody!({
    parsed: { model: "m", instructions: "raw instructions", messages: [{ role: "system", content: "raw" }] },
    core: core as never,
    tools: [],
    systemText,
    promptText: "decide?",
    maxTokens: 200,
    model: "m",
    strictEchoArmed: false,
    log: noopLog,
    sessionId,
  });
}

test("#9946 openai side body carries the head system and re-voices the summary carrier as user", () => {
  const body = sideBody("openai", "sys head", summaryCore);
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  assert.equal(messages[0]?.role, "system", "head system is the first message");
  assert.equal(messages[0]?.content, "sys head", "head system is byte-exact systemText");
  assert.equal(messages.filter((m) => m.role === "system" || m.role === "developer").length, 1, "no mid-history system/developer carrier");
  assert.ok(JSON.stringify(messages).includes("folded summary"), "the summary carrier survives as a user turn");
  assert.equal(messages[messages.length - 1]?.role, "user");
  assert.equal(messages[messages.length - 1]?.content, "decide?");
});

test("#9946 responses side body carries the developer head system, drops instructions, re-voices the summary carrier as user", () => {
  const body = sideBody("responses", "sys head", summaryCore);
  const input = body.input as Array<{ type?: string; role?: string; content?: unknown }>;
  assert.equal(input[0]?.role, "developer", "head system rides as the leading developer message");
  assert.equal(input[0]?.content, "sys head", "head system is byte-exact systemText");
  assert.equal(body.instructions, undefined, "top-level instructions stay deleted (no duplicate head)");
  assert.equal(input.filter((it) => it.role === "system" || it.role === "developer").length, 1, "no mid-history system/developer carrier");
  assert.ok(JSON.stringify(input).includes("folded summary"), "the summary carrier survives as a user turn");
  assert.equal(input[input.length - 1]?.role, "user");
  assert.equal(input[input.length - 1]?.content, "decide?");
});

test("#9946 empty systemText injects no head on openai/responses (no extra system message)", () => {
  const openai = sideBody("openai", "").messages as Array<{ role: string; content: unknown }>;
  assert.equal(openai.length, 1, "empty core + no system -> only the decision prompt");
  assert.equal(openai[0]?.role, "user");
  assert.equal(openai[0]?.content, "decide?");

  const responses = sideBody("responses", "").input as Array<{ role?: string; content?: unknown }>;
  assert.equal(responses.length, 1, "empty core + no system -> only the decision prompt");
  assert.equal(responses[0]?.role, "user");
  assert.equal(responses[0]?.content, "decide?");
});

test("#9946 anthropic side body is unchanged (system: systemText)", () => {
  const body = sideBody("anthropic", "sys head");
  assert.equal(body.system, "sys head");
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  assert.equal(messages[messages.length - 1]?.role, "user");
  assert.equal(messages[messages.length - 1]?.content, "decide?");
});
