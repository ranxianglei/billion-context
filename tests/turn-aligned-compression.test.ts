// #9753 turn-aligned folding — recommendation-layer turn alignment.
//
// Turn alignment is a RECOMMENDATION-LAYER concern: TurnStrategy segments the
// visible stream at turn anchors. The kernel no longer PROTECTS user messages —
// Rule 4 (anchor soft-zone), the TURN_ANCHOR_MAX_TOKENS protection cap, and the
// steer span-safe carve were all removed (owner directive 2026-12-31). A turn's
// user message folds into that turn's summary like any other message; the
// summary must capture the user's intent (see TURN_ALIGNED_NOTE). Classification
// (classifyTurnMessages) is unchanged: it still splits the user channel into
// anchors and mid-turn appends ("steers") for the recommendation layer.
//
// Bidirectional gate discipline (AGENTS.md #3617): classification and the nudge
// note assert BOTH directions — active when turnAligned is on, silent when off.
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
import { applyCompressSettings } from "../src/compress-settings.ts";
import { SUMMARY_HEADER } from "../kernel/src/prune.js";
import type { CoreMessage, NudgeDecision } from "../kernel/src/types.js";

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
// classification (kernel/src/turn-anchors.ts) — unchanged by #9753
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

test("#9753 classify: covered-set parity — the real covered set decides steer vs anchor", () => {
  // Shape: u1 → c1(tool-call) → r1(tool-result) → a2(text) → u2.
  // After c1/r1/a2 are covered, u2's nearest VISIBLE predecessor is u1 → steer.
  // With an empty covered set, a2 still looks visible → anchor. Classification
  // must read the real covered set (TurnStrategy segments on it); an empty set
  // drifts to the wrong side of the boundary.
  const msgs = [
    msg("u1", "first task"),
    toolCall("c1", "call_1"),
    toolResult("r1", "call_1"),
    msg("a2", "interim result", "assistant"),
    msg("u2", "user addition mid-turn"),
  ];
  const { config } = setup(msgs, { turnAligned: true });
  const real = classifyTurnMessages(msgs, new Set(["c1", "r1", "a2"]), config);
  assert.ok(real.steers.has("u2"), "real covered: the visible predecessor is u1 → steer");
  const empty = classifyTurnMessages(msgs, new Set(), config);
  assert.ok(empty.anchors.has("u2"), "empty covered: a2 looks visible → anchor (the drift shape)");
});

test("#9753 no size cap: an oversized user message at turn start is still an anchor", () => {
  // The old TURN_ANCHOR_MAX_TOKENS cap made oversized user messages "neither
  // anchor nor steer" (a pasted log stayed foldable). The cap is removed —
  // classification is purely positional now: size never changes the role.
  const bigLog = "x".repeat(40000); // would have blown the old 8000-token cap
  const msgs = [
    msg("a0", "prior work", "assistant"),
    msg("u1", bigLog), // assistant predecessor → anchor, no cap exemption
  ];
  const { config } = setup(msgs, { turnAligned: true });
  const { anchors, steers } = classifyTurnMessages(msgs, new Set(), config);
  assert.ok(anchors.has("u1"), "oversized user message at turn start is an anchor");
  assert.ok(!steers.has("u1"));
});

// ---------------------------------------------------------------------------
// no kernel protection (#9753: Rule 4 + cap + steer carve removed)
// ---------------------------------------------------------------------------

test("#9753 protection removed: turn anchors are NOT zone-protected (Rule 4 gone)", () => {
  const msgs = [
    msg("u1", "task one"),
    toolCall("c1", "call_1", "call payload ".repeat(50)),
    toolResult("r1", "call_1", "result payload ".repeat(50)),
    msg("a1", "done", "assistant"),
    msg("u2", "task two"),
    msg("a2", "working", "assistant"),
  ];
  // turnAligned ON: anchors are NOT soft-zone protected (Rule 4 removed).
  const on = setup(msgs, { turnAligned: true });
  const refsOn = computeProtectedRefs(msgs, on.state, on.config);
  assert.ok(!refsOn.has("m00001"), "first anchor is NOT zone-protected");
  assert.ok(!refsOn.has("m00005"), "second anchor is NOT zone-protected");

  // turnAligned OFF: also not protected — nothing changed for anchors.
  const off = setup(msgs);
  const refsOff = computeProtectedRefs(msgs, off.state, off.config);
  assert.ok(!refsOff.has("m00001"), "off: anchors are not zone-protected");
  assert.ok(!refsOff.has("m00005"), "off: no extra protection at all");
});

test("#9753 protection removed: steers carry no protected label; user messages stay foldable", () => {
  const big = (s: string) => s.repeat(60);
  const msgs = [
    msg("u1", "task one"),
    toolCall("c1", "call_1", big("call payload ")),
    toolResult("r1", "call_1", big("result payload ")),
    msg("u2", "also check the logs"), // steer — tool-result predecessor
    msg("a1", big("assistant analysis "), "assistant"),
    msg("u3", "task two"), // anchor — assistant predecessor
    msg("a2", big("more assistant work "), "assistant"),
  ];
  const { state, config } = setup(msgs, { turnAligned: true });
  const refs = computeProtectedRefs(msgs, state, config);
  const ranges = buildCompressibleRanges(msgs, state, config, refs);

  assert.ok(!refs.has("m00001"), "anchor u1 is not protected");
  assert.ok(!refs.has("m00004"), "steer u2 is not protected");
  assert.ok(!refs.has("m00006"), "anchor u3 is not protected");
  // The steer "mid-turn append" protected label is gone (steer carve removed).
  assert.ok(
    !ranges.protected.some((r) => r.tools.includes("user (mid-turn append)")),
    "no mid-turn-append protected label",
  );
  // Foldable mass remains — user messages sit in compressible ranges, not gaps.
  assert.ok(ranges.compressible.length > 0, "foldable mass remains");
  assert.ok(
    ranges.compressible.some((r) => r.count >= 2),
    "work folds into multi-message ranges",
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
// host config surface (src/compress-settings.ts + src/config.ts)
// ---------------------------------------------------------------------------

test("#9753 host: applyCompressSettings maps turnAligned + recommendStrategy to the top-level kernel fields", () => {
  const base = defaultConfig(200000);
  assert.equal(base.turnAligned, undefined, "kernel default stays off");
  assert.equal(base.recommendStrategy, undefined, "kernel default strategy stays unset");

  const on = applyCompressSettings(base, 200000, { turnAligned: true, recommendStrategy: "turn" });
  assert.equal(on.turnAligned, true);
  assert.equal(on.recommendStrategy, "turn");

  const off = applyCompressSettings(base, 200000, { turnAligned: false, recommendStrategy: "message-range" });
  assert.equal(off.turnAligned, false, "an explicit false survives");
  assert.equal(off.recommendStrategy, "message-range", "an explicit message-range survives");

  const unset = applyCompressSettings(base, 200000, {});
  assert.equal(unset.turnAligned, undefined, "unset stays undefined (kernel legacy path)");
  assert.equal(unset.recommendStrategy, undefined);
});

test("#9753 host default: the host base kernel config turns turn-alignment ON; resolution inherits it", () => {
  // Mirrors src/config.ts kernelConfig: { ...defaultConfig(limit), turnAligned: true,
  // recommendStrategy: "turn", ... } — the single source of the product default.
  const hostBase = {
    ...defaultConfig(200000),
    turnAligned: true,
    recommendStrategy: "turn" as const,
  };
  assert.equal(hostBase.turnAligned, true, "host base turns turn-alignment on");
  assert.equal(hostBase.recommendStrategy, "turn");

  // Fallback path (no compress settings): resolveRequestConfig / liveFileOverlayConfig
  // `return base` as-is → the default is already on. The resolution layer
  // (applyCompressSettings) inherits from base when a level leaves them unset.
  const resolved = applyCompressSettings(hostBase, 200000, {});
  assert.equal(resolved.turnAligned, true, "unset inherits the host default (on)");
  assert.equal(resolved.recommendStrategy, "turn");

  // An explicit opt-out at any level still wins.
  const optedOut = applyCompressSettings(hostBase, 200000, {
    turnAligned: false,
    recommendStrategy: "message-range",
  });
  assert.equal(optedOut.turnAligned, false, "explicit false opts out");
  assert.equal(optedOut.recommendStrategy, "message-range", "explicit message-range opts out");
});
