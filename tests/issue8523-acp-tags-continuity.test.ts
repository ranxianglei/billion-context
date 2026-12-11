import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCompressSystemPrompt,
  buildCompressTextSystemPrompt,
  buildCompressHybridSystemPrompt,
  defaultPrompts,
  leanPack,
  FUNCTION_ACP_TAGS_TIMESTAMPED,
  TEXT_ACP_TAGS_TIMESTAMPED,
} from "acp-kernel";
import { buildAcpTagsOnlyPrompt } from "../src/compress-tool.ts";

// #8523: the responses lane now renders refs with the "text-plus-tool-result"
// strategy, and structured (image) tool results stay UN-tagged — the wire
// forwards the client bytes verbatim (host guard in src/responses-tool-output.ts
// strips any injected leading tag before the verbatim comparison). The model
// therefore has to know that not every message carries a visible tag, that refs
// are still assigned in conversation order, and that a turn's thinking + call +
// result forms ONE anchored unit. These tests pin the continuity clause across
// every prompt family and the lean pack, so a future reword cannot silently
// drop the guidance. (kernel-change: prompt wording only — no behavior surface
// other than the standing prompt text.)

const CONTINUITY = "assigned in conversation order";
const UNTAGGED = "never tagged";

test("#8523 function family: ACP TAGS section carries the continuity clause", () => {
  const section = buildAcpTagsOnlyPrompt("function");
  assert.ok(section.startsWith("ACP TAGS"), "section head intact");
  assert.ok(section.includes(CONTINUITY), "continuity clause present in the tags-only section");
  assert.ok(section.includes(UNTAGGED), "untagged-types clause present");
  assert.ok(section.includes("NEVER echo"), "the echo prohibition survives");
  const full = buildCompressSystemPrompt(defaultPrompts);
  assert.ok(full.includes(CONTINUITY), "full function prompt carries the clause too");
});

test("#8523 hybrid family: ACP TAGS section carries the continuity clause", () => {
  const section = buildAcpTagsOnlyPrompt("hybrid");
  assert.ok(section.startsWith("ACP TAGS"));
  assert.ok(section.includes(CONTINUITY));
  assert.ok(section.includes(UNTAGGED));
  const full = buildCompressHybridSystemPrompt(defaultPrompts);
  assert.ok(full.includes(CONTINUITY), "full hybrid prompt carries the clause");
});

test("#8523 text family: prompt carries the continuity clause", () => {
  const full = buildCompressTextSystemPrompt(defaultPrompts);
  assert.ok(full.includes(CONTINUITY), "text protocol prompt carries the clause");
  assert.ok(full.includes(UNTAGGED));
});

test("#8523 lean pack: acpTags carries the continuity clause and keeps issue1881 invariant", () => {
  const lean = leanPack.surface.promptSections!;
  const acpTags = lean.acpTags as string;
  assert.ok(acpTags.includes(CONTINUITY), "lean continuity clause present");
  assert.ok(acpTags.includes(UNTAGGED), "lean untagged-types clause present");
  // #1881 pins this substring — the reword must not drop it.
  assert.ok(acpTags.includes("Never echo the XML tags"), "issue1881 echo prohibition survives");
});

test("#8523 timestamped variants carry the clause too (messageTimestamps on)", () => {
  // The host swaps in the *_TIMESTAMPED constants when messageTimestamps is on.
  for (const [name, value] of Object.entries({
    FUNCTION_ACP_TAGS_TIMESTAMPED,
    TEXT_ACP_TAGS_TIMESTAMPED,
  })) {
    assert.ok(typeof value === "string" && value.length > 0, `${name} exists`);
    assert.ok(value.includes(CONTINUITY), `${name} carries the continuity clause`);
    assert.ok(value.includes(UNTAGGED), `${name} carries the untagged-types clause`);
  }
});