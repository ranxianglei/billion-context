import { test } from "node:test";
import assert from "node:assert/strict";
import {
  openaiToCore,
  coreToOpenai,
  type OpenAIRequestBody,
} from "../src/wire/openai.js";

// #8285 — the TRAE SOLO-style wire variant renames the assistant tool-call
// payload key `function` → `function_call` (dsh-providers-hub's TRAE adapter
// does `t.function_call = t.function; delete t.function`). The OpenAI codec
// used to read `tc.function.arguments` unguarded, so a declared `wire:"openai"`
// endpoint sending the variant crashed every request
// ("Cannot read properties of undefined (reading 'arguments')") and the body
// was forwarded uncompressed. These tests pin: (a) the variant parses without
// throwing, (b) the round-trip re-emits the SAME payload key the wire sent
// (wire fidelity), (c) the standard shape is untouched, (d) a tool call
// carrying neither key degrades instead of crashing.

function variantBody(): OpenAIRequestBody {
  return {
    model: "gpt-x",
    messages: [
      { role: "user", content: "run" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function_call: { name: "bash", arguments: '{"cmd":"ls"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "file-a\nfile-b" },
    ],
  };
}

function standardBody(): OpenAIRequestBody {
  return {
    model: "gpt-x",
    messages: [
      { role: "user", content: "run" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "bash", arguments: '{"cmd":"ls"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "file-a\nfile-b" },
    ],
  };
}

test("#8285: function_call variant parses without throwing", () => {
  const { msgs } = openaiToCore(variantBody());
  const call = msgs.find((m) => m.contentType === "tool-call");
  assert.ok(call, "tool-call core must be produced from the variant shape");
  assert.equal(call.toolName, "bash");
  assert.equal(call.text, '{"cmd":"ls"}');
  assert.equal(call.toolCallId, "call_1");
});

test("#8285: round-trip re-emits the function_call key (wire fidelity)", () => {
  const { msgs } = openaiToCore(variantBody());
  const rebuilt = coreToOpenai(msgs);
  const assistant = rebuilt.find((m) => m.role === "assistant");
  const tc = assistant?.tool_calls?.[0];
  assert.ok(tc, "rebuilt assistant message must carry the tool call");
  assert.equal(tc.id, "call_1");
  assert.equal(tc.type, "function");
  assert.ok(
    tc.function_call,
    "variant wire must rebuild under the function_call key, not function",
  );
  assert.equal(tc.function_call.name, "bash");
  assert.equal(tc.function_call.arguments, '{"cmd":"ls"}');
  assert.equal(
    tc.function,
    undefined,
    "the standard key must NOT appear when the wire sent the variant",
  );
});

test("#8285: standard shape round-trips byte-identically under `function`", () => {
  const { msgs } = openaiToCore(standardBody());
  const rebuilt = coreToOpenai(msgs);
  const tc = rebuilt.find((m) => m.role === "assistant")?.tool_calls?.[0];
  assert.ok(tc);
  assert.equal(tc.function?.name, "bash");
  assert.equal(tc.function?.arguments, '{"cmd":"ls"}');
  assert.equal(
    tc.function_call,
    undefined,
    "standard wire must NOT gain a function_call key (no regression)",
  );
});

test("#8285: toolName backfill onto role:tool results works for the variant", () => {
  const { msgs } = openaiToCore(variantBody());
  const result = msgs.find(
    (m) => m.contentType === "tool-result" && m.toolCallId === "call_1",
  );
  assert.ok(result, "paired tool result must exist");
  assert.equal(
    result.toolName,
    "bash",
    "the variant call's name must backfill onto its result",
  );
});

test("#8285: a tool call with neither key degrades instead of crashing", () => {
  const body: OpenAIRequestBody = {
    model: "gpt-x",
    messages: [
      { role: "user", content: "run" },
      {
        role: "assistant",
        content: null,
        // @ts-expect-error — deliberately malformed: no function, no function_call
        tool_calls: [{ id: "call_x", type: "function" }],
      },
    ],
  };
  const { msgs } = openaiToCore(body);
  const call = msgs.find((m) => m.contentType === "tool-call");
  assert.ok(call, "degenerate call still produces a core (no throw)");
  assert.equal(call.text, "");
  assert.equal(call.toolName, undefined);
  // Rebuild must also survive and fall back to the standard key.
  const rebuilt = coreToOpenai(msgs);
  const tc = rebuilt.find((m) => m.role === "assistant")?.tool_calls?.[0];
  assert.ok(tc);
  assert.equal(tc.function?.name, "unknown");
  assert.equal(tc.function?.arguments, "");
});

test("#8285: when both keys are present the standard `function` wins", () => {
  const body: OpenAIRequestBody = {
    model: "gpt-x",
    messages: [
      { role: "user", content: "run" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "standard", arguments: "{}" },
            function_call: { name: "variant", arguments: "{}" },
          },
        ],
      },
    ],
  };
  const { msgs } = openaiToCore(body);
  const call = msgs.find((m) => m.contentType === "tool-call");
  assert.equal(call.toolName, "standard");
  const rebuilt = coreToOpenai(msgs);
  const tc = rebuilt.find((m) => m.role === "assistant")?.tool_calls?.[0];
  assert.equal(tc.function?.name, "standard");
  assert.equal(tc.function_call, undefined);
});