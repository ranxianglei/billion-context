#!/usr/bin/env node
// egress-dupwrite-guard - mechanical enforcement of the FROZEN
// full-duplicate-write assertion in the egress record seam.
// See AGENTS.md "Egress duplicate-write assertion freeze (CI-enforced)"
// (owner directive 2026-12-27, #9590 + same-day hardening follow-up).
//
// The owner ruled: assertNoFullDuplicateWrites must run on EVERY armed record
// - the delta path included - and must never be re-gated, skipped, or
// bypassed. The `if (!deltaMode)` gate that used to skip it on the delta path
// (#9232 era) was REMOVED by owner directive (#9590). The owner then hardened
// the freeze: the regions are hash-pinned BYTE-EXACT - 连空格都不可以改.
//
// TWO LAYERS, both must pass (exit 1 on any violation, NO approval hatch -
// unlike scripts/lane-spine-guard.mjs):
//
// LAYER 1 - byte-exact hash gate (the owner's mechanism, the strict one):
//   Two regions of src/storage/egress-record.ts are wrapped in marker
//   comments: // FROZEN-EGRESS-DUPWRITE:FN:BEGIN/END (the function
//   definition) and // FROZEN-EGRESS-DUPWRITE:CALL:BEGIN/END (the
//   if (args.armed) call-site block). The guard scans marker -> marker,
//   slices the EXACT bytes between them (comments, indentation, line
//   endings included), sha256s the slice, and compares against the pinned
//   hash below. ANY byte change - one space, one comment, one re-wrap, a
//   CRLF rewrite - turns CI red. Marker text is the anchor: missing,
//   duplicated, or relocated markers are red too.
//
// LAYER 2 - normalized-text diagnostics + tripwires (finer error messages,
//   coverage OUTSIDE the markers):
//   1. the signature of assertNoFullDuplicateWrites (exactly one; compared
//      against the single pinned line - re-wrapping the signature across
//      lines is drift, caught here AND by the byte-exact hash layer);
//   2. the full normalized body (the throw + the only exemption,
//      reasoningBlankRids from #9176);
//   3. the whole normalized `if (args.armed) { ... }` block hosting the call
//      (this is what defeats the decoy attack: delete the real call, add
//      `const _decoy = assertNoFullDuplicateWrites;` elsewhere to keep the
//      count at 2 - the block pin still goes red);
//   4. tripwire: the name appears exactly twice in stripped code
//      (definition + the one frozen call site). NOTE: substring semantics -
//      a rename (…V2) keeps the count at 2 and is caught by the signature
//      pin instead; a gated copy that calls the frozen fn BY NAME makes the
//      count 3 and is caught here; an inlined renamed copy escapes - review
//      is the backstop (AGENTS.md honest limits);
//   5. tripwire: the identifier deltaMode (the #9232 bypass parameter) does
//      not appear in the file's CODE - comments are stripped first, so the
//      historical #9232-era comments may mention it; STRING LITERALS count
//      (a log line containing "deltaMode" or the fn name trips the wire -
//      only comments are exempt).
//
// Layer 2 normalization: comments are stripped FIRST (commenting a pinned
// line out does NOT count as the pin being intact), then whitespace runs
// collapse to single spaces. The body and block pins are whitespace-insensitive;
// the signature pin is the exact single line. Layer 1 forbids ANY byte change
// inside the markers - it is the strict one, and its hash message is the
// authoritative one when the layers disagree.
//
// HONEST LIMITS (review is the backstop, same as scripts/lane-spine-guard.mjs):
// text-level, not AST-level. The hash pins BYTES, not POSITION: it covers
// exactly the bytes between the markers, so a byte-identical relocation of
// a whole region (markers and all) stays green, and anything pasted onto
// the marker lines themselves is outside the hash - reachability, including
// where the block sits, is enforced by tsc and review. Indirection OUTSIDE
// the markers that changes reachability - an early return before the block,
// args.armed flipped upstream, prev/next mutated before the call, a
// multi-line external wrapper, a gated inlined copy of the mechanism - is
// not catchable here. The comment stripper is not a TS
// lexer: a regex literal containing a quote character anywhere in the file
// can desync it and FALSE-RED this guard (fails closed - extra errors, not
// misses; the existing regexes in egress-record.ts avoid quotes via \x3c
// escapes - do the same).
//
// Legitimate change procedure (AGENTS.md): an owner ruling must update BOTH
// the code AND this file in the same PR - the pinned hashes below AND the
// normalized pins; code-without-pin fails CI by design. The hash-mismatch
// message prints the file's actual hash so the new pin is copy-pasteable.
//
// Usage:
//   node scripts/egress-dupwrite-guard.mjs          # strict: exit 1 on drift
//   node scripts/egress-dupwrite-guard.mjs report   # report-only: always exit 0

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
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
    " FROZEN (AGENTS.md: Egress duplicate-write assertion freeze) - no approval hatch; a legitimate change needs an owner ruling and must update this code AND the pins in scripts/egress-dupwrite-guard.mjs (byte-exact hashes AND normalized text pins) in the same PR.";

// ---- LAYER 1: byte-exact hash pins (owner directive 2026-12-27) ----
// sha256 of the exact bytes between each marker pair in TARGET_FILE.
const REGIONS = [
    {
        kind: "FN",
        begin: "// FROZEN-EGRESS-DUPWRITE:FN:BEGIN",
        end: "// FROZEN-EGRESS-DUPWRITE:FN:END",
        pinned: "b917409d6400080048754af08f876fe50f61d553a55757484abc1a95bb328526",
        what: "the assertNoFullDuplicateWrites definition (doc comment included)",
    },
    {
        kind: "CALL",
        begin: "// FROZEN-EGRESS-DUPWRITE:CALL:BEGIN",
        end: "// FROZEN-EGRESS-DUPWRITE:CALL:END",
        pinned: "5f3fe4d490d361dbc81bfc7b65bc0d5a0cfe7f7488df29a4be793594b232e355",
        what: "the if (args.armed) call-site block",
    },
];

// ---- LAYER 2: normalized pins (diagnostics + tripwires) ----
export const FROZEN_SIGNATURE = "function assertNoFullDuplicateWrites(prev: EgressViewRow[], next: EgressViewRow[], reasoningBlankRids?: ReadonlySet<number>): void {";
export const FROZEN_BODY = "const rids = new Set<number>(); for (const row of prev) if (row.msgid !== EGRESS_SYSTEM_MSGID && typeof row.rid === \"number\" && row.rid >= 1) rids.add(row.rid); for (const row of next) { if (row.msgid === EGRESS_SYSTEM_MSGID) continue; const hit = row.declaredRid !== undefined && rids.has(row.declaredRid) ? row.declaredRid : row.rid !== undefined && rids.has(row.rid) ? row.rid : undefined; if (hit !== undefined) { if (reasoningBlankRids !== undefined && reasoningBlankRids.has(hit)) continue; throw new EgressInvariantFaultError(`full-duplicate write to existing ledger row rid ${hit} — egress is incremental by default; re-writing an accepted (frozen) rid is a full-mode fault`); } }";
export const FROZEN_BLOCK = "if (args.armed) { assertEgressOpsInvariants(sessionId, prev, next, ops, args.reanchor === true, args.blockLedger, args.truncatedRids, args.reasoningBlankRids); assertNoFullDuplicateWrites(prev, next, args.reasoningBlankRids); }";

// Strip // line comments and /* */ block comments; keep string/template
// literals verbatim. Same algorithm as scripts/lane-spine-guard.mjs, kept
// self-contained on purpose: a freeze guard must not depend on mutable
// sibling scripts. NOT a TS lexer - see HONEST LIMITS above.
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

// Whitespace runs collapse to single spaces: for layer-2 diagnostics only -
// layer 1 (the hash) forbids ANY byte change inside the markers.
export function normalize(text) {
    return text.replace(/\s+/g, " ").trim();
}

// Index of the brace matching the `{` at openIdx, skipping string and
// template literals (template contents - including interpolations - are
// skipped wholesale; the pinned texts carry no nested backticks).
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
// The signature is the verbatim first line through the opening brace; a
// re-wrapped signature is drift (the byte-exact hash layer catches any such
// change anyway).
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
        return { signature: normalize(stripped.slice(offsets[i], ob + 1)), body: normalize(stripped.slice(ob + 1, end)) };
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

    // 5: the historical bypass identifier stays out of the code.
    if (stripped.includes("deltaMode")) {
        violations.push("deltaMode reintroduced in " + TARGET_FILE + " - the #9232 bypass parameter is banned (owner directive 2026-12-27, #9590)" + PROCEDURE);
    }

    return { violations };
}

// ---- LAYER 1: byte-exact region scan + hash ----

// The exact bytes between a marker pair: from the start of the line after
// BEGIN to the start of the END line. Raw text - comments, indentation and
// line endings included. Returns { slice } or { error }.
export function scanFrozenRegion(text, beginToken, endToken) {
    const bs = text.split(beginToken).length - 1;
    const es = text.split(endToken).length - 1;
    if (bs !== 1 || es !== 1) {
        return { error: "expected exactly 1 BEGIN and 1 END marker (found " + bs + "/" + es + ") - missing, duplicated, or relocated markers are a bypass" };
    }
    const b = text.indexOf(beginToken);
    const e = text.indexOf(endToken, b);
    if (e < b) return { error: "END marker appears before BEGIN marker" };
    const nl = text.indexOf(LF, b);
    if (nl === -1) return { error: "BEGIN marker is not line-terminated" };
    const start = nl + 1;
    const end = text.lastIndexOf(LF, e) + 1;
    if (start >= end) return { error: "frozen region is empty (markers adjacent)" };
    return { slice: text.slice(start, end) };
}

export function regionHash(slice) {
    return createHash("sha256").update(slice, "utf8").digest("hex");
}

export function checkFrozenHashes(text) {
    const violations = [];
    for (const r of REGIONS) {
        const scanned = scanFrozenRegion(text, r.begin, r.end);
        if (scanned.error !== undefined) {
            violations.push("frozen " + r.kind + " region (" + r.what + ") markers: " + scanned.error + PROCEDURE);
            continue;
        }
        const hash = regionHash(scanned.slice);
        if (hash !== r.pinned) {
            violations.push("frozen " + r.kind + " region (" + r.what + ") hash mismatch: file " + hash + " != pinned " + r.pinned + " - BYTE-EXACT freeze (owner directive 2026-12-27): not even whitespace, comments, re-indentation, or line re-wrapping may change between the markers. If this change is owner-approved, paste the new hash into the guard." + PROCEDURE);
        }
    }
    return violations;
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
        : runChecks(text).violations.concat(checkFrozenHashes(text));
    if (violations.length === 0) {
        console.log("egress dup-write assertion frozen and intact: byte-exact hashes + normalized pins + deltaMode tripwire");
        return;
    }
    for (const v of violations) console.error(report ? v : "::error::" + v);
    if (report) return;
    process.exit(1);
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invoked === path.join(here, "egress-dupwrite-guard.mjs")) main();
