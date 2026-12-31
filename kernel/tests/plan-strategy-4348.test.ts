// Regression test for the recommend→plan→execute split (plan owns protection).
//
// DefaultPlanStrategy applies #4348: compress exchanges are machine exhaust, so
// only the newest COMPRESS_EXCHANGE_KEEP_RECENT are working memory; older
// exchanges fold like ordinary tool messages. The recommender classifies EVERY
// compress exchange as a protected gap (isMessageProtected has no aged
// exemption), so its candidate plan carries aged compress refs too. The plan
// strips those aged refs out (applyFoldExemptions), so the executor's #3953
// carve never truncates at an exchange #4348 considers foldable —
// recommendation and execution stop disagreeing about compress receipts.
//
// applyFoldExemptions is the SINGLE SOURCE OF TRUTH for #4348, shared by the
// model-driven path (recommend→execute, stream.ts) and the plan stage
// (DefaultPlanStrategy, used by the passive plan→execute path, #9793).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import { collectAgedCompressCallIds, COMPRESS_EXCHANGE_KEEP_RECENT } from "../src/protected.js";
import { DefaultPlanStrategy, applyFoldExemptions } from "../src/plan-strategy.js";
import type { CompressibleRange, CoreMessage } from "../src/types.js";

function textMsg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}

/** One compress exchange: assistant tool-call + tool result (receipt), same toolCallId. */
function compressExchange(n: number): CoreMessage[] {
  return [
    {
      id: `c${n}`,
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: `tc${n}`,
      text: `{"content":[{"startId":"m${n}","endId":"m${n}"}]}`,
    },
    {
      id: `t${n}`,
      role: "tool",
      contentType: "tool-result",
      toolCallId: `tc${n}`,
      text: `fold ${n} receipt `.repeat(40),
    },
  ];
}

test("DefaultPlanStrategy strips aged compress refs, keeps the newest (#4348)", () => {
  const config = defaultConfig();
  const state = createInitialState();
  const messages: CoreMessage[] = [textMsg("u0", "start ".repeat(50), "user")];
  const total = 5;
  for (let n = 1; n <= total; n++) messages.push(...compressExchange(n));
  messages.push(textMsg("u1", "continue ".repeat(50), "user"));

  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const byRaw = state.messageRefs.byRaw;
  const refOf = (id: string): string => byRaw[id]!;

  // Candidate protected refs = every compress-exchange half (what the recommender emits).
  const candidates = new Set<string>();
  for (let n = 1; n <= total; n++) {
    candidates.add(refOf(`c${n}`));
    candidates.add(refOf(`t${n}`));
  }
  assert.equal(candidates.size, total * 2);

  // Sanity: the (total - KEEP_RECENT) oldest exchanges are aged; the newest KEEP_RECENT are not.
  const aged = collectAgedCompressCallIds(messages, config);
  const agedCount = total - COMPRESS_EXCHANGE_KEEP_RECENT;
  for (let n = 1; n <= agedCount; n++) assert.equal(aged.has(`tc${n}`), true, `tc${n} should be aged`);
  for (let n = agedCount + 1; n <= total; n++) assert.equal(aged.has(`tc${n}`), false, `tc${n} should be recent`);

  const plan = new DefaultPlanStrategy().plan({
    candidates: [],
    messages,
    state,
    config,
    candidateProtectedRefs: candidates,
  });

  // Both halves of each aged exchange drop; both halves of each recent exchange stay.
  for (let n = 1; n <= agedCount; n++) {
    assert.equal(plan.protectedRefs.has(refOf(`c${n}`)), false, `aged c${n} must be stripped`);
    assert.equal(plan.protectedRefs.has(refOf(`t${n}`)), false, `aged t${n} must be stripped`);
  }
  for (let n = agedCount + 1; n <= total; n++) {
    assert.equal(plan.protectedRefs.has(refOf(`c${n}`)), true, `recent c${n} must stay`);
    assert.equal(plan.protectedRefs.has(refOf(`t${n}`)), true, `recent t${n} must stay`);
  }
  assert.equal(plan.protectedRefs.size, COMPRESS_EXCHANGE_KEEP_RECENT * 2);
});

test("DefaultPlanStrategy is a no-op when nothing is aged or no candidates", () => {
  const config = defaultConfig();
  const state = createInitialState();
  const messages: CoreMessage[] = [textMsg("u0", "start ".repeat(50), "user")];
  // Only 2 exchanges — below KEEP_RECENT, nothing is aged.
  messages.push(...compressExchange(1), ...compressExchange(2));
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const byRaw = state.messageRefs.byRaw;

  const candidates = new Set<string>([byRaw["c1"]!, byRaw["t1"]!, byRaw["c2"]!, byRaw["t2"]!]);
  const plan = new DefaultPlanStrategy().plan({
    candidates: [],
    messages,
    state,
    config,
    candidateProtectedRefs: candidates,
  });
  assert.equal(plan.protectedRefs.size, candidates.size);

  // Empty candidates → empty plan, short-circuits.
  const empty = new DefaultPlanStrategy().plan({
    candidates: [],
    messages,
    state,
    config,
    candidateProtectedRefs: new Set<string>(),
  });
  assert.equal(empty.protectedRefs.size, 0);
});

test("DefaultPlanStrategy passes candidate ranges through as plan.ranges", () => {
  const config = defaultConfig();
  const state = createInitialState();
  const messages: CoreMessage[] = [textMsg("u0", "start ".repeat(50), "user")];
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;

  const candidateRanges: CompressibleRange[] = [
    { startRef: "m00001", endRef: "m00003", count: 3, tokens: 500, toolPct: 0, textPct: 100 },
    { startRef: "m00004", endRef: "m00006", count: 3, tokens: 600, toolPct: 0, textPct: 100 },
  ];
  const plan = new DefaultPlanStrategy().plan({
    candidates: candidateRanges,
    messages,
    state,
    config,
    candidateProtectedRefs: new Set<string>(),
  });
  // The plan carries the submitted ranges through to the executor unchanged.
  assert.equal(plan.ranges.length, 2);
  assert.deepEqual(plan.ranges.map((r) => [r.startRef, r.endRef]), [["m00001", "m00003"], ["m00004", "m00006"]]);
});

test("applyFoldExemptions is the shared single source of truth (model path + plan path agree)", () => {
  const config = defaultConfig();
  const state = createInitialState();
  const messages: CoreMessage[] = [textMsg("u0", "start ".repeat(50), "user")];
  const total = 4;
  for (let n = 1; n <= total; n++) messages.push(...compressExchange(n));
  messages.push(textMsg("u1", "continue ".repeat(50), "user"));
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const byRaw = state.messageRefs.byRaw;

  const candidates = new Set<string>();
  for (let n = 1; n <= total; n++) { candidates.add(byRaw[`c${n}`]!); candidates.add(byRaw[`t${n}`]!); }

  // The model-driven path (stream.ts) calls applyFoldExemptions directly…
  const direct = applyFoldExemptions(messages, state, config, candidates);
  // …and the plan stage produces the SAME effective set.
  const viaPlan = new DefaultPlanStrategy().plan({
    candidates: [], messages, state, config, candidateProtectedRefs: candidates,
  }).protectedRefs;
  assert.deepEqual([...direct].sort(), [...viaPlan].sort());

  // Aged halves stripped, recent halves kept (same #4348 rule on both paths).
  const agedCount = total - COMPRESS_EXCHANGE_KEEP_RECENT;
  for (let n = 1; n <= agedCount; n++) assert.equal(direct.has(byRaw[`t${n}`]!), false);
  for (let n = agedCount + 1; n <= total; n++) assert.equal(direct.has(byRaw[`t${n}`]!), true);
});
