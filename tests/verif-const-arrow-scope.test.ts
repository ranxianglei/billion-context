/**
 * #10065 — loadModule's const-arrow walker must only register SourceFile-scope
 * declarations. A nested `const pick = () => 1` previously overwrote the
 * module-level `const pick = () => 2`, folding later module calls to 1.
 *
 * Solver-free: only translateFunction probes + constant-term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-const-arrow-scope.ts");

type NumTerm = { c?: number | string | boolean };

function probe(fn: string) {
  const ctx = newCtx();
  const { exec } = translateFunction({ file, function: fn, params: {}, ctx });
  const r = exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  return { r, degradations };
}

function probeConst(fn: string): number {
  const { r, degradations } = probe(fn);
  assert.deepEqual(degradations, [], `no degradations expected for ${fn} (got: ${degradations.join("; ")})`);
  assert.ok(r.ret && r.ret.kind === "num", `${fn} returns a numeric term`);
  const c = (r.ret as { kind: "num"; t: NumTerm }).t.c;
  assert.equal(typeof c, "number", `${fn} folds to a numeric constant`);
  return c as number;
}

test("verif #10065: nested const arrow does not overwrite the module-level same-name arrow", () => {
  assert.equal(probeConst("nestedSameName"), 1, "inner pick() resolves to its own nested arrow");
  assert.equal(probeConst("modulePick"), 2, "module pick() resolves to the module-level arrow");
});

test("verif #10065: sibling functions keep their own nested same-name arrows", () => {
  assert.equal(probeConst("siblingA"), 11);
  assert.equal(probeConst("siblingB"), 22);
});

test("verif #10065: module arrow still resolves alongside a nested differently-named arrow", () => {
  assert.equal(probeConst("moduleArrowWithNestedOther"), 12);
});

test("verif #10065: nested-only arrow name called from another function degrades loudly", () => {
  assert.equal(probeConst("definesGhost"), 3, "nested arrow resolves inside its own function body");
  const { r, degradations } = probe("callsGhost");
  assert.ok(
    degradations.some((d) => d.includes("call to ghost")),
    `callsGhost records a loud degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "any", "callsGhost degrades to an opaque value instead of folding a leaked body");
});
