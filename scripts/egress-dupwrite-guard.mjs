#!/usr/bin/env node
// egress-dupwrite-guard - mechanical enforcement of the FROZEN
// full-duplicate-write assertion in the egress record seam.
// See AGENTS.md "Egress duplicate-write assertion freeze" (owner directive
// 2026-12-27, #9590).
//
// The owner ruled: assertNoFullDuplicateWrites must run on EVERY armed record
// - the delta path included - and must never be re-gated, skipped, or
// bypassed. The `if (!deltaMode)` gate that used to skip it on the delta path
// (#9232 era) was REMOVED by owner directive (#9590). This guard fails
// (exit 1, NO approval hatch - unlike scripts/lane-spine-guard.mjs) whenever
// the pinned text drifts:
//
//   1. the signature of assertNoFullDuplicateWrites (exactly one, exact);
//   2. the full normalized body of the function (the throw and the only
//      exemption, reasoningBlankRids from #9176);
//   3. the whole normalized `if (args.armed) { ... }` block that hosts the
//      call (the assertEgressOpsInvariants U-gate call + the dup-write call);
//   4. tripwire: the name assertNoFullDuplicateWrites appears exactly twice
//      in code (definition + the one frozen call site) - catches a removed
//      call, a duplicated/gated copy elsewhere, or a rename;
//   5. tripwire: the identifier deltaMode (the #9232 bypass parameter) does
//      not appear in the file's code at all.
//
// Normalization: comments are stripped FIRST (commenting a pinned line out
// does NOT count as the pin being intact), then all whitespace runs collapse
// to single spaces - indentation and line re-wrapping are not drift; any
// token change is.
//
// HONEST LIMITS (review is the backstop, same as scripts/lane-spine-guard.mjs):
// text-level, not AST-level. Indirection that leaves the pinned text intact
// but changes reachability - an early return before the block, args.armed
// flipped upstream, the mechanism copied elsewhere and the copy gated - is
// NOT catchable here.
//
// Legitimate change procedure (AGENTS.md): an owner ruling must update BOTH
// the code and the pins below in the same PR; code-without-pin fails CI by
// design.
//
// Usage:
//   node scripts/egress-dupwrite-guard.mjs          # strict: exit 1 on drift
//   node scripts/egress-dupwrite-guard.mjs report   # report-only: always exit 0

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const TARGET_FILE = "src/storage/egress-record.ts";
const FN_NAME = "assertNoFullDuplicateWrites";

const SQ = String.fromCharCode(39);
const DQ = String.fromCharCode(34);
const BT = String.fromCharCode(96);
const LF = String.fromCharCode(10);
const BS = String.fromCharCode(92);

const PROCEDURE =
    " FROZEN (AGENTS.md: Egress duplicate-write assertion freeze) - no approval hatch; a legitimate change needs an owner ruling and must update this code AND the pins in scripts/egress-dupwrite-guard.mjs in the same PR.";

// ---- frozen pins (normalized: whitespace collapsed to single spaces) ----
export const FROZEN_SIGNATURE = "function assertNoFullDuplicateWrites(prev: EgressViewRow[], next: EgressViewRow[], reasoningBlankRids?: ReadonlySet<number>): void {";
export const FROZEN_BODY = "const rids = new Set<number>(); for (const row of prev) if (row.msgid !== EGRESS_SYSTEM_MSGID && typeof row.rid === \"number\" && row.rid >= 1) rids.add(row.rid); for (const row of next) { if (row.msgid === EGRESS_SYSTEM_MSGID) continue; const hit = row.declaredRid !== undefined && rids.has(row.declaredRid) ? row.declaredRid : row.rid !== undefined && rids.has(row.rid) ? row.rid : undefined; if (hit !== undefined) { if (reasoningBlankRids !== undefined && reasoningBlankRids.has(hit)) continue; throw new EgressInvariantFaultError(`full-duplicate write to existing ledger row rid ${hit} — egress is incremental by default; re-writing an accepted (frozen) rid is a full-mode fault`); } }";
export const FROZEN_BLOCK = "if (args.armed) { assertEgressOpsInvariants(sessionId, prev, next, ops, args.reanchor === true, args.blockLedger, args.truncatedRids, args.reasoningBlankRids); assertNoFullDuplicateWrites(prev, next, args.reasoningBlankRids); }";

// Strip // line comments and /* */ block comments; keep string/template
// literals verbatim. Same algorithm as scripts/lane-spine-guard.mjs, kept
// self-contained on purpose: a freeze guard must not depend on mutable
// sibling scripts. Special quote/backslash chars are built from char codes.
export function stripComments(src) {
    let out = "";
    let mode = "code"; // code | line | block | sq | dq | tpl
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        const d = i + 1 < src.length ? src[i + 1] : "";
        if (mode === "code") {
            if (c === "/" && d === "/") { mode = "line"; i++; continue; }
            if (c === "/" && d === "*") { mode = "block"; i++; continue; }
            if (c === SQ) mode = "sq";
            else if (c === DQ) mode = "dq";
            else if (c === BT) mode = "tpl";
            out += c;
            continue;
        }
        if (mode === "line") {
            if (c === LF) { mode = "code"; out += c; }
            continue;
        }
        if (mode === "block") {
            if (c === "*" && d === "/") { mode = "code"; i++; continue; }
            if (c === LF) out += LF;
            continue;
        }
        out += c;
        if (c === BS) { out += d; i++; continue; }
        const close = mode === "sq" ? SQ : mode === "dq" ? DQ : BT;
        if (c === close) mode = "code";
    }
    return out;
}

// Whitespace runs collapse to single spaces: indentation and re-wrapping are
// not drift; any token change is.
export function normalize(text) {
    return text.replace(/\s+/g, " ").trim();
}

// Index of the brace matching the `{` at openIdx, skipping string and
// template literals (template contents - including \`\`\`\`\` interpolations -
// are skipped wholesale; the pinned texts carry no nested backticks).
function matchBrace(src, openIdx) {
    let depth = 0;
    let mode = "code"; // code | sq | dq | tpl
    for (let i = openIdx; i < src.length; i++) {
        const c = src[i];
        if (mode === "code") {
            if (c === "{") depth++;
            else if (c === "}") { depth--; if (depth === 0) return i; }
            else if (c === SQ) mode = "sq";
            else if (c === DQ) mode = "dq";
            else if (c === BT) mode = "tpl";
        } else if (mode === "sq") {
            if (c === BS) i++;
            else if (c === SQ) mode = "code";
        } else if (mode === "dq") {
            if (c === BS) i++;
            else if (c === DQ) mode = "code";
        } else {
            if (c === BS) i++;
            else if (c === BT) mode = "code";
        }
    }
    return -1;
}

function lineOffsets(stripped) {
    const offsets = [];
    let off = 0;
    for (const line of stripped.split(LF)) { offsets.push(off); off += line.length + 1; }
    return offsets;
}

// The signature line + normalized body of the first `function <fnName>(...`.
export function findFunctionBody(stripped, fnName) {
    const lines = stripped.split(LF);
    const offsets = lineOffsets(stripped);
    for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (!t.startsWith("function " + fnName + "(")) continue;
        const ob = stripped.indexOf("{", offsets[i]);
        if (ob === -1) continue;
        const end = matchBrace(stripped, ob);
        if (end === -1) continue;
        return { signature: t, body: normalize(stripped.slice(ob + 1, end)) };
    }
    return null;
}

// Every block whose first line starts with `header`, balanced to its closing
// brace and normalized.
export function findBlocks(stripped, header) {
    const lines = stripped.split(LF);
    const offsets = lineOffsets(stripped);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim().startsWith(header)) continue;
        const ob = stripped.indexOf("{", offsets[i]);
        if (ob === -1) continue;
        const end = matchBrace(stripped, ob);
        if (end === -1) continue;
        out.push(normalize(stripped.slice(offsets[i], end + 1)));
    }
    return out;
}

export function runChecks(text) {
    const violations = [];
    const stripped = stripComments(text);

    // 1+2: signature and body of the frozen function.
    const fn = findFunctionBody(stripped, FN_NAME);
    if (fn === null) {
        violations.push("frozen assertion missing: no function " + FN_NAME + "(...) in " + TARGET_FILE + "." + PROCEDURE);
    } else {
        if (fn.signature !== FROZEN_SIGNATURE) {
            violations.push("frozen signature changed: " + fn.signature.slice(0, 90) + " ... expected: " + FROZEN_SIGNATURE.slice(0, 90) + " ..." + PROCEDURE);
        }
        if (fn.body !== FROZEN_BODY) {
            violations.push("frozen assertion body changed (exemption added? throw removed or softened? arguments altered?)" + PROCEDURE);
        }
    }

    // 3: the armed block that hosts the call.
    const blocks = findBlocks(stripped, "if (args.armed) {");
    if (!blocks.includes(FROZEN_BLOCK)) {
        violations.push("frozen armed assertion block changed or missing (re-gated? call removed, commented out, or arguments altered?)" + PROCEDURE);
    }

    // 4: exactly definition + the one call in code.
    const count = stripped.split(FN_NAME).length - 1;
    if (count !== 2) {
        violations.push("code references to " + FN_NAME + " = " + count + ", expected exactly 2 (definition + the one frozen call site) - a removed, duplicated, or relocated call is a bypass" + PROCEDURE);
    }

    // 5: the historical bypass identifier stays out of the file.
    if (stripped.includes("deltaMode")) {
        violations.push("deltaMode reintroduced in " + TARGET_FILE + " - the #9232 bypass parameter is banned (owner directive 2026-12-27, #9590)" + PROCEDURE);
    }

    return { violations };
}

function main() {
    const report = process.argv.slice(2).includes("report");
    let text = null;
    try {
        text = readFileSync(path.join(root, TARGET_FILE), "utf8");
    } catch {
        text = null;
    }
    const violations = text === null
        ? [TARGET_FILE + " missing - the frozen assertion must exist." + PROCEDURE]
        : runChecks(text).violations;
    if (violations.length === 0) {
        console.log("egress dup-write assertion frozen and intact: signature + body + armed call site + deltaMode tripwire");
        return;
    }
    for (const v of violations) console.error(report ? v : "::error::" + v);
    if (report) return;
    process.exit(1);
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invoked === path.join(here, "egress-dupwrite-guard.mjs")) main();
