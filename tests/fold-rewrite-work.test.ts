import test from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { blockCoveredRawIds } from "acp-kernel";
import { reconcileFoldCoverage } from "../src/fold-reconcile.ts";
import type { Session } from "../src/session.ts";

const options = { mode: "repair" as const, sessionId: "rewrite-work", log: () => {} };
const message = (id: string, role: "user" | "assistant", text: string, contentType: "text" | "reasoning" = "text"): CoreMessage => ({ id, role, text, contentType });
const ref = (i: number) => "m" + String(i + 1).padStart(5, "0");

// #9062: a block's coverage is its rid interval [startSeq, endSeq] PLUS the ref map
// (messageRefs.byRaw/byRef). The msgid coverage lists (effectiveMessageIds/
// directMessageIds) and their rewrite ladder are retired. On churn, reconcileFoldCoverage
// re-keys refs (old id -> new id at the same ledger position) so the interval keeps
// resolving to the churned messages. These tests pin that every churn shape (remint,
// reasoning/text merge, split) is reconciled (kind "reanchored", zero unmatched) and
// the surviving wire messages stay covered through the re-key.
function fixture(coveredIds: string[]) {
  const byRaw: Record<string, string> = {};
  const byRef: Record<string, string> = {};
  coveredIds.forEach((id, i) => { byRaw[id] = ref(i); byRef[ref(i)] = id; });
  const block = { blockId: "covered", active: true, startSeq: 1, endSeq: coveredIds.length };
  const session = { id: "rewrite-work", state: { blocks: [block], messageRefs: { byRaw, byRef } }, metadata: {} } as unknown as Session;
  return { session, block };
}

function coveredSet(session: Session): Set<string> {
  const st = session.state as unknown as Parameters<typeof blockCoveredRawIds>[0];
  const out = new Set<string>();
  for (const b of st.blocks) for (const id of blockCoveredRawIds(st, b)) out.add(id);
  return out;
}

function repair(originals: CoreMessage[], incoming: CoreMessage[], coveredIds: string[]) {
  const f = fixture(coveredIds);
  reconcileFoldCoverage(f.session, originals, options);
  const result = reconcileFoldCoverage(f.session, incoming, options);
  return { f, result };
}

test("a full remint re-anchors every id and keeps the whole span covered", () => {
  const originals = Array.from({ length: 1_600 }, (_, index) => message(`old-${index}`, "user", `stable instruction number ${index}`));
  const incoming = originals.map((item, index) => ({ ...item, id: `new-${index}` }));
  const { f, result } = repair(originals, incoming, originals.map((item) => item.id));
  assert.equal(result.kind, "reanchored");
  assert.equal(result.unmatched, 0);
  const covered = coveredSet(f.session);
  for (const item of incoming) assert.ok(covered.has(item.id), `${item.id} must stay covered after the remint`);
});

function turns(count: number) {
  const split: CoreMessage[] = [], merged: CoreMessage[] = [], pairIds: string[] = [], mergedIds: string[] = [];
  for (let index = 0; index < count; index++) {
    const user = message(`u-${index}`, "user", `question ${index}`);
    const reasoning = message(`r-${index}`, "assistant", `thinking about question ${index}`, "reasoning");
    const text = message(`t-${index}`, "assistant", `answer to question ${index}`);
    const whole = message(`m-${index}`, "assistant", `${reasoning.text}\n${text.text}`);
    split.push(user, reasoning, text); merged.push(user, whole);
    pairIds.push(reasoning.id, text.id); mergedIds.push(whole.id);
  }
  return { split, merged, pairIds, mergedIds };
}

test("collapses reasoning/text pairs into whole turns and keeps them covered", () => {
  const { split, merged, pairIds, mergedIds } = turns(600);
  const { f, result } = repair(split, merged, pairIds);
  assert.equal(result.kind, "reanchored");
  assert.equal(result.unmatched, 0);
  const covered = coveredSet(f.session);
  for (const id of mergedIds) assert.ok(covered.has(id), `${id} (merged whole) must stay covered`);
});

test("expands whole turns back into pairs, re-anchoring the inherited message", () => {
  const { split, merged, pairIds, mergedIds } = turns(600);
  const { f, result } = repair(merged, split, mergedIds);
  assert.equal(result.kind, "reanchored");
  assert.equal(result.unmatched, 0);
  const covered = coveredSet(f.session);
  // #9062 positional model: a 1->N split re-anchors the FIRST target onto the old
  // ledger position; the remaining targets are new positions the fold never attested,
  // so they fall outside the interval by design. The inherited message stays covered.
  assert.ok(covered.size > 0, "coverage must survive the split");
  for (const id of pairIds) if (id.startsWith("r-")) assert.ok(covered.has(id), `${id} (inherited reasoning) must stay covered`);
});

test("warn mode diagnoses a remint without re-anchoring", () => {
  const originals = Array.from({ length: 12 }, (_, index) => message(`old-${index}`, "user", `instruction ${index}`));
  const ids = originals.map((item) => item.id);
  const f = fixture(ids);
  reconcileFoldCoverage(f.session, originals, options);
  const result = reconcileFoldCoverage(f.session, originals.map((item, index) => ({ ...item, id: `new-${index}` })), { ...options, mode: "warn" });
  assert.equal(result.kind, "unmatched");
  assert.equal(result.claims, originals.length);
  // warn never re-keys: the original ids stay covered (no new id was anchored)
  const covered = coveredSet(f.session);
  for (const id of ids) assert.ok(covered.has(id), `${id} stays covered under warn (no re-anchor)`);
});

test("an unchanged resend keeps coverage and reports resend", () => {
  const originals = Array.from({ length: 12 }, (_, index) => message(`stable-${index}`, "user", `instruction ${index}`));
  const ids = originals.map((item) => item.id);
  const f = fixture(ids);
  reconcileFoldCoverage(f.session, originals, options);
  assert.equal(reconcileFoldCoverage(f.session, originals, options).kind, "resend");
  const covered = coveredSet(f.session);
  for (const id of ids) assert.ok(covered.has(id));
});

test("repairs a partial remint and keeps stable entries covered", () => {
  const originals = Array.from({ length: 12 }, (_, index) => message(`old-${index}`, "user", `instruction ${index}`));
  const incoming = originals.map((item, index) => index < 2 ? { ...item, id: `new-${index}` } : item);
  const { f, result } = repair(originals, incoming, ["old-0", "old-1", "old-1", "old-3"]);
  assert.equal(result.kind, "reanchored");
  assert.equal(result.unmatched, 0);
  const covered = coveredSet(f.session);
  assert.ok(covered.has("new-0"), "churned old-0 re-anchored to new-0");
  assert.ok(covered.has("new-1"), "churned old-1 re-anchored to new-1");
  assert.ok(covered.has("old-3"), "stable old-3 stays covered");
});
