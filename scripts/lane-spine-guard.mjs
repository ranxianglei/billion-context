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
// Deliberately token-level, not AST-level. In spine code (comments stripped) it
// flags: banned protocol/client/wire names (substring or whole token); header
// access the scanner knows (index read, optional-chained index read, alias
// binding of the headers object); equality or switch on client-fact
// identifiers.
//
// HONEST LIMITS (frozen anchors + review are the backstop, not this scanner):
// indirection a determined author could use - renamed variables, split-string
// concatenation, Map/array lookups keyed by a protocol variable, multi-line
// switch - is NOT catchable by token scanning; neither is a newly added
// LaneArgs field that is itself a client judgment. Scope: this one file -
// helper modules keep special cases out by the same rules (AGENTS.md items
// 6-7). Two exact-text FROZEN_ANCHORS pin the load-bearing lines; changing one
// requires the PR-body declaration spine-approved: <reason> (the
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

const SPINE_FILE = "src/server/lane-run.ts";

// Banned case-insensitive SUBSTRINGS: an unambiguous protocol/client/wire name
// appearing anywhere in spine code, whatever the identifier around it.
const FORBIDDEN_SUBSTR = [
    "openai", "anthropic", "google", "codex", "deepseek",
    "claude", "gemini", "kimi", "x-bili-",
    "commandcode", "grok", "opencode", "zcode", "goose", "codebuddy", "mcode",
    "qoder", "cursor", "azure", "bedrock", "vertex", "openrouter", "mistral",
    "llama", "qwen", "glm", "zhipu", "moonshot", "minimax", "doubao",
    "vllm", "sglang", "ollama",
];

// Banned standalone WORDS (token equality; camelCase neighbours such as
// dshRebased / tailDelta are single tokens and stay allowed). "cline" lives
// here, not in SUBSTR, because it is a substring of include/declined/exclude.
const FORBIDDEN_WORD = [
    "responses", "zed", "dsh", "omp", "pi", "thread", "threads",
    "responsesdelta", "cline",
];

// Identifiers whose equality/comparison or switch in spine code is a
// special-case branch. The client-fact idents are compared in the client
// entry (handle.ts), never in the spine.
const EQUALITY_IDENTS = [
    "inbound", "outbound", "protocol", "wireFamily",
    "clientFamily", "agentFamily", "equivFamily", "headerName",
    "pluginAgent", "clientHint", "runtimeAgent", "sideAgent",
];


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
const TAB = String.fromCharCode(9);

function isIdentChar(c) {
    return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_" || c === "$";
}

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
        // header access: EVERY occurrence of the word headers followed (after
        // optional whitespace, optional ?.) by [ - index read, direct or chained.
        let hFrom = 0;
        let hIdx;
        while ((hIdx = line.indexOf("headers", hFrom)) !== -1) {
            const before = hIdx === 0 ? " " : line[hIdx - 1];
            const after = hIdx + 7 < line.length ? line[hIdx + 7] : " ";
            if (!isIdentChar(before) && !isIdentChar(after)) {
                let j = hIdx + 7;
                while (j < line.length && (line[j] === " " || line[j] === TAB)) j++;
                if (line[j] === "?" && line[j + 1] === ".") {
                    j += 2;
                    while (j < line.length && (line[j] === " " || line[j] === TAB)) j++;
                }
                if (line[j] === "[") add("header index read in spine code: " + line.trim().slice(0, 100));
            }
            hFrom = hIdx + 7;
        }
        // alias binding: <assign> = <simple member expression ending in headers>
        // - binding the headers object to a variable sets up an aliased index
        // read; the spine passes headers through opaquely.
        for (let k = 0; k < line.length; k++) {
            if (line[k] !== "=") continue;
            const prev = k === 0 ? " " : line[k - 1];
            const next = k + 1 < line.length ? line[k + 1] : " ";
            if (prev === "=" || prev === "!" || prev === "<" || prev === ">" || next === "=") continue;
            let rhs = line.slice(k + 1);
            const semi = rhs.indexOf(";");
            if (semi !== -1) rhs = rhs.slice(0, semi);
            const comma = rhs.indexOf(",");
            if (comma !== -1) rhs = rhs.slice(0, comma);
            rhs = rhs.trim();
            if (rhs.length === 0) continue;
            let simple = true;
            for (const ch of rhs) {
                if (!isIdentChar(ch) && ch !== ".") { simple = false; break; }
            }
            if (simple && rhs.toLowerCase().endsWith("headers")) {
                add("headers object bound to a variable in spine code (alias for index reads) - pass it through opaquely: " + line.trim().slice(0, 100));
                break;
            }
        }
        // switch on a protocol/client identity
        const swIdx = line.indexOf("switch");
        if (swIdx !== -1) {
            const swBefore = swIdx === 0 ? " " : line[swIdx - 1];
            const swAfter = swIdx + 6 < line.length ? line[swIdx + 6] : " ";
            if (!isIdentChar(swBefore) && !isIdentChar(swAfter)) {
                let j = swIdx + 6;
                while (j < line.length && (line[j] === " " || line[j] === TAB)) j++;
                if (line[j] === "(") {
                    j++;
                    while (j < line.length && (line[j] === " " || line[j] === TAB)) j++;
                    for (const ident of EQUALITY_IDENTS) {
                        if (line.startsWith(ident, j)) {
                            const endCh = j + ident.length < line.length ? line[j + ident.length] : " ";
                            if (!isIdentChar(endCh)) {
                                add("protocol/client switch in spine code: " + line.trim().slice(0, 100));
                                break;
                            }
                        }
                    }
                }
            }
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
    // Anchors are checked on STRIPPED text too: commenting an anchor line out
    // must not count as the anchor being intact.
    const stripped = stripComments(text);
    const violations = scanSpine(stripped).concat(checkFrozenAnchors(stripped));
    return { violations, approved };
}

function main() {
    const report = process.argv.slice(2).includes("report");
    const { violations, approved } = runChecks();
    if (violations.length === 0) {
        console.log("lane spine clean: no protocol/client judgments, frozen anchors intact");
        return;
    }
    for (const v of violations) {
        if (report) { console.error(v); continue; }
        console.error(approved ? "::warning::" + v : "::error::" + v);
    }
    if (report) return;
    if (approved) {
        console.log("violations present but SPINE_APPROVED=1 - special approval declared in PR body");
        return;
    }
    process.exit(1);
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invoked === path.join(here, "lane-spine-guard.mjs")) main();
