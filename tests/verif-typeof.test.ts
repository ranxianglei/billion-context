/**
 * #10050 — verif translator typeof on a degraded ("any") value.
 *
 * typeof of a kind "any" operand fell through to the final else and folded to
 * the constant string "undefined" with no degradation, silently proving
 * gated paths false. A degraded operand must record a loud degradation and
 * yield an uncontrolled (non-constant) string value; known kinds keep their
 * exact JS folds.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-typeof.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { c?: number | string | boolean; toString(): string };

function probe(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  return { ret: r.ret, degradations: r.degradations.filter((d) => !d.startsWith("template")) };
}

function constStr(fn: string): string {
  const { ret, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(ret && ret.kind === "str", `${fn} returns a string term`);
  const t = (ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string (got ${String(t)})`);
  return t.c as string;
}

test("verif #10050: typeof folds exactly for every known kind", () => {
  const cases: [string, string][] = [
    ["typeofUndef", "undefined"],
    ["typeofNull", "object"],
    ["typeofBool", "boolean"],
    ["typeofNum", "number"],
    ["typeofStr", "string"],
    ["typeofArr", "object"],
    ["typeofObj", "object"],
    ["typeofFn", "function"],
  ];
  for (const [fn, expected] of cases) {
    assert.equal(constStr(fn), expected, `${fn} folds to ${JSON.stringify(expected)}`);
  }
});

test("verif #10050: typeof of a degraded value records a degradation and is not a constant string", () => {
  const { ret, degradations } = probe("typeofDegraded");
  assert.ok(
    degradations.some((d) => d.includes("typeof of a degraded value")),
    `expected a typeof degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(ret && ret.kind === "str", "typeof still produces a string-typed value");
  const t = (ret as { kind: "str"; t: Node }).t;
  assert.equal(t.c, undefined, `degraded typeof must not fold to a constant string (got ${String(t)})`);
  assert.notEqual(String(t), '"undefined"', "must not silently fold to undefined");
});

test("verif #10050: typeof of a kind-any parameter records a degradation", () => {
  const { ret, degradations } = probe("typeofParam", (ctx) => ({ x: { kind: "any" } }));
  assert.ok(
    degradations.some((d) => d.includes("typeof of a degraded value")),
    `expected a typeof degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(ret && ret.kind === "str");
  assert.equal((ret as { kind: "str"; t: Node }).t.c, undefined, "degraded operand yields no constant string");
});

test("verif #10050: typeof in a condition folds for known kinds", () => {
  for (const [kind, expected] of [["str", 1], ["num", 0]] as const) {
    const { ret, degradations } = probe("typeofCondition", (ctx) =>
      kind === "str"
        ? { x: { kind: "str", t: ctx.String.val("hi") } }
        : { x: { kind: "num", t: ctx.Real.val(1) } });
    assert.deepEqual(degradations, [], `no degradations expected for typeof(${kind}) in a condition`);
    assert.ok(ret && ret.kind === "num", "condition returns a numeric term");
    const t = (ret as { kind: "num"; t: Node }).t;
    assert.equal(t.c, expected, `typeof(${kind}) === "string" selects ${expected}`);
  }
});

test("verif #10050: typeof in a condition stays unknown for a degraded operand", () => {
  const { ret, degradations } = probe("typeofCondition", () => ({ x: { kind: "any" } }));
  assert.ok(
    degradations.some((d) => d.includes("typeof of a degraded value")),
    `expected a typeof degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.ok(ret && ret.kind === "num", "condition returns a numeric term");
  const t = (ret as { kind: "num"; t: Node }).t;
  assert.equal(t.c, undefined, `gated branch must stay unknown (got ${String(t)})`);
  assert.ok(String(t).includes("ite"), `branch merge stays symbolic (got ${String(t)})`);
});
