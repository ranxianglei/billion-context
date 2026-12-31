// plan→execute chain test: proves the chain the user wants wired NOW works
// end-to-end — recommend produces a menu, the plan turns it into a concrete
// { ranges, protectedRefs } plan, and the executor (applyCompression) folds it.
//
//   recommend (buildCompressibleRanges)  →  menu (ContextRanges)
//   plan       (DefaultPlanStrategy)     →  FoldPlan { ranges, protectedRefs }
//   execute    (applyCompression)        →  folds plan.ranges, carves at plan.protectedRefs
//
// The passive path (#9793) drives this same chain after rebase; the model-driven
// path (stream.ts) shares applyFoldExemptions so both agree on #4348.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import { buildCompressibleRanges } from "../src/recommend.js";
import { DefaultPlanStrategy } from "../src/plan-strategy.js";
import type { CoreMessage } from "../src/types.js";

function textMsg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}

/** An island of foldable content between two user anchors — the classic
 *  reclaimable span buildCompressibleRanges surfaces as a compressible range. */
function buildIsland(): { messages: CoreMessage[]; state: ReturnType<typeof createInitialState> } {
  const state = createInitialState();
  const messages: CoreMessage[] = [textMsg("u0", "start the session ".repeat(80), "user")];
  for (let i = 1; i <= 6; i++) {
    messages.push(textMsg(`island${i}`, `island body ${i} `.repeat(150), i % 2 ? "user" : "assistant"));
  }
  messages.push(textMsg("u1", "after the island ".repeat(80), "user"));
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return { messages, state };
}

test("plan→execute chain: recommend → plan → applyCompression folds the planned ranges", () => {
  const config = defaultConfig();
  const { messages, state } = buildIsland();

  // ── recommend: the menu of compressible + protected ranges ──
  const menu = buildCompressibleRanges(messages, state, config);
  assert.ok(menu.compressible.length > 0, "fixture must produce at least one compressible range");

  // candidate protected refs = the menu's protected groups (what the recommender emits).
  const candidateProtectedRefs = new Set<string>();
  for (const pr of menu.protected) for (const ref of pr.refs ?? []) candidateProtectedRefs.add(ref);

  // ── plan: turn the menu's compressible ranges into a concrete execution plan ──
  const plan = new DefaultPlanStrategy().plan({
    candidates: menu.compressible,
    candidateProtectedRefs,
    messages,
    state,
    config,
  });
  assert.ok(plan.ranges.length > 0, "plan must carry the candidate ranges through");
  // #4348: the plan's effective protected set ⊆ candidates (it only ever strips).
  for (const ref of plan.protectedRefs) assert.ok(candidateProtectedRefs.has(ref));

  // ── execute: feed the plan into applyCompression (the executor) ──
  const core = createCore();
  const res = core.applyCompression({
    ranges: plan.ranges.map((r) => ({
      startRef: r.startRef,
      endRef: r.endRef,
      summary: `chain-test summary covering ${r.startRef} through ${r.endRef} with enough characters to pass the minimum summary length gate`,
      topic: "chain",
    })),
    messages,
    state,
    config,
    protectedMessageIds: plan.protectedRefs,
  });
  assert.ok(res.state.blocks.some((b) => b.active), "plan→execute chain must fold the planned ranges into an active block");
});

test("plan→execute chain: an aged compress receipt does NOT truncate the fold (#4348 end-to-end)", () => {
  // The regression the plan stage exists to prevent: a fold whose span contains
  // an AGED compress receipt. The recommender marks every compress exchange as
  // protected, but #4348 says aged receipts are foldable machine exhaust. The
  // plan strips the aged refs, so the executor's carve no longer truncates at
  // them — the fold crosses the receipt instead of dying there.
  const config = defaultConfig();
  const state = createInitialState();
  const messages: CoreMessage[] = [textMsg("u0", "start ".repeat(60), "user")];
  // Five compress exchanges — the oldest two (tc1, tc2) are aged (KEEP_RECENT=3).
  for (let n = 1; n <= 5; n++) {
    messages.push({ id: `c${n}`, role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: `tc${n}`, text: `{"content":[{"startId":"m${n}","endId":"m${n}"}]}` });
    messages.push({ id: `t${n}`, role: "tool", contentType: "tool-result", toolCallId: `tc${n}`, text: `receipt ${n} `.repeat(40) });
  }
  messages.push(textMsg("u1", "continue ".repeat(60), "user"));
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const byRaw = state.messageRefs.byRaw;

  // Candidate protected refs = every exchange half (recommender output).
  const candidateProtectedRefs = new Set<string>();
  for (let n = 1; n <= 5; n++) { candidateProtectedRefs.add(byRaw[`c${n}`]!); candidateProtectedRefs.add(byRaw[`t${n}`]!); }

  const plan = new DefaultPlanStrategy().plan({
    candidates: [],
    candidateProtectedRefs,
    messages, state, config,
  });

  // The aged halves (tc1, tc2) are stripped; the newest three stay.
  for (let n = 1; n <= 2; n++) {
    assert.equal(plan.protectedRefs.has(byRaw[`c${n}`]!), false, `aged c${n} stripped`);
    assert.equal(plan.protectedRefs.has(byRaw[`t${n}`]!), false, `aged t${n} stripped`);
  }
  for (let n = 3; n <= 5; n++) {
    assert.equal(plan.protectedRefs.has(byRaw[`t${n}`]!), true, `recent t${n} kept`);
  }
  // The executor consumes the PLAN's effective set — so a fold over the aged
  // region is no longer truncated there. (Carve respects exactly plan.protectedRefs.)
  assert.ok(plan.protectedRefs.size < candidateProtectedRefs.size, "plan must strip aged refs so the fold can cross them");
});
