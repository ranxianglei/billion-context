import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig } from "../src/config.js";
import { truncateLargeToolOutputs } from "../src/truncate-tools.js";
import {
  coreToResponses,
  responsesToCore,
  type ResponseInputItem,
} from "../src/wire/responses.js";

// #8888: the responses draft (patchResponsesInput) is retired — the kernel-view
// rebuild (coreToResponses) is the only wire path, so the parallel patch
// assertions these tests used to carry are gone; the coreToResponses side was
// already asserting the same expectations.
test("#8003: standalone notifications retain their absent call ID on the kernel-view rebuild", () => {
  for (const name of ["shell_completion", "worker_completion"]) {
    const notification: ResponseInputItem = {
      type: "function_call_output",
      id: "fco_notification",
      name,
      namespace: "notifications",
      output: "Completed background work.",
    };
    const projection = responsesToCore({ input: [notification] });
    for (const text of [notification.output, "Rewritten completion summary."]) {
      const messages = projection.msgs.map((message) => ({
        ...message,
        text: String(text),
      }));
      const expected = [{ ...notification, output: text }];
      assert.deepEqual(coreToResponses(messages), expected);
    }
    assert.equal(Object.hasOwn(notification, "call_id"), false);
    assert.equal(notification.output, "Completed background work.");
  }
});

test("#8003: truncating a standalone completion never manufactures a call ID", () => {
  const notification: ResponseInputItem = {
    type: "function_call_output",
    name: "shell_completion",
    namespace: "notifications",
    output: "background evidence ".repeat(500),
  };
  const projection = responsesToCore({ input: [notification] });
  const truncated = truncateLargeToolOutputs(
    projection.msgs,
    20_000,
    defaultConfig(10_000),
    (text) => Math.ceil(text.length / 4),
    { protectRecentMessages: 0 },
  );
  assert.equal(truncated.truncatedCount, 1);
  const output = truncated.messages[0]!.text!;
  assert.ok(output.includes("[truncated for context space]"));
  assert.ok(output.length < String(notification.output).length);
  const expected = [{ ...notification, output }];
  assert.deepEqual(coreToResponses(truncated.messages), expected);
});

test("#8003: paired function and custom tool output IDs survive text rewrites", () => {
  for (const custom of [false, true]) {
    const input: ResponseInputItem[] = [
      {
        type: custom ? "custom_tool_call" : "function_call",
        call_id: "call_existing",
        name: "run",
        ...(custom ? { input: "run" } : { arguments: "{}" }),
      },
      {
        type: custom ? "custom_tool_call_output" : "function_call_output",
        call_id: "call_existing",
        output: "Original result.",
      },
    ];
    const projection = responsesToCore({ input });
    const messages = projection.msgs.map((message) =>
      message.role === "tool" ? { ...message, text: "Short result." } : message,
    );
    for (const output of [coreToResponses(messages, projection.customToolCallIds)]) {
      assert.ok(Array.isArray(output));
      assert.equal(output[1]!.call_id, "call_existing");
      assert.equal(output[1]!.type, input[1]!.type);
      if (!custom) assert.equal(output[1]!.output, "Short result.");
    }
  }
});
