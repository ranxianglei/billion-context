import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    stripComments,
    normalize,
    findFunctionBody,
    findBlocks,
    runChecks,
    scanFrozenRegion,
    regionHash,
    checkFrozenHashes,
    FROZEN_SIGNATURE,
    FROZEN_BODY,
    FROZEN_BLOCK,
} from "../scripts/egress-dupwrite-guard.mjs";

// #9590/#9591 (owner directives 2026-12-27): the full-duplicate-write
// assertion is FROZEN, and the freeze is BYTE-EXACT: the two marker-wrapped
// regions of src/storage/egress-record.ts are hash-pinned (连空格都不可以改),
// and layer-2 tripwires cover the rest of the file. This suite proves both
// layers in both directions: planted mutations go red, the current tree
// passes both layers, and the CLI entry point works end-to-end. Fixtures are
// assembled from the pins themselves, so they can never drift from them.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const NL = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const DOLLAR = String.fromCharCode(36);
const FN = "assertNoFullDuplicateWrites";
const CALL = FN + "(prev, next, args.reasoningBlankRids);";
const TARGET = "src/storage/egress-record.ts";
const FN_BEGIN = "// FROZEN-EGRESS-DUPWRITE:FN:BEGIN";
const FN_END = "// FROZEN-EGRESS-DUPWRITE:FN:END";

// A minimal source that satisfies every layer-2 check.
const GOOD = [
    "// header comment",
    FROZEN_SIGNATURE,
    "    " + FROZEN_BODY,
"}",
"export function host(args: { armed: boolean }) {",
"    " + FROZEN_BLOCK,
"}",
].join(NL);

function treeText() {
    return readFileSync(path.join(root, TARGET), "utf8");
}

test("fixture passes every check as-is", () => {
    assert.equal(runChecks(GOOD).violations.length, 0);
});

test("current tree: layer 2 pins intact", () => {
    assert.equal(runChecks(treeText()).violations.length, 0);
});

test("current tree: layer 1 byte-exact hashes intact", () => {
    assert.equal(checkFrozenHashes(treeText()).length, 0);
});

test("CLI: strict mode exits 0 and reports intact on the current tree", () => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS; // match the CI invocation: plain node, no preload
    const out = execFileSync(process.execPath, [path.join(root, "scripts/egress-dupwrite-guard.mjs")], { encoding: "utf8", env, timeout: 30000 });
    assert.ok(out.includes("frozen and intact"), "guard CLI stdout: " + out);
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

test("layer 2: comment-only and indentation-only edits stay green (layer 1 is stricter)", () => {
    const commented = "// owner note" + NL + GOOD;
    assert.equal(runChecks(commented).violations.length, 0);
    const reindented = GOOD.split(NL).map((l) => (l.length > 0 ? "        " + l : l)).join(NL);
    assert.equal(runChecks(reindented).violations.length, 0);
});

test("layer 2: line re-wrapping inside the body pin stays green (layer 1 is stricter)", () => {
    const expanded = FROZEN_BODY.replace(" ? row.declaredRid : ", " ? row.declaredRid" + NL + "  : ");
    assert.notEqual(expanded, FROZEN_BODY);
    assert.equal(runChecks(GOOD.replace(FROZEN_BODY, expanded)).violations.length, 0);
});

test("layer 2: a re-wrapped signature is drift, not tolerance (single pinned line)", () => {
    const wrapped = GOOD.replace(FROZEN_SIGNATURE, "function " + FN + "(" + NL + "    prev: EgressViewRow[]," + NL + "    next: EgressViewRow[]," + NL + "    reasoningBlankRids?: ReadonlySet<number>" + NL + "): void {");
    assert.ok(runChecks(wrapped).violations.some((x) => x.includes("signature changed")));
});

test("layer 2: an extra innocent armed block stays green (findBlocks includes semantics)", () => {
    const extra = GOOD.replace("export function host", "export function other(args: { armed: boolean }) {" + NL + "    if (args.armed) { assertEgressOpsInvariants(); }" + NL + "}" + NL + "export function host");
    assert.equal(runChecks(extra).violations.length, 0);
});

test("layer 2: the decoy-reference attack is defeated by the block pin (count stays 2)", () => {
    const decoy = GOOD.replace(CALL, "").replace("export function host", "const _decoy = " + FN + ";" + NL + "export function host");
    const v = runChecks(decoy).violations;
    assert.ok(v.some((x) => x.includes("armed assertion block")), "block pin must defeat the decoy: " + v.join(" | "));
    assert.ok(!v.some((x) => x.includes("expected exactly 2")), "count tripwire must stay silent at 2: " + v.join(" | "));
});

test("layer 2: deltaMode inside a comment stays green (only code counts)", () => {
    const noted = "// historical: the old gate was if (!deltaMode)" + NL + GOOD;
    assert.equal(runChecks(noted).violations.length, 0);
});

test("scanFrozenRegion extracts the exact bytes between markers", () => {
    const small = "pre" + NL + FN_BEGIN + NL + "body line" + NL + FN_END + NL + "post";
    const r = scanFrozenRegion(small, FN_BEGIN, FN_END);
    assert.equal(r.slice, "body line" + NL);
    assert.equal(r.error, undefined);
});

test("scanFrozenRegion error paths", () => {
    const errOf = (s: string): string => {
        const r = scanFrozenRegion(s, FN_BEGIN, FN_END);
        if (r.error === undefined) throw new Error("expected an error, got slice: " + String(r.slice));
        return r.error;
    };
    assert.ok(errOf("no markers here").includes("expected exactly 1"));
    assert.ok(errOf(FN_END + NL + FN_BEGIN).includes("appears before BEGIN"));
    assert.ok(errOf(FN_BEGIN + FN_END).includes("not line-terminated"));
    assert.ok(errOf(FN_BEGIN + NL + FN_END + NL).includes("empty"));
});

test("regionHash is byte-exact and deterministic", () => {
    assert.equal(regionHash("abc"), regionHash("abc"));
    assert.notEqual(regionHash("a b"), regionHash("a  b"));
    assert.equal(regionHash("abc").length, 64);
});

test("one extra space inside the FN region: hash red, layer 2 green", () => {
    const text = treeText();
    const b = text.indexOf(FN_BEGIN);
    assert.ok(b !== -1);
    const ins = text.indexOf(NL, b) + 1;
    const mutated = text.slice(0, ins) + " " + text.slice(ins);
    const v = checkFrozenHashes(mutated);
    assert.equal(v.length, 1, "exactly the FN region must turn red: " + v.join(" | "));
    assert.ok(v[0].includes("hash mismatch") && v[0].includes("FN"));
    assert.equal(runChecks(mutated).violations.length, 0, "layer 2 normalizes whitespace, so it stays green");
});

test("a comment added inside the FN region: hash red, layer 2 green", () => {
    const text = treeText();
    const b = text.indexOf(FN_BEGIN);
    const ins = text.indexOf(NL, b) + 1;
    const mutated = text.slice(0, ins) + "// touched" + NL + text.slice(ins);
    const v = checkFrozenHashes(mutated);
    assert.equal(v.length, 1);
    assert.ok(v[0].includes("hash mismatch"));
    assert.equal(runChecks(mutated).violations.length, 0);
});

test("removing the FN:BEGIN marker: hash red with a marker violation", () => {
    const v = checkFrozenHashes(treeText().replace(FN_BEGIN + NL, ""));
    assert.equal(v.length, 1);
    assert.ok(v[0].includes("markers"));
});

test("duplicating a marker: hash red with a marker-count violation", () => {
    const v = checkFrozenHashes(treeText().replace(FN_BEGIN + NL, FN_BEGIN + NL + FN_BEGIN + NL));
    assert.equal(v.length, 1);
    assert.ok(v[0].includes("markers"));
});
