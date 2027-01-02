import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildIntegrityPre,
  buildIntegrityScope,
  computeIntegrityWithdrawalsScoped,
  computeIntegrityWithdrawalsScopedWithCompensation,
  computeIntegrityWithdrawalsWithCompensation,
} from "../src/turn-integrity.js";
import type { CoreMessage } from "../src/types.js";

// ---------------------------------------------------------------------------
// #9398: deterministic adversarial cases for the INV3 run-separation paths.
// The random fuzz does reach these paths (measured over 1200 seeds with the
// committed generator: 136 separator picks, 110 needsFullWithdrawal events,
// 28 multi-pass chains), but only as differentials. The deterministic cases
// below pin the exact hand-derived outcome of each path, so a path that
// silently changes behavior fails the expectation, not just the differential.
// Each case pins BOTH properties at once:
//   1. scoped === legacy === every other call mode (drop-in replacement);
//   2. the exact outcome the fixed-point semantics require, derived by hand
//      from the invariant docs - a path that silently stops being exercised
//      fails the expectation, not just the differential.
// ---------------------------------------------------------------------------

type Outcome = {
  withdrawn: string[];
  splitTurnCount: number;
  splitPairCount: number;
  splitRunCount: number;
};

const userText = (id: string): CoreMessage => ({
  id,
  role: "user",
  contentType: "text",
  text: "u-" + id,
});
const reasoning = (id: string): CoreMessage => ({
  id,
  role: "assistant",
  contentType: "reasoning",
  text: "think-" + id,
});
const assistantText = (id: string): CoreMessage => ({
  id,
  role: "assistant",
  contentType: "text",
  text: "t-" + id,
});
const toolCall = (id: string, callId: string): CoreMessage => ({
  id,
  role: "assistant",
  contentType: "tool-call",
  toolName: "pwsh",
  toolCallId: callId,
  text: "call-" + callId,
});
const toolResult = (id: string, callId: string): CoreMessage => ({
  id,
  role: "user",
  contentType: "tool-result",
  toolName: "pwsh",
  toolCallId: callId,
  text: "result-" + callId,
});
const danglingResult = (id: string): CoreMessage =>
  toolResult(id, "dangle-" + id);
const systemMsg = (id: string): CoreMessage => ({
  id,
  role: "system",
  contentType: "text",
  text: "sys-" + id,
});
const summaryAnchor = (n: number): CoreMessage => ({
  id: "acp_summary_b" + n,
  role: "system",
  contentType: "text",
  text: "summary anchor",
});
const ghost = (): CoreMessage => ({
  id: "",
  role: "user",
  contentType: "text",
  text: "ghost",
});

const norm = (w: {
  withdrawn: Set<string>;
  splitTurnCount: number;
  splitPairCount: number;
  splitRunCount: number;
}): Outcome => ({
  withdrawn: Array.from(w.withdrawn).sort(),
  splitTurnCount: w.splitTurnCount,
  splitPairCount: w.splitPairCount,
  splitRunCount: w.splitRunCount,
});

function runCase(
  label: string,
  messages: CoreMessage[],
  folded: Set<string>,
  expected: Outcome,
  invisible?: Set<string>,
): void {
  const pre = buildIntegrityPre(messages);
  const scope = buildIntegrityScope(messages, invisible);

  // #10215 方案B: the directional INV1 turn withdrawal moved out of the gate
  // into the all-or-nothing compensation; the system judgment is gate +
  // compensation to a fixpoint. Pin that combined judgment (full === scoped)
  // and its exact hand-derived outcomes — the expected values are unchanged.
  const legacy = computeIntegrityWithdrawalsWithCompensation(messages, folded, undefined, invisible);
  const legacyPre = computeIntegrityWithdrawalsWithCompensation(messages, folded, pre, invisible);
  const scoped = computeIntegrityWithdrawalsScopedWithCompensation(messages, folded, pre, invisible, scope);
  const scopedBare = computeIntegrityWithdrawalsScopedWithCompensation(messages, folded, undefined, invisible, undefined);
  const scopedCached = computeIntegrityWithdrawalsScopedWithCompensation(messages, folded, pre, invisible, scope);

  const legacyNorm = norm(legacy);
  assert.deepStrictEqual(norm(legacyPre), legacyNorm, label + ": pre is pure");
  assert.deepStrictEqual(norm(scoped), legacyNorm, label + ": scoped === legacy");
  assert.deepStrictEqual(norm(scopedBare), legacyNorm, label + ": scoped bare === legacy");
  assert.deepStrictEqual(norm(scopedCached), legacyNorm, label + ": scope reuse === legacy");
  assert.deepStrictEqual(legacyNorm, expected, label + ": outcome pinned");
}

interface Case {
  label: string;
  messages: CoreMessage[];
  folded: Set<string>;
  expected: Outcome;
  invisible?: Set<string>;
}

const CASES: Case[] = [
  {
    // Orphan reasoning runs get distinct negative keys, so the fold-owned
    // user text between them is a junction the separator scan can legalize.
    label: "user-text separator picked (phase 0 junction)",
    messages: [reasoning("r1"), userText("u1"), reasoning("r2")],
    folded: new Set(["u1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    label: "system separator picked",
    messages: [reasoning("r1"), systemMsg("s1"), reasoning("r2")],
    folded: new Set(["s1"]),
    expected: { withdrawn: ["s1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    label: "dangling tool-result separator (other tier)",
    messages: [reasoning("r1"), danglingResult("d1"), reasoning("r2")],
    folded: new Set(["d1"]),
    expected: { withdrawn: ["d1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    // The gap holds ONLY fold-owned assistant items: no separator exists,
    // so the whole fold is withdrawn (needsFullWithdrawal) - run=0.
    label: "fold-owned assistant text in gap -> full withdrawal",
    messages: [reasoning("r1"), assistantText("a1"), reasoning("r2")],
    folded: new Set(["a1"]),
    expected: { withdrawn: ["a1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 0 },
  },
  {
    // INV2 withdraws the c2 pair in pass 1; the withdrawn result half is
    // still VISITED by the same pass's INV3 walk (it left remaining), so
    // the junction that survives is the one after tc1 (a call with no
    // result to reset prev), and the folded user text is the separator.
    label: "INV2 pair + INV3 separator in one pass",
    messages: [toolCall("tc2", "c2"), toolResult("tr2", "c2"), toolCall("tc1", "c1"), userText("u1"), reasoning("r2")],
    folded: new Set(["tr2", "u1"]),
    expected: { withdrawn: ["tc2", "tr2", "u1"], splitTurnCount: 0, splitPairCount: 1, splitRunCount: 1 },
  },
  {
    label: "user preference beats system in the same gap",
    messages: [reasoning("r1"), userText("u1"), systemMsg("s1"), reasoning("r2")],
    folded: new Set(["u1", "s1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    // hmin=0 -> windowStart=-1: the walk must start at the very first
    // passable message and still find the junction after it.
    label: "window start: fold owns message 0",
    messages: [userText("u0"), reasoning("r1"), userText("u1"), reasoning("r2")],
    folded: new Set(["u0", "u1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    // hmax=n-1 -> windowEnd=messages.length: the walk processes through the
    // last message and stops without an out-of-bounds step.
    label: "window end: fold owns the last message",
    messages: [reasoning("r1"), userText("u1"), reasoning("r2"), userText("u3")],
    folded: new Set(["u1", "u3"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    // A message both folded AND covered: the legacy walk skips it via the
    // remaining check and the separator scan still offers it (pick does not
    // test invisibility); the scoped walk must do exactly the same.
    label: "invisible-and-folded separator is still picked",
    messages: [reasoning("r1"), userText("u1"), reasoning("r2")],
    folded: new Set(["u1"]),
    invisible: new Set(["u1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    label: "summary anchor skipped inside the gap scan",
    messages: [reasoning("r1"), summaryAnchor(0), userText("u1"), reasoning("r2")],
    folded: new Set(["u1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    // The summary anchor is itself folded and is the FIRST hole (hmin=1):
    // window placement must treat it as a hole while every scan skips it.
    label: "folded summary anchor as first hole",
    messages: [reasoning("r1"), summaryAnchor(0), userText("u1"), reasoning("r2")],
    folded: new Set(["acp_summary_b0", "u1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    // Pass 1: INV1 stays quiet (the folded call is not "kept" yet), INV2
    // withdraws the split pair tc1+tr1. Pass 2: the stranded call now reads
    // as kept next to the fold-owned reasoning run -> the 方案B turn
    // compensation keeps the whole turn. Two passes, both act; run=0 (no
    // junction fires).
    label: "multi-pass: INV2 feeds turn-compensation",
    messages: [reasoning("r1"), toolCall("tc1", "c1"), toolResult("tr1", "c1")],
    folded: new Set(["r1", "tc1"]),
    expected: { withdrawn: ["r1", "tc1", "tr1"], splitTurnCount: 1, splitPairCount: 1, splitRunCount: 0 },
  },
  {
    label: "stale-only fold: empty in both implementations",
    messages: [reasoning("r1"), userText("u1"), reasoning("r2")],
    folded: new Set(["stale-1", "stale-2"]),
    expected: { withdrawn: [], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 0 },
  },
  {
    label: "stale id alongside a real hole",
    messages: [reasoning("r1"), userText("u1"), reasoning("r2")],
    folded: new Set(["stale-1", "u1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
  {
    label: "two junctions, two separators, one pass",
    messages: [reasoning("r1"), userText("u1"), reasoning("r2"), systemMsg("s1"), reasoning("r3")],
    folded: new Set(["u1", "s1"]),
    expected: { withdrawn: ["s1", "u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 2 },
  },
  {
    // Everything folded -> every message is skipped -> no junction can
    // fire; the fold survives untouched (nothing to legalize).
    label: "whole session folded: no junction, no withdrawal",
    messages: [reasoning("r1"), userText("u1"), reasoning("r2")],
    folded: new Set(["r1", "u1", "r2"]),
    expected: { withdrawn: [], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 0 },
  },
  {
    label: "two fold-owned assistant texts -> full withdrawal",
    messages: [reasoning("r1"), assistantText("a1"), assistantText("a2"), reasoning("r2")],
    folded: new Set(["a1", "a2"]),
    expected: { withdrawn: ["a1", "a2"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 0 },
  },
  {
    // A no-id ghost inside the gap: the junction still fires, but the ghost
    // is neither a separator candidate nor fold-owned -> inherited untouched.
    // The scoped window starts AT r2 (prev=null) and never sees the
    // junction - same empty outcome, which is the point of the boundary.
    label: "ghost in gap: junction fires, nothing fold-owned, inherited",
    messages: [reasoning("r1"), ghost(), reasoning("r2"), userText("u1")],
    folded: new Set(["u1"]),
    expected: { withdrawn: [], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 0 },
  },
  {
    // A legal separator exists in the gap even though an assistant item
    // also sits there: the separator wins, no full withdrawal.
    label: "separator found alongside fold-owned assistant text",
    messages: [reasoning("r1"), assistantText("a1"), userText("u1"), reasoning("r2")],
    folded: new Set(["a1", "u1"]),
    expected: { withdrawn: ["u1"], splitTurnCount: 0, splitPairCount: 0, splitRunCount: 1 },
  },
];

describe("#9398 adversarial INV3 junction cases", () => {
  for (const c of CASES) {
    it(c.label, () => {
      runCase(c.label, c.messages, c.folded, c.expected, c.invisible);
    });
  }
  it("suite exercises the separator-pick and full-withdrawal paths", () => {
    // Coverage guard: if the cases above ever stop reaching the INV3 action
    // paths (e.g. a refactor makes junctions unreachable), their pinned
    // expectations fail first; this assertion double-pins that at least one
    // separator pick (run>=2 total) and one full withdrawal happened.
    let maxRun = 0;
    let sawFullWithdrawal = false;
    for (const c of CASES) {
      const pre = buildIntegrityPre(c.messages);
      const scoped = computeIntegrityWithdrawalsScoped(
        c.messages,
        c.folded,
        pre,
        c.invisible,
        buildIntegrityScope(c.messages, c.invisible),
      );
      maxRun = Math.max(maxRun, scoped.splitRunCount);
      if (
        c.expected.withdrawn.length > 0 &&
        c.expected.splitRunCount === 0 &&
        scoped.withdrawn.size === c.folded.size &&
        Array.from(scoped.withdrawn).every((id) => c.folded.has(id))
      ) {
        sawFullWithdrawal = true;
      }
    }
    assert.ok(maxRun >= 2, "expected splitRunCount>=2 somewhere, got " + maxRun);
    assert.ok(sawFullWithdrawal, "expected at least one full-withdrawal case");
  });
});
