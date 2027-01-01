import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import type { CompressionState, CoreMessage } from "../src/types.js";

// Block-boundary distillation — the T2 "merge tier-1 blocks" path the nudge
// advertises as compress "bN–bM" — must NOT require the target blocks' raw
// content to be present in the current view.
//
// In a long egress session the folded blocks' messages — and even their
// rendered summary carriers — are out of the egress flow, so the old
// resolveAnchorIndex threw "consumed" for the active-but-invisible blocks and
// the range gate rejected the advertised distill span as "already compressed".
// The nudge then re-advertised the same span forever: a livelock that let
// context grow while the recommended merge could never run (and raw-range
// compression was simultaneously impossible — "no eligible raw-message ranges
// remain"). This is the T2 distillation deadlock from the ses_d33104247ffe
// post-mortem.
//
// Fix: resolveBoundaries now resolves a block-to-block span by block ID
// (resolveBlockSpan), independent of message visibility, because distill merges
// the STORED block summaries. The ID-span fast path only engages when BOTH
// endpoints are existing ACTIVE blocks; a consumed/inactive or missing endpoint
// still falls through to the anchor path (snap-to-ancestor / "unknown"), so the
// #32 livelock and promote-after-prune behaviors are preserved.

const isToolProtected = (t?: string) =>
  t === "mcp__bili__acp_rule" || t === "mcp__bili__compress";
const isCompressTool = (t?: string) => t === "mcp__bili__compress" || t === "compress";

const config = defaultConfig(255000, {
  preserveRecentMessages: 0,
  preserveRecentTokens: 0,
  isToolProtected,
  isCompressTool,
} as never);

const SUMMARY = "Synthetic summary for this compression test. ".repeat(4);
const LONG = "Synthetic historical content, safe for public reproduction. ".repeat(150);

interface Fixture {
  core: ReturnType<typeof createCore>;
  state: CompressionState;
  messages: CoreMessage[];
}

/** Three clean T1 blocks (b2..b4) over a seeded b1, mirroring the #5789
 *  user-shape fixture: u0/a0→b1, r1/k1/l1→b2, u1/a1→b3, r2/k2→b4, with
 *  l2/t2/new-user left live at the tail. */
function buildFixture(): Fixture {
  const core = createCore();
  const messages: CoreMessage[] = [
    { id: "u0", role: "user", contentType: "text", text: LONG },
    { id: "a0", role: "assistant", contentType: "text", text: "Previous work finished." },
    { id: "r1", role: "assistant", contentType: "reasoning", text: "Inspect the current state." },
    { id: "k1", role: "assistant", contentType: "tool-call", toolName: "Read", toolCallId: "c1", text: '{"path":"/tmp/a.txt"}' },
    { id: "l1", role: "tool", contentType: "tool-result", toolName: "Read", toolCallId: "c1", text: LONG },
    { id: "u1", role: "user", contentType: "text", text: LONG },
    { id: "a1", role: "assistant", contentType: "text", text: "More prior context." },
    { id: "r2", role: "assistant", contentType: "reasoning", text: "Check the tail." },
    { id: "k2", role: "assistant", contentType: "tool-call", toolName: "Read", toolCallId: "c2", text: '{"path":"/tmp/b.txt"}' },
    { id: "l2", role: "tool", contentType: "tool-result", toolName: "Read", toolCallId: "c2", text: LONG },
    { id: "t2", role: "assistant", contentType: "text", text: "Tail turn done." },
    { id: "new-user", role: "user", contentType: "text", text: "Continue." },
  ];
  const state = createInitialState();
  let nextRef = 1;
  for (const m of messages) {
    const ref = `m${String(nextRef++).padStart(5, "0")}`;
    state.messageRefs.byRaw[m.id] = ref;
    state.messageRefs.byRef[ref] = m.id;
  }
  const seeded = core.applyCompression({
    messages,
    state,
    config,
    ranges: [{ startRef: state.messageRefs.byRaw["u0"]!, endRef: state.messageRefs.byRaw["a0"]!, summary: SUMMARY }],
  });
  if (seeded.result.blocksCreated !== 1 || seeded.result.errors.length !== 0) {
    throw new Error(`fixture seed failed: ${JSON.stringify(seeded.result)}`);
  }
  const push = (blockId: string, runId: string, ids: string[], tier = 1) => {
    seeded.state.blocks.push({
      ...seeded.state.blocks[0]!,
      blockId,
      runId,
      tier,
      directMessageIds: [...ids],
      effectiveMessageIds: [...ids],
      compressedTokens: ids.length * 100,
      startRef: state.messageRefs.byRaw[ids[0]!]!,
      endRef: state.messageRefs.byRaw[ids[ids.length - 1]!]!,
    });
  };
  push("b2", "r2", ["r1", "k1", "l1"]);
  push("b3", "r3", ["u1", "a1"]);
  push("b4", "r4", ["r2", "k2"]);
  seeded.state.nextBlockId = 5;
  seeded.state.nextRunId = 5;
  seeded.state.stats.compressionCount = 4;
  return { core, state: seeded.state, messages };
}

/** Egress-shaped view: every block's content (u0..k2) is folded OUT; only the
 *  live tail remains. This is the shape that deadlocked the old code. */
function egressTailView(messages: CoreMessage[]): CoreMessage[] {
  const keep = new Set(["l2", "t2", "new-user"]);
  return messages.filter((m) => keep.has(m.id));
}

function blockById(state: CompressionState, id: string) {
  return state.blocks.find((b) => b.blockId === id);
}

function activeTier2(state: CompressionState) {
  return state.blocks.find((b) => b.tier === 2 && b.active);
}

describe("block-boundary distill when block content is invisible (T2 deadlock)", () => {
  it("merges tier-1 blocks whose content is folded out of the view", () => {
    const { core, state, messages } = buildFixture();
    const res = core.applyCompression({
      messages: egressTailView(messages),
      state,
      config,
      ranges: [{ startRef: "b1", endRef: "b4", summary: SUMMARY }],
    });
    assert.equal(
      res.result.blocksCreated,
      1,
      `errors=${JSON.stringify(res.result.errors)} warnings=${JSON.stringify(res.result.warnings)}`,
    );
    assert.deepEqual(res.result.errors, []);
    for (const id of ["b1", "b2", "b3", "b4"]) {
      assert.equal(blockById(res.state, id)?.active, false, `${id} should be consumed`);
    }
    const merged = activeTier2(res.state);
    assert.ok(merged, "a tier-2 block should be created");
    assert.deepEqual(merged!.effectiveMessageIds, ["u0", "a0", "r1", "k1", "l1", "u1", "a1", "r2", "k2"]);
  });

  it("self-range bN..bN on an invisible block distills", () => {
    const { core, state, messages } = buildFixture();
    const res = core.applyCompression({
      messages: egressTailView(messages),
      state,
      config,
      ranges: [{ startRef: "b2", endRef: "b2", summary: SUMMARY }],
    });
    assert.equal(res.result.blocksCreated, 1, `errors=${JSON.stringify(res.result.errors)}`);
    assert.equal(blockById(res.state, "b2")?.active, false, "b2 should be consumed");
    const merged = activeTier2(res.state);
    assert.ok(merged, "a tier-2 block should be created");
    assert.deepEqual(merged!.effectiveMessageIds, ["r1", "k1", "l1"]);
  });

  it("reversed span bM..bN resolves the same span as forward", () => {
    const a = buildFixture();
    const b = buildFixture();
    const ra = a.core.applyCompression({
      messages: egressTailView(a.messages),
      state: a.state,
      config,
      ranges: [{ startRef: "b1", endRef: "b4", summary: SUMMARY }],
    });
    const rb = b.core.applyCompression({
      messages: egressTailView(b.messages),
      state: b.state,
      config,
      ranges: [{ startRef: "b4", endRef: "b1", summary: SUMMARY }],
    });
    assert.equal(ra.result.blocksCreated, 1);
    assert.equal(rb.result.blocksCreated, 1);
    assert.deepEqual(activeTier2(rb.state)!.effectiveMessageIds, activeTier2(ra.state)!.effectiveMessageIds);
  });

  it("missing block endpoint reports unknown (typo), not already-compressed", () => {
    const { core, state, messages } = buildFixture();
    // Full view so the real endpoint b1 resolves; b99 does not exist. The
    // ID-span fast path must NOT engage (end block missing) and must fall
    // through to the anchor path, which reports the typo as "unknown".
    const res = core.applyCompression({
      messages,
      state,
      config,
      ranges: [{ startRef: "b1", endRef: "b99", summary: SUMMARY }],
    });
    assert.equal(res.result.blocksCreated, 0);
    const all = [...res.result.errors, ...res.result.warnings].join(" ");
    assert.match(all, /does not exist|unknown|b99/i);
    assert.doesNotMatch(all, /already compressed/i);
  });

  it("mixed view (some block content visible) merges the invisible blocks", () => {
    const { core, state, messages } = buildFixture();
    // b4's content (r2,k2) stays visible; b1..b3 are folded out. b4's tool-call
    // k2 is visible while its result l2 sits outside the fold span, so the #5789
    // turn-integrity ladder keeps b4 ACTIVE (coverage intact) and completes the
    // merge around it — the invisible b1..b3 are still distilled.
    const keep = new Set(["r2", "k2", "l2", "t2", "new-user"]);
    const view = messages.filter((m) => keep.has(m.id));
    const res = core.applyCompression({
      messages: view,
      state,
      config,
      ranges: [{ startRef: "b1", endRef: "b4", summary: SUMMARY }],
    });
    assert.equal(
      res.result.blocksCreated,
      1,
      `errors=${JSON.stringify(res.result.errors)} warnings=${JSON.stringify(res.result.warnings)}`,
    );
    for (const id of ["b1", "b2", "b3"]) {
      assert.equal(blockById(res.state, id)?.active, false, `${id} should be consumed`);
    }
    assert.equal(blockById(res.state, "b4")?.active, true, "b4 stays active (#5789 ladder: visible call, result outside span)");
    assert.ok(activeTier2(res.state), "a tier-2 block should be created");
  });

  it("retired block interior to the span is merged around, not consumed", () => {
    const { core, state, messages } = buildFixture();
    // #5765: a retired block keeps active=true, so it sits inside an ID span's
    // [lo, hi]. resolveBlockSpan must skip it - consuming a retired block would
    // re-summarize its material and break acp_restore's rollback guarantee, and
    // the #5765 guard would reject the whole nudge-advertised merge. This pins
    // that a retired INTERIOR block is merged around (stays active+retired)
    // while the live siblings still distill into the tier-2 block.
    blockById(state, "b2")!.retired = true;
    const res = core.applyCompression({
      messages: egressTailView(messages),
      state,
      config,
      ranges: [{ startRef: "b1", endRef: "b4", summary: SUMMARY }],
    });
    assert.equal(
      res.result.blocksCreated,
      1,
      "errors=" + JSON.stringify(res.result.errors) + " warnings=" + JSON.stringify(res.result.warnings),
    );
    assert.deepEqual(res.result.errors, []);
    const retired = blockById(res.state, "b2")!;
    assert.equal(retired.active, true, "retired b2 must stay active");
    assert.equal(retired.retired, true, "retired b2 must stay retired (not consumed)");
    for (const id of ["b1", "b3", "b4"]) {
      assert.equal(blockById(res.state, id)?.active, false, id + " should be consumed");
    }
    const merged = activeTier2(res.state);
    assert.ok(merged, "a tier-2 block should be created");
    // b2's material (r1,k1,l1) is NOT re-summarized into the merge.
    assert.deepEqual(merged!.effectiveMessageIds, ["u0", "a0", "u1", "a1", "r2", "k2"]);
  });
});
