import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { computeProtectedSetSnapshot } from "../src/protected.js";
import { syncBlocks } from "../src/sync.js";
import { BLOCKED_REF } from "../src/refs.js";
import type { CompressionBlock, CompressionState, CoreMessage } from "../src/types.js";

// #9160: the incremental pass hands the TAIL to the transforms and judges
// foldability on the FULL ledger view (ledgerView) with the host's stage-1
// protection snapshot. These tests pin the three hand-off surfaces:
//   1. ref assignment identity (tail refs identical to the full pass)
//   2. the protection snapshot is the ONLY carrier of seed-scanning
//      protection (pairing/failed-compress/latest) into the tail-only pass
//   3. the global modules (prune) are excluded from the incremental pass
// plus the #8797 tripwire holding on the incremental path.

function msg(
  id: string,
  role: CoreMessage["role"],
  contentType: CoreMessage["contentType"],
  text: string,
  extra: Partial<CoreMessage> = {},
): CoreMessage {
  return { id, role, contentType, text, ...extra };
}

function folded(ids: string[]): CompressionBlock {
  return {
    blockId: "b1",
    runId: "r1",
    tier: 1,
    summary: "folded summary",
    directMessageIds: ids,
    effectiveMessageIds: ids,
    directBlockIds: [],
    compressedTokens: 100,
    createdAt: 0,
    survivedCount: 0,
    generation: "young",
    active: true,
  };
}

describe("#9160 incremental pass", () => {
  it("assigns tail refs identical to the full pass (same state, same cursor)", () => {
    const core = createCore();
    const cfg = defaultConfig(100_000);
    const seed = Array.from({ length: 6 }, (_, i) =>
      msg(`s${i + 1}`, "user", "text", `seed message ${i + 1}`),
    );
    const tail = [
      msg("t1", "user", "text", "tail one"),
      msg("t2", "assistant", "text", "tail two"),
    ];

    const pass1 = core.processTurn({
      messages: seed,
      state: createInitialState(),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });

    const full = core.processTurn({
      messages: [...seed, ...tail],
      state: structuredClone(pass1.state),
      config: cfg,
      tokenCount: 200,
      tokenCountSource: "usage",
    });
    const inc = core.processTurnIncremental({
      messages: tail,
      ledgerView: [...seed, ...tail],
      protectedSnapshot: computeProtectedSetSnapshot([...seed, ...tail], cfg),
      state: structuredClone(pass1.state),
      config: cfg,
      tokenCount: 200,
      tokenCountSource: "usage",
    });

    for (const t of tail) {
      assert.equal(
        inc.state.messageRefs.byRaw[t.id],
        full.state.messageRefs.byRaw[t.id],
        `tail ref for ${t.id} must match the full pass`,
      );
    }
    for (const s of seed) {
      assert.equal(
        inc.state.messageRefs.byRaw[s.id],
        pass1.state.messageRefs.byRaw[s.id],
        `seed refs must be untouched by the incremental pass`,
      );
    }
  });

  it("carries seed-scanning path protection into the tail via the stage-1 snapshot only", () => {
    const core = createCore();
    const cfg = { ...defaultConfig(100_000), protectedTools: ["skill/catalog"] };
    const seedCall = msg("s-call", "assistant", "tool-call", "call", {
      toolName: "skill/catalog",
      toolCallId: "c_seed",
    });
    // The result half carries NO toolName — the only protection path is the
    // toolCallId pairing set, which the tail-only scan cannot see.
    const tailResult = msg("t-res", "user", "tool-result", "result body", {
      toolCallId: "c_seed",
    });

    const pass1 = core.processTurn({
      messages: [seedCall],
      state: createInitialState(),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });
    assert.equal(pass1.state.messageRefs.byRaw["s-call"], BLOCKED_REF);

    const withSnap = core.processTurnIncremental({
      messages: [tailResult],
      ledgerView: [seedCall, tailResult],
      protectedSnapshot: computeProtectedSetSnapshot([seedCall, tailResult], cfg),
      state: structuredClone(pass1.state),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });
    assert.equal(
      withSnap.state.messageRefs.byRaw["t-res"],
      BLOCKED_REF,
      "the snapshot's path-protected call set must pair the seed's result half",
    );

    const noSnap = core.processTurnIncremental({
      messages: [tailResult],
      ledgerView: [seedCall, tailResult],
      state: structuredClone(pass1.state),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });
    assert.notEqual(
      noSnap.state.messageRefs.byRaw["t-res"],
      BLOCKED_REF,
      "without the snapshot the tail-only scan sees no protected call — the counterexample proving the snapshot is load-bearing",
    );
  });

  it("judges foldability on the full ledger view, not the tail-only input", () => {
    const core = createCore();
    // Small window so the pressure band fires the nudge (usage >=
    // maxContextLimitPct) — the nudge decision is where the recommendation
    // becomes observable through the public result surface.
    const cfg = { ...defaultConfig(2_000), preserveRecentTokens: 1 };
    const seed = Array.from({ length: 8 }, (_, i) =>
      msg(`s${i + 1}`, "user", "text", `seed ${i + 1} ${"x".repeat(6000)}`),
    );
    const tail = [msg("t1", "user", "text", "tail question")];
    const view = [...seed, ...tail];

    const pass1 = core.processTurn({
      messages: seed,
      state: createInitialState(),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });

    const full = core.processTurn({
      messages: view,
      state: structuredClone(pass1.state),
      config: cfg,
      tokenCount: 1800,
      tokenCountSource: "usage",
    });
    const inc = core.processTurnIncremental({
      messages: tail,
      ledgerView: view,
      protectedSnapshot: computeProtectedSetSnapshot(view, cfg),
      state: structuredClone(pass1.state),
      config: cfg,
      tokenCount: 1800,
      tokenCountSource: "usage",
    });

    assert.ok(
      full.nudge?.compressibleRanges.length,
      "pressure band must offer compressible ranges on the full pass",
    );
    assert.deepEqual(
      inc.nudge?.compressibleRanges,
      full.nudge?.compressibleRanges,
      "the incremental pass must judge the SAME ranges on the ledger view",
    );
    // Counterexample: a tail-only judgment would protect the recent zone and
    // find nothing foldable — the offered ranges must reference seed refs.
    const offeredRefs = new Set(
      (inc.nudge?.compressibleRanges ?? []).flatMap((r) => [r.startRef, r.endRef]),
    );
    assert.ok(
      [...offeredRefs].some((ref) => ref.startsWith("m") && ref !== "m9"),
      "offered ranges must reach into the seed (proving the ledger-view judgment)",
    );
  });

  it("excludes the global prune module from the incremental pass", () => {
    const core = createCore();
    const cfg = defaultConfig(100_000);
    const state = createInitialState();
    state.blocks.push(folded(["s1"]));
    state.messageRefs = {
      byRaw: { s1: "m1", t1: "m2" },
      byRef: { m1: "s1", m2: "t1" },
    };
    const s1 = msg("s1", "user", "text", "covered seed body");
    const t1 = msg("t1", "user", "text", "tail message");

    const full = core.processTurn({
      messages: [s1, t1],
      state: structuredClone(state),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });
    const inc = core.processTurnIncremental({
      messages: [s1, t1],
      ledgerView: [s1, t1],
      protectedSnapshot: computeProtectedSetSnapshot([s1, t1], cfg),
      state: structuredClone(state),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });

    const fullS1 = full.messages.find((m) => m.id === "s1");
    assert.ok(
      !fullS1 || fullS1.text !== s1.text,
      "the full pass runs prune: the covered seed must not survive verbatim",
    );
    const incS1 = inc.messages.find((m) => m.id === "s1");
    assert.ok(incS1, "the incremental pass must not prune the covered seed");
    // render-refs prefixes the rendered acp tag; the covered body itself
    // must survive verbatim behind it.
    assert.ok(incS1.text.includes(s1.text), "the covered seed body must survive verbatim");
  });

  it("holds the #8797 rid-channel tripwire on the incremental path", () => {
    const core = createCore();
    const cfg = { ...defaultConfig(100_000), egressPlaneOn: true };
    const tail = [msg("h_1111111111111111", "user", "text", "content hash tail")];
    assert.throws(
      () =>
        core.processTurnIncremental({
          messages: tail,
          ledgerView: tail,
          state: createInitialState(),
          config: cfg,
          tokenCount: 100,
          tokenCountSource: "usage",
        }),
      /content hash on the egress plane/,
    );
  });

  it("keeps seed blocks active — sync-blocks judges presence on the ledger view", () => {
    const core = createCore();
    const cfg = defaultConfig(100_000);
    const state = createInitialState();
    state.blocks.push(folded(["s1", "s2"]));
    const seed = [msg("s1", "user", "text", "seed one"), msg("s2", "user", "text", "seed two")];
    const tail = [msg("t1", "user", "text", "tail message")];

    const inc = core.processTurnIncremental({
      messages: tail,
      ledgerView: [...seed, ...tail],
      protectedSnapshot: computeProtectedSetSnapshot([...seed, ...tail], cfg),
      state: structuredClone(state),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });
    assert.equal(
      inc.state.blocks[0]!.active,
      true,
      "a block whose messages all live in the seed must stay active — sync-blocks must see the ledger view, not the tail-only input",
    );

    // Control: the presence deactivation the ledgerView shields against is
    // real — tail-only input WITHOUT it deactivates the seed block.
    const state2 = createInitialState();
    state2.blocks.push(folded(["s1", "s2"]));
    const syncResult = syncBlocks(tail, state2);
    assert.equal(syncResult.state.blocks[0]!.active, false);
  });
});
