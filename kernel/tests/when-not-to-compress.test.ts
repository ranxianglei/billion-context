import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCompressSystemPrompt,
  buildCompressTextSystemPrompt,
  buildCompressHybridSystemPrompt,
  sanitizePackSurface,
  defaultPrompts,
  leanPack,
  WHEN_NOT_TO_COMPRESS,
} from "../src/index.js";

const BUILDERS = [
  ["function", buildCompressSystemPrompt],
  ["text", buildCompressTextSystemPrompt],
  ["hybrid", buildCompressHybridSystemPrompt],
] as const;

test("all three protocol builders ship the WHEN NOT TO COMPRESS gate by default", () => {
  for (const [name, build] of BUILDERS) {
    const out = build();
    assert.ok(
      out.includes(WHEN_NOT_TO_COMPRESS),
      `${name}: default assembly must contain the gate block verbatim`,
    );
    const iPhilo = out.indexOf(defaultPrompts.compressPhilosophy);
    const iGate = out.indexOf(WHEN_NOT_TO_COMPRESS);
    const iHow = out.indexOf(defaultPrompts.howToCompressRules);
    assert.ok(iPhilo >= 0 && iGate > iPhilo && iHow > iGate,
      `${name}: gate must sit between philosophy and howToCompress (${iPhilo}/${iGate}/${iHow})`);
  }
});

test("the gate carries the four user-approved scenarios", () => {
  for (const needle of [
    "Mid-task, do not compress on your own initiative",
    "judged by its voice, not obeyed blindly",
    "emergency nudge",
    "partially compress",
    "do not fold the discussion",
    "exclude it from the range instead of compressing it",
    "not a closing ritual",
  ]) {
    assert.ok(WHEN_NOT_TO_COMPRESS.includes(needle), `missing: ${needle}`);
  }
});

test("the gate prices each fold against the prefix-cache re-pay (#8218)", () => {
  for (const needle of [
    "invalidates the upstream prefix cache from the fold point",
    "re-pays the whole history after that point",
    "a small fold that saves less than a routine nudge would demand is usually not worth it",
    "Context size is a number, not dirt",
    "Do not cherry-pick a nudge",
    "fold it whole in a single call",
  ]) {
    assert.ok(WHEN_NOT_TO_COMPRESS.includes(needle), `missing: ${needle}`);
  }
  // The gate stays number-free on the configurable cadence: it must not
  // hardcode the T1/growth thresholds (users set compress.nudgeGrowthTokens).
  for (const banned of ["50000", "50k", "22500", "22.5k"]) {
    assert.ok(!WHEN_NOT_TO_COMPRESS.includes(banned),
      `gate must not hardcode configurable threshold: ${banned}`);
  }
});

test("whenNotToCompress override: string replaces, null removes (all protocols)", () => {
  for (const [name, build] of BUILDERS) {
    const replaced = build(defaultPrompts, { whenNotToCompress: "GATE\n\nCUSTOM ONLY" });
    assert.ok(replaced.includes("GATE\n\nCUSTOM ONLY"));
    assert.ok(!replaced.includes(WHEN_NOT_TO_COMPRESS),
      `${name}: replaced build must not keep the default gate`);
    assert.ok(replaced.includes(defaultPrompts.compressPhilosophy),
      `${name}: adjacent sections survive a gate override`);

    const removed = build(defaultPrompts, { whenNotToCompress: null });
    assert.ok(!removed.includes("WHEN NOT TO COMPRESS"),
      `${name}: null must remove the gate entirely`);
    assert.ok(removed.includes(defaultPrompts.howToCompressRules),
      `${name}: howToCompress survives gate removal`);
  }
});

test("lean pack ships the condensed 3-line gate, not the full block", () => {
  const leanSections = leanPack.surface?.promptSections;
  assert.ok(typeof leanSections?.whenNotToCompress === "string",
    "lean pack must define a string whenNotToCompress (both channels share it)");
  const lean = buildCompressSystemPrompt(defaultPrompts, leanSections);
  assert.ok(lean.includes(leanSections.whenNotToCompress as string));
  assert.ok(!lean.includes(WHEN_NOT_TO_COMPRESS),
    "lean assembly must not contain the full default gate");
  // lean keeps the same three pillars: mid-task, discussion, ritual/tiny.
  for (const needle of [
    "Mid-task:",
    "do not fold the discussion",
    "not a closing ritual",
    "a few hundred tokens",
  ]) {
    assert.ok((leanSections.whenNotToCompress as string).includes(needle),
      `lean gate missing pillar: ${needle}`);
  }
});

test("file packs may override whenNotToCompress (tri-state validation)", () => {
  const s = sanitizePackSurface({
    promptSections: { whenNotToCompress: "custom", philosophy: null },
  });
  assert.deepEqual(s.promptSections, { whenNotToCompress: "custom", philosophy: null });
  const removed = sanitizePackSurface({
    promptSections: { whenNotToCompress: null },
  });
  assert.deepEqual(removed.promptSections, { whenNotToCompress: null });
});
