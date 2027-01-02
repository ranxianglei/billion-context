/**
 * #10069 — verif translator String.prototype.toLowerCased / toUpperCase
 * semantics.
 *
 * The old translation returned the receiver unchanged for toLowerCase (and for
 * any non-ASCII toUpperCase receiver), so `"ABC".toLowerCase()` folded to
 * "ABC" and kernel/src/compress.ts:3604-3606 scoreRelevance zeroed a real
 * 0.15 topic hit. Constant receivers now fold through the host's exact JS
 * mapping (full Unicode, one char → many: "ß" → "SS"); symbolic receivers
 * degrade LOUDLY instead of silently claiming the identity.
 *
 * Solver-free: translateFunction probes and constant-term inspection only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-string-case.ts");

type Node = { op: string; c?: number | string | boolean; kids: readonly Node[] };
type ParamFactory = (ctx: ReturnType<typeof newCtx>) => Record<string, SymVal>;

function probeRaw(fn: string, makeParams: ParamFactory = () => ({})) {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: makeParams(ctx), ctx }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function probe(fn: string, makeParams: ParamFactory = () => ({})) {
  const { r, degradations } = probeRaw(fn, makeParams);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret, `${fn} returns a value`);
  return r;
}

function constString(fn: string, makeParams?: ParamFactory): string {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "str", `${fn} returns a string term`);
  const t = (r.ret as { kind: "str"; t: Node }).t;
  assert.equal(typeof t.c, "string", `${fn} folds to a constant string`);
  return t.c as string;
}

function constNumber(fn: string, makeParams?: ParamFactory): number {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "num", `${fn} returns a number term`);
  const t = (r.ret as { kind: "num"; t: Node }).t;
  assert.equal(typeof t.c, "number", `${fn} folds to a constant number`);
  return t.c as number;
}

function constBool(fn: string, makeParams?: ParamFactory): boolean {
  const r = probe(fn, makeParams);
  assert.equal(r.ret!.kind, "bool", `${fn} returns a bool term`);
  const t = (r.ret as { kind: "bool"; t: Node }).t;
  assert.equal(typeof t.c, "boolean", `${fn} folds to a constant bool`);
  return t.c as boolean;
}

const LOWER_CASES: Array<[string, string]> = [
  ["lowerAscii", "ABC"],
  ["lowerAccented", "ÉX"],
  ["lowerDottedI", "İ"],
  ["lowerDeseret", "𐐀"],
  ["lowerViaNullish", "ABC"],
  ["lowerMixedProse", "Prompt Compression ß"],
];

const UPPER_CASES: Array<[string, string]> = [
  ["upperAccented", "éx"],
  ["upperSharpS", "ß"],
  ["upperFinalSigma", "σας"],
  ["upperLigature", "ﬀ"],
];

test("verif #10069: constant toLowerCase folds to the exact JS mapping", () => {
  for (const [fn, src] of LOWER_CASES) {
    const expected = src.toLowerCase();
    assert.equal(constString(fn), expected, `${fn} ("${src}".toLowerCase())`);
    assert.notEqual(expected, src, `fixture "${src}" must exercise a real case change`);
  }
});

test("verif #10069: constant toUpperCase folds to the exact JS mapping", () => {
  for (const [fn, src] of UPPER_CASES) {
    const expected = src.toUpperCase();
    assert.equal(constString(fn), expected, `${fn} ("${src}".toUpperCase())`);
    assert.notEqual(expected, src, `fixture "${src}" must exercise a real case change`);
  }
  assert.equal(constString("upperSharpS"), "SS", "one char maps to many (ß → SS)");
  assert.equal(constString("lowerDottedI").length, 2, "İ → i + combining dot above");
  assert.equal(constString("lowerDeseret"), "𐐨", "astral-plane case mapping survives UTF-16 pairs");
});

test("verif #10069: the identity approximation is gone", () => {
  assert.equal(constBool("lowerAbcIsAbc"), true, `"ABC".toLowerCase() === "abc"`);
  assert.equal(constBool("lowerAbcIsNotAbc"), false, `"ABC".toLowerCase() === "ABC" must be false`);
  assert.equal(constBool("upperAccentedIsUpperAccented"), true, `"éx".toUpperCase() === "ÉX"`);
  assert.equal(constBool("upperAccentedIsReceiver"), false, `"éx".toUpperCase() === "éx" must be false`);
});

test("verif #10069: guarded reachability — scoreRelevance topic score", () => {
  assert.equal(constNumber("topicHitScoresPositive"), 0.15, "topic \"ABC\" → \"abc\" hits terms[\"abc\"]");
  assert.equal(constNumber("topicMissScoresZero"), 0, "topic \"XYZ\" misses terms[\"abc\"]");
});

test("verif #10069: symbolic receivers degrade loudly, never return the receiver", () => {
  const mk = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    s: { kind: "str", t: ctx.String.const("s") },
  });

  const lower = probeRaw("lowerSymbolic", mk);
  assert.equal(lower.r.ret!.kind, "any", "symbolic toLowerCase must not yield a string term");
  assert.ok(
    lower.degradations.some((d) => d.includes(".toLowerCase()")),
    `expected a loud toLowerCase degradation (got: ${lower.degradations.join("; ") || "none"})`,
  );

  const upper = probeRaw("upperSymbolic", mk);
  assert.equal(upper.r.ret!.kind, "any", "symbolic toUpperCase must not yield a string term");
  assert.ok(
    upper.degradations.some((d) => d.includes(".toUpperCase()")),
    `expected a loud toUpperCase degradation (got: ${upper.degradations.join("; ") || "none"})`,
  );

  const eq = probeRaw("lowerSymbolicEqualsReceiver", mk);
  const anyEqualsReceiver = eq.r.ret!;
  assert.notEqual(
    anyEqualsReceiver.kind === "bool" ? (anyEqualsReceiver as { kind: "bool"; t: Node }).t.c : undefined,
    true,
    "s.toLowerCase() === s must never fold true (identity approximation)",
  );
  assert.ok(
    eq.degradations.some((d) => d.includes(".toLowerCase()")),
    `expected the symbolic case mapping to surface as a degradation (got: ${eq.degradations.join("; ") || "none"})`,
  );
});
