/**
 * #9846 — verif Map.set overwrite regression (solver-free).
 *
 * verif/symbolic.ts mapSetOp computed an exists-merged entries array and
 * then discarded it, so a second `m.set(k, v2)` on an existing key kept the
 * first value in the model. Fixtures use concrete literals so the translated
 * term folds to a concrete constant; the judge compares the model result
 * with the real JS replay of the same fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import {
  mapSetOverwrite,
  mapSetOverwriteSize,
  mapSetOverwriteThenNew,
  mapSetDistinctKeys,
  mapSetMissingKey,
  setAddDedupSize,
} from "./fixtures/verif-map-set.js";

const file = resolve(import.meta.dirname, "fixtures/verif-map-set.ts");

function modelConstant(fnName: string): string | number | boolean {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fnName, params: {}, ctx });
  const r = exec();
  assert.ok(r.ret, `${fnName}: translated function exposes a return term`);
  assert.deepEqual(
    r.degradations.filter((d) => !d.startsWith("template")),
    [],
    `${fnName}: no degradations expected (got: ${r.degradations.join("; ")})`,
  );
  const ret = r.ret;
  if (ret.kind !== "str" && ret.kind !== "num" && ret.kind !== "bool") {
    assert.fail(`${fnName}: concrete scalar return expected, got ${ret.kind}`);
  }
  const value = ret.t.c;
  assert.notEqual(
    value,
    undefined,
    `${fnName}: model return must fold to a concrete constant (got term ${ret.t.toString()})`,
  );
  return value as string | number | boolean;
}

function expectModelMatchesReal(fnName: string, real: string | number | boolean): void {
  assert.equal(modelConstant(fnName), real, `${fnName}: model result must equal real JS replay`);
}

test("verif #9846 M1: Map.set on an existing key overwrites the stored value", () => {
  const real = mapSetOverwrite();
  assert.equal(real, "two", "real JS keeps the latest value");
  expectModelMatchesReal("mapSetOverwrite", real);
});

test("verif #9846 M2: Map.set overwrite leaves size unchanged", () => {
  const real = mapSetOverwriteSize();
  assert.equal(real, 1, "real JS size counts distinct keys only");
  expectModelMatchesReal("mapSetOverwriteSize", real);
});

test("verif #9846 M3: overwrite followed by a new-key append keeps both values", () => {
  const real = mapSetOverwriteThenNew();
  assert.equal(real, "two", "real JS keeps the overwritten value alongside the appended key");
  expectModelMatchesReal("mapSetOverwriteThenNew", real);
});

test("verif #9846 M4: distinct-key append reads back the appended value", () => {
  const real = mapSetDistinctKeys();
  assert.equal(real, "two", "real JS resolves the second key");
  expectModelMatchesReal("mapSetDistinctKeys", real);
});

test("verif #9846 M5: missing key still falls through the nullish chain", () => {
  const real = mapSetMissingKey();
  assert.equal(real, "none", "real JS returns the fallback for an absent key");
  expectModelMatchesReal("mapSetMissingKey", real);
});

test("verif #9846 M6: Set.add dedup semantics stay intact", () => {
  const real = setAddDedupSize();
  assert.equal(real, 2, "real JS set counts unique values only");
  expectModelMatchesReal("setAddDedupSize", real);
});
