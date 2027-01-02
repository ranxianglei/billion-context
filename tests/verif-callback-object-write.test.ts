/**
 * #10131 — verif translator callback object-field writes.
 *
 * forEach/map/filter/find invoke callbacks whose parameter aliases the
 * receiver element; a field write on that parameter (`it.x = v`, nested
 * fields, conditional writes) must be visible through the receiver array
 * and its aliases (JS reference semantics). Symbolic/unsupported shapes
 * must degrade loudly instead of silently folding the stale element.
 *
 * Solver-free: translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-callback-object-write.js";

const file = resolve(import.meta.dirname, "fixtures/verif-callback-object-write.ts");

type Node = { op?: string; c?: number | string | boolean; kids?: readonly Node[]; toString(): string };
type Ctx = ReturnType<typeof newCtx>;

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ret: r.ret, degradations };
}

function constNum(fn: string, expected: number): void {
  const { ret, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "num", `${fn} returns a number term`);
  assert.equal((ret as { kind: "num"; t: { c?: number } }).t.c, expected, `${fn} folds to ${expected}`);
}

test("verif #10131: forEach callback field writes propagate to receiver elements", () => {
  assert.equal(fixture.forEachDirectFieldWrite(), 5);
  constNum("forEachDirectFieldWrite", 5);
  assert.equal(fixture.forEachNestedFieldWrite(), 5);
  constNum("forEachNestedFieldWrite", 5);
  assert.equal(fixture.forEachReadOnlyUnchanged(), 3);
  constNum("forEachReadOnlyUnchanged", 3);
});

test("verif #10131: conditional callback write folds concrete and stays ite for symbolic condition", () => {
  assert.equal(fixture.forEachConditionalFieldWrite(true), 5);
  assert.equal(fixture.forEachConditionalFieldWrite(false), 1);
  const t = probe("forEachConditionalFieldWrite", (ctx) => ({ c: { kind: "bool", t: ctx.Bool.const("c") } }));
  assert.deepEqual(t.degradations, [], `no degradations expected (got: ${t.degradations.join("; ")})`);
  assert.ok(t.ret && t.ret.kind === "num", "conditional write returns a number term");
  const term = (t.ret as { kind: "num"; t: Node }).t;
  assert.equal(term.op, "ite", "symbolic condition produces an ite value");
  assert.equal(term.kids?.[1]?.c, 5, "true arm is the written value");
  assert.equal(term.kids?.[2]?.c, 1, "false arm is the original value");
});

test("verif #10131: untouched elements are not polluted by sibling writes", () => {
  assert.equal(fixture.forEachUntouchedElementNotPolluted(), 92);
  constNum("forEachUntouchedElementNotPolluted", 92);
});

test("verif #10131: map/filter/find callbacks write back and observe updated elements", () => {
  assert.equal(fixture.mapCallbackFieldWrite(), 77);
  constNum("mapCallbackFieldWrite", 77);
  assert.equal(fixture.filterCallbackFieldWrite(), 1112);
  constNum("filterCallbackFieldWrite", 1112);
  assert.equal(fixture.findCallbackFieldWrite(), 99);
  constNum("findCallbackFieldWrite", 99);
});

test("verif #10131: callback field writes propagate through array and element aliases", () => {
  assert.equal(fixture.aliasReceiverFieldWrite(), 5);
  constNum("aliasReceiverFieldWrite", 5);
  assert.equal(fixture.aliasElementFieldWrite(), 5);
  constNum("aliasElementFieldWrite", 5);
  assert.equal(fixture.helperCallbackFieldWrite(), 5);
  constNum("helperCallbackFieldWrite", 5);
});

test("verif #10131: callback parameter reassignment is not written back as an element write", () => {
  assert.equal(fixture.forEachParamReassign(), 1);
  constNum("forEachParamReassign", 1);
  assert.equal(fixture.filterParamReassign(), 11);
  constNum("filterParamReassign", 11);
  assert.equal(fixture.mapParamReassign(), 71);
  constNum("mapParamReassign", 71);

  assert.equal(fixture.forEachReassignThenField(), 5);
  const reassignThenField = probe("forEachReassignThenField");
  assert.ok(
    reassignThenField.degradations.some((d) => d.includes("callback parameter reassigned after element mutation")),
    `expected loud degradation for reassign-then-field (got: ${reassignThenField.degradations.join("; ") || "none"})`,
  );
  const c = reassignThenField.ret && reassignThenField.ret.kind === "num" ? (reassignThenField.ret as { kind: "num"; t: { c?: number } }).t.c : undefined;
  assert.notEqual(c, 7, "reassigned binding must not silently overwrite the element");
});

test("verif #10131: short-circuiting callbacks do not write to unvisited elements", () => {
  assert.equal(fixture.someUnvisitedElementWrite(), 2);
  constNum("someUnvisitedElementWrite", 2);
  assert.equal(fixture.everyUnvisitedElementWrite(), 2);
  constNum("everyUnvisitedElementWrite", 2);
  assert.equal(fixture.findUnvisitedElementWrite(), 2);
  constNum("findUnvisitedElementWrite", 2);
  assert.equal(fixture.findIndexUnvisitedElementWrite(), 2);
  constNum("findIndexUnvisitedElementWrite", 2);
  assert.equal(fixture.findVisitedElementWrite(), 1212);
  constNum("findVisitedElementWrite", 1212);

  const symbolicReach = probe("findSymbolicReachWrite", (ctx) => ({ flag: { kind: "bool", t: ctx.Bool.const("flag") } }));
  assert.ok(
    symbolicReach.degradations.some((d) => d.includes("callback element write under symbolic short-circuit reachability")),
    `expected loud symbolic-reach degradation (got: ${symbolicReach.degradations.join("; ") || "none"})`,
  );
  const sc = symbolicReach.ret && symbolicReach.ret.kind === "num" ? (symbolicReach.ret as { kind: "num"; t: { c?: number } }).t.c : undefined;
  assert.notEqual(sc, 9, "symbolic short-circuit reach must not silently write the unvisited element");
});

test("verif #10131: unsupported callback write shapes degrade loudly", () => {
  const elem: SymVal = { kind: "obj", fields: new Map([["x", { kind: "num", t: newCtx().Real.val(1) }]]) };
  const symLen = probe("forEachSymbolicLengthWrite", (ctx) => ({
    items: { kind: "arr", elems: [{ kind: "obj", fields: new Map([["x", { kind: "num", t: ctx.Real.val(1) }]]) }], len: ctx.Real.const("L") },
  }));
  assert.ok(
    symLen.degradations.some((d) => d.includes("callback element write on guarded/symbolic-length array")),
    `expected loud write-back degradation (got: ${symLen.degradations.join("; ") || "none"})`,
  );
  const c = symLen.ret && symLen.ret.kind === "num" ? (symLen.ret as { kind: "num"; t: { c?: number } }).t.c : undefined;
  assert.notEqual(c, 5, "symbolic-length element write must not silently fold to the written constant");

  const nonLiteral = probe("forEachCallbackParam", () => ({
    items: { kind: "arr", elems: [elem], len: newCtx().Real.val(1) },
    cb: { kind: "any" },
  }));
  assert.ok(
    nonLiteral.degradations.some((d) => d.includes("forEach without function literal")),
    `expected non-literal callback degradation (got: ${nonLiteral.degradations.join("; ") || "none"})`,
  );
  assert.equal(nonLiteral.ret?.kind, "num", "read of the unchanged element still yields a number");
  assert.equal((nonLiteral.ret as { kind: "num"; t: { c?: number } }).t.c, 1, "non-literal callback leaves the element unchanged");
});
