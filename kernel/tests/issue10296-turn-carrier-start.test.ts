import { test } from "node:test";
import assert from "node:assert/strict";
import { TurnStrategy } from "../src/turn-strategy.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { DefaultPlanStrategy } from "../src/plan-strategy.js";
import { refNumber } from "../src/recommend.js";
import { defaultCountTokens } from "../src/tokenize.js";
import type { Config, CoreMessage } from "../src/types.js";

// #10296 (funnel stranding, TurnStrategy path): a booked summary carrier
// (acp_summary_bN) is never compressible, and the plan door (isSummaryEndpoint)
// rejects ANY range endpointing on it. buildCompressibleRanges (the
// MessageRangeStrategy path) already skips the carrier via isSyntheticOrPruned,
// but buildSpanRanges — the range builder TurnStrategy uses, and the LIVE
// strategy since #9753 (turnAligned:true, recommendStrategy:"turn") — did NOT.
// So the carrier became the START ref of the range behind it; the plan rejected
// that whole range, stranding the entire region after the carrier. Live session
// ses_d29253ed8ffea: region m00444..m00533 (~49K tok) — only the post-split tail
// (8098 tok) was ever offered; the head folded to nothing while the wire hit 89%.
// buildSpanRanges must skip the carrier with the SAME predicate buildCompressibleRanges
// uses, closing the open range so the next range starts at the first real message.

function config(): Config {
  return {
    tiers: { enabled: false },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 20000, minSummaryLength: 1 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    turnAligned: true,
  } as Config;
}

function msg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}

test("TurnStrategy: a booked summary carrier is never a range endpoint; the region behind it is offered, not stranded (#10296)", () => {
  // Faithful to the live session: an early user anchor, a folded head (now dead
  // refs), the booked summary carrier of that fold, a large fresh region, then a
  // later user anchor closing the turn.
  const u1 = msg("u1", "question one");
  const folded = Array.from({ length: 6 }, (_, i) =>
    msg(`f${i}`, "x".repeat(2000), i % 2 ? "assistant" : "user"),
  );
  // Live booked carriers are USER-role post-#9963 (turn-anchors.ts excludes
  // isSummaryMessageId ids from anchor classification, so this is not a turn
  // boundary); isRenderedSummaryMessage accepts user|system alike.
  const carrier: CoreMessage = {
    id: "acp_summary_b1",
    role: "user",
    contentType: "text",
    text: `<acp tokens="40" type="text">m00002</acp>\n[Compressed conversation section] folded head distillation`,
  };
  const region = Array.from({ length: 30 }, (_, i) =>
    msg(`r${i}`, "r".repeat(2000), "assistant"),
  );
  const u2 = msg("u2", "question two");

  // Number refs over the FULL set (including the soon-dead folded head), exactly
  // as the egress plane numbers a live session, then fold the head out.
  const all = [u1, ...folded, carrier, ...region, u2];
  const state = createInitialState();
  state.messageRefs = assignRefs(all, { existing: state.messageRefs, nextIndex: 1 }).map;
  state.deadRefs = folded.map((m) => state.messageRefs.byRaw[m.id]!);
  const messages = [u1, carrier, ...region, u2];

  const carrierRef = state.messageRefs.byRaw[carrier.id]!;
  const r0Ref = state.messageRefs.byRaw["r0"]!;
  assert.ok(carrierRef && r0Ref, "carrier and first region message must have refs");

  const proposal = new TurnStrategy().propose({
    view: { messages, blocks: [] },
    state,
    config: config(),
    countTokens: defaultCountTokens,
    pressureTarget: 6000, // force the oversized region to split (live: 40885)
  });

  // (1) No recommended range may START or END on the booked carrier.
  for (const r of proposal.ranges) {
    assert.notEqual(r.startRef, carrierRef, "carrier must never be a range START (#10296 stranding)");
    assert.notEqual(r.endRef, carrierRef, "carrier must never be a range END");
  }

  // (2) recommend↔plan agreement: every advertised range survives the plan door.
  const plan = new DefaultPlanStrategy().plan({
    candidates: proposal.ranges,
    messages,
    config: config(),
    state,
    candidateProtectedRefs: new Set(),
  });
  assert.equal(
    plan.rejected.length,
    0,
    `no advertised range may be plan-rejected: ${JSON.stringify(plan.rejected)}`,
  );

  // (3) The region HEAD is offered, not stranded: some plan range covers the
  //     first message after the carrier. Pre-fix the carrier-start head was
  //     summary-endpoint rejected, so only the tail survived and r0 was uncovered.
  const r0Num = refNumber(r0Ref)!;
  const coversHead = plan.ranges.some((r) => {
    const s = refNumber(r.startRef);
    const e = refNumber(r.endRef);
    return s !== null && e !== null && s <= r0Num && r0Num <= e;
  });
  assert.ok(
    coversHead,
    `the region head (${r0Ref}) must be offered, not stranded behind the carrier; ranges=${JSON.stringify(plan.ranges.map((r) => `${r.startRef}..${r.endRef}`))}`,
  );

  // (4) No-bridging: the carrier is a hard gap — no proposed range may span it
  //     as an interior ref either. A missing noMergeBefore / wrong flush() would
  //     let a downstream merge bridge across it; this locks the property in.
  const carrierNum = refNumber(carrierRef)!;
  for (const r of proposal.ranges) {
    const s = refNumber(r.startRef);
    const e = refNumber(r.endRef);
    assert.ok(
      !(s !== null && e !== null && s <= carrierNum && carrierNum <= e),
      `no range may span the carrier ${carrierRef} (hard gap): ${r.startRef}..${r.endRef}`,
    );
  }
});
