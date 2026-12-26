// #8432 turn-aligned folding — bidirectional gate tests (AGENTS.md #3617
// discipline: every gate asserts BOTH directions — fires when on, silent when
// off).
//
// The mode splits the user channel into turn anchors (the user message that
// starts a turn; soft-protected, verbatim on the wire) and mid-turn appends
// ("steers"; span-safe carve, never a fold boundary). No size cap: every turn-start user message is an anchor whatever
// its size, and classification never consults a token estimator.
import test from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../kernel/src/config.js";
import {
  buildCompressibleRanges,
  computeProtectedRefs,
} from "../kernel/src/recommend.js";
import { createInitialState } from "../kernel/src/state.js";
import { assignRefs } from "../kernel/src/refs.js";
import { classifyTurnMessages } from "../kernel/src/turn-anchors.js";
import { renderNudgeText } from "../kernel/src/nudge-text.js";
import {
  projectUnit,
  buildProjectionShared,
} from "../kernel/src/unit-projection.js";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { SUMMARY_HEADER } from "../kernel/src/prune.js";
import type {
  CompressionBlock,
  CoreMessage,
  NudgeDecision,
} from "../kernel/src/types.js";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
  extra: Partial<CoreMessage> = {},
): CoreMessage {
  return { id, role, contentType: "text", text, ...extra };
}

const toolCall = (id: string, callId: string, text = "{}"): CoreMessage =>
  msg(id, text, "assistant", { contentType: "tool-call", toolCallId: callId, toolName: "bash" });
const toolResult = (id: string, callId: string, text = "ok"): CoreMessage =>
  msg(id, text, "tool", { contentType: "tool-result", toolCallId: callId });

function setup(messages: CoreMessage[], overrides = {}) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  const config = defaultConfig(200000, {
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    compress: { minCompressRange: 200, maxSummaryLength: 20000, minSummaryLength: 50 },
    ...overrides,
  });
  return { state, config };
}

const NOTE_FRAGMENT = "Turn-aligned mode is ON";

// ---------------------------------------------------------------------------
// classification (kernel/src/turn-anchors.ts)
// ---------------------------------------------------------------------------

test("#8432 classify: off (unset) yields empty sets — legacy path untouched", () => {
  const msgs = [msg("u1", "task"), msg("a1", "work", "assistant"), msg("u2", "more")];
  const { config } = setup(msgs); // no turnAligned
  const { anchors, steers } = classifyTurnMessages(msgs, new Set(), config);
  assert.equal(anchors.size, 0);
  assert.equal(steers.size, 0);
});

test("#8432 classify: turn starts after assistant work are anchors; tool/work predecessors are steers", () => {
  const msgs = [
    msg("u1", "first task"), // session start → anchor
    toolCall("c1", "call_1"),
    toolResult("r1", "call_1"),
    msg("u2", "also check the logs"), // steer — tool-result predecessor
    msg("a1", "done with that", "assistant"),
    msg("u3", "second task"), // anchor — assistant predecessor
    toolCall("c2", "call_2"),
    toolResult("r2", "call_2"),
    msg("u4", "quick follow-up"), // steer — tool-result predecessor
    msg("a2", "wrapped up", "assistant"),
    msg("u5", "third task"), // anchor
  ];
  const { config } = setup(msgs, { turnAligned: true });
  const { anchors, steers } = classifyTurnMessages(msgs, new Set(), config);
  assert.deepEqual([...anchors].sort(), ["u1", "u3", "u5"]);
  assert.deepEqual([...steers].sort(), ["u2", "u4"]);
});

test("#8432 classify: chained user messages — the second is a steer, not a boundary", () => {
  const msgs = [msg("u1", "first"), msg("u2", "and again right away")];
  const { config } = setup(msgs, { turnAligned: true });
  const { anchors, steers } = classifyTurnMessages(msgs, new Set(), config);
  assert.deepEqual([...anchors], ["u1"]);
  assert.deepEqual([...steers], ["u2"]);
});

test("#8432 classify: oversized turn-start user messages are anchors like any other (cap removed)", () => {
  const huge = "x".repeat(8000 * 4 + 4); // miles past the old 8000-token cap
  const msgs = [
    msg("u1", "task with a pasted log"),
    toolCall("c1", "call_1"),
    toolResult("r1", "call_1", huge), // tool results are never classified
    msg("a1", "work", "assistant"),
    msg("u2", huge), // huge but turn-start (assistant predecessor) → anchor
    msg("a2", "more work", "assistant"),
    msg("u3", "normal user"),
  ];
  const { config } = setup(msgs, { turnAligned: true });
  const { anchors, steers } = classifyTurnMessages(msgs, new Set(), config);
  assert.deepEqual([...anchors].sort(), ["u1", "u2", "u3"]);
  assert.equal(steers.size, 0);
});

test("#8432 classify: summary carriers and covered ids are invisible predecessors", () => {
  // A fold summary spliced into the user channel must not flip the next real
  // user message into a steer, and a folded (covered) tool-result must not
  // either — otherwise every post-fold user message loses its anchor role.
  const carrier = msg("s1", SUMMARY_HEADER + " b1 folded work");
  const msgs = [
    msg("a1", "pre-summary work", "assistant"),
    carrier,
    msg("u1", "task after the summary"), // anchor — carrier skipped
  ];
  const { config } = setup(msgs, { turnAligned: true });
  const { anchors, steers } = classifyTurnMessages(msgs, new Set(), config);
  assert.deepEqual([...anchors], ["u1"]);
  assert.equal(steers.size, 0);

  const coveredResult = toolResult("r1", "call_1");
  const msgs2 = [coveredResult, msg("u1", "task after a fold")];
  const { anchors: a2, steers: s2 } = classifyTurnMessages(
    msgs2,
    new Set(["r1"]),
    config,
  );
  assert.deepEqual([...a2], ["u1"], "covered predecessor does not make it a steer");
  assert.equal(s2.size, 0);
});

// ---------------------------------------------------------------------------
// protection zone (computeProtectedRefs Rule 4) + ranges
// ---------------------------------------------------------------------------

test("#8432 zone: anchors join the soft zone when on; untouched when off", () => {
  const msgs = [
    msg("u1", "task one"),
    toolCall("c1", "call_1", "call payload ".repeat(50)),
    toolResult("r1", "call_1", "result payload ".repeat(50)),
    msg("a1", "done", "assistant"),
    msg("u2", "task two"),
    msg("a2", "working", "assistant"),
  ];
  const on = setup(msgs, { turnAligned: true });
  const refsOn = computeProtectedRefs(msgs, on.state, on.config);
  assert.ok(refsOn.has("m00001"), "first anchor is zone-protected");
  assert.ok(refsOn.has("m00005"), "second anchor is zone-protected");

  const off = setup(msgs); // turnAligned unset; preserveN=0 isolates Rule 4
  const refsOff = computeProtectedRefs(msgs, off.state, off.config);
  assert.ok(!refsOff.has("m00001"), "off: anchors are not zone-protected");
  assert.ok(!refsOff.has("m00005"), "off: no extra protection at all");
});

test("#8432 zone: a steer is NOT a zone member (span-safe carve class)", () => {
  const msgs = [
    msg("u1", "task one"),
    toolCall("c1", "call_1", "call payload ".repeat(50)),
    toolResult("r1", "call_1", "result payload ".repeat(50)),
    msg("u2", "also check the logs"), // steer
    msg("a1", "done", "assistant"),
  ];
  const { state, config } = setup(msgs, { turnAligned: true });
  const refs = computeProtectedRefs(msgs, state, config);
  assert.ok(refs.has("m00001"), "anchor protected");
  assert.ok(!refs.has("m00004"), "steer is not a zone member");
});

test("#8432 ranges: steers surface as protected entries, anchors hard-break ranges", () => {
  const big = (s: string) => s.repeat(60);
  const msgs = [
    msg("u1", "task one"),
    toolCall("c1", "call_1", big("call payload ")),
    toolResult("r1", "call_1", big("result payload ")),
    msg("u2", "also check the logs"), // steer — inside turn 1's work
    msg("a1", big("assistant analysis "), "assistant"),
    msg("u3", "task two"), // anchor — hard gap
    msg("a2", big("more assistant work "), "assistant"),
  ];
  const on = setup(msgs, { turnAligned: true });
  const refsOn = computeProtectedRefs(msgs, on.state, on.config);
  const rangesOn = buildCompressibleRanges(msgs, on.state, on.config, refsOn);

  // steer rides the protected list with its explicit label
  const steerRange = rangesOn.protected.find((r) => r.startRef === "m00004");
  assert.ok(steerRange, "steer is listed under protected");
  assert.deepEqual(steerRange!.tools, ["user (mid-turn append)"]);

  // no compressible range spans an anchor
  for (const r of rangesOn.compressible) {
    assert.ok(
      !(r.startRef <= "m00001" && r.endRef >= "m00001"),
      `range ${r.startRef}–${r.endRef} must not span anchor m00001`,
    );
    assert.ok(
      !(r.startRef <= "m00006" && r.endRef >= "m00006"),
      `range ${r.startRef}–${r.endRef} must not span anchor m00006`,
    );
  }
  // ...but real foldable mass remains (the gate must not zero out)
  assert.ok(
    rangesOn.compressible.some((r) => r.count >= 2),
    "work inside each turn stays foldable",
  );

  // off: the same array folds freely — anchors are compressible, no steer label
  const off = setup(msgs);
  const refsOff = computeProtectedRefs(msgs, off.state, off.config);
  const rangesOff = buildCompressibleRanges(msgs, off.state, off.config, refsOff);
  assert.ok(
    rangesOff.compressible.some((r) => r.startRef <= "m00001" && r.endRef >= "m00001"),
    "off: the first turn folds including its user anchor",
  );
  assert.ok(
    !rangesOff.protected.some((r) => r.tools.includes("user (mid-turn append)")),
    "off: no steer label anywhere",
  );
});

test("#8432 ranges: an oversized turn-start user log is anchor-protected when on (cap removed)", () => {
  const big = "x".repeat(6000); // real compressible mass, past any floor
  const msgs = [
    msg("u1", "task"),
    msg("a1", big, "assistant"),
    msg("u2", "y".repeat(8000 * 4 + 4)), // pasted log — huge, but turn-start
    msg("a2", big, "assistant"),
  ];
  const { state, config } = setup(msgs, { turnAligned: true });
  const refs = computeProtectedRefs(msgs, state, config);
  assert.ok(refs.has("m00003"), "oversized turn-start log joins the soft zone");
  const ranges = buildCompressibleRanges(msgs, state, config, refs);
  assert.ok(
    ranges.compressible.some((r) => r.startRef <= "m00002" && r.endRef >= "m00002"),
    "work mass around the anchor is still offered",
  );
  assert.ok(
    !ranges.compressible.some((r) => r.startRef <= "m00003" && r.endRef >= "m00003"),
    "no compressible range spans the anchor",
  );
});

// ---------------------------------------------------------------------------
// nudge text (the model-facing surface)
// ---------------------------------------------------------------------------

const BASE_BREAKDOWN = {
  usage: 0.5,
  growth: 0,
  growthReference: 0,
  effectiveThreshold: 0,
  nudgeGrowthTokens: 50_000,
  growthFloor: 50_000,
  hasPendingNudge: 0,
  overLimit: 0,
  emergencyOverride: 0,
  pendingT1: 0,
  pendingT2: 0,
  pendingT3: 0,
  maxPending: 0,
};

function decision(overrides: Partial<NudgeDecision> = {}): NudgeDecision {
  return {
    shouldInject: true,
    reason: "test",
    compressibleRanges: [],
    protectedRanges: [],
    activeBlockSpans: [],
    contextUsage: 0.5,
    tier: null,
    breakdown: { ...BASE_BREAKDOWN },
    ...overrides,
  };
}

test("#8432 nudge: all three variants carry the turn-aligned note when on", () => {
  const gentle = renderNudgeText(decision({ turnAligned: true }));
  assert.ok(gentle.text.includes(NOTE_FRAGMENT), "gentle carries the note");
  // Cap-removal guard: the promise is absolute — the note must promise
  // verbatim retention and carry no size-cap escape hatch.
  assert.ok(
    gentle.text.includes("stays verbatim on the wire"),
    "note promises verbatim retention (no cap)",
  );
  assert.ok(!gentle.text.includes("8000"), "note carries no 8000-token cap clause");

  const emergency = renderNudgeText(
    decision({
      turnAligned: true,
      contextUsage: 0.95,
      breakdown: { ...BASE_BREAKDOWN, emergencyOverride: 1 },
    }),
  );
  assert.ok(emergency.text.includes(NOTE_FRAGMENT), "emergency carries the note");

  for (const tier of [2, 3] as const) {
    const distilled = renderNudgeText(
      decision({ turnAligned: true, tier, tierTargetBlocks: [] }),
    );
    assert.ok(distilled.text.includes(NOTE_FRAGMENT), `tier-${tier} carries the note`);
  }
});

test("#8432 nudge: the note is absent when the mode is off (byte-identical text)", () => {
  const off = renderNudgeText(decision());
  assert.ok(!off.text.includes(NOTE_FRAGMENT));
  const emergency = renderNudgeText(
    decision({
      turnAligned: false,
      contextUsage: 0.95,
      breakdown: { ...BASE_BREAKDOWN, emergencyOverride: 1 },
    }),
  );
  assert.ok(!emergency.text.includes(NOTE_FRAGMENT));
  const tier2 = renderNudgeText(
    decision({ turnAligned: false, tier: 2, tierTargetBlocks: [] }),
  );
  assert.ok(!tier2.text.includes(NOTE_FRAGMENT));
});

test("#8432 nudge: the note is protocol-neutral (rides every lane the same way)", () => {
  for (const protocol of ["openai", "responses", "google", "anthropic"] as const) {
    const rendered = renderNudgeText(decision({ turnAligned: true }), undefined, {}, protocol);
    assert.ok(rendered.text.includes(NOTE_FRAGMENT), `${protocol} lane carries the note`);
  }
});

// ---------------------------------------------------------------------------
// host config surface (src/compress-settings.ts)
// ---------------------------------------------------------------------------

test("#8432 host: applyCompressSettings maps turnAligned to the top-level kernel field", () => {
  const base = defaultConfig(200000);
  assert.equal(base.turnAligned, undefined, "kernel default stays off");

  const on = applyCompressSettings(base, 200000, { turnAligned: true });
  assert.equal(on.turnAligned, true);

  const off = applyCompressSettings(base, 200000, { turnAligned: false });
  assert.equal(off.turnAligned, false, "an explicit false survives");

  const unset = applyCompressSettings(base, 200000, {});
  assert.equal(unset.turnAligned, undefined, "unset stays undefined (legacy path)");
});

// ---------------------------------------------------------------------------
// #8434 regressions: advertise/execute classification parity
// ---------------------------------------------------------------------------

test("#8434 regression: steer classification needs the REAL covered set — empty covered drifts across a fold", () => {
  // Shape: u1 → c1(tool-call) → r1(tool-result) → a2(text) → [fold c1..a2] → u2.
  // After the fold, u2's nearest VISIBLE predecessor is u1 (c1/r1/a2 covered)
  // → steer. An empty covered set still sees a2 (assistant) → anchor. The two
  // views disagreeing is exactly the drift that let the apply side fold a
  // steer the screen side had advertised as protected (#8434 Finding B).
  const msgs = [
    msg("u1", "first task"),
    toolCall("c1", "call_1"),
    toolResult("r1", "call_1"),
    msg("a2", "interim result", "assistant"),
    msg("u2", "user addition mid-turn"),
  ];
  const { config } = setup(msgs, { turnAligned: true });
  const real = classifyTurnMessages(msgs, new Set(["c1", "r1", "a2"]), config);
  assert.ok(
    real.steers.has("u2"),
    "real covered: the visible predecessor is u1 → steer",
  );
  const empty = classifyTurnMessages(msgs, new Set(), config);
  assert.ok(
    empty.anchors.has("u2"),
    "empty covered: a2 looks visible → anchor (the drift shape)",
  );
});

test("#8434 regression: apply-side shared keeps a post-fold steer visible (#3236 parity)", () => {
  const msgs = [
    msg("u1", "first task"),              // m00001 anchor
    toolCall("c1", "call_1"),             // m00002 covered
    toolResult("r1", "call_1"),           // m00003 covered
    msg("a2", "interim result", "assistant"), // m00004 covered
    msg("u2", "mid-turn addition"),       // m00005 steer once c1..a2 are covered
    msg("a3", "more work", "assistant"),  // m00006 foldable
    msg("u3", "next task"),               // m00007 anchor (also newest user)
  ];
  const { state, config } = setup(msgs, { turnAligned: true });
  const coveredBlock: CompressionBlock = {
    blockId: "b1",
    runId: "run1",
    tier: 1,
    summary: "folded work",
    directMessageIds: ["c1", "r1", "a2"],
    effectiveMessageIds: ["c1", "r1", "a2"],
    directBlockIds: [],
    compressedTokens: 30,
    createdAt: 1,
    survivedCount: 0,
    generation: "young",
    active: true,
  };
  state.blocks = [coveredBlock];
  const baseInput = {
    messages: msgs,
    state,
    config,
    startRef: "m00002",
    endRef: "m00006",
    preExistingCoverage: new Set(["c1", "r1", "a2"]),
    protectedMessageIds: new Set<string>(),
  };
  // The FIXED apply path: shared built from the real covered set + the
  // production estimator (exactly what applySingleRange now passes).
  const withShared = projectUnit({
    ...baseInput,
    shared: buildProjectionShared(msgs, state, config),
  });
  assert.equal(withShared.fatal, null);
  assert.ok(
    !withShared.effectiveMessageIds.has("u2"),
    "steer u2 is carved — stays visible",
  );
  assert.ok(
    withShared.filteredIds.includes("a3") &&
      !withShared.filteredIds.includes("u2"),
    "filteredIds (the kept set) holds a3, not the carved u2",
  );
  assert.ok(
    withShared.effectiveMessageIds.has("a3"),
    "ordinary work a3 still folds",
  );
  // The PRE-FIX fallback (no shared → empty covered → u2 classifies as an
  // anchor, never carved) folded the steer — the drift this pins shut.
  const withoutShared = projectUnit({ ...baseInput });
  assert.ok(
    withoutShared.effectiveMessageIds.has("u2"),
    "legacy fallback would fold u2 (the bug shape, kept as a regression witness)",
  );
});

test("#8434 regression: successive folds grow the covered set — classification and carve stay stable (F-6)", () => {
  // Two work stretches, each closed by a mid-turn append, folded in two
  // successive folds. The point: classification reads the GROWN covered set,
  // and both appends stay steers (never anchors, never folded) no matter how
  // much work accumulates around them (#8434 review finding F-6 — no
  // successive-fold coverage existed).
  const msgs = [
    msg("u1", "first task"),                        // m00001 anchor
    toolCall("c1", "call_1"),                       // m00002 fold-1 work
    toolResult("r1", "call_1"),                     // m00003 fold-1 work
    msg("u2", "mid-turn addition #1"),              // m00004 steer (pred r1)
    msg("a2", "fold-1 tail work text", "assistant"), // m00005 fold-1 work
    toolCall("c3", "call_3"),                       // m00006 fold-2 work
    toolResult("t3", "call_3"),                     // m00007 fold-2 work
    msg("u3", "mid-turn addition #2"),              // m00008 steer (pred t3)
    msg("a4", "fold-2 tail work text", "assistant"), // m00009 fold-2 work
  ];
  const { state, config } = setup(msgs, { turnAligned: true });

  // Fully grown covered set: both folds landed (u2/u3 carved, never covered).
  const coveredAll = new Set(["c1", "r1", "a2", "c3", "t3", "a4"]);
  const cls = classifyTurnMessages(msgs, coveredAll, config);
  assert.deepEqual(
    [...cls.steers].sort(),
    ["u2", "u3"],
    "both appends stay steers under the fully grown covered set",
  );
  assert.deepEqual([...cls.anchors], ["u1"], "the turn anchor stays an anchor");

  // Fold 2 in flight: only fold 1 is covered. The projection must carve u3
  // (its work predecessors are visible tool messages → steer) while folding
  // the second work stretch — and the shared surface must carry u2 as a
  // steer too (it was carved by fold 1 and stays visible).
  const b1: CompressionBlock = {
    blockId: "b1",
    runId: "run1",
    tier: 1,
    summary: "fold-1 work",
    directMessageIds: ["c1", "r1", "a2"],
    effectiveMessageIds: ["c1", "r1", "a2"],
    directBlockIds: [],
    compressedTokens: 30,
    createdAt: 1,
    survivedCount: 0,
    generation: "young",
    active: true,
  };
  state.blocks = [b1];
  const proj = projectUnit({
    messages: msgs,
    state,
    config,
    startRef: "m00006",
    endRef: "m00009",
    preExistingCoverage: new Set(),
    protectedMessageIds: new Set<string>(),
    shared: buildProjectionShared(msgs, state, config),
  });
  assert.equal(proj.fatal, null);
  assert.ok(
    !proj.effectiveMessageIds.has("u3"),
    "fold-2 steer u3 is carved — stays visible",
  );
  assert.ok(
    proj.effectiveMessageIds.has("c3") &&
      proj.effectiveMessageIds.has("t3") &&
      proj.effectiveMessageIds.has("a4"),
    "fold-2 work folds",
  );
  const shared2 = buildProjectionShared(msgs, state, config);
  assert.ok(
    shared2.turnSteers?.has("u2") && shared2.turnSteers?.has("u3"),
    "the shared carve surface carries both appends",
  );
});

test("#8434 regression (updated for cap removal): classification is estimator-free — size never changes the verdict", () => {
  // The cap judged message size with a token estimator (#8434 Finding A:
  // chars/4 vs the production CJK 1:1 estimator drifted — an oversized CJK
  // append was advertised foldable yet carved on apply). The cap was removed and the estimator left the classify
  // signature, so size-drift is impossible by construction: an oversized
  // message classifies purely by its predecessor, exactly like a small one.
  const cjk = "日".repeat(8100); // >> the old 8000-token cap under any estimator
  const steerMsgs = [
    msg("u1", "task"),
    toolCall("c1", "call_1"),
    toolResult("r1", "call_1"),
    msg("u2", cjk), // tool-result predecessor → steer, size irrelevant
  ];
  const { config } = setup(steerMsgs, { turnAligned: true });
  const s = classifyTurnMessages(steerMsgs, new Set(), config);
  assert.ok(s.steers.has("u2") && !s.anchors.has("u2"), "oversized CJK append is a steer");
  const anchorMsgs = [
    msg("a1", "work", "assistant"),
    msg("u1", cjk), // assistant predecessor → anchor, size irrelevant
  ];
  const a = classifyTurnMessages(anchorMsgs, new Set(), config);
  assert.ok(a.anchors.has("u1"), "oversized CJK turn-start is an anchor");
});
