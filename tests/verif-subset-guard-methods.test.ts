/**
 * #10133: the subset guard's method allowlists must match the constructs the
 * symbolic translator actually supports. Previously-allowlisted methods the
 * translator cannot execute are violations; methods kept for existing guarded
 * kernel call sites degrade loudly at translation time.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { checkGuardedFile, runGuard } from "../verif/subset-guard.js";
import { translateFunction } from "../verif/symbolic.js";
import { newCtx } from "../verif/terms.js";
import * as fixture from "./fixtures/verif-subset-guard-methods.js";

const repoRoot = resolve(import.meta.dirname, "..");
const fixtureFile = resolve(import.meta.dirname, "fixtures/verif-subset-guard-methods.ts");
const fixtureSource = readFileSync(fixtureFile, "utf8");

function check(source: string) {
  return checkGuardedFile({
    file: "kernel/src/refs.ts",
    source,
    excludedFunctions: new Set(),
  });
}

test("verif #10133: previously allowlisted unsupported methods are guard violations", () => {
  const out = check(fixtureSource);
  const details = out
    .filter((v) => v.code === "UNKNOWN_METHOD" || v.code === "UNKNOWN_GLOBAL")
    .map((v) => v.detail);
  const expected = [
    "Math.sign",
    "Math.pow",
    "Math.sqrt",
    "Object.hasOwn",
    "Array.from",
    "Array.of",
    "Number.isSafeInteger",
    "isFinite",
    "Boolean",
    "Object",
    "Array",
    ".findLast on local value (items.findLast)",
    ".findLastIndex on local value (items.findLastIndex)",
    ".reduceRight on local value (items.reduceRight)",
    ".pop on local value (items.pop)",
    ".shift on local value (items.shift)",
    ".unshift on local value (items.unshift)",
    ".flat on local value (items.flat)",
    ".reverse on local value (items.reverse)",
    ".replaceAll on local value (text.replaceAll)",
    ".trimStart on local value (text.trimStart)",
    ".trimEnd on local value (text.trimEnd)",
    ".normalize on local value (text.normalize)",
    ".padEnd on local value (text.padEnd)",
    ".repeat on local value (text.repeat)",
    ".codePointAt on local value (text.codePointAt)",
    ".search on local value (text.search)",
    ".clear on local value (mp.clear)",
    ".keys on local value (mp.keys)",
  ];
  for (const d of expected) {
    assert.ok(details.includes(d), `missing violation ${d} (got: ${details.join(" | ")})`);
  }
  assert.equal(typeof fixture.removedNamespaceMethods, "function");
  assert.equal(typeof fixture.removedValueMethods, "function");
});

test("verif #10133: supported methods stay allowed by the guard", () => {
  const start = fixtureSource.indexOf("export function supportedMethods");
  assert.ok(start >= 0, "supportedMethods fixture export present");
  const out = check(fixtureSource.slice(start));
  assert.deepEqual(
    out,
    [],
    `supported methods must pass the guard: ${out.map((v) => `${v.code} ${v.detail}`).join(" | ")}`,
  );
  assert.equal(typeof fixture.supportedMethods, "function");
});

test("verif #10133: methods kept for guarded kernel call sites degrade loudly", () => {
  const cases: Array<[() => unknown, string]> = [
    [fixture.jsonStringifyLoud, "JSON.stringify"],
    [fixture.arrayReduceLoud, "array method .reduce"],
    [fixture.arrayFlatMapLoud, "array method .flatMap"],
    [fixture.stringMatchLoud, "string method .match"],
    [fixture.regexExecLoud, "method .exec"],
    [fixture.mapDeleteLoud, "map/set method .delete"],
    [fixture.mapValuesLoud, "map/set method .values"],
  ];
  for (const [fn, marker] of cases) {
    const ctx = newCtx();
    const r = translateFunction({
      file: fixtureFile,
      function: fn.name,
      params: {},
      ctx,
    }).exec();
    assert.ok(
      r.degradations.some((d) => d.includes(marker)),
      `${fn.name} must record a loud degradation naming ${marker} (got: ${r.degradations.join("; ") || "none"})`,
    );
  }
});

test("verif #10133: real guard run introduces no violations from removed methods", () => {
  const { violations } = runGuard(repoRoot);
  const removedMethod = /hasOwn|isSafeInteger|replaceAll|trimStart|trimEnd|normalize|padEnd|repeat|codePointAt|search|findLast|reduceRight|Math\.sign|Math\.pow|Math\.sqrt|Array\.from|Array\.of|\.flat on|\.reverse on|\.pop on|\.shift on|\.unshift on|\.clear on|\.keys on/;
  for (const v of violations) {
    assert.ok(
      !removedMethod.test(v.detail),
      `removed method still allowed in guarded file: ${v.file}:${v.line} [${v.code}] ${v.detail}`,
    );
  }
  for (const v of violations) {
    const known =
      v.file === "kernel/src/compress.ts" ||
      (v.file === "kernel/src/wire/responses.ts" && v.code === "UNSUPPORTED_OPERATOR");
    assert.ok(
      known,
      `unexpected violation outside known set: ${v.file}:${v.line} [${v.code}] ${v.detail}`,
    );
  }
});
