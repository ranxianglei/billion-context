import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    stripComments,
    normalize,
    findFunctionBody,
    findBlocks,
    runChecks,
    FROZEN_SIGNATURE,
    FROZEN_BODY,
    FROZEN_BLOCK,
} from "../scripts/egress-dupwrite-guard.mjs";

// #9590 follow-up (owner directive 2026-12-27): the full-duplicate-write
// assertion is FROZEN (AGENTS.md "Egress duplicate-write assertion freeze").
// Both directions per the freeze: planted mutations turn the guard red,
// benign edits (comments, indentation, re-wrapping) stay green, and the
// current tree passes. Fixtures are assembled from the pins themselves, so
// they can never drift from them.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const NL = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const DOLLAR = String.fromCharCode(36);
const FN = "assertNoFullDuplicateWrites";
const CALL = FN + "(prev, next, args.reasoningBlankRids);";

// A minimal source that satisfies every check.
const GOOD = [
    "// header comment",
    FROZEN_SIGNATURE,
    "    " + FROZEN_BODY,
"}",
"export function host(args: { armed: boolean }) {",
"    " + FROZEN_BLOCK,
"}",
].join(NL);

test("fixture passes every check as-is", () => {
    assert.equal(runChecks(GOOD).violations.length, 0);
});

test("current tree: frozen region intact", () => {
    const text = readFileSync(path.join(root, "src/storage/egress-record.ts"), "utf8");
    const { violations } = runChecks(text);
    assert.equal(violations.length, 0, violations.join(" | "));
});

test("findFunctionBody extracts the pinned signature and body", () => {
    const fn = findFunctionBody(stripComments(GOOD), FN);
    assert.ok(fn);
    assert.equal(fn.signature, FROZEN_SIGNATURE);
    assert.equal(fn.body, FROZEN_BODY);
});

test("findBlocks extracts the pinned armed block", () => {
    assert.deepEqual(findBlocks(stripComments(GOOD), "if (args.armed) {"), [FROZEN_BLOCK]);
});

test("stripComments keeps template literals, drops comments", () => {
    const src = "const t = " + BT + "a" + DOLLAR + "{b}c" + BT + "; // note" + NL + "/* block */ const x = 1;";
    const out = stripComments(src);
    assert.ok(out.includes(BT + "a" + DOLLAR + "{b}c" + BT));
    assert.ok(out.includes("const x = 1;"));
    assert.ok(!out.includes("note"));
    assert.ok(!out.includes("block"));
});

test("normalize collapses whitespace runs only", () => {
    assert.equal(normalize("  a  " + NL + "  b  "), "a b");
});

test("re-gating the call with deltaMode turns it red", () => {
    const v = runChecks(GOOD.replace(CALL, "if (!deltaMode) " + CALL)).violations;
    assert.ok(v.some((x) => x.includes("deltaMode")));
    assert.ok(v.some((x) => x.includes("armed assertion block")));
});

test("removing the call turns it red", () => {
    const v = runChecks(GOOD.replace(" " + CALL, "")).violations;
    assert.ok(v.some((x) => x.includes("armed assertion block")));
    assert.ok(v.some((x) => x.includes("expected exactly 2")));
});

test("commenting the call out turns it red (comments are stripped before matching)", () => {
    const v = runChecks(GOOD.replace(CALL, "// " + CALL)).violations;
    assert.ok(v.some((x) => x.includes("armed assertion block")));
    assert.ok(v.some((x) => x.includes("expected exactly 2")));
});

test("moving the call out of the armed block turns it red", () => {
    const bad = GOOD.replace(FROZEN_BLOCK, "if (args.armed) { }" + NL + "    " + CALL);
    const v = runChecks(bad).violations;
    assert.ok(v.some((x) => x.includes("armed assertion block")));
});

test("swallowing the call in try/catch turns it red", () => {
    const bad = GOOD.replace(CALL, "try { " + CALL + " } catch { }");
    assert.ok(runChecks(bad).violations.some((x) => x.includes("armed assertion block")));
});

test("softening the throw condition turns it red", () => {
    const bad = GOOD.replace("if (hit !== undefined) {", "if (false) {");
    assert.ok(runChecks(bad).violations.some((x) => x.includes("body changed")));
});

test("adding an exemption inside the function turns it red", () => {
    const bad = GOOD.replace("for (const row of next) {", "for (const row of next) { if (row.rid === 1) continue;");
    assert.ok(runChecks(bad).violations.some((x) => x.includes("body changed")));
});

test("renaming the function turns it red", () => {
    const v = runChecks(GOOD.split(FN).join("assertDupWrites")).violations;
    assert.ok(v.some((x) => x.includes("frozen assertion missing")));
});

test("widening the signature turns it red", () => {
    const bad = GOOD.replace("reasoningBlankRids?: ReadonlySet<number>)", "reasoningBlankRids?: ReadonlySet<number>, skip?: boolean)");
    assert.ok(runChecks(bad).violations.some((x) => x.includes("signature changed")));
});

test("comment-only and indentation-only edits stay green", () => {
    const commented = "// owner note" + NL + GOOD;
    assert.equal(runChecks(commented).violations.length, 0);
    const reindented = GOOD.split(NL).map((l) => (l.length > 0 ? "        " + l : l)).join(NL);
    assert.equal(runChecks(reindented).violations.length, 0);
});

test("line re-wrapping inside the pinned region stays green", () => {
    const expanded = FROZEN_BODY.replace(" ? row.declaredRid : ", " ? row.declaredRid" + NL + "  : ");
    assert.notEqual(expanded, FROZEN_BODY);
    assert.equal(runChecks(GOOD.replace(FROZEN_BODY, expanded)).violations.length, 0);
});
