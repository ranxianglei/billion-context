/**
 * #10240 — verif string `.length` / `?.length` ignored the nullUnder/undefUnder
 * absence tags.
 *
 * A string merged with a null/undefined arm (`let s: string | null = "ab";
 * if (c) s = null;`) carries that absence on nullUnder/undefUnder. The
 * `.length` handler read only the payload and folded the length constant with
 * zero degradation, while real JS throws TypeError on the absence arm; the
 * optional chain `s?.length` must short-circuit to undefined there instead of
 * folding the length constant.
 *
 * Contract:
 *  - plain `.length` on a tagged string degrades loudly (opaque any);
 *  - `?.length` yields a num tagged with undefUnder on the absence arm;
 *  - untagged / const-false-tag receivers keep exact folding;
 *  - unreadable tags degrade loudly for both forms.
 *
 * Solver-free: translateFunction probes over emitted terms + real JS oracle
 * from the fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  branchStrNullLength,
  branchStrNullOptLength,
  branchStrUndefLength,
  branchStrUndefOptLength,
  paramStrNullLength,
  paramStrNullOptLength,
  paramStrLength,
  guardedStrNullLength,
  constStrLength,
  constStrOptLength,
  definiteNullOptLength,
} from "./fixtures/verif-string-length-nullish.js";

const file = resolve(import.meta.dirname, "fixtures/verif-string-length-nullish.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };

function probeRaw(fn: string, makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { ctx, r, degradations };
}

function evalBool(t: Node, env: Record<string, boolean> = {}): boolean {
  if (t.kids.length === 0 && typeof t.c === "boolean") return t.c;
  if (t.kids.length === 0 && t.op in env) return env[t.op]!;
  const fn = t.kids.length > 0 ? t.kids[0]!.op : t.op;
  const arg = (i: number) => evalBool(t.kids[i]!, env);
  if (fn === "not") return !arg(1);
  if (fn === "and") return arg(1) && arg(2);
  if (fn === "or") return arg(1) || arg(2);
  throw new Error(`unexpected boolean term: ${String(t)}`);
}

const symC = (ctx: Ctx): Record<string, SymVal> => ({
  c: { kind: "bool", t: ctx.Bool.const("c") },
});

const strWithTags = (tags: Record<string, boolean | "sym">, param = "s", value = "ab") => (ctx: Ctx): Record<string, SymVal> => ({
  [param]: {
    kind: "str",
    t: ctx.String.val(value),
    ...Object.fromEntries(
      Object.entries(tags).map(([k, v]) => [
        k,
        v === "sym" ? ctx.Bool.const(k === "nullUnder" ? "n" : "u") : ctx.Bool.val(v),
      ]),
    ),
  } as unknown as SymVal,
});

const rawStrWith = (tags: Record<string, unknown>) => (ctx: Ctx): Record<string, SymVal> => ({
  s: { kind: "str", t: ctx.String.val("ab"), ...tags } as unknown as SymVal,
});

test("verif #10240: JS oracle — plain .length throws on the absent arm, ?.length is undefined", () => {
  assert.throws(() => branchStrNullLength(true), TypeError);
  assert.equal(branchStrNullLength(false), 2);
  assert.equal(branchStrNullOptLength(true), undefined);
  assert.equal(branchStrNullOptLength(false), 2);

  assert.throws(() => branchStrUndefLength(true), TypeError);
  assert.equal(branchStrUndefLength(false), 3);
  assert.equal(branchStrUndefOptLength(true), undefined);
  assert.equal(branchStrUndefOptLength(false), 3);

  assert.throws(() => paramStrNullLength(null), TypeError);
  assert.equal(paramStrNullLength("ab"), 2);
  assert.equal(paramStrNullOptLength(null), undefined);
  assert.equal(paramStrNullOptLength("ab"), 2);
  assert.equal(paramStrLength("xyz"), 3);

  assert.equal(guardedStrNullLength(null), false);
  assert.equal(guardedStrNullLength("ab"), true);
  assert.equal(constStrLength(), 3);
  assert.equal(constStrOptLength(), 3);
  assert.equal(definiteNullOptLength(), undefined);
});

test("verif #10240: plain .length on a conditional nullish string degrades loudly", () => {
  for (const fn of ["branchStrNullLength", "branchStrUndefLength"] as const) {
    const { r, degradations } = probeRaw(fn, symC);
    assert.ok(
      degradations.some((d) => d.includes("string .length on conditionally nullish receiver")),
      `${fn}: expected loud degradation (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn}: must not fold the payload length constant`);
  }

  const param = probeRaw("paramStrNullLength", strWithTags({ nullUnder: "sym" }));
  assert.ok(
    param.degradations.some((d) => d.includes("string .length on conditionally nullish receiver")),
    `paramStrNullLength: expected loud degradation (got: ${param.degradations.join("; ") || "none"})`,
  );
  assert.equal(param.r.ret?.kind, "any", "tagged param must not fold a length constant");

  const guarded = probeRaw("guardedStrNullLength", strWithTags({ nullUnder: "sym" }, "r"));
  assert.ok(
    guarded.degradations.some((d) => d.includes("string .length on conditionally nullish receiver")),
    `guardedStrNullLength: expected loud degradation (got: ${guarded.degradations.join("; ") || "none"})`,
  );
  assert.notEqual(guarded.r.ret?.kind, "bool", "guarded .length must not fold a boolean constant");
});

test("verif #10240: optional ?.length keeps the absence tag instead of folding", () => {
  const branches: Array<[string, number]> = [
    ["branchStrNullOptLength", 2],
    ["branchStrUndefOptLength", 3],
  ];
  for (const [fn, len] of branches) {
    const { r, degradations } = probeRaw(fn, symC);
    assert.deepEqual(degradations, [], `${fn}: no degradations expected (got: ${degradations.join("; ")})`);
    const ret = r.ret as { kind: string; t?: Node; undefUnder?: Node } | null;
    assert.equal(ret?.kind, "num", `${fn}: returns a tagged num`);
    assert.equal(ret?.t?.c, len, `${fn}: payload arm keeps the exact length`);
    assert.ok(ret?.undefUnder, `${fn}: absence arm carries an undefUnder tag`);
    assert.equal(evalBool(ret!.undefUnder!, { c: false }), false, `${fn}: c=false is the present arm`);
    assert.equal(evalBool(ret!.undefUnder!, { c: true }), true, `${fn}: c=true is the undefined arm`);
  }

  const param = probeRaw("paramStrNullOptLength", strWithTags({ nullUnder: "sym" }));
  assert.deepEqual(param.degradations, [], `paramStrNullOptLength: no degradations (got: ${param.degradations.join("; ")})`);
  const ret = param.r.ret as { kind: string; t?: Node; undefUnder?: Node } | null;
  assert.equal(ret?.kind, "num", "tagged param ?.length returns a num");
  assert.ok(ret?.undefUnder, "tagged param ?.length carries undefUnder");
  assert.equal(evalBool(ret!.undefUnder!, { n: false }), false);
  assert.equal(evalBool(ret!.undefUnder!, { n: true }), true);

  const both = probeRaw("paramStrNullOptLength", strWithTags({ nullUnder: "sym", undefUnder: "sym" }));
  assert.deepEqual(both.degradations, [], `both tags: no degradations (got: ${both.degradations.join("; ")})`);
  const bothRet = both.r.ret as { kind: string; undefUnder?: Node } | null;
  assert.equal(bothRet?.kind, "num");
  assert.ok(bothRet?.undefUnder, "both tags combine into undefUnder");
  assert.equal(evalBool(bothRet!.undefUnder!, { n: false, u: false }), false);
  assert.equal(evalBool(bothRet!.undefUnder!, { n: true, u: false }), true);
  assert.equal(evalBool(bothRet!.undefUnder!, { n: false, u: true }), true);
});

test("verif #10240: untagged and const-false-tag receivers keep exact folding", () => {
  const untaggedConst = probeRaw("constStrLength");
  assert.deepEqual(untaggedConst.degradations, []);
  assert.equal(untaggedConst.r.ret?.kind, "num");
  assert.equal((untaggedConst.r.ret as { t?: Node }).t?.c, 3);

  const untaggedOpt = probeRaw("constStrOptLength");
  assert.deepEqual(untaggedOpt.degradations, []);
  assert.equal(untaggedOpt.r.ret?.kind, "num");
  assert.equal((untaggedOpt.r.ret as { t?: Node }).t?.c, 3);

  const definiteNull = probeRaw("definiteNullOptLength");
  assert.deepEqual(definiteNull.degradations, []);
  assert.equal(definiteNull.r.ret?.kind, "undef", "null?.length is undefined");

  const untaggedParam = probeRaw("paramStrLength", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
  }));
  assert.deepEqual(untaggedParam.degradations, [], `paramStrLength: no degradations (got: ${untaggedParam.degradations.join("; ")})`);
  assert.equal(untaggedParam.r.ret?.kind, "num", "untagged symbolic param keeps the len model");

  const constFalsePlain = probeRaw("paramStrNullLength", strWithTags({ nullUnder: false }));
  assert.deepEqual(constFalsePlain.degradations, []);
  assert.equal(constFalsePlain.r.ret?.kind, "num");
  assert.equal((constFalsePlain.r.ret as { t?: Node }).t?.c, 2, "nullUnder=false folds the exact length");

  const constFalseOpt = probeRaw("paramStrNullOptLength", strWithTags({ undefUnder: false }));
  assert.deepEqual(constFalseOpt.degradations, []);
  assert.equal(constFalseOpt.r.ret?.kind, "num");
  assert.equal((constFalseOpt.r.ret as { t?: Node }).t?.c, 2, "undefUnder=false folds the exact length");

  const constTruePlain = probeRaw("paramStrNullLength", strWithTags({ nullUnder: true }));
  assert.ok(
    constTruePlain.degradations.some((d) => d.includes("string .length on conditionally nullish receiver")),
    "const-true absence tag degrades plain .length loudly",
  );
  assert.equal(constTruePlain.r.ret?.kind, "any");

  const constTrueOpt = probeRaw("paramStrNullOptLength", strWithTags({ nullUnder: true }));
  assert.deepEqual(constTrueOpt.degradations, []);
  assert.equal(constTrueOpt.r.ret?.kind, "undef", "const-true absence tag short-circuits ?.length to undefined");
});

test("verif #10240: unreadable absence tags degrade loudly for .length and ?.length", () => {
  const cases: Array<Record<string, unknown>> = [
    { nullUnder: true },
    { nullUnder: "bad" },
    { nullUnder: { c: true } },
    { undefUnder: 42 },
  ];
  for (const tags of cases) {
    for (const fn of ["paramStrNullLength", "paramStrNullOptLength"] as const) {
      const { r, degradations } = probeRaw(fn, rawStrWith(tags));
      assert.ok(
        degradations.some((d) => d.includes("string .length unreadable absence tag")),
        `${fn} ${JSON.stringify(tags)}: expected unreadable-tag degradation (got: ${degradations.join("; ") || "none"})`,
      );
      assert.equal(r.ret?.kind, "any", `${fn}: unreadable tag yields an opaque value, not a folded length`);
    }
  }
});
