/**
 * #8025 — a multi-part user message carrying an upload reference
 * (`{type:"input_image", file_id}` with no image_url) lost the part entirely:
 * the split path matched it by TYPE, had no branch to emit it, and its `break`
 * skipped the merged fallback that keeps `rawResponsesItem`. Result: no core,
 * no media ref, no egress bytes.
 *
 * Pinned here: the ref survives a round-trip, the split path still handles
 * renderable images (no over-correction), and the single-part form keeps
 * working.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  coreToResponses,
  responsesToCore,
  type ResponsesRequestBody,
} from "../src/wire/responses.js";

const FILE_ID = "file-abc123";
const DATA_URL = "data:image/png;base64,QUJD";

test("#8025 a file_id image in a multi-part message survives the round-trip", () => {
  const body: ResponsesRequestBody = {
    model: "g",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "compare this screenshot with the spec" },
          { type: "input_image", file_id: FILE_ID } as never,
        ],
      },
    ],
  };
  const core = responsesToCore(body).msgs;
  const egress = coreToResponses(core as never);
  const json = JSON.stringify(egress);
  assert.ok(json.includes(FILE_ID), "the upload reference reaches egress verbatim");
  assert.ok(
    json.includes("compare this screenshot with the spec"),
    "the companion text is not lost either",
  );
  // Before the fix the part was filtered out before any core existed, so the
  // egress message had a bare string content.
  const content = (egress[0] as { content: unknown }).content;
  assert.ok(Array.isArray(content), "egress keeps the part array, not a flattened string");
});

test("#8025 a renderable image in a multi-part message still splits into a core", () => {
  const body: ResponsesRequestBody = {
    model: "g",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "look" },
          { type: "input_image", image_url: DATA_URL },
        ],
      },
    ],
  };
  const core = responsesToCore(body).msgs;
  assert.strictEqual(core.length, 2, "text core + image core");
  assert.strictEqual(core.filter((m) => m.imagePart).length, 1);
  assert.strictEqual(core[1]!.text, "[image]");
  const egress = JSON.stringify(coreToResponses(core as never));
  assert.ok(egress.includes(DATA_URL), "the data URL round-trips byte-exactly");
});

test("#8025 the single-part file_id form keeps working", () => {
  const body: ResponsesRequestBody = {
    model: "g",
    input: [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_image", file_id: FILE_ID } as never],
      },
    ],
  };
  const core = responsesToCore(body).msgs;
  const egress = JSON.stringify(coreToResponses(core as never));
  assert.ok(egress.includes(FILE_ID), "single-part upload reference survives");
});
