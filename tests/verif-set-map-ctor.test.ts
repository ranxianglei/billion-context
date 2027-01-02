/**
 * #10113 — verif translator new Set(iterable) / new Map(entries) dedupe.
 *
 * The constructors copied the iterable slot-for-slot without deduping, so
 * `new Set([1,2,2]).size` folded to 3 (real 2), `[...new Set(["a","a","b"])].length`
 * to 3 (real 2) and `new Map([["a",1],["a",2]]).size` to 2 (real 1) — with
 * zero degradations. JS semantics: Set keeps the first occurrence in insertion
 * order; Map keeps the first position with the LAST value winning. Symbolic
 * lengths / unresolvable key equality degrade loudly instead of over-counting.
 *
 * Solver-free: translateFunction probes + constant-term inspection only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import type { SymVal } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-set-map-ctor.ts");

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

test("verif #10113: new Set(iterable) dedupes with JS semantics", () => {
  assert.equal(constNumber("setDupSize"), 2, "new Set([1,2,2]).size is 2 (was 3)");
  assert.equal(constNumber("setDupSpreadLength"), 2, "[...new Set([\"a\",\"a\",\"b\"])].length is 2 (was 3)");
  assert.equal(constNumber("setDistinctSize"), 3, "distinct keys are unchanged");
  assert.equal(constNumber("setOrderPreserved"), 1, "[...new Set([3,1,3,2])][1] keeps insertion order (1)");
  assert.equal(constBool("setDupHas"), true, "deduped set still has its members");
  assert.equal(constBool("setDupHasMissing"), false, "deduped set does not invent members");
  assert.equal(constNumber("setEmptySize"), 0, "new Set() is empty");
  assert.equal(constNumber("setEmptyIterableSize"), 0, "new Set([]) is empty");
});

test("verif #10113: Set spread carries the deduped values in insertion order", () => {
  const r = probe("setDupSpreadValues");
  assert.equal(r.ret!.kind, "arr", "setDupSpreadValues returns an array term");
  const arr = r.ret as Extract<SymVal, { kind: "arr" }>;
  assert.equal((arr.len as Node).c, 2, "spread length is the deduped count");
  const values = arr.elems.map((e) => (e.kind === "str" ? (e.t as Node).c : `<${e.kind}>`));
  assert.deepEqual(values, ["a", "b"], "first occurrences in insertion order");
});

test("verif #10113: new Map(entries) dedupes by key, first position, LAST value wins", () => {
  assert.equal(constNumber("mapDupSize"), 1, "new Map([[\"a\",1],[\"a\",2]]).size is 1 (was 2)");
  assert.equal(constNumber("mapDupLastValueWins"), 2, "the last value for a duplicate key wins");
  assert.equal(constNumber("mapDistinctSize"), 2, "distinct keys are unchanged");
  assert.equal(constNumber("mapDistinctGet"), 2, "distinct key lookup is unchanged");
  assert.equal(constNumber("mapEmptySize"), 0, "new Map() is empty");
  assert.equal(constNumber("mapEmptyIterableSize"), 0, "new Map([]) is empty");
});

test("verif #10113: guarded reachability — kernel/src/compress.ts:487 and :1909 shapes", () => {
  assert.equal(constNumber("deadRefsDedupedLength"), 2, "[...new Set(deadRefs)].length dedupes duplicate dead refs");
  assert.equal(
    constNumber("renderDeferredMergedLength"),
    2,
    "[...new Set([...renderDeferredRefs, ...migratedRefs])].length dedupes across the concat",
  );
});

test("verif #10113: symbolic / unknown inputs degrade loudly instead of over-counting", () => {
  const mk = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    x: { kind: "str", t: ctx.String.const("x") },
    k: { kind: "str", t: ctx.String.const("k") },
    s: { kind: "str", t: ctx.String.const("s") },
    xs: {
      kind: "arr",
      elems: [{ kind: "str", t: ctx.String.val("a") }],
      len: ctx.Real.const("n"),
    },
  });

  const val = probeRaw("setSymbolicValue", mk);
  assert.equal(val.r.ret!.kind, "any", "symbolic Set member equality must not yield a Set model");
  assert.ok(
    val.degradations.some((d) => d.includes("new Set")),
    `expected a loud new Set degradation (got: ${val.degradations.join("; ") || "none"})`,
  );

  const len = probeRaw("setSymbolicIterable", mk);
  assert.equal(len.r.ret!.kind, "any", "symbolic-length Set iterable must not yield a Set model");
  assert.ok(
    len.degradations.some((d) => d.includes("new Set")),
    `expected a loud new Set degradation (got: ${len.degradations.join("; ") || "none"})`,
  );

  const key = probeRaw("mapSymbolicKey", mk);
  assert.equal(key.r.ret!.kind, "any", "symbolic Map key equality must not yield a Map model");
  assert.ok(
    key.degradations.some((d) => d.includes("new Map")),
    `expected a loud new Map degradation (got: ${key.degradations.join("; ") || "none"})`,
  );

  const nonArr = probeRaw("setNonArrayIterable", mk);
  assert.equal(nonArr.r.ret!.kind, "any", "non-array iterable must not yield an empty Set model");
  assert.ok(
    nonArr.degradations.some((d) => d.includes("new Set")),
    `expected a loud new Set degradation (got: ${nonArr.degradations.join("; ") || "none"})`,
  );
});

test("verif #10113: symbolic / short slot vectors must not fold an empty Set/Map", () => {
  // A zero-slot vector with a symbolic length is NOT an empty iterable — the
  // constructor must degrade loudly instead of folding a concrete size 0.
  const emptySlots = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    xs: { kind: "arr", elems: [], len: ctx.Real.const("n") },
    es: { kind: "arr", elems: [], len: ctx.Real.const("n") },
  });

  const setEmpty = probeRaw("setSymbolicIterable", emptySlots);
  assert.equal(setEmpty.r.ret!.kind, "any", "zero-slot symbolic-length Set iterable must not fold empty");
  assert.ok(
    setEmpty.degradations.some((d) => d.includes("new Set")),
    `expected a loud new Set degradation (got: ${setEmpty.degradations.join("; ") || "none"})`,
  );

  const setSpread = probeRaw("setSpreadParamIterable", emptySlots);
  assert.equal(setSpread.r.ret!.kind, "any", "spread of a symbolic-length array must not fold empty");
  assert.ok(
    setSpread.degradations.some((d) => d.includes("new Set")),
    `expected a loud new Set degradation (got: ${setSpread.degradations.join("; ") || "none"})`,
  );

  const mapEmpty = probeRaw("mapFromIterable", emptySlots);
  assert.equal(mapEmpty.r.ret!.kind, "any", "zero-slot symbolic-length Map iterable must not fold empty");
  assert.ok(
    mapEmpty.degradations.some((d) => d.includes("new Map")),
    `expected a loud new Map degradation (got: ${mapEmpty.degradations.join("; ") || "none"})`,
  );

  // Concrete length exceeding the slot vector is equally uncovered.
  const shortSlots = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    xs: { kind: "arr", elems: [], len: ctx.Real.val(2) },
  });
  const setShort = probeRaw("setSymbolicIterable", shortSlots);
  assert.equal(setShort.r.ret!.kind, "any", "length beyond the slot vector must not fold");
  assert.ok(
    setShort.degradations.some((d) => d.includes("new Set")),
    `expected a loud new Set degradation (got: ${setShort.degradations.join("; ") || "none"})`,
  );

  // Covered prefix: phantom tail slots past the concrete length are ignored.
  const phantom = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    xs: {
      kind: "arr",
      elems: [
        { kind: "str", t: ctx.String.val("a") },
        { kind: "str", t: ctx.String.val("a") },
        { kind: "str", t: ctx.String.val("b") },
      ],
      len: ctx.Real.val(2),
    },
  });
  const setPhantom = probe("setSymbolicIterable", phantom);
  assert.equal(setPhantom.ret!.kind, "obj", "covered prefix still yields the Set model");
  const sv = (setPhantom.ret as Extract<SymVal, { kind: "obj" }>).fields.get("__set_values");
  assert.equal(sv?.kind, "arr", "Set model carries __set_values");
  const svArr = sv as Extract<SymVal, { kind: "arr" }>;
  assert.equal((svArr.len as Node).c, 1, "[\"a\",\"a\"] dedupes to 1; phantom slot ignored");
});

test("verif #10113: phantom pair slots degrade loudly instead of throwing", () => {
  // A pair whose declared length (2) exceeds its slot vector (0 or 1) — e.g.
  // `const p = [...sa]` where sa has len=2 and no/one slot — must degrade
  // LOUDLY; previously `slot.elems[0]!` was undefined and valEq threw TypeError.
  const emptyPair = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    p: { kind: "arr", elems: [], len: ctx.Real.val(2) },
    sa: { kind: "arr", elems: [], len: ctx.Real.val(2) },
  });
  const directEmpty = probeRaw("mapFromPair", emptyPair);
  assert.equal(directEmpty.r.ret!.kind, "any", "phantom pair (len=2, elems=[]) must not fold a Map");
  assert.ok(
    directEmpty.degradations.some((d) => d.includes("new Map with phantom pair slot")),
    `expected a loud phantom pair degradation (got: ${directEmpty.degradations.join("; ") || "none"})`,
  );
  const spreadEmpty = probeRaw("mapFromSpreadPair", emptyPair);
  assert.equal(spreadEmpty.r.ret!.kind, "any", "spread phantom pair (len=2, elems=[]) must not fold a Map");
  assert.ok(
    spreadEmpty.degradations.some((d) => d.includes("new Map with phantom pair slot")),
    `expected a loud phantom pair degradation (got: ${spreadEmpty.degradations.join("; ") || "none"})`,
  );

  const halfPair = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    p: { kind: "arr", elems: [{ kind: "str", t: ctx.String.val("a") }], len: ctx.Real.val(2) },
    sa: { kind: "arr", elems: [{ kind: "str", t: ctx.String.val("a") }], len: ctx.Real.val(2) },
  });
  const directHalf = probeRaw("mapFromPair", halfPair);
  assert.equal(directHalf.r.ret!.kind, "any", "phantom pair (len=2, elems=[k]) must not fold a Map");
  assert.ok(
    directHalf.degradations.some((d) => d.includes("new Map with phantom pair slot")),
    `expected a loud phantom pair degradation (got: ${directHalf.degradations.join("; ") || "none"})`,
  );
  const spreadHalf = probeRaw("mapFromSpreadPair", halfPair);
  assert.equal(spreadHalf.r.ret!.kind, "any", "spread phantom pair (len=2, elems=[k]) must not fold a Map");
  assert.ok(
    spreadHalf.degradations.some((d) => d.includes("new Map with phantom pair slot")),
    `expected a loud phantom pair degradation (got: ${spreadHalf.degradations.join("; ") || "none"})`,
  );

  // Set / Map slot vectors with a missing element (sparse elems array) must
  // degrade loudly instead of folding with an undefined slot.
  const sparse = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    xs: { kind: "arr", elems: new Array<SymVal>(1), len: ctx.Real.val(1) },
    es: { kind: "arr", elems: new Array<SymVal>(1), len: ctx.Real.val(1) },
  });
  const setMissing = probeRaw("setSymbolicIterable", sparse);
  assert.equal(setMissing.r.ret!.kind, "any", "missing Set slot must not fold a Set model");
  assert.ok(
    setMissing.degradations.some((d) => d.includes("new Set with missing slot")),
    `expected a loud missing-slot degradation (got: ${setMissing.degradations.join("; ") || "none"})`,
  );
  const mapMissing = probeRaw("mapFromIterable", sparse);
  assert.equal(mapMissing.r.ret!.kind, "any", "missing Map slot must not fold a Map model");
  assert.ok(
    mapMissing.degradations.some((d) => d.includes("new Map with missing slot")),
    `expected a loud missing-slot degradation (got: ${mapMissing.degradations.join("; ") || "none"})`,
  );

  // Two pairs where the second is a phantom pair: the old dedupe called
  // valEq(keptKeys[0], undefined) and threw TypeError at verif/symbolic.ts:1515.
  const twoEmpty = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    a: { kind: "arr", elems: [], len: ctx.Real.val(2) },
    b: { kind: "arr", elems: [], len: ctx.Real.val(2) },
  });
  const twoPhantom = probeRaw("mapFromTwoPairs", twoEmpty);
  assert.equal(twoPhantom.r.ret!.kind, "any", "two phantom pairs must not throw or fold a Map");
  assert.ok(
    twoPhantom.degradations.some((d) => d.includes("new Map with phantom pair slot")),
    `expected a loud phantom pair degradation (got: ${twoPhantom.degradations.join("; ") || "none"})`,
  );
  const realThenPhantom = (ctx: ReturnType<typeof newCtx>): Record<string, SymVal> => ({
    a: {
      kind: "arr",
      elems: [{ kind: "str", t: ctx.String.val("a") }, { kind: "num", t: ctx.Real.val(1) }],
      len: ctx.Real.val(2),
    },
    b: { kind: "arr", elems: [], len: ctx.Real.val(2) },
  });
  const mixed = probeRaw("mapFromTwoPairs", realThenPhantom);
  assert.equal(mixed.r.ret!.kind, "any", "real pair followed by phantom pair must degrade loudly");
  assert.ok(
    mixed.degradations.some((d) => d.includes("new Map with phantom pair slot")),
    `expected a loud phantom pair degradation (got: ${mixed.degradations.join("; ") || "none"})`,
  );
});
