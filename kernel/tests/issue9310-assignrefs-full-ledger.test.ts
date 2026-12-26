import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { computeProtectedSetSnapshot } from "../src/protected.js";
import type { CoreMessage } from "../src/types.js";

// #9310: in the incremental pass the ref map must cover the SAME array the
// recommendation engine scans — ctx.ledgerView (the FULL ledger), not io.messages
// (the fresh tail). Server-recorded res rows (assistant reasoning / tool-call /
// text) are recorded AFTER the kernel pass and re-enter as seed on the next
// turn carrying ledgerSeq=rid but no prior ref. A tail-only assignRefs left
// every one of them permanently ref-less, so buildCompressibleRanges skipped
// them all ("no ref" gate) and the session reported "nothing compressible"
// even at 500%+ usage. These tests pin the fix.

function msg(
  id: string,
  role: CoreMessage["role"],
  contentType: CoreMessage["contentType"],
  text: string,
  extra: Partial<CoreMessage> = {},
): CoreMessage {
  return { id, role, contentType, text, ...extra };
}

describe("#9310 incremental ref assignment covers the full ledger", () => {
  it("gives ledger seed rows that re-enter as seed a ref via the ledgerSeq channel", () => {
    const core = createCore();
    const cfg = defaultConfig(100_000);
    // Seed res rows: recorded after the kernel pass, so they were NEVER a
    // kernel tail and hold no prior ref. They carry id=r<rid> (the recorder
    // normalizes res-row bytes ids, #8856) and ledgerSeq=rid (stamped by
    // stampEgressRids/ingressEgressRows on the incremental lane, #8908/#9021).
    // The ref map starts EMPTY — the exact #9310 precondition.
    const seed = [
      msg("r3", "assistant", "text", "recorded assistant turn", { ledgerSeq: 3 }),
      msg("r4", "assistant", "text", "recorded tool reasoning", { ledgerSeq: 4 }),
    ];
    const tail = [msg("t1", "user", "text", "fresh tail question")];
    const view = [...seed, ...tail];

    const inc = core.processTurnIncremental({
      messages: tail,
      ledgerView: view,
      protectedSnapshot: computeProtectedSetSnapshot(view, cfg),
      state: createInitialState(),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });

    // THE FIX: the seed res rows now hold refs, minted deterministically from
    // their ledgerSeq (== the flow-table rid == the wire tag, byte-for-byte).
    assert.equal(inc.state.messageRefs.byRaw["r3"], "m00003");
    assert.equal(inc.state.messageRefs.byRaw["r4"], "m00004");
    assert.equal(inc.state.messageRefs.byRef["m00003"], "r3");
    assert.equal(inc.state.messageRefs.byRef["m00004"], "r4");
    // The tail is still assigned too.
    assert.ok(inc.state.messageRefs.byRaw["t1"], "tail must still be assigned a ref");
  });

  it("the recommendation engine folds the ref-ed seed instead of reporting nothing compressible", () => {
    const core = createCore();
    // Small window so the pressure band fires the nudge; big messages so the
    // 5000-char merge gate is cleared. Mirrors the #9160 foldability setup, but
    // the seed carries NO prior ref (the #9310 precondition) — only ledgerSeq.
    const cfg = { ...defaultConfig(2_000), preserveRecentTokens: 1 };
    const seed = Array.from({ length: 8 }, (_, i) =>
      msg(`r${i + 3}`, "assistant", "text", `seed res ${i + 1} ${"x".repeat(6000)}`, {
        ledgerSeq: i + 3,
      }),
    );
    const tail = [msg("t1", "user", "text", "tail question")];
    const view = [...seed, ...tail];

    const inc = core.processTurnIncremental({
      messages: tail,
      ledgerView: view,
      protectedSnapshot: computeProtectedSetSnapshot(view, cfg),
      state: createInitialState(),
      config: cfg,
      tokenCount: 1800,
      tokenCountSource: "usage",
    });

    // Before #9310 the seed had no refs → buildCompressibleRanges skipped every
    // one → no ranges reached the seed → "nothing compressible" at 500% usage.
    const ranges = inc.nudge?.compressibleRanges ?? [];
    assert.ok(
      ranges.length > 0,
      "the incremental pass must offer compressible ranges once the seed is ref-ed",
    );
    const offeredRefs = new Set(
      ranges.flatMap((r) => [r.startRef, r.endRef]),
    );
    const seedRefs = new Set(
      Array.from({ length: 8 }, (_, i) => "m" + String(i + 3).padStart(5, "0")),
    );
    assert.ok(
      [...offeredRefs].some((ref) => seedRefs.has(ref)),
      `offered ranges must reach into the ref-ed seed (got ${[...offeredRefs].join(",")})`,
    );
  });

  it("is idempotent — a second incremental pass does not churn existing refs", () => {
    const core = createCore();
    const cfg = defaultConfig(100_000);
    const seed = [msg("r3", "assistant", "text", "recorded turn", { ledgerSeq: 3 })];
    const tail = [msg("t1", "user", "text", "tail")];
    const view = [...seed, ...tail];

    const first = core.processTurnIncremental({
      messages: tail,
      ledgerView: view,
      protectedSnapshot: computeProtectedSetSnapshot(view, cfg),
      state: createInitialState(),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });
    const second = core.processTurnIncremental({
      messages: tail,
      ledgerView: view,
      protectedSnapshot: computeProtectedSetSnapshot(view, cfg),
      state: first.state,
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });

    assert.equal(second.state.messageRefs.byRaw["r3"], "m00003");
    assert.equal(
      second.state.messageRefs.byRaw["t1"],
      first.state.messageRefs.byRaw["t1"],
      "a rescanned ledger must not re-mint an existing ref (prefix-cache stability)",
    );
  });

  it("leaves the full pass byte-identical (ctx.ledgerView undefined → io.messages)", () => {
    const core = createCore();
    const cfg = defaultConfig(100_000);
    const msgs = [
      msg("a1", "user", "text", "first"),
      msg("a2", "assistant", "text", "second"),
    ];
    const out = core.processTurn({
      messages: msgs,
      state: createInitialState(),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });
    // The full pass has no ledgerView; refs fall back to io.messages exactly as
    // before #9310 (counter allocation, m00001/m00002).
    assert.equal(out.state.messageRefs.byRaw["a1"], "m00001");
    assert.equal(out.state.messageRefs.byRaw["a2"], "m00002");
  });

  it("mints seed refs on the first post-fix turn without touching tail refs already in state (deploy/upgrade path)", () => {
    const core = createCore();
    const cfg = defaultConfig(100_000);
    // A session that ran before this fix: only the fresh tail got refs (the
    // seed sat in the ledger but was never scanned for one). Simulate that
    // state — the tail holds a counter ref, the seed holds none.
    const state = createInitialState();
    state.messageRefs.byRaw["t1"] = "m00001";
    state.messageRefs.byRef["m00001"] = "t1";
    const seed = [msg("r3", "assistant", "text", "recorded turn", { ledgerSeq: 3 })];
    const tail = [msg("t1", "user", "text", "tail")];
    const view = [...seed, ...tail];

    const inc = core.processTurnIncremental({
      messages: tail,
      ledgerView: view,
      protectedSnapshot: computeProtectedSetSnapshot(view, cfg),
      state,
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });

    // The first post-fix turn mints the seed's ref from its ledgerSeq and leaves
    // the pre-existing tail ref untouched (idempotent skip) — exactly what
    // happens to a live session the moment this fix deploys.
    assert.equal(inc.state.messageRefs.byRaw["r3"], "m00003");
    assert.equal(inc.state.messageRefs.byRaw["t1"], "m00001");
    assert.equal(inc.state.messageRefs.byRef["m00001"], "t1");
  });

  it("mints identical refs on the egress plane (production config) without tripping the #9029/#8797 guards", () => {
    const core = createCore();
    // Production incremental passes run with egressPlaneOn=true, where every
    // recorded row is rid-stamped upstream. Mirror that: seed AND tail carry
    // ledgerSeq, so the ledgerSeq channel mints each ref before either guard is
    // reached (refs.ts mints from ledgerSeq, then the #9029 on-plane throw).
    const cfg = { ...defaultConfig(100_000), egressPlaneOn: true };
    const seed = [
      msg("r3", "assistant", "text", "recorded assistant turn", { ledgerSeq: 3 }),
      msg("r4", "assistant", "text", "recorded tool reasoning", { ledgerSeq: 4 }),
    ];
    const tail = [msg("t5", "user", "text", "fresh tail question", { ledgerSeq: 5 })];
    const view = [...seed, ...tail];

    const inc = core.processTurnIncremental({
      messages: tail,
      ledgerView: view,
      protectedSnapshot: computeProtectedSetSnapshot(view, cfg),
      state: createInitialState(),
      config: cfg,
      tokenCount: 100,
      tokenCountSource: "usage",
    });

    // Same m<rid> the off-plane path mints. The guards only fire on un-stamped
    // (#9029) or content-hash (#8797) ids — neither of which a healthy stamped
    // ledger contains — so this is the production shape, and it must not throw.
    assert.equal(inc.state.messageRefs.byRaw["r3"], "m00003");
    assert.equal(inc.state.messageRefs.byRaw["r4"], "m00004");
    assert.equal(inc.state.messageRefs.byRaw["t5"], "m00005");
  });
});
