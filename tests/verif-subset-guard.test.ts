/**
 * CI guard: every file in verif/guarded-files.ts must stay inside the
 * translatable subset (verif/subset-guard.ts). Violations and stale
 * exceptions both fail — there is no silent escape hatch.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { runGuard } from "../verif/subset-guard.js";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");

test("guarded kernel files stay inside the verifiable subset", () => {
  const { violations, stale } = runGuard(repoRoot);
  const summary =
    violations.length === 0
      ? ""
      : "\\n" +
        violations
          .map((v) => `  ${v.file}:${v.line} [${v.code}] ${v.detail} (fn ${v.fn ?? "<module>"})`)
          .join("\\n");
  assert.deepEqual(
    violations,
    [],
    `guarded files contain constructs outside the verifiable subset.\\n` +
      `Fix the code, or add a reviewed exception in verif/exceptions.ts:\\n${summary}`,
  );
  assert.deepEqual(
    stale,
    [],
    "exceptions/entries that no longer match anything must be deleted " +
      "(they are an audited inventory):\\n" +
      stale.map((s) => `  ${s.kind}: ${s.label}`).join("\\n"),
  );
});

test("guard actually detects a violation (negative control)", async () => {
  const { checkGuardedFile } = await import("../verif/subset-guard.js");
  const bad = `import fs from "node:fs";\nasync function f(){ return await fs.readFile("x"); }\n`;
  const out = checkGuardedFile({
    file: "kernel/src/refs.ts",
    source: bad,
    excludedFunctions: new Set(),
  });
  const codes = new Set(out.map((v) => v.code));
  assert.ok(codes.has("NODE_BUILTIN_IMPORT"), `expected NODE_BUILTIN_IMPORT, got ${[...codes]}`);
  assert.ok(codes.has("ASYNC"), `expected ASYNC, got ${[...codes]}`);
});

test("guard tracks local bound identifier and exported origin for aliased named imports", async () => {
  const { checkGuardedFile } = await import("../verif/subset-guard.js");

  const aliasedCall = [
    `import { helper as localHelper } from "./helper.js";`,
    `export function f(): number { return localHelper(1); }`,
  ].join("\n");
  assert.deepEqual(
    checkGuardedFile({ file: "kernel/src/refs.ts", source: aliasedCall, excludedFunctions: new Set() }),
    [],
  );

  const unboundOriginal = [
    `import { helper as localHelper } from "./helper.js";`,
    `export function f(): number { return helper(1); }`,
  ].join("\n");
  const unboundOut = checkGuardedFile({
    file: "kernel/src/refs.ts",
    source: unboundOriginal,
    excludedFunctions: new Set(),
  });
  assert.ok(
    unboundOut.some((v) => v.code === "UNKNOWN_GLOBAL" && v.detail === "helper"),
    `expected UNKNOWN_GLOBAL for unbound original name, got ${JSON.stringify(unboundOut)}`,
  );

  const aliasedNewable = [
    `import { ClusterCounter as Counter } from "./cluster.js";`,
    `export function f() { return new Counter(); }`,
  ].join("\n");
  assert.deepEqual(
    checkGuardedFile({ file: "kernel/src/refs.ts", source: aliasedNewable, excludedFunctions: new Set() }),
    [],
  );

  const spoofedNewable = [
    `import { helper as ClusterCounter } from "./helper.js";`,
    `export function f() { return new ClusterCounter(); }`,
  ].join("\n");
  const spoofedOut = checkGuardedFile({
    file: "kernel/src/refs.ts",
    source: spoofedNewable,
    excludedFunctions: new Set(),
  });
  assert.ok(
    spoofedOut.some((v) => v.code === "UNKNOWN_GLOBAL" && v.detail === "new ClusterCounter"),
    `expected UNKNOWN_GLOBAL for non-newable aliased as ClusterCounter, got ${JSON.stringify(spoofedOut)}`,
  );

  const aliasedCallbackRoot = [
    `import { helper as localHelper } from "./helper.js";`,
    `export function f(): void { localHelper(() => 1); }`,
  ].join("\n");
  assert.deepEqual(
    checkGuardedFile({ file: "kernel/src/refs.ts", source: aliasedCallbackRoot, excludedFunctions: new Set() }),
    [],
  );

  const unboundCallbackRoot = [
    `import { helper as localHelper } from "./helper.js";`,
    `export function f(): void { helper(() => 1); }`,
  ].join("\n");
  const unboundCallbackOut = checkGuardedFile({
    file: "kernel/src/refs.ts",
    source: unboundCallbackRoot,
    excludedFunctions: new Set(),
  });
  assert.ok(
    unboundCallbackOut.some((v) => v.code === "UNKNOWN_GLOBAL" && v.detail === "helper"),
    `expected UNKNOWN_GLOBAL for unbound original name as callback root, got ${JSON.stringify(unboundCallbackOut)}`,
  );
  assert.ok(
    unboundCallbackOut.some((v) => v.code === "FREE_CLOSURE"),
    `expected FREE_CLOSURE for unbound original name as callback root, got ${JSON.stringify(unboundCallbackOut)}`,
  );
});
