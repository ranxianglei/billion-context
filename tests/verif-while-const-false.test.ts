/**
 * #9916 — verif translator: a while loop whose condition folds to constant
 * false on the FIRST evaluation must exit immediately instead of unrolling K
 * copies of the body.
 *
 * The condition expression has already been evaluated (its side effects, e.g.
 * an assignment inside the condition, stay in the frame) before the early
 * exit — only the never-taken body must be skipped.
 *
 * Solver-free: direct translateFunction probes over the fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-while-const-false.ts");

type NumTerm = { c?: unknown; toString(): string };
type Probe = { kind: string; t?: NumTerm; degradations: string[] };

function probe(fn: string, params: (ctx: import("../verif/terms.js").Context) => Record<string, import("../verif/symbolic.js").SymVal> = () => ({})): Probe {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  assert.ok(r.ret, `translated ${fn} exposes a return value`);
  return { kind: r.ret.kind, t: r.ret.kind === "num" ? (r.ret.t as unknown as NumTerm) : undefined, degradations: r.degradations };
}

test("verif #9916: const-false while condition terminates instead of unrolling the body", () => {
  const r = probe("restart");
  assert.deepEqual(r.degradations, [], `no degradations (got: ${r.degradations.join("; ")})`);
  assert.equal(r.kind, "num");
  assert.equal(r.t?.c, 0, "restart() returns count = 0 (real JS: condition first assigns i = -1, then exits)");
});

test("verif #9916: first condition evaluation's side effect is preserved", () => {
  const r = probe("restartPosition");
  assert.deepEqual(r.degradations, [], `no degradations (got: ${r.degradations.join("; ")})`);
  assert.equal(r.kind, "num");
  assert.equal(r.t?.c, -1, "restartPosition() returns i = -1 assigned while evaluating the folded-false condition");
});

test("verif #9916: literal while (false) is a zero-iteration loop", () => {
  const r = probe("whileFalse");
  assert.deepEqual(r.degradations, [], `no degradations (got: ${r.degradations.join("; ")})`);
  assert.equal(r.kind, "num");
  assert.equal(r.t?.c, 0);
});

test("verif #9916: positive while loop behavior is unchanged", () => {
  const r = probe("countToThree");
  assert.deepEqual(r.degradations, [], `no degradations (got: ${r.degradations.join("; ")})`);
  assert.equal(r.kind, "num");
  assert.equal(r.t?.c, 3);
});

test("verif #9916: symbolic condition path is unchanged", () => {
  const r = probe("loopUntilParam", (ctx) => ({ n: { kind: "num", t: ctx.Real.const("n") } }));
  assert.deepEqual(r.degradations, [], `no degradations (got: ${r.degradations.join("; ")})`);
  assert.equal(r.kind, "num");
  assert.equal(r.t?.c, undefined, "symbolic condition must not fold to a concrete value");
});
