import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "../src/types.js";
import {
  computeIntegrityWithdrawalsWithCompensation,
  computeIntegrityWithdrawalsScopedWithCompensation,
  buildIntegrityPre,
  computeTurnGroups,
} from "../src/turn-integrity.js";
import {
  computeIntegrityWithdrawals as oldFullGate,
  computeIntegrityWithdrawalsScoped as oldScopedGate,
} from "./fixtures/old-integrity-reference.js";

/**
 * #10215 review Finding1 — old-vs-new differential pin.
 *
 * 方案B briefly moved the INV1 kept-call turn keep OUT of the integrity gate
 * into a gate-first compensation combiner. That ordering over-refused valid
 * folds in exotic shapes (INV3 #9122 fired needsFullWithdrawal before the
 * compensation could remove the folded reasoning): a 40000-session contiguous-
 * span fuzz found 25 cases the old interleaved INV1+INV2+INV3 walk folded
 * cleanly but the gate-first combiner refused entirely. The fix restores INV1
 * inline, interleaved FIRST each pass — behavior-identical to the pre-#10215
 * gate. This test pins that parity against a frozen copy of the old gate
 * (fixtures/old-integrity-reference.ts, extracted from base b3401c3) so any
 * future reordering that re-introduces the over-refusal fails here.
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function genSession(rnd: () => number): { messages: CoreMessage[]; ids: string[] } {
  const messages: CoreMessage[] = [];
  const ids: string[] = [];
  const n = 5 + Math.floor(rnd() * 55);
  let counter = 0;
  let callCounter = 0;
  let summaryCounter = 0;
  const openCalls: string[] = [];
  const nid = () => "m" + counter++;
  for (let i = 0; i < n; i++) {
    const roll = rnd();
    if (roll < 0.18) {
      const id = nid();
      messages.push({ id, role: "user", contentType: "text", text: "u-" + id });
      ids.push(id);
    } else if (roll < 0.34) {
      const id = nid();
      messages.push({ id, role: "assistant", contentType: "reasoning", text: "think-" + id });
      ids.push(id);
    } else if (roll < 0.48) {
      const id = nid();
      messages.push({ id, role: "assistant", contentType: "text", text: "TEXT-" + id });
      ids.push(id);
    } else if (roll < 0.62) {
      const id = nid();
      const callId = "tc" + callCounter++;
      messages.push({ id, role: "assistant", contentType: "tool-call", toolName: "pwsh", toolCallId: callId, text: "call-" + callId });
      ids.push(id);
      openCalls.push(callId);
    } else if (roll < 0.74) {
      const id = nid();
      if (openCalls.length > 0 && rnd() < 0.85) {
        const pick = Math.floor(rnd() * openCalls.length);
        const callId = openCalls[pick]!;
        openCalls.splice(pick, 1);
        messages.push({ id, role: "user", contentType: "tool-result", toolName: "pwsh", toolCallId: callId, text: "result-" + callId });
      } else {
        messages.push({ id, role: "user", contentType: "tool-result", toolName: "pwsh", toolCallId: "tc-dangle-" + callCounter++, text: "result-dangle-" + id });
      }
      ids.push(id);
    } else if (roll < 0.8) {
      messages.push({ id: "", role: "user", contentType: "text", text: "ghost" });
    } else if (roll < 0.86) {
      const id = "acp_summary_b" + summaryCounter++;
      messages.push({ id, role: "system", contentType: "text", text: "summary anchor" });
      ids.push(id);
    } else if (roll < 0.92) {
      const id = nid();
      messages.push({ id, role: "system", contentType: "text", text: "sys-" + id });
      ids.push(id);
    } else {
      const id = nid();
      messages.push({ id, role: "assistant", contentType: "reasoning", text: "orphan-" + id });
      ids.push(id);
    }
  }
  return { messages, ids };
}

// Contiguous-span folds only — the real buildCompressibleRanges shape.
function genFold(rnd: () => number, gen: { messages: CoreMessage[] }): Set<string> {
  const folded = new Set<string>();
  const start = Math.floor(rnd() * gen.messages.length);
  const len = 1 + Math.floor(rnd() * Math.min(14, gen.messages.length - start));
  for (let i = start; i < start + len && i < gen.messages.length; i++) {
    const id = gen.messages[i]!.id;
    if (id) folded.add(id);
  }
  return folded;
}

const eff = (folded: Set<string>, w: { withdrawn: Set<string> }, ids: string[]): Set<string> => {
  const idset = new Set(ids);
  return new Set([...folded].filter((id) => idset.has(id) && !w.withdrawn.has(id)));
};

function orphanViolations(messages: CoreMessage[], E: Set<string>, invisible?: Set<string>): string[] {
  const groups = computeTurnGroups(messages);
  const byId = new Map(messages.map((m) => [m.id, m]));
  const v: string[] = [];
  for (const g of groups) {
    const rs = g.filter((id) => byId.get(id)?.contentType === "reasoning");
    const cs = g.filter((id) => byId.get(id)?.contentType === "tool-call");
    for (const rid of rs) {
      if (!E.has(rid)) continue;
      for (const cid of cs) {
        if (!E.has(cid) && !invisible?.has(cid)) v.push(rid + "/" + cid);
      }
    }
  }
  return v;
}

const CASES = 4000;

test("#10215 Finding1: full gate effective fold is byte-identical to the old interleaved INV1+INV2+INV3 walk", () => {
  let fatal = 0;
  let more = 0;
  let less = 0;
  let orphan = 0;
  const fatalEx: number[] = [];
  for (let seed = 1; seed <= CASES; seed++) {
    const rnd = mulberry32(seed);
    const gen = genSession(rnd);
    const folded = genFold(rnd, gen);
    const invisible = rnd() < 0.35 ? new Set(gen.ids.filter(() => rnd() < 0.25)) : undefined;
    const pre = buildIntegrityPre(gen.messages);
    const old = oldFullGate(gen.messages, folded, pre, invisible);
    const nf = computeIntegrityWithdrawalsWithCompensation(gen.messages, folded, pre, invisible);
    const oe = eff(folded, old, gen.ids);
    const ne = eff(folded, nf, gen.ids);
    if (orphanViolations(gen.messages, ne, invisible).length) orphan++;
    if (oe.size > 0 && ne.size === 0) { fatal++; if (fatalEx.length < 5) fatalEx.push(seed); }
    else if (ne.size > oe.size) more++;
    else if (ne.size < oe.size) less++;
    assert.deepEqual([...ne].sort(), [...oe].sort(), `seed ${seed}: effective fold diverged from old gate`);
  }
  assert.equal(fatal, 0, `gate-first over-refusal regression (seeds ${fatalEx.join(",")})`);
  assert.equal(more, 0);
  assert.equal(less, 0);
  assert.equal(orphan, 0, "new gate orphaned reasoning");
});

test("#10215 Finding1: scoped gate effective fold matches the old scoped walk", () => {
  let diverged = 0;
  let orphan = 0;
  for (let seed = 1; seed <= CASES; seed++) {
    const rnd = mulberry32(seed + 100000);
    const gen = genSession(rnd);
    const folded = genFold(rnd, gen);
    const invisible = rnd() < 0.35 ? new Set(gen.ids.filter(() => rnd() < 0.25)) : undefined;
    const pre = buildIntegrityPre(gen.messages);
    const old = oldScopedGate(gen.messages, folded, pre, invisible);
    const nf = computeIntegrityWithdrawalsScopedWithCompensation(gen.messages, folded, pre, invisible);
    const oe = eff(folded, old, gen.ids);
    const ne = eff(folded, nf, gen.ids);
    if (orphanViolations(gen.messages, ne, invisible).length) orphan++;
    if ([...ne].sort().join(",") !== [...oe].sort().join(",")) diverged++;
    assert.deepEqual([...ne].sort(), [...oe].sort(), `scoped seed ${seed}: effective fold diverged`);
  }
  assert.equal(diverged, 0);
  assert.equal(orphan, 0);
});

test("#10215 Finding1: the specific over-refusal shapes fold cleanly (regression seeds 3023/1606/16811)", () => {
  for (const seed of [3023, 1606, 16811]) {
    const rnd = mulberry32(seed);
    const gen = genSession(rnd);
    const folded = genFold(rnd, gen);
    const pre = buildIntegrityPre(gen.messages);
    const old = oldFullGate(gen.messages, folded, pre, undefined);
    const nf = computeIntegrityWithdrawalsWithCompensation(gen.messages, folded, pre, undefined);
    const oe = eff(folded, old, gen.ids);
    const ne = eff(folded, nf, gen.ids);
    assert.deepEqual([...ne].sort(), [...oe].sort(), `seed ${seed}`);
    assert.equal(orphanViolations(gen.messages, ne, undefined).length, 0, `seed ${seed} orphan`);
  }
});
