/**
 * #8029 — Plan B of #8025 (follow-up to #8026 Plan A): a multi-part user
 * message carrying an upload reference (`{type:"input_image", file_id}` with
 * no image_url) must be VISIBLE to the model, not just byte-preserved.
 *
 * Plan A (#8026) kept such messages on the merged path so the raw sidecar
 * round-trips the part — but the merged core's text is `userDisplayText`,
 * which yields the plain text (no "[image]" marker) when a text part is
 * present, so the model never saw the image in mid-conversation. And
 * media-refs.ts only pushed `image_url`, so the file_id had no re-access
 * handle — turning it into an image core without a ref would pin-wall the
 * message (#5620 split).
 *
 * Plan B gives the file_id part its OWN image core in the split path:
 *   - the "[image]" marker makes it visible to the model;
 *   - the rawResponsesItem sidecar keeps egress byte-exact (no regression);
 *   - the file_id is recorded as a durable media ref so fold protection
 *     recovers it instead of pinning it.
 *
 * Pinned here: the image core + marker + media ref, the egress round-trip
 * (Plan A's guarantee stays green), the mixed file_id + renderable-image
 * form, the single-part form, and the degenerate (neither handle) fallback.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  coreToResponses,
  responsesToCore,
  type ResponsesRequestBody,
} from "../src/wire/responses.js";
import {
  extractMediaRefs,
  hasRefRecoverableMediaPayload,
} from "../src/media-refs.js";

const FILE_ID = "file-abc123";
const DATA_URL = "data:image/png;base64,QUJD";

test("#8029 a file_id image in a multi-part message gets an image core with marker + media ref", () => {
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
  // text core + image core (the file_id part no longer vanishes).
  assert.strictEqual(core.length, 2, "text core + image core");
  const imageCore = core.find((m) => (m as { imagePart?: boolean }).imagePart);
  assert.ok(imageCore, "the file_id part produced an image core");
  assert.strictEqual(imageCore!.text, "[image]", "the marker is model-visible");
  assert.ok(
    (imageCore as { rawResponsesItem?: unknown }).rawResponsesItem,
    "the image core carries the raw sidecar for byte-exact egress",
  );
  // The file_id is a durable re-access handle — fold protection recovers it.
  assert.deepStrictEqual(extractMediaRefs(imageCore! as never), [FILE_ID]);
  assert.ok(
    hasRefRecoverableMediaPayload(imageCore! as never),
    "the message is fold-recoverable, not pin-walled",
  );
});

test("#8029 egress keeps the file_id part verbatim (Plan A guarantee stays green)", () => {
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
  const content = (egress[0] as { content: unknown }).content;
  assert.ok(Array.isArray(content), "egress keeps the part array, not a flattened string");
});

test("#8029 a file_id image and a renderable image in one message both get cores", () => {
  const body: ResponsesRequestBody = {
    model: "g",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "two images" },
          { type: "input_image", file_id: FILE_ID } as never,
          { type: "input_image", image_url: DATA_URL },
        ],
      },
    ],
  };
  const core = responsesToCore(body).msgs;
  assert.strictEqual(core.length, 3, "text core + file_id image core + url image core");
  assert.strictEqual(core.filter((m) => (m as { imagePart?: boolean }).imagePart).length, 2);
  const egress = JSON.stringify(coreToResponses(core as never));
  assert.ok(egress.includes(FILE_ID), "the upload reference round-trips");
  assert.ok(egress.includes(DATA_URL), "the data URL round-trips byte-exactly");
});

test("#8029 the single-part file_id form keeps working (merged path)", () => {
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
  assert.strictEqual(core.length, 1);
  assert.strictEqual(core[0]!.text, "[image]", "the single-part form carries the marker");
  const egress = JSON.stringify(coreToResponses(core as never));
  assert.ok(egress.includes(FILE_ID), "single-part upload reference survives");
});

test("#8029 a degenerate input_image (neither handle) stays on the merged path", () => {
  const body: ResponsesRequestBody = {
    model: "g",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "odd part" },
          { type: "input_image" } as never,
        ],
      },
    ],
  };
  const core = responsesToCore(body).msgs;
  // Not splittable (the image part has no image_url/file_id) → merged path,
  // whose raw sidecar round-trips the unknown part verbatim (#1205 class).
  const egress = JSON.stringify(coreToResponses(core as never));
  assert.ok(egress.includes("input_image"), "the degenerate part survives on egress");
  assert.ok(egress.includes("odd part"), "the companion text survives");
});

test("#8029 the file_id image core binds its exact source part (#7824 contract)", () => {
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
  const imageCore = core.find((m) => (m as { imagePart?: boolean }).imagePart);
  const bound = (imageCore as { rawResponseImagePart?: unknown })
    ?.rawResponseImagePart as
    | { type?: string; file_id?: string }
    | undefined;
  assert.ok(bound, "the file_id image core carries the parse-time part binding");
  assert.strictEqual(bound!.type, "input_image");
  assert.strictEqual(bound!.file_id, FILE_ID, "the binding is the exact source part");
});

test("#8029 a surviving file_id image core re-emits ITS part, not a sibling's (cursor drift)", () => {
  const body: ResponsesRequestBody = {
    model: "g",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "two uploads" },
          { type: "input_image", file_id: "file-aaa" } as never,
          { type: "input_image", file_id: "file-bbb" } as never,
        ],
      },
    ],
  };
  const core = responsesToCore(body).msgs;
  assert.strictEqual(core.length, 3);
  // Simulate the fold of [text core, first image core]: egress sees the
  // surviving cores only. The surviving image core must re-emit file-bbb —
  // the legacy positional cursor would hand it file-aaa instead (#7824 class).
  const textCore = core.find((m) => !((m as { imagePart?: boolean }).imagePart))!;
  const secondImageCore = core.filter(
    (m) => (m as { imagePart?: boolean }).imagePart,
  )[1]!;
  const egress = JSON.stringify(coreToResponses([textCore, secondImageCore] as never));
  assert.ok(egress.includes("file-bbb"), "the surviving image re-emits its own part");
  assert.ok(!egress.includes("file-aaa"), "the folded sibling part is not resurrected");
  assert.ok(egress.includes("two uploads"), "the surviving text part is intact");
});
