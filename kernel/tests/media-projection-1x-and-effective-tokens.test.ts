import assert from "node:assert/strict";
import test from "node:test";
import { countMessageTokens } from "../src/tokenize.js";
import {
  effectiveMessageChars,
  effectiveMessageTokens,
  estimateMessageMediaMass,
  extractImageMedia,
  isPlainTextMidHistorySystemItem,
} from "../src/media.js";
import { extractMediaRefs, hasRefRecoverableMediaPayload } from "../src/media-refs.js";
import { responsesToCore } from "../src/wire/responses.js";
import { anthropicToCore } from "../src/wire/anthropic.js";

const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("1x MediaProjection retains a single base64 sidecar carrier across wire codecs while effectiveMessageTokens meters vision mass", () => {
  const { msgs: respMsgs } = responsesToCore({
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: `data:image/png;base64,${PNG_1X1_B64}` }],
      },
    ],
  });
  assert.equal(respMsgs.length, 1);
  const rm = respMsgs[0]!;
  assert.equal((rm as unknown as { imageBase64?: unknown }).imageBase64, undefined, "no duplicate top-level imageBase64 copy");
  const media = extractImageMedia(rm);
  assert.equal(media.length, 1);
  assert.equal(media[0]!.kind, "inline");
  assert.equal(media[0]!.base64, PNG_1X1_B64);

  const textOnly = countMessageTokens(rm);
  const effective = effectiveMessageTokens(rm);
  const mass = estimateMessageMediaMass(rm);
  assert.ok(mass.tokens >= 255, `expected vision tile tokens >= 255, got ${mass.tokens}`);
  assert.equal(effective, textOnly + mass.tokens, "countMessageTokens stays pure text while effectiveMessageTokens adds vision mass");
  assert.ok(effectiveMessageChars(rm) >= mass.tokens * 4);

  const { msgs: refMsgs } = responsesToCore({
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: "https://cdn.example.com/static/yacht.png" }],
      },
    ],
  });
  assert.equal(hasRefRecoverableMediaPayload(refMsgs[0]!), true);
  assert.deepEqual(extractMediaRefs(refMsgs[0]!), ["https://cdn.example.com/static/yacht.png"]);

  const { msgs: anthMsgs } = anthropicToCore({
    messages: [
      {
        role: "user",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1_B64 } }],
      },
    ],
  });
  assert.equal(anthMsgs.length, 1);
  assert.equal((anthMsgs[0] as unknown as { imageBase64?: unknown }).imageBase64, undefined);
  assert.equal(extractImageMedia(anthMsgs[0]!)[0]!.base64, PNG_1X1_B64);
});

test("isPlainTextMidHistorySystemItem permits benign Codex developer metadata including { turn_id }", () => {
  assert.equal(
    isPlainTextMidHistorySystemItem(
      {
        type: "message",
        role: "developer",
        id: "msg_1",
        metadata: { turn_id: "01a2a6de-603e-7573-8b10-630ab52b63f4" },
        internal_chat_message_metadata_passthrough: { turn_id: "01a2a6de-603e-7573-8b10-630ab52b63f4" },
        content: [{ type: "input_text", text: "<skills_instructions>ok</skills_instructions>" }],
      },
      "responses",
    ),
    true,
  );
  assert.equal(
    isPlainTextMidHistorySystemItem(
      {
        type: "message",
        role: "developer",
        metadata: { turn_id: "01a2a6de-603e-7573-8b10-630ab52b63f4", extra: 1 },
        content: [{ type: "input_text", text: "nope" }],
      },
      "responses",
    ),
    false,
  );
});
