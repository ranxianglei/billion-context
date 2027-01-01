/**
 * #10074 — verif translator String.prototype.padStart semantics.
 *
 * The translator chose the pad^k whose length equals targetLength - len
 * (falling back to pad^1 when no k matched), so "7".padStart(4, "ab") folded
 * to "ab7" instead of real JS "aba7". padStart must implement exact JS
 * semantics: ToLength(targetLength) (NaN→0, floor, clamp 0..2^53-1),
 * targetLength <= len returns the receiver, padString undefined → " ", empty
 * padString returns the receiver, and the fill is padString repeated and
 * TRUNCATED to exactly (targetLength - len) units. Symbolic targetLength must
 * never silently fold to a wrong constant (bounded model or loud degrade).
 *
 * Solver-free: translateFunction probes + term evaluation against real JS.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-padstart.js";

const file = resolve(import.meta.dirname, "fixtures/verif-padstart.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type Params = (ctx: Context) => Record<string, SymVal>;

function probe(fn: string, params: Params = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function constString(fn: string, params?: Params): string {
  const { r, degradations } = probe(fn, params);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string (got ${String(t)})`);
  return t.c as string;
}

function symbolicString(fn: string, params: Params) {
  const { r, degradations } = probe(fn, params);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "undefined", `${fn} must stay symbolic, not fold to a constant`);
  return { t, assumptions: r.assumptions.map(String) };
}

function constParams(values: Record<string, string | number>): Params {
  return (ctx) => {
    const p: Record<string, SymVal> = {};
    for (const [name, value] of Object.entries(values)) {
      p[name] = typeof value === "number"
        ? { kind: "num", t: ctx.Real.val(value) }
        : { kind: "str", t: ctx.String.val(value) };
    }
    return p;
  };
}

function evalTerm(t: Node, env: Record<string, string | number>): string | number | boolean {
  if (t.kids.length === 0) {
    if (typeof t.c === "string" || typeof t.c === "number" || typeof t.c === "boolean") return t.c;
    if (t.op in env) return env[t.op]!;
    throw new Error(`unexpected leaf term: ${t.op}`);
  }
  if (t.op === "ite") {
    const c = evalTerm(t.kids[0]!, env);
    return evalTerm(t.kids[1 + (c === true ? 0 : 1)]!, env);
  }
  const fn = t.kids[0]!.op;
  const arg = (i: number) => evalTerm(t.kids[i + 1]!, env);
  if (fn === "to_int") return Math.floor(arg(0) as number);
  if (fn === "to_real") return arg(0) as number;
  if (fn === "str.len") return (arg(0) as string).length;
  if (fn === "str.++") return (arg(0) as string) + (arg(1) as string);
  if (fn === "+") return (arg(0) as number) + (arg(1) as number);
  if (fn === "-") return (arg(0) as number) - (arg(1) as number);
  if (fn === "=") return arg(0) === arg(1);
  if (fn === ">") return (arg(0) as number) > (arg(1) as number);
  if (fn === ">=") return (arg(0) as number) >= (arg(1) as number);
  if (fn === "<=") return (arg(0) as number) <= (arg(1) as number);
  if (fn === "<") return (arg(0) as number) < (arg(1) as number);
  throw new Error(`unexpected application: ${fn}`);
}

test("verif #10074: constant padStart matches real JS (multi-char pad, partial repeat, defaults)", () => {
  const cases: [string, () => string][] = [
    ["padStartMultiCharPartial", fixture.padStartMultiCharPartial],
    ["padStartMultiCharExact", fixture.padStartMultiCharExact],
    ["padStartMultiCharThree", fixture.padStartMultiCharThree],
    ["padStartDefaultPad", fixture.padStartDefaultPad],
    ["padStartUndefinedPad", fixture.padStartUndefinedPad],
    ["padStartTargetLE", fixture.padStartTargetLE],
    ["padStartTargetEq", fixture.padStartTargetEq],
    ["padStartEmptyPad", fixture.padStartEmptyPad],
    ["padStartNoArgs", fixture.padStartNoArgs],
    ["padStartNumberPad", fixture.padStartNumberPad],
    ["padStartStringTarget", fixture.padStartStringTarget],
  ];
  for (const [fn, real] of cases) {
    assert.equal(constString(fn), real(), `${fn} must match real JS`);
  }
  assert.equal(constString("padStartMultiCharPartial"), "aba7", "regression: \"7\".padStart(4, \"ab\") is \"aba7\"");
});

test("verif #10074: ToLength conversion of constant targetLength matches real JS", () => {
  const targets: (number | string)[] = [4, 4.9, 3.2, 0, -3, Number.NaN, "4", "4.9", "abc"];
  const pads = ["ab", "abc", " ", "", "0"];
  for (const w of targets) {
    for (const pad of pads) {
      const expected = "7".padStart(w as number, pad);
      assert.equal(
        constString("padStartConstTargetPad", constParams({ w, pad })),
        expected,
        `padStart(${String(w)}, ${JSON.stringify(pad)}) must match real JS`,
      );
    }
  }
});

test("verif #10074: huge/Infinity constant targetLength degrades loudly, never folds wrong", () => {
  for (const w of [Infinity, 1e9]) {
    const { r, degradations } = probe("padStartConstTargetPad", constParams({ w, pad: "ab" }));
    assert.equal(r.ret?.kind, "any", `targetLength ${w} yields an opaque value`);
    assert.ok(
      degradations.some((d) => d.includes("padStart")),
      `degradation names padStart (got: ${degradations.join("; ") || "none"})`,
    );
  }
});

test("verif #10074: symbolic receiver with constant target/pad matches real JS across lengths", () => {
  const samples = ["", "7", "12", "1234", "abcdef"];
  const cases: [string, number, string][] = [
    ["padStartSymbolicReceiver", 4, "ab"],
    ["padStartSymbolicReceiverDefault", 5, " "],
    ["padStartSymbolicReceiverShort", 2, "ab"],
    ["padStartSymbolicReceiverThree", 6, "abc"],
  ];
  for (const [fn, w, pad] of cases) {
    const { t } = symbolicString(fn, (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } }));
    for (const s of samples) {
      assert.equal(evalTerm(t, { s }), s.padStart(w, pad), `${fn} on ${JSON.stringify(s)}`);
    }
  }
});

test("verif #10074: symbolic targetLength never folds to a constant and models JS within the bound", () => {
  const p1 = symbolicString("padStartSymbolicTarget", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    w: { kind: "num", t: ctx.Real.const("w") },
  }));
  assert.ok(p1.assumptions.length > 0, "bounded symbolic targetLength carries an explicit bound assumption");
  for (const s of ["", "7", "123"]) {
    for (const w of [0, 2, 3, 4, 7]) {
      assert.equal(evalTerm(p1.t, { s, w }), s.padStart(w, "ab"), `padStartSymbolicTarget(${JSON.stringify(s)}, ${w})`);
    }
  }
  const p2 = symbolicString("padStartConstReceiverSymbolicTarget", (ctx) => ({
    w: { kind: "num", t: ctx.Real.const("w") },
  }));
  assert.ok(p2.assumptions.length > 0, "const receiver symbolic target carries the bound assumption");
  for (const w of [0, 1, 2, 4, 5, 9]) {
    assert.equal(evalTerm(p2.t, { w }), "7".padStart(w, "ab"), `padStartConstReceiverSymbolicTarget(${w})`);
  }
});

test("verif #10074: symbolic padString and symbolic string targetLength degrade loudly", () => {
  const pad = probe("padStartSymbolicPad", (ctx) => ({
    s: { kind: "str", t: ctx.String.const("s") },
    p: { kind: "str", t: ctx.String.const("p") },
  }));
  assert.equal(pad.r.ret?.kind, "any", "symbolic padString yields an opaque value");
  assert.ok(
    pad.degradations.some((d) => d.includes("padStart") && d.includes("padString")),
    `degradation names padStart padString (got: ${pad.degradations.join("; ") || "none"})`,
  );
  const target = probe("padStartSymbolicStringTarget", (ctx) => ({
    w: { kind: "str", t: ctx.String.const("w") },
  }));
  assert.equal(target.r.ret?.kind, "any", "symbolic string targetLength yields an opaque value");
  assert.ok(
    target.degradations.some((d) => d.includes("padStart") && d.includes("targetLength")),
    `degradation names padStart targetLength (got: ${target.degradations.join("; ") || "none"})`,
  );
});

test("verif #10074: padEnd keeps degrading loudly (never silently wrong)", () => {
  const { r, degradations } = probe("padEndDegrade");
  assert.equal(r.ret?.kind, "any", "padEnd yields an opaque value");
  assert.ok(
    degradations.some((d) => d.includes("padEnd")),
    `degradation names padEnd (got: ${degradations.join("; ") || "none"})`,
  );
});
