// #<issue>: cloneState is also the ROLLBACK clone. A rejected applyCompression
// returns it and the host commits it (src/stream.ts assigns res.state after the
// gates), so the four #3939 latch fields must survive a non-folding call
// intact. Dropping them re-derives mid-history transform output on the next
// turn (#3805 byte flip / #3691 truncation oscillation).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { defaultConfig } from "../src/config.js";
import { assignRefs } from "../src/refs.js";
import { createInitialState } from "../src/state.js";
import {
  registerMessageFilter,
  clearMessageFilters,
} from "../src/filter/registry.js";
import type { CoreMessage } from "../src/types.js";

const W = 100_000;

function hist(): CoreMessage[] {
  const filler = "filler ".repeat(500);
  return [
    { id: "raw-a", role: "user", contentType: "text", text: "first question " + filler },
    { id: "raw-b", role: "assistant", contentType: "text", text: "answer " + filler },
    { id: "raw-c", role: "user", contentType: "text", text: "second question" },
    { id: "raw-d", role: "assistant", contentType: "text", text: "second answer" },
    { id: "raw-e", role: "user", contentType: "text", text: "third question" },
    { id: "raw-f", role: "assistant", contentType: "text", text: "third answer" },
  ];
}

test("a rejected applyCompression returns the four #3939 latch fields intact", () => {
  const core = createCore();
  const state = createInitialState();
  const messages: CoreMessage[] = [
    { id: "a", role: "user", contentType: "text", text: "alpha" },
    { id: "b", role: "assistant", contentType: "text", text: "beta" },
  ];
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  const viewLatches = { m00001: { text: "latched", hidden: false } };
  state.viewLatches = viewLatches;
  state.viewLatchConfigDigest = "digest-1";
  state.emergencyTruncateLatch = [{ ref: "m00002", text: "clipped" }];
  state.renderDeferredRefs = ["m00003"];

  const config = defaultConfig(W, {
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    compress: { minCompressRange: 0, maxSummaryLength: 20_000, minSummaryLength: 50 },
  });
  const rejected = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00002", summary: "too short" }],
    messages,
    state,
    config,
  });

  assert.equal(rejected.result.blocksCreated, 0, "nothing folded");
  assert.ok(rejected.result.errors.length > 0, "batch rejected");
  assert.notEqual(rejected.state, state, "rollback returns the clone");
  assert.deepEqual(rejected.state.viewLatches, viewLatches);
  assert.equal(rejected.state.viewLatchConfigDigest, "digest-1");
  assert.deepEqual(rejected.state.emergencyTruncateLatch, [
    { ref: "m00002", text: "clipped" },
  ]);
  assert.deepEqual(rejected.state.renderDeferredRefs, ["m00003"]);
});

test("a rejected batch keeps the view latch across the returned state", () => {
  clearMessageFilters();
  registerMessageFilter({
    name: "fold-clone-latch-probe",
    version: "1",
    description: "test filter",
    keepLastOnly: true,
    filter: (ctx) =>
      ctx.text.includes("SECRETTOKEN")
        ? { action: "modify", text: ctx.text.replace(/SECRETTOKEN/g, "[redacted]") }
        : { action: "keep" },
  });
  try {
    const core = createCore();
    const config = {
      ...defaultConfig(W),
      preserveRecentTokens: 100,
      messageFilters: {
        enabled: true,
        filters: { "fold-clone-latch-probe": { enabled: true } },
      },
    };
    const m1 = [
      ...hist(),
      {
        id: "raw-occ1",
        role: "user" as const,
        contentType: "text" as const,
        text: "here is SECRETTOKEN one",
      },
    ];
    const t1 = core.processTurn({
      messages: m1,
      state: createInitialState(),
      config,
      tokenCount: 1_000,
      renderTags: "none",
    });
    const occ1a = t1.messages.find((m) => m.id === "raw-occ1")!;
    assert.ok(occ1a.text!.includes("[redacted]"), "arrival filtered");
    assert.ok(t1.state.viewLatches, "filter latch established");

    const m2 = [
      ...m1,
      {
        id: "raw-occ2",
        role: "user" as const,
        contentType: "text" as const,
        text: "again SECRETTOKEN two",
      },
    ];
    const t2 = core.processTurn({
      messages: m2,
      state: t1.state,
      config,
      tokenCount: 1_200,
      renderTags: "none",
    });
    const occ1b = t2.messages.find((m) => m.id === "raw-occ1")!;
    assert.equal(occ1b.text, occ1a.text, "latch replays on the quiet turn");

    const refOf = (id: string): string => t2.state.messageRefs.byRaw[id]!;
    const rejected = core.applyCompression({
      ranges: [
        { startRef: refOf("raw-a"), endRef: refOf("raw-b"), summary: "too short" },
      ],
      messages: t2.messages,
      state: t2.state,
      config,
    });
    assert.equal(rejected.result.blocksCreated, 0, "nothing folded");
    assert.ok(rejected.result.errors.length > 0, "batch rejected");
    assert.equal(
      rejected.state.viewLatches !== undefined,
      true,
      "the rollback clone still carries the view latch",
    );

    const t3 = core.processTurn({
      messages: m2,
      state: rejected.state,
      config,
      tokenCount: 1_200,
      renderTags: "none",
    });
    const occ1c = t3.messages.find((m) => m.id === "raw-occ1")!;
    assert.equal(
      occ1c.text,
      occ1a.text,
      "post-rejection turn must not re-derive the latched bytes",
    );
  } finally {
    clearMessageFilters();
  }
});
