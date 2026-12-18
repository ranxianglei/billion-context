import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import type { Config, CoreMessage } from "../src/types.js";

// #8878 — finalizeTurn (phase 2) mints each message's registry ref from the
// ledgerSeq the host restamped on the FINAL (post-separator) view, so
// ref == indexToRef(ledgerSeq) == the flow rid the record diff assigns. The
// responses turn separator occupies a flow rid but is never a citable message:
// it gets no ref and stays byte-clean on the wire.

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
  ledgerSeq?: number,
): CoreMessage {
  const m: CoreMessage = { id, role, contentType: "text", text };
  if (ledgerSeq !== undefined) m.ledgerSeq = ledgerSeq;
  return m;
}

function config(): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
  };
}

const SEP_TEXT = "[The exchange between these two assistant turns was compressed.]";

test("#8878 finalizeTurn: ref == indexToRef(ledgerSeq) on the restamped final view", () => {
  const core = createCore();
  const state = createInitialState();
  // The host restamped this final (post-separator) view; ledgerSeq is now the
  // authoritative flow number for every row, separator included.
  const messages = [
    msg("u1", "hello", "user", 1),
    msg("a1", "hi there", "assistant", 2),
    msg("u2", "again", "user", 3),
    msg("acp_turn_sep_1", SEP_TEXT, "user", 4),
    msg("a2", "final", "assistant", 5),
  ];

  const result = core.finalizeTurn({
    messages,
    state,
    config: config(),
    renderTags: "text-plus-tool-result",
  });

  // Every non-separator message's ref is the direct display of its ledgerSeq.
  assert.equal(result.state.messageRefs.byRaw["u1"], "m00001");
  assert.equal(result.state.messageRefs.byRaw["a1"], "m00002");
  assert.equal(result.state.messageRefs.byRaw["u2"], "m00003");
  assert.equal(result.state.messageRefs.byRaw["a2"], "m00005", "a2 ref skips the separator's ledgerSeq slot");

  // The rendered tag carries that same ref (what the model sees == the flow rid).
  const a2 = result.messages.find((m) => m.id === "a2")!;
  assert.match(a2.text!, />m00005<\/acp>/, "rendered acp tag holds the ledgerSeq-derived ref");
});

test("#8878 finalizeTurn: the turn separator gets no ref and stays byte-clean", () => {
  const core = createCore();
  const state = createInitialState();
  const messages = [
    msg("u1", "hello", "user", 1),
    msg("acp_turn_sep_1", SEP_TEXT, "user", 2),
    msg("a1", "after", "assistant", 3),
  ];

  const result = core.finalizeTurn({
    messages,
    state,
    config: config(),
    renderTags: "text-plus-tool-result",
  });

  // Separator is skipped by assignRefs (shouldSkip) — no registry ref.
  assert.equal(result.state.messageRefs.byRaw["acp_turn_sep_1"], undefined);
  // Its text is untouched: no acp tag, byte-identical to the carrier content so
  // coreToResponses' single-user-run branch still emits the canonical sidecar.
  const sep = result.messages.find((m) => m.id === "acp_turn_sep_1")!;
  assert.equal(sep.text, SEP_TEXT);
  // Neighbours still render normally.
  assert.match(result.messages.find((m) => m.id === "a1")!.text!, />m00003<\/acp>/);
});