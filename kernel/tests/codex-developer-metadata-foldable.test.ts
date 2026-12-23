import assert from "node:assert/strict";
import test from "node:test";
import { hasUnrecoverableMediaPayload } from "../src/protected.js";
import type { CoreMessage } from "../src/types.js";

test("Codex plain-text developer items with benign envelope metadata are foldable", () => {
  const codexDevMsg = {
    id: "dev_1",
    role: "system",
    contentType: "text",
    text: "<permissions instructions>sandbox policy</permissions instructions>",
    rawResponsesItem: {
      type: "message",
      role: "developer",
      id: "msg_dev_001",
      status: "completed",
      phase: "commentary",
      internal_chat_message_metadata_passthrough: { source: "codex_cli", turn: 42 },
      content: [
        {
          type: "input_text",
          text: "<permissions instructions>sandbox policy</permissions instructions>",
          annotations: [],
        },
      ],
    },
  } as unknown as CoreMessage;

  assert.equal(hasUnrecoverableMediaPayload(codexDevMsg), false);
});

test("Responses system/developer items with control-plane keys or non-empty annotations remain protected", () => {
  const withTools = {
    id: "dev_tools",
    role: "system",
    contentType: "text",
    text: "declares extra tools",
    rawResponsesItem: {
      type: "message",
      role: "developer",
      tools: [{ type: "function", name: "extra_tool" }],
      content: [{ type: "input_text", text: "declares extra tools" }],
    },
  } as unknown as CoreMessage;

  const withOutputConfig = {
    id: "dev_cfg",
    role: "system",
    contentType: "text",
    text: "config",
    rawResponsesItem: {
      type: "message",
      role: "system",
      output_config: { format: { type: "json_object" } },
      content: "config",
    },
  } as unknown as CoreMessage;

  const withNonEmptyAnnotations = {
    id: "dev_ann",
    role: "system",
    contentType: "text",
    text: "cited",
    rawResponsesItem: {
      type: "message",
      role: "developer",
      content: [{ type: "output_text", text: "cited", annotations: [{ type: "file_citation" }] }],
    },
  } as unknown as CoreMessage;

  assert.equal(hasUnrecoverableMediaPayload(withTools), true);
  assert.equal(hasUnrecoverableMediaPayload(withOutputConfig), true);
  assert.equal(hasUnrecoverableMediaPayload(withNonEmptyAnnotations), true);
});
