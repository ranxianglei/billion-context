// #3945 (HISTORY): duplicate-id messages once flipped bytes of an ALREADY-SENT
// message — the BLOCKED binding in messageRefs.byRaw is keyed by id but SHARED
// by every message carrying that id, and refs.ts migrated a stale BLOCKED entry
// to a fresh numeric ref as soon as ANY one message with that id lost
// protection, deleting the binding a still-protected sibling depended on (a
// mid-history rewrite of bytes the prefix cache banked). Found by the verif
// solver (tests/verif-generic-append-stability.test.ts Q2).
//
// #9575 RETIRED the BLOCKED binding entirely: assignRefs no longer withholds a
// ref, so the steal / migration-flip class is structurally gone. Duplicate ids
// now simply share the first-assigned ref (stable across rounds); the only
// remaining migration is a LEGACY BLOCKED entry persisted before the upgrade,
// which migrates once to a stable numeric ref. These pins freeze that contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignRefs, BLOCKED_REF } from "../src/refs.js";
import { renderVisibleRefs } from "../src/render-refs.js";
import { createInitialState } from "../src/state.js";
import type { CoreMessage } from "../src/types.js";

const countTokens = (text: string) => Math.ceil(text.length / 4);

const user = (id: string, text: string): CoreMessage => ({
  id,
  role: "user",
  contentType: "text",
  text,
});

test("pin: duplicate ids share one ref — the BLOCKED-binding steal class is retired (#3945/#9575)", () => {
  const m1 = user("C", "shared id, first");
  const m2 = user("D", "distinct id");
  const m3 = user("C", "shared id, second");

  const pass = assignRefs([m1, m2, m3], {
    existing: { byRaw: {}, byRef: {} },
    nextIndex: 1,
  });

  // #9575 retired the BLOCKED binding (and the sibling-protected migration it
  // enabled). Duplicate ids simply share the first-assigned ref — there is no
  // per-message protection split left to "steal" a binding from, and nothing
  // to migrate.
  assert.equal(pass.map.byRaw["C"], "m00001");
  assert.equal(pass.map.byRaw["D"], "m00002");
  assert.deepEqual(pass.migratedIds, []);
  // Both C siblings resolve to the SAME shared ref, so they can never diverge.
  const state = createInitialState();
  state.messageRefs = pass.map;
  const rendered = renderVisibleRefs([m1, m2, m3], state, countTokens);
  assert.ok((rendered[0]!.text ?? "").includes("m00001"), "first C sibling tagged");
  assert.ok((rendered[2]!.text ?? "").includes("m00001"), "second C sibling shares the tag");
});

test("pin: round-over-round bytes stay stable under the collision shape (#3945/#9575)", () => {
  const m1 = user("C", "shared id, first");
  const m2 = user("D", "distinct id");
  const m3 = user("C", "shared id, second");

  const state = createInitialState();
  state.messageRefs = { byRaw: {}, byRef: {} };
  let next = 1;
  let prevRender: string[] | null = null;
  for (let round = 0; round < 3; round++) {
    const pass = assignRefs([m1, m2, m3], {
      existing: state.messageRefs,
      nextIndex: next,
    });
    state.messageRefs = pass.map;
    next = pass.nextIndex;
    const rendered = renderVisibleRefs([m1, m2, m3], state, countTokens);
    const texts = rendered.map((m) => m.text ?? "");
    if (prevRender) assert.deepEqual(texts, prevRender);
    prevRender = texts;
  }
  // #9575: every message carries a stable ref tag across rounds — the duplicate
  // id "C" shares one ref (m00001), "D" has its own (m00002). No byte flips.
  assert.ok((prevRender![0] ?? "").includes("m00001"));
  assert.ok((prevRender![1] ?? "").startsWith("<acp"));
  assert.ok((prevRender![1] ?? "").includes("m00002"));
  assert.ok((prevRender![2] ?? "").includes("m00001"));
});

test("pin: a legacy BLOCKED binding migrates to a numeric ref (#2607 contract, #9575)", () => {
  const m1 = user("C", "shared id");
  // #9575: new sessions never mint BLOCKED, but a state persisted BEFORE the
  // upgrade can hold a legacy BLOCKED binding. assignRefs migrates it to a real
  // numeric ref the next time the id is seen (recorded for render deferral).
  const legacy = { byRaw: { C: BLOCKED_REF }, byRef: {} };
  const pass = assignRefs([m1], { existing: legacy, nextIndex: 1 });
  assert.equal(pass.map.byRaw["C"], "m00001");
  assert.deepEqual(pass.migratedIds, ["C"]);
});

test("pin: all-unprotected duplicate ids mint exactly one ref", () => {
  const m1 = user("C", "first");
  const m3 = user("C", "second");
  const pass = assignRefs([m1, m3], {
    existing: { byRaw: {}, byRef: {} },
    nextIndex: 1,
    isProtected: () => false,
  });
  assert.equal(pass.map.byRaw["C"], "m00001");
  assert.equal(pass.map.byRef["m00001"], "C");
  assert.equal(pass.newlyAssigned, 1);
});
