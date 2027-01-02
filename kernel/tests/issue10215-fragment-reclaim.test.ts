import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { mergeRangesToThreshold } from "../src/recommend.js";
import { assignRefs } from "../src/refs.js";
import { computeTurnGroups } from "../src/turn-integrity.js";
import type { CoreMessage, Config } from "../src/types.js";

/**
 * billion-context#10215 Problem 3 — refused-range fragmentation leak.
 * A transient fold refusal (fold-input-incomplete) leaves a range un-folded;
 * the surrounding turns then fold into blocks, orphaning the refused range
 * into a sub-minCompressRange island bounded by hard gaps. The #847 size gate
 * then permanently hides it ("No compressible ranges remain") even at 140%
 * context. Fix: at HARD overflow (usage >= 1.0) the minCompressRange benefit
 * gate is bypassed coherently across offer (mergeRangesToThreshold), count
 * (pendingByTier) and fold (evaluateCompressRangeGate), so the orphan is
 * offered AND foldable. Below overflow the gate is byte-identical (#847).
 * This is a benefit-gate relaxation, NOT a safety/integrity/parser weakening.
 */

const countTokens = (t: string) => Math.ceil(t.length / 4);
const config = (): Config => ({
  ...defaultConfig(100000),
  preserveRecentMessages: 0,
  preserveRecentTokens: 0,
  protectedTools: [],
  compress: { ...defaultConfig(100000).compress, minCompressRange: 5000, minSummaryLength: 1 },
});

function bigText(id: string, ch: string): CoreMessage {
  return { id, role: "assistant", contentType: "text", text: ch.repeat(6000) };
}

/** Build the orphan: leading + trailing big turns folded into blocks, a small
 *  fragment turn left between them. fragmentFactory controls the fragment. */
function buildOrphan(fragment: CoreMessage[]) {
  const core = createCore();
  const cfg = config();
  const messages: CoreMessage[] = [
    { id: "L0", role: "user", contentType: "text", text: "leading question" },
    bigText("L1", "L"),
    ...fragment,
    { id: "T0", role: "user", contentType: "text", text: "trailing question" },
    bigText("T1", "T"),
    { id: "U", role: "user", contentType: "text", text: "latest question" },
  ];
  let state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const ref = (id: string) => state.messageRefs.byRaw[id]!;
  const lead = core.applyCompression({ messages, state, config: cfg, ranges: [{ startRef: ref("L0"), endRef: ref("L1"), summary: "leading summary" }] });
  assert.equal(lead.result.blocksCreated, 1, "leading turn must fold");
  state = lead.state;
  const trail = core.applyCompression({ messages, state, config: cfg, ranges: [{ startRef: ref("T0"), endRef: ref("T1"), summary: "trailing summary" }] });
  assert.equal(trail.result.blocksCreated, 1, "trailing turn must fold");
  state = trail.state;
  // baseline turn stamps stats so the measure turn computes usage cleanly
  state = core.processTurn({ messages, state, config: cfg, tokenCount: 10000 }).state;
  return { core, messages, state, config: cfg, ref, fragIds: fragment.map((m) => m.id) };
}

const textFragment: CoreMessage[] = [
  { id: "F0", role: "user", contentType: "text", text: "small q" },
  { id: "F1", role: "assistant", contentType: "text", text: "small a" },
];

describe("#10215 Problem 3: orphaned sub-threshold fragment reclaimed at hard overflow", () => {
  it("hard overflow OFFERS the orphan fragment (nudge tier1, pendingT1 > 0, range surfaced)", () => {
    const { core, messages, state, config: cfg, ref } = buildOrphan(textFragment);
    const turn = core.processTurn({ messages, state, config: cfg, tokenCount: 150000 });
    assert.equal(turn.nudge.shouldInject, true);
    assert.equal(turn.nudge.tier, 1);
    assert.match(turn.nudge.reason ?? "", /HARD-OVERFLOW/);
    assert.ok((turn.nudge.breakdown.pendingT1 ?? 0) > 0, "fragment mass must count in pendingT1");
    const frag = turn.nudge.compressibleRanges.find((r) => r.startRef === ref("F0") && r.endRef === ref("F1"));
    assert.ok(frag, "orphan fragment must be surfaced as a compressible range");
    assert.ok((frag!.chars ?? 0) < 5000, "fragment is genuinely sub-threshold");
  });

  it("below overflow does NOT offer the fragment (#847 size gate byte-identical)", () => {
    const { core, messages, state, config: cfg, ref } = buildOrphan(textFragment);
    const turn = core.processTurn({ messages, state, config: cfg, tokenCount: 50000 });
    assert.equal(turn.nudge.shouldInject, false);
    assert.equal(turn.nudge.breakdown.pendingT1 ?? 0, 0);
    const frag = turn.nudge.compressibleRanges.find((r) => r.startRef === ref("F0") && r.endRef === ref("F1"));
    assert.equal(frag, undefined, "sub-threshold island must stay hidden below overflow");
  });

  it("hard overflow FOLDS the orphan fragment (apply gate bypass)", () => {
    const { core, messages, state, config: cfg, ref } = buildOrphan(textFragment);
    const res = core.applyCompression({ messages, state, config: cfg, ranges: [{ startRef: ref("F0"), endRef: ref("F1"), summary: "fragment summary" }], hardOverflow: true });
    assert.equal(res.result.blocksCreated, 1);
    assert.deepEqual(res.result.errors, []);
  });

  it("below overflow the apply gate still REFUSES the fragment (too small)", () => {
    const { core, messages, state, config: cfg, ref } = buildOrphan(textFragment);
    const res = core.applyCompression({ messages, state, config: cfg, ranges: [{ startRef: ref("F0"), endRef: ref("F1"), summary: "fragment summary" }], hardOverflow: false });
    assert.equal(res.result.blocksCreated, 0);
    assert.ok(res.result.errors.some((e) => /too small/.test(e)), "size gate must refuse below overflow");
  });

  it("default (no hardOverflow flag) keeps the #847 refusal — no silent bypass", () => {
    const { core, messages, state, config: cfg, ref } = buildOrphan(textFragment);
    const res = core.applyCompression({ messages, state, config: cfg, ranges: [{ startRef: ref("F0"), endRef: ref("F1"), summary: "fragment summary" }] });
    assert.equal(res.result.blocksCreated, 0);
    assert.ok(res.result.errors.some((e) => /too small/.test(e)));
  });
});

describe("#10215 Problem 3: reclaimed reasoning fragment folds atomically (方案B safety)", () => {
  const reasoningFragment: CoreMessage[] = [
    { id: "F0", role: "user", contentType: "text", text: "small q" },
    { id: "F1", role: "assistant", contentType: "reasoning", text: "think " + "t".repeat(20) },
    { id: "F2", role: "assistant", contentType: "tool-call", toolName: "shell", toolCallId: "cF", text: "call-cF" },
    { id: "F3", role: "user", contentType: "tool-result", toolName: "shell", toolCallId: "cF", text: "result-cF" },
    { id: "F4", role: "assistant", contentType: "text", text: "small a" },
  ];

  it("hard overflow folds the whole reasoning turn — no orphaned reasoning, call folded with it", () => {
    const { core, messages, state, config: cfg, ref, fragIds } = buildOrphan(reasoningFragment);
    const res = core.applyCompression({ messages, state, config: cfg, ranges: [{ startRef: ref("F0"), endRef: ref("F4"), summary: "reasoning fragment summary" }], hardOverflow: true });
    assert.equal(res.result.blocksCreated, 1);
    assert.deepEqual(res.result.errors, []);
    // every fragment id (reasoning + call + result + text) must be covered by an active block
    const covered = new Set<string>();
    for (const b of res.state.blocks) if (b.active) for (const id of b.effectiveMessageIds) covered.add(id);
    for (const id of fragIds) assert.ok(covered.has(id), `fragment id ${id} must be folded`);
    // no kept-visible assistant tool-call lost its reasoning run
    const groups = computeTurnGroups(messages);
    const byId = new Map(messages.map((m) => [m.id, m]));
    for (const g of groups) {
      const calls = g.filter((id) => byId.get(id)?.contentType === "tool-call");
      const reasonings = g.filter((id) => byId.get(id)?.contentType === "reasoning");
      for (const cid of calls) {
        if (!covered.has(cid)) {
          // kept call: its same-turn reasoning must also be kept (never folded alone)
          for (const rid of reasonings) assert.ok(!covered.has(rid), `kept call ${cid} lost reasoning ${rid}`);
        }
      }
    }
  });
});

describe("#10215 Problem 3: mergeRangesToThreshold sub-threshold island emission", () => {
  const range = (start: number, end: number, chars: number) => ({ startIndex: start, endIndex: end, count: end - start + 1, tokens: Math.ceil(chars / 4), chars, startRef: `m${String(start).padStart(5, "0")}`, endRef: `m${String(end).padStart(5, "0")}`, toolPct: 0, textPct: 100 });
  it("emitSubThresholdIslands=false drops a lone sub-threshold island (#847)", () => {
    const out = mergeRangesToThreshold([range(1, 2, 100)], 5000, false);
    assert.equal(out.length, 0);
  });
  it("emitSubThresholdIslands=true emits the lone sub-threshold island", () => {
    const out = mergeRangesToThreshold([range(1, 2, 100)], 5000, true);
    assert.equal(out.length, 1);
    assert.equal(out[0].chars, 100);
  });
  it("normal (>= threshold) merging is byte-identical with the flag on/off", () => {
    const ranges = [range(1, 2, 3000), range(3, 4, 3000)];
    const off = mergeRangesToThreshold(ranges, 5000, false);
    const on = mergeRangesToThreshold(ranges, 5000, true);
    assert.deepEqual(on, off);
    assert.equal(off.length, 1);
    assert.equal(off[0].chars, 6000);
  });
});
