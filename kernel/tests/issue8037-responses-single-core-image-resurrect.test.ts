/**
 * #8037 — coreToResponses' SINGLE-core user run (run.length === 1) re-emitted
 * EVERY input_image part of the raw message when a lone image core survived:
 * a [text, imgA, imgB] message folded down to just imgB's core came back out
 * carrying imgA AND imgB — the folded sibling resurrected. The multi-core run
 * path already prefers the per-message `rawResponseImagePart` binding (#7824);
 * the single-core path never consulted it. This is the single-core twin of
 * that fix: a bound lone core re-emits ONLY its own part; an unbound (legacy
 * persisted) core keeps the conservative "emit all" fallback.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  coreToResponses,
  responsesToCore,
} from "../src/wire/responses.js";

const IMG_A = "data:image/png;base64,QUJD";
const IMG_B = "data:image/png;base64,RURG";

function threePartItem() {
  return {
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "T" },
      { type: "input_image", image_url: IMG_A },
      { type: "input_image", image_url: IMG_B },
    ],
  };
}

function imageUrls(out: unknown): string[] {
  const msg = out[0] as { content?: unknown };
  if (!msg || !Array.isArray(msg.content)) return [];
  return (msg.content as Array<{ type: string; image_url?: string }>)
    .filter((p) => p.type === "input_image")
    .map((p) => p.image_url!);
}

test("lone bound image core (2nd image) re-emits ONLY its part — folded sibling not resurrected", () => {
  const core = responsesToCore({ input: [threePartItem()] });
  // split cores: [text, imgA-core, imgB-core]; the image cores are bound at parse
  const imgBCore = core.msgs.find(
    (m) => (m as { rawResponseImagePart?: { image_url?: string } }).rawResponseImagePart?.image_url === IMG_B,
  )!;
  assert.ok(imgBCore, "imgB core must exist and be bound");
  // Before the fix this emitted [IMG_A, IMG_B] — imgA was folded but resurrected.
  const out = coreToResponses([imgBCore] as never);
  assert.deepEqual(imageUrls(out), [IMG_B]);
});

test("lone bound image core (1st image) re-emits ONLY its part", () => {
  const core = responsesToCore({ input: [threePartItem()] });
  const imgACore = core.msgs.find(
    (m) => (m as { rawResponseImagePart?: { image_url?: string } }).rawResponseImagePart?.image_url === IMG_A,
  )!;
  const out = coreToResponses([imgACore] as never);
  assert.deepEqual(imageUrls(out), [IMG_A]);
});

test("lone UNBOUND (legacy) image core keeps the conservative emit-all fallback", () => {
  const raw = threePartItem();
  // Legacy-shaped core: imagePart flag + raw item, but NO per-message binding
  // (pre-#7824 persisted state). Without a binding we cannot tell which part
  // this core is, so we keep the old "emit all" behavior (never drop).
  const legacy = {
    id: "m00001",
    role: "user",
    contentType: "text",
    text: "[image]",
    imagePart: true,
    rawResponsesItem: raw,
  };
  const out = coreToResponses([legacy] as never);
  assert.deepEqual(imageUrls(out), [IMG_A, IMG_B]);
});

test("full [text, imgA, imgB] run still rebuilds verbatim (no regression)", () => {
  const item = threePartItem();
  const core = responsesToCore({ input: [item] });
  assert.deepEqual(coreToResponses(core.msgs), [item]);
});
