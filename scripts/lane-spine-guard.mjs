#!/usr/bin/env node
// lane-spine-guard - mechanical enforcement of the lane spine protocol/client
// neutrality. See AGENTS.md "Lane spine hygiene".
//
// The spine (src/server/lane-run.ts) is the ONE protocol-agnostic orchestration.
// New protocols are added ONLY by registering an adapter in the CONVERTERS
// registry (src/server/lane-converters.ts); new client facts are added ONLY as
// LaneArgs fields published by the client entry (src/server/handle.ts). The
// spine CODE therefore carries zero protocol names, zero client names, zero
// header reads and zero protocol-equality branches.
//
// Deliberately token-level, not AST-level: a banned name anywhere in spine code
// (comments stripped) is a violation, so no spelling of a special case slips
// through. Two exact-text FROZEN_ANCHORS pin the load-bearing lines; changing
// one requires the PR-body declaration spine-approved: <reason> (the
// kernel-change precedent, AGENTS.md).
//
// Usage:
//   node scripts/lane-spine-guard.mjs          # strict: exit 1 on violations
//   node scripts/lane-spine-guard.mjs report   # report-only: always exit 0
// Env: SPINE_APPROVED=1 downgrades violations to a note (CI sets it when the PR
//   body carries spine-approved:; workflow_dispatch is owner-fired).

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

export const SPINE_FILE = "src/server/lane-run.ts";

// Banned case-insensitive SUBSTRINGS: an unambiguous protocol/client/wire name
// appearing anywhere in spine code, whatever the identifier around it.
export const FORBIDDEN_SUBSTR = [
    "openai", "anthropic", "google", "codex", "deepseek",
    "claude", "gemini", "kimi", "x-bili-",
];

// Banned standalone WORDS (token equality; camelCase neighbours such as
// dshRebased / responsesDelta are single tokens and stay allowed).
export const FORBIDDEN_WORD = [
    "responses", "zed", "dsh", "omp", "pi", "thread", "threads",
];

// Identifiers whose equality/comparison in spine code is a special-case branch.
const EQUALITY_IDENTS = [
    "inbound", "outbound", "protocol", "wireFamily",
    "clientFamily", "agentFamily", "equivFamily", "headerName",
];

// The only tolerated comparison text: the spine invariant that handle.ts passes
// inbound === outbound (a documented header-comment fact, stripped here anyway).
const FORBIDDEN_ALLOW = ["inbound === outbound"];

// Load-bearing lines that must not change without special approval. Exact text.
export const FROZEN_ANCHORS = [
    "export async function runLane(inbound: WireProtocol, outbound: WireProtocol, a: LaneArgs): Promise<Prepared> {",
    "const strictEchoArmed = isStrictReasoningEcho(session, upstreamOrigin, modelIdOf(parsed));",
];

const SQ = String.fromCharCode(39);
const DQ = String.fromCharCode(34);
const BT = String.fromCharCode(96);
const LF = String.fromCharCode(10);
const BS = String.fromCharCode(92);

// Strip // line comments and /* */ block comments; keep string/template literals
// verbatim (so a banned name inside a real string still counts as code). Special
// quote/backslash chars are built from char codes so this file stays free of
// literal backslashes and backticks.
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

function tokenize(code) {
    return code.split(/[^A-Za-z0-9_$]+/).map((t) => t.toLowerCase());
}

export function scanSpine(code) {
    const violations = [];
    const seen = new Set();
    const add = (v) => { if (!seen.has(v)) { seen.add(v); violations.push(v); } };
    const lower = code.toLowerCase();
    for (const sub of FORBIDDEN_SUBSTR) {
        if (lower.includes(sub)) add("forbidden protocol/client token " + sub + " in spine code");
    }
    const tokens = new Set(tokenize(code));
    for (const word of FORBIDDEN_WORD) {
        if (tokens.has(word)) add("forbidden word " + word + " in spine code");
    }
    for (const raw of code.split(LF)) {
        const line = raw;
        if (FORBIDDEN_ALLOW.some((allow) => line.includes(allow))) continue;
        // header index read: the word headers followed by optional whitespace then [
        const hi = line.indexOf("headers");
        if (hi !== -1) {
            let j = hi + 7;
            let cc = line.charCodeAt(j);
            while (cc === 32 || cc === 9) { j++; cc = line.charCodeAt(j); }
            if (cc === 91) add("header index read in spine code: " + line.trim().slice(0, 100));
        }
        // protocol/client equality or comparison
        for (const ident of EQUALITY_IDENTS) {
            let from = 0;
            let idx;
            while ((idx = line.indexOf(ident, from)) !== -1) {
                const after = line.slice(idx + ident.length).trimStart();
                if (after.startsWith("===") || after.startsWith("!==") || after.startsWith("==") || after.startsWith("!=")) {
                    add("protocol/client equality in spine code: " + line.trim().slice(0, 100));
                    break;
                }
                from = idx + ident.length;
            }
        }
    }
    return violations;
}

export function checkFrozenAnchors(text) {
    const violations = [];
    for (const anchor of FROZEN_ANCHORS) {
        if (!text.includes(anchor)) {
            violations.push("frozen anchor changed or missing: " + anchor.slice(0, 50) + " ... requires spine-approved in the PR body (AGENTS.md Lane spine hygiene)");
        }
    }
    return violations;
}

export function runChecks() {
    const approved = process.env.SPINE_APPROVED === "1";
    let text;
    try {
        text = readFileSync(path.join(root, SPINE_FILE), "utf8");
    } catch (err) {
        return { violations: [SPINE_FILE + " missing - the lane spine must exist (AGENTS.md Lane spine hygiene)"], approved };
    }
    const violations = scanSpine(stripComments(text)).concat(checkFrozenAnchors(text));
    return { violations, approved };
}

function main() {
    const report = process.argv.slice(2).includes("report");
    const { violations, approved } = runChecks();
    if (violations.length === 0) {
        console.log("lane spine clean: no protocol/client judgments, frozen anchors intact");
        return;
    }
    for (const v of violations) console.error(report ? v : "::error::" + v);
    if (report) return;
    if (approved) {
        console.log("violations present but SPINE_APPROVED=1 - special approval declared in PR body");
        return;
    }
    process.exit(1);
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invoked === path.join(here, "lane-spine-guard.mjs")) main();
