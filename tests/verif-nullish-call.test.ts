/**
 * #10254 — verif receiver method calls ignored the nullUnder/undefUnder
 * absence tags of the receiver.
 *
 * A receiver merged with null/undefined (`let s: string | null = "ab";
 * if (c) s = null;`) carries that absence on nullUnder/undefUnder. The method
 * call path read only the payload and folded `s?.startsWith("a")` to `true`
 * (real JS: undefined on the absent arm) and `s.startsWith("a")` to `true`
 * (real JS: TypeError on the absent arm).
 *
 * Contract:
 *  - optional `recv?.method(…)` yields the real result guarded by undefined
 *    on the absent arm (ite tag, or undefined when the absence is constant);
 *  - plain `recv.method(…)` on a possibly-nullish receiver degrades loudly
 *    (opaque any + recorded degradation);
 *  - definitely-present / untagged / const-false-tag receivers keep exact
 *    folding with no extra degradation;
 *  - unreadable absence tags degrade loudly for both forms.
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
  branchStrNullOpt,
  branchStrNullPlain,
  branchStrUndefOpt,
  branchStrUndefPlain,
  branchArrNullOpt,
  branchArrNullPlain,
  branchArrUndefOpt,
  branchArrUndefPlain,
  branchObjNullOpt,
  branchObjNullPlain,
  paramStrOpt,
  paramStrPlain,
  paramArrOpt,
  paramArrPlain,
  constNullOpt,
  constNullPlain,
  definiteStrOpt,
  definiteStrPlain,
  definiteArrOpt,
  definiteArrPlain,
  definiteObjOpt,
} from "./fixtures/verif-nullish-call.js";

const file = resolve(import.meta.dirname, "fixtures/verif-nullish-call.ts");

type Ctx = ReturnType<typeof newCtx>;
type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type Ports = Record<string, (recv: SymVal, ...args: SymVal[]) => SymVal>;

const pingPorts = (ctx: Ctx): Ports => ({
  __method_ping: () => ({ kind: "bool", t: ctx.Bool.val(true) }),
});

function probeRaw(
  fn: string,
  makeParams: (ctx: Ctx) => Record<string, SymVal> = () => ({}),
  makePorts?: (ctx: Ctx) => Ports,
) {
  const ctx = newCtx();
  const r = translateFunction({
    file,
    function: fn,
    params: makeParams(ctx),
    ctx,
    ...(makePorts ? { options: { portImpls: makePorts(ctx) } } : {}),
  }).exec();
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

const tagTerms = (ctx: Ctx, tags: Record<string, boolean | "sym">) =>
  Object.fromEntries(
    Object.entries(tags).map(([k, v]) => [
      k,
      v === "sym" ? ctx.Bool.const(k === "nullUnder" ? "n" : "u") : ctx.Bool.val(v),
    ]),
  );

const strWithTags = (tags: Record<string, boolean | "sym">) => (ctx: Ctx): Record<string, SymVal> => ({
  s: { kind: "str", t: ctx.String.val("ab"), ...tagTerms(ctx, tags) } as unknown as SymVal,
});

const arrValue = (ctx: Ctx, tags: Record<string, unknown>) => ({
  kind: "arr",
  elems: [
    { kind: "str", t: ctx.String.val("a") },
    { kind: "str", t: ctx.String.val("b") },
  ],
  len: ctx.Real.val(2),
  ...tags,
});

const arrWithTags = (tags: Record<string, boolean | "sym">) => (ctx: Ctx): Record<string, SymVal> => ({
  a: arrValue(ctx, tagTerms(ctx, tags)) as unknown as SymVal,
});

const rawStrWith = (tags: Record<string, unknown>) => (ctx: Ctx): Record<string, SymVal> => ({
  s: { kind: "str", t: ctx.String.val("ab"), ...tags } as unknown as SymVal,
});

const rawArrWith = (tags: Record<string, unknown>) => (ctx: Ctx): Record<string, SymVal> => ({
  a: arrValue(ctx, tags) as unknown as SymVal,
});

type TaggedRet = {
  kind: string;
  t?: Node;
  undefUnder?: Node;
  nullUnder?: Node;
};

function assertAbsenceReachable(ret: TaggedRet, env: Record<string, boolean>, label: string) {
  assert.ok(ret.undefUnder, `${label}: absence arm carries an undefUnder tag`);
  assert.equal(evalBool(ret.undefUnder!, env), false, `${label}: present arm`);
  assert.equal(evalBool(ret.undefUnder!, { ...env, ...Object.fromEntries(Object.keys(env).map((k) => [k, true])) }), true, `${label}: absent arm`);
}

test("verif #10254: JS oracle — optional calls short-circuit to undefined, plain calls throw", () => {
  assert.equal(branchStrNullOpt(true), undefined);
  assert.equal(branchStrNullOpt(false), true);
  assert.throws(() => branchStrNullPlain(true), TypeError);
  assert.equal(branchStrNullPlain(false), true);

  assert.equal(branchStrUndefOpt(true), undefined);
  assert.equal(branchStrUndefOpt(false), "ab");
  assert.throws(() => branchStrUndefPlain(true), TypeError);
  assert.equal(branchStrUndefPlain(false), "ab");

  assert.equal(branchArrNullOpt(true), undefined);
  assert.equal(branchArrNullOpt(false), "a-b");
  assert.throws(() => branchArrNullPlain(true), TypeError);
  assert.equal(branchArrNullPlain(false), "a-b");

  assert.equal(branchArrUndefOpt(true), undefined);
  assert.equal(branchArrUndefOpt(false), true);
  assert.throws(() => branchArrUndefPlain(true), TypeError);
  assert.equal(branchArrUndefPlain(false), true);

  assert.equal(branchObjNullOpt(true), undefined);
  assert.equal(branchObjNullOpt(false), true);
  assert.throws(() => branchObjNullPlain(true), TypeError);
  assert.equal(branchObjNullPlain(false), true);

  assert.equal(paramStrOpt(null), undefined);
  assert.equal(paramStrOpt("ab"), true);
  assert.throws(() => paramStrPlain(null), TypeError);
  assert.equal(paramStrPlain("ab"), true);

  assert.equal(paramArrOpt(null), undefined);
  assert.equal(paramArrOpt(["a", "b"]), "a-b");
  assert.throws(() => paramArrPlain(null), TypeError);
  assert.equal(paramArrPlain(["a", "b"]), "a-b");

  assert.equal(constNullOpt(), undefined);
  assert.throws(() => constNullPlain(), TypeError);

  assert.equal(definiteStrOpt(), true);
  assert.equal(definiteStrPlain(), true);
  assert.equal(definiteArrOpt(), "a-b");
  assert.equal(definiteArrPlain(), "a-b");
  assert.equal(definiteObjOpt(), true);
});

test("verif #10254: optional method calls keep the receiver's absence tag instead of folding", () => {
  const strNull = probeRaw("branchStrNullOpt", symC);
  assert.deepEqual(strNull.degradations, [], `branchStrNullOpt: no degradations (got: ${strNull.degradations.join("; ")})`);
  assert.equal(strNull.r.ret?.kind, "bool");
  assert.equal((strNull.r.ret as TaggedRet).t?.c, true);
  assertAbsenceReachable(strNull.r.ret as TaggedRet, { c: false }, "branchStrNullOpt");

  const strUndef = probeRaw("branchStrUndefOpt", symC);
  assert.deepEqual(strUndef.degradations, []);
  assert.equal(strUndef.r.ret?.kind, "str");
  assert.ok((strUndef.r.ret as TaggedRet).t, "branchStrUndefOpt: carries the payload string term");
  assertAbsenceReachable(strUndef.r.ret as TaggedRet, { c: false }, "branchStrUndefOpt");

  const arrNull = probeRaw("branchArrNullOpt", symC);
  assert.deepEqual(arrNull.degradations, []);
  assert.equal(arrNull.r.ret?.kind, "str");
  assert.equal((arrNull.r.ret as TaggedRet).t?.c, "a-b");
  assertAbsenceReachable(arrNull.r.ret as TaggedRet, { c: false }, "branchArrNullOpt");

  const arrUndef = probeRaw("branchArrUndefOpt", symC);
  assert.deepEqual(arrUndef.degradations, []);
  assert.equal(arrUndef.r.ret?.kind, "bool");
  assert.equal((arrUndef.r.ret as TaggedRet).t?.c, true);
  assertAbsenceReachable(arrUndef.r.ret as TaggedRet, { c: false }, "branchArrUndefOpt");

  const objNull = probeRaw("branchObjNullOpt", symC, pingPorts);
  assert.deepEqual(objNull.degradations, []);
  assert.equal(objNull.r.ret?.kind, "bool");
  assert.equal((objNull.r.ret as TaggedRet).t?.c, true);
  assertAbsenceReachable(objNull.r.ret as TaggedRet, { c: false }, "branchObjNullOpt");
});

test("verif #10254: plain method calls on a conditional nullish receiver degrade loudly", () => {
  const plainFns = [
    ["branchStrNullPlain", undefined],
    ["branchStrUndefPlain", undefined],
    ["branchArrNullPlain", undefined],
    ["branchArrUndefPlain", undefined],
    ["branchObjNullPlain", pingPorts],
  ] as const;
  for (const [fn, ports] of plainFns) {
    const { r, degradations } = probeRaw(fn, symC, ports);
    assert.ok(
      degradations.some((d) => d.includes("method call on possibly nullish receiver")),
      `${fn}: expected loud degradation (got: ${degradations.join("; ") || "none"})`,
    );
    assert.equal(r.ret?.kind, "any", `${fn}: must not fold a constant on the possibly-absent receiver`);
  }
});

test("verif #10254: tagged param receivers — optional calls guard, plain calls degrade", () => {
  const strOptNull = probeRaw("paramStrOpt", strWithTags({ nullUnder: "sym" }));
  assert.deepEqual(strOptNull.degradations, []);
  assert.equal(strOptNull.r.ret?.kind, "bool");
  assert.equal((strOptNull.r.ret as TaggedRet).t?.c, true);
  assertAbsenceReachable(strOptNull.r.ret as TaggedRet, { n: false }, "paramStrOpt nullUnder");

  const strOptUndef = probeRaw("paramStrOpt", strWithTags({ undefUnder: "sym" }));
  assert.deepEqual(strOptUndef.degradations, []);
  assert.equal(strOptUndef.r.ret?.kind, "bool");
  assert.equal((strOptUndef.r.ret as TaggedRet).t?.c, true);
  assertAbsenceReachable(strOptUndef.r.ret as TaggedRet, { u: false }, "paramStrOpt undefUnder");

  const strOptBoth = probeRaw("paramStrOpt", strWithTags({ nullUnder: "sym", undefUnder: "sym" }));
  assert.deepEqual(strOptBoth.degradations, []);
  const bothRet = strOptBoth.r.ret as TaggedRet;
  assert.equal(bothRet.kind, "bool");
  assert.equal(bothRet.t?.c, true);
  assert.ok(bothRet.undefUnder, "both tags combine into the undefUnder guard");
  assert.equal(evalBool(bothRet.undefUnder!, { n: false, u: false }), false);
  assert.equal(evalBool(bothRet.undefUnder!, { n: true, u: false }), true);
  assert.equal(evalBool(bothRet.undefUnder!, { n: false, u: true }), true);

  const arrOptNull = probeRaw("paramArrOpt", arrWithTags({ nullUnder: "sym" }));
  assert.deepEqual(arrOptNull.degradations, []);
  assert.equal(arrOptNull.r.ret?.kind, "str");
  assert.equal((arrOptNull.r.ret as TaggedRet).t?.c, "a-b");
  assertAbsenceReachable(arrOptNull.r.ret as TaggedRet, { n: false }, "paramArrOpt nullUnder");

  const arrOptBoth = probeRaw("paramArrOpt", arrWithTags({ nullUnder: "sym", undefUnder: "sym" }));
  assert.deepEqual(arrOptBoth.degradations, []);
  const arrBothRet = arrOptBoth.r.ret as TaggedRet;
  assert.equal(arrBothRet.kind, "str");
  assert.equal(arrBothRet.t?.c, "a-b");
  assert.ok(arrBothRet.undefUnder);
  assert.equal(evalBool(arrBothRet.undefUnder!, { n: false, u: false }), false);
  assert.equal(evalBool(arrBothRet.undefUnder!, { n: true, u: false }), true);
  assert.equal(evalBool(arrBothRet.undefUnder!, { n: false, u: true }), true);

  const strPlain = probeRaw("paramStrPlain", strWithTags({ nullUnder: "sym" }));
  assert.ok(
    strPlain.degradations.some((d) => d.includes("method call on possibly nullish receiver")),
    `paramStrPlain: expected loud degradation (got: ${strPlain.degradations.join("; ") || "none"})`,
  );
  assert.equal(strPlain.r.ret?.kind, "any");

  const arrPlain = probeRaw("paramArrPlain", arrWithTags({ undefUnder: "sym" }));
  assert.ok(
    arrPlain.degradations.some((d) => d.includes("method call on possibly nullish receiver")),
    `paramArrPlain: expected loud degradation (got: ${arrPlain.degradations.join("; ") || "none"})`,
  );
  assert.equal(arrPlain.r.ret?.kind, "any");
});

test("verif #10254: untagged, const-false and const-true tags keep exact outcomes", () => {
  const untaggedFlaggedOpt = probeRaw("paramStrOpt", (ctx) => ({
    s: { kind: "str", t: ctx.String.val("ab") },
  }));
  assert.deepEqual(untaggedFlaggedOpt.degradations, [], "untagged optional receiver degrades nothing");
  assert.equal(untaggedFlaggedOpt.r.ret?.kind, "bool");
  assert.equal((untaggedFlaggedOpt.r.ret as TaggedRet).t?.c, true);
  assert.equal((untaggedFlaggedOpt.r.ret as TaggedRet).undefUnder, undefined);

  const falseStrOpt = probeRaw("paramStrOpt", strWithTags({ nullUnder: false }));
  assert.deepEqual(falseStrOpt.degradations, []);
  assert.equal(falseStrOpt.r.ret?.kind, "bool");
  assert.equal((falseStrOpt.r.ret as TaggedRet).t?.c, true);
  assert.equal((falseStrOpt.r.ret as TaggedRet).undefUnder, undefined);

  const falseStrPlain = probeRaw("paramStrPlain", strWithTags({ undefUnder: false }));
  assert.deepEqual(falseStrPlain.degradations, []);
  assert.equal(falseStrPlain.r.ret?.kind, "bool");
  assert.equal((falseStrPlain.r.ret as TaggedRet).t?.c, true);

  const falseArrOpt = probeRaw("paramArrOpt", arrWithTags({ nullUnder: false }));
  assert.deepEqual(falseArrOpt.degradations, []);
  assert.equal(falseArrOpt.r.ret?.kind, "str");
  assert.equal((falseArrOpt.r.ret as TaggedRet).t?.c, "a-b");
  assert.equal((falseArrOpt.r.ret as TaggedRet).undefUnder, undefined);

  const falseArrPlain = probeRaw("paramArrPlain", arrWithTags({ nullUnder: false }));
  assert.deepEqual(falseArrPlain.degradations, []);
  assert.equal(falseArrPlain.r.ret?.kind, "str");
  assert.equal((falseArrPlain.r.ret as TaggedRet).t?.c, "a-b");

  const trueStrOpt = probeRaw("paramStrOpt", strWithTags({ nullUnder: true }));
  assert.deepEqual(trueStrOpt.degradations, []);
  assert.equal(trueStrOpt.r.ret?.kind, "undef", "const-true absence short-circuits ?.call to undefined");

  const trueArrOpt = probeRaw("paramArrOpt", arrWithTags({ undefUnder: true }));
  assert.deepEqual(trueArrOpt.degradations, []);
  assert.equal(trueArrOpt.r.ret?.kind, "undef");

  const trueStrPlain = probeRaw("paramStrPlain", strWithTags({ nullUnder: true }));
  assert.ok(
    trueStrPlain.degradations.some((d) => d.includes("method call on possibly nullish receiver")),
    `const-true plain receiver degrades loudly (got: ${trueStrPlain.degradations.join("; ") || "none"})`,
  );
  assert.equal(trueStrPlain.r.ret?.kind, "any");

  const trueArrPlain = probeRaw("paramArrPlain", arrWithTags({ nullUnder: true }));
  assert.ok(
    trueArrPlain.degradations.some((d) => d.includes("method call on possibly nullish receiver")),
    `const-true plain array receiver degrades loudly (got: ${trueArrPlain.degradations.join("; ") || "none"})`,
  );
  assert.equal(trueArrPlain.r.ret?.kind, "any");
});

test("verif #10254: unreadable absence tags degrade loudly for method calls", () => {
  const cases: Array<Record<string, unknown>> = [
    { nullUnder: true },
    { nullUnder: "bad" },
    { nullUnder: { c: true } },
    { undefUnder: 42 },
  ];
  for (const tags of cases) {
    for (const [fn, makeParams] of [
      ["paramStrOpt", rawStrWith(tags)],
      ["paramStrPlain", rawStrWith(tags)],
      ["paramArrOpt", rawArrWith(tags)],
      ["paramArrPlain", rawArrWith(tags)],
    ] as const) {
      const { r, degradations } = probeRaw(fn, makeParams);
      assert.ok(
        degradations.some((d) => d.includes("method call unreadable absence tag")),
        `${fn} ${JSON.stringify(tags)}: expected unreadable-tag degradation (got: ${degradations.join("; ") || "none"})`,
      );
      assert.equal(r.ret?.kind, "any", `${fn}: unreadable tag yields an opaque value`);
    }
  }
});

test("verif #10254: definite receivers and literal null keep existing behavior", () => {
  const strOpt = probeRaw("definiteStrOpt");
  assert.deepEqual(strOpt.degradations, []);
  assert.equal(strOpt.r.ret?.kind, "bool");
  assert.equal((strOpt.r.ret as TaggedRet).t?.c, true);
  assert.equal((strOpt.r.ret as TaggedRet).undefUnder, undefined);

  const strPlain = probeRaw("definiteStrPlain");
  assert.deepEqual(strPlain.degradations, []);
  assert.equal(strPlain.r.ret?.kind, "bool");
  assert.equal((strPlain.r.ret as TaggedRet).t?.c, true);

  const arrOpt = probeRaw("definiteArrOpt");
  assert.deepEqual(arrOpt.degradations, []);
  assert.equal(arrOpt.r.ret?.kind, "str");
  assert.equal((arrOpt.r.ret as TaggedRet).t?.c, "a-b");
  assert.equal((arrOpt.r.ret as TaggedRet).undefUnder, undefined);

  const arrPlain = probeRaw("definiteArrPlain");
  assert.deepEqual(arrPlain.degradations, []);
  assert.equal(arrPlain.r.ret?.kind, "str");
  assert.equal((arrPlain.r.ret as TaggedRet).t?.c, "a-b");

  const objOpt = probeRaw("definiteObjOpt", undefined, pingPorts);
  assert.deepEqual(objOpt.degradations, []);
  assert.equal(objOpt.r.ret?.kind, "bool");
  assert.equal((objOpt.r.ret as TaggedRet).t?.c, true);
  assert.equal((objOpt.r.ret as TaggedRet).undefUnder, undefined);

  const nullOpt = probeRaw("constNullOpt");
  assert.deepEqual(nullOpt.degradations, []);
  assert.equal(nullOpt.r.ret?.kind, "undef", "null?.method() short-circuits to undefined");

  const nullPlain = probeRaw("constNullPlain");
  assert.ok(
    nullPlain.degradations.some((d) => d.includes("method call on possibly nullish receiver")),
    `constNullPlain: expected loud degradation (got: ${nullPlain.degradations.join("; ") || "none"})`,
  );
  assert.equal(nullPlain.r.ret?.kind, "any");
});
