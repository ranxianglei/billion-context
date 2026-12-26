import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildIntegrityPre,
  buildIntegrityScope,
  computeIntegrityWithdrawals,
  computeIntegrityWithdrawalsScoped,
} from "../src/turn-integrity.js";
import type { CoreMessage } from "../src/types.js";

// ---------------------------------------------------------------------------
// #9398: the scoped integrity gate must be a drop-in replacement for the
// full-history one. Differential fuzz: random sessions (every message shape
// the gate cares about — reasoning runs, call/result pairs, dangling results,
// no-id ghosts, summary anchors, system messages) x random fold sets
// (contiguous slices, random subsets, whole session, stale-only, plus
// sprinkled stale ids) x optional invisible (coverage) sets. Every case
// compares withdrawn + all three split counters against the legacy
// implementation, with and without a shared IntegrityPre, and the scoped
// walk with and without a cached IntegrityScope.
// ---------------------------------------------------------------------------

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

type Withdrawals = {
  withdrawn: Set<string>;
  splitTurnCount: number;
  splitPairCount: number;
  splitRunCount: number;
};

const norm = (w: Withdrawals) => ({
  withdrawn: Array.from(w.withdrawn).sort(),
  splitTurnCount: w.splitTurnCount,
  splitPairCount: w.splitPairCount,
  splitRunCount: w.splitRunCount,
});

interface Gen {
  messages: CoreMessage[];
  ids: string[];
}

function genSession(rnd: () => number): Gen {
  const messages: CoreMessage[] = [];
  const ids: string[] = [];
  const n = 5 + Math.floor(rnd() * 55);
  let counter = 0;
  let callCounter = 0;
  let summaryCounter = 0;
  const openCalls: string[] = [];
  const dupPool: string[] = [];
  const nid = (): string => `m${counter++}`;
  for (let i = 0; i < n; i++) {
    const roll = rnd();
    if (roll < 0.18) {
      const id = nid();
      messages.push({ id, role: "user", contentType: "text", text: `u-${id}` });
      ids.push(id);
    } else if (roll < 0.34) {
      const id = nid();
      messages.push({ id, role: "assistant", contentType: "reasoning", text: `think-${id}` });
      ids.push(id);
    } else if (roll < 0.48) {
      const id = nid();
      messages.push({ id, role: "assistant", contentType: "text", text: `TEXT-${id}` });
      ids.push(id);
    } else if (roll < 0.62) {
      const id = nid();
      // #9398 review: 12% of call messages reuse an earlier toolCallId so
      // INV2's duplicate-position gating (handledPairs) gets exercised.
      let callId: string;
      if (dupPool.length > 0 && rnd() < 0.12) {
        callId = dupPool[Math.floor(rnd() * dupPool.length)]!;
      } else {
        callId = `tc${callCounter++}`;
        dupPool.push(callId);
      }
      messages.push({
        id,
        role: "assistant",
        contentType: "tool-call",
        toolName: "pwsh",
        toolCallId: callId,
        text: `call-${callId}`,
      });
      ids.push(id);
      openCalls.push(callId);
    } else if (roll < 0.74) {
      const id = nid();
      if (openCalls.length > 0 && rnd() < 0.85) {
        const pick = Math.floor(rnd() * openCalls.length);
        const callId = openCalls[pick]!;
        openCalls.splice(pick, 1);
        messages.push({
          id,
          role: "user",
          contentType: "tool-result",
          toolName: "pwsh",
          toolCallId: callId,
          text: `result-${callId}`,
        });
      } else {
        messages.push({
          id,
          role: "user",
          contentType: "tool-result",
          toolName: "pwsh",
          toolCallId: `tc-dangle-${callCounter++}`,
          text: `result-dangle-${id}`,
        });
      }
      ids.push(id);
    } else if (roll < 0.8) {
      messages.push({ id: "", role: "user", contentType: "text", text: "ghost" });
    } else if (roll < 0.86) {
      const id = `acp_summary_b${summaryCounter++}`;
      messages.push({ id, role: "system", contentType: "text", text: "summary anchor" });
      ids.push(id);
    } else if (roll < 0.92) {
      const id = nid();
      messages.push({ id, role: "system", contentType: "text", text: `sys-${id}` });
      ids.push(id);
    } else {
      const id = nid();
      messages.push({ id, role: "assistant", contentType: "reasoning", text: `orphan-${id}` });
      ids.push(id);
    }
  }
  return { messages, ids };
}

function genFold(rnd: () => number, gen: Gen): Set<string> {
  const folded = new Set<string>();
  const mode = rnd();
  if (mode < 0.08) return folded;
  if (mode < 0.5) {
    const start = Math.floor(rnd() * gen.messages.length);
    const len = 1 + Math.floor(rnd() * Math.min(12, gen.messages.length - start));
    for (let i = start; i < start + len && i < gen.messages.length; i++) {
      const id = gen.messages[i]!.id;
      if (id) folded.add(id);
    }
    return folded;
  }
  if (mode < 0.9) {
    const k = 1 + Math.floor(rnd() * Math.min(10, gen.ids.length));
    for (let i = 0; i < k; i++) {
      folded.add(gen.ids[Math.floor(rnd() * gen.ids.length)]!);
    }
    return folded;
  }
  if (mode < 0.95) {
    for (const id of gen.ids) folded.add(id);
    return folded;
  }
  folded.add("stale-id-1");
  folded.add("stale-id-2");
  return folded;
}

describe("#9398 scoped integrity gate differential fuzz", () => {
  it("matches the full-history gate on random sessions and fold sets", () => {
    const CASES = 400;
    for (let seed = 1; seed <= CASES; seed++) {
      const rnd = mulberry32(seed);
      const gen = genSession(rnd);
      const folded = genFold(rnd, gen);
      if (rnd() < 0.15) folded.add(`stale-${seed}`);
      // #9398 review: occasionally fold the ghost band (empty-string id) so
      // the !cand.id guards and full-withdrawal carrying it stay pinned.
      if (rnd() < 0.15) folded.add("");
      const invisible =
        rnd() < 0.35
          ? new Set(gen.ids.filter(() => rnd() < 0.25))
          : undefined;
      const pre = buildIntegrityPre(gen.messages);
      const scope = buildIntegrityScope(gen.messages, invisible);

      const legacy = computeIntegrityWithdrawals(gen.messages, folded, undefined, invisible);
      const legacyPre = computeIntegrityWithdrawals(gen.messages, folded, pre, invisible);
      const scoped = computeIntegrityWithdrawalsScoped(gen.messages, folded, pre, invisible, scope);
      const scopedBare = computeIntegrityWithdrawalsScoped(gen.messages, folded, undefined, invisible, undefined);
      const scopedCached = computeIntegrityWithdrawalsScoped(gen.messages, folded, pre, invisible, scope);

      const label = `seed ${seed}: n=${gen.messages.length} folded=${folded.size} invisible=${invisible?.size ?? 0}`;
      assert.deepStrictEqual(norm(scoped), norm(legacy), label);
      assert.deepStrictEqual(norm(scopedBare), norm(legacy), `${label} (bare)`);
      assert.deepStrictEqual(norm(scopedCached), norm(scoped), `${label} (scope reuse)`);
      assert.deepStrictEqual(norm(legacyPre), norm(legacy), `${label} (pre is pure)`);
    }
  });
});
