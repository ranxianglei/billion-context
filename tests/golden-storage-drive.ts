// Shared driver for the storage-render goldens (S1, pre-refactor pin set).
// Drives a FIXED scripted conversation through the real proxy against a
// deterministic judge upstream on one wire, records per-turn sha256 of the
// OUTBOUND body (canonicalized: volatile minted ids → placeholder) and a
// digest of the final persisted session (canonicalized: timestamps/uuids →
// placeholders). The committed snapshot under tests/golden/storage-render/ is
// the render contract; any drift in what the proxy puts on the wire — or in
// what the storage layer ends up persisting — turns the golden red.
//
// Import graph note: this module is imported by BOTH the test and the
// regen script (scripts/update-storage-render-goldens.ts) so the two can
// never disagree about how the corpus is produced.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { canonicalize, sha256, sortObjectKeys } from "./golden-canonical.ts";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { THREADS_REANCHOR_KEY } from "../src/server/threads-lane.ts";
import { RESPONSES_REANCHOR_KEY } from "../src/server/responses-delta-lane.ts";
import { stripOneTimeAlignment } from "./corrupt-index-child.ts";
import { flushAllSessions, _resetSessionsForTest } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";

/**
 * #3325 lesson — the drive renders digests from `node_modules/acp-kernel/dist`
 * (a BUILD PRODUCT, resolved via package exports) while bili side-by-side runs
 * from live TS via tsx. A stale kernel dist silently changes persisted state
 * (e.g. post-#3266 it still stamped metadata.effectiveConfig.imageCompression
 * + state.stats.image* fields), so a locally regenerated golden bakes digests
 * no fresh build can reproduce — CI then fails every leg that runs this file.
 * Fail fast with the rebuild instruction instead of letting a stale workspace
 * mint bad goldens.
 */
export function kernelDistStale(root: string): { stale: boolean; distAt?: number; srcAt?: number; newestSrc?: string } {
    const distEntry = path.join(root, "node_modules", "acp-kernel", "dist", "index.js");
    try {
        const distAt = fs.statSync(distEntry).mtimeMs;
        let srcAt = 0;
        let newestSrc = "";
        const walk = (dir: string) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, e.name);
                if (e.isDirectory()) walk(p);
                else if (/\.(ts|tsx|mjs)$/.test(e.name)) {
                    const m = fs.statSync(p).mtimeMs;
                    if (m > srcAt) { srcAt = m; newestSrc = p; }
                }
            }
        };
        walk(path.join(root, "kernel", "src"));
        const tsup = path.join(root, "kernel", "tsup.config.ts");
        if (fs.existsSync(tsup)) {
            const m = fs.statSync(tsup).mtimeMs;
            if (m > srcAt) { srcAt = m; newestSrc = tsup; }
        }
        return { stale: srcAt > distAt, distAt, srcAt, newestSrc };
    } catch {
        // dist absent or unreadable — tsx will surface the module-not-found; not our error.
        return { stale: false };
    }
}
const __goldenGuard = (() => {
    // Call-time (not import-time): the guard's own unit test imports this
    // module from a possibly-stale workspace; only actual drives must refuse.
    let armed = false;
    return () => {
        if (armed) return;
        armed = true;
        const s = kernelDistStale(path.resolve(import.meta.dirname, ".."));
        if (s.stale) {
            throw new Error(
                `golden drive: node_modules/acp-kernel/dist is older than kernel/src (${s.newestSrc}) — ` +
                `a stale kernel dist produces digests no fresh build can reproduce (#3325). ` +
                `Rebuild first: npm run build`,
            );
        }
    };
})();
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { configureLogger, closeLogger } from "../src/logger.ts";
import { rmrf } from "./tmp-rm.ts";

export type Wire = "responses" | "chat" | "anthropic" | "google";
export const WIRES: Wire[] = ["chat", "anthropic", "responses", "google"];

// Plain-JSON on-disk sessions (BILIZSTD1 would still load, but the golden
// digests must not depend on codec defaults flipping).
process.env.BILI_PERSIST_ZSTD = "0";

// #2671 hermeticity: same rationale as storage-corpus.test.ts — pin BOTH
// storage tiers to a hermetic baseline so a developer machine with
// storage.unified=full in its real billion-context.json cannot flip these
// wire drives into unified mode (index.db sidecars inside the golden tmp
// dirs, digest-compare noise).
process.env.BILI_CONFIG_FILE = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "bili-drive-hermetic-")),
    "no-config.json",
);
// Absent everywhere now resolves to the shadow DEFAULT (#2815 rollout flip);
// this suite needs the explicit legacy baseline — per-test legs override it.
process.env.BILI_STORAGE_UNIFIED = "full";

const MODEL_A = "gpt-golden-a";
const THRESHOLD = 40 * 1024; // fold once the body crosses this
const MIN_FOLD_T = 8;
const SETTLE_TURNS = 2;
const GROW_TURNS = 20; // hard cap for the grow loop
const SUMMARY_MARKER = "[Compressed conversation section]";
const EDIT_SENTINEL = "GOLDEN-EDIT-SENTINEL";

interface GoldenTurn { i: number; sha: string; bytes: number; shaCiteNorm: string }
interface GoldenRecord {
    wire: Wire;
    turns: GoldenTurn[];
    foldAt: number;        // judge-side body index where compress was issued
    editedAt: number;      // body index after the mid-history edit
    summaryFrom: number;   // first body index carrying the fold summary
    stateDigest: string;   // sha256 of the canonicalized persisted session
    stateDigestAligned: string; // #4316 PR3/3: same, modulo the one-time ledger alignment
    sectionDigests: Record<string, string>; // drift localization (same normalization)
    stateKeyDigests: Record<string, string>; // per-top-level-state-key digests
    stateShape: {          // human-readable facts baked into the snapshot
        refs: number;
        blocks: number;
        activeBlocks: number;
        deadRefs: number;
        blockContents: number;
        coveredRefSample: string[]; // effectiveMessageIds of block 1 (first 8)
    };
}

/** #9439 eg-on corpus record: under ledger authority the persisted state IS
 *  the egress ledger (egress-authority sessions deliberately land no
 *  loadable sessions row), so the record carries the ledger view digest and
 *  shape instead of the session-state pins. */
interface EgonGoldenRecord {
    wire: Wire;
    turns: GoldenTurn[];
    foldAt: number;
    editedAt: number;
    summaryFrom: number;
    stateDigest: string;   // sha256 of the canonicalized ledger view (ephemera stripped)
    sectionDigests: Record<string, string>; // viewShape / viewBytes / ledgerMeta
    ledgerShape: {
        rows: number;
        maxRid: number;
        maxSeq: number;
        systemRows: number;
        carriers: number;
    };
    // #9439 (owner): the DB-side fold contract — flow ops (D retirements,
    // summary-carrier I), fold events, block lifecycle rows, materialized
    // block state, and the re-anchor stamps at fold and at drive end.
    dbShape: {
        flowOps: { I: number; D: number; U: number };
        carrierOps: number[];
        dOps: { opSeq: number; rid: number | null }[];
        foldEvents: number;
        blockFlowOps: { I: number; D: number; U: number };
        blockState: { pos: number; blockId: string }[];
        stampsAtFold: { threads: unknown; responses: unknown };
        stampsFinal: { threads: unknown; responses: unknown };
    };
}

type Item = Record<string, unknown>;

const asArr = (x: unknown): Item[] => (Array.isArray(x) ? (x as Item[]) : []);

function parseRefIds(body: string): string[] {
    const ids: string[] = [];
    const re = /<(?:acp|dcp-message-id)[^>]*>\s*(m\d+)\s*<\/(?:acp|dcp-message-id)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) ids.push(m[1]!);
    return ids;
}

function replyLabel(body: string): string {
    const re = /Turn (\d+):/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) { /* keep last */ }
    return m ? m[1]! : "0";
}

/** Deterministic bulk: tool results carry per-turn unique row markers so
 *  "the covered original left the wire" is a binary assertion. */
const TOOL_RESULT_OK = (t: number): string =>
    `total 8\n` + Array.from({ length: 48 }, (_, i) => `-rw-r--r-- 1 u g 4096 Sep 27 10:0${i % 10} file-${t}-row-${i}.ts`).join("\n") + `\n# tail: module ${t} inspected\n`;

const FILLER = (seed: number, kb: number): string => {
    const para = `Paragraph ${seed}: the build pipeline ran cleanly and the integration suite reported no regressions across all four regions. `;
    const unit = Math.ceil((kb * 1024) / para.length);
    return Array.from({ length: unit }, (_, i) => para.replace(String(seed), `${seed}-${i}`)).join("");
};

/** #4313: the per-message first-sight stamp is displayed as a LOCAL wall-clock
 *  string derived from a stored epoch-ms value — TZ-dependent display, never
 *  contract. Two shapes reach both the wire and persisted views: the tag
 *  attribute time="yyyy-mm-dd hh:mm:ss" and the fold receipt's covered span
 *  "[start – end" and the success receipt's commit moment " folded at
 *  yyyy-mm-dd hh:mm:ss" (Date.now() at fold — ephemeral, never contract).
 *  Stripped before hashing (same class as <PORT>/<SID>). */
const STAMP_ATTR_RE = / time=\\?"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\\?"/g; // \\? = also the \" form inside JSON.stringify'd views
const STAMP_SPAN_RE = / \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} – \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]/g;
const FOLDED_AT_RE = / folded at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g;

/** Volatile ids minted onto the wire (Date.now-based or content-hash) become
 *  placeholders so the hash pins STRUCTURE+CONTENT, not wall-clock time. */
function canonicalBody(body: string): string {
    return body
        .replace(/msg-proxy-\d+(?:-\d+)?/g, "msg-proxy-<MINT>")
        .replace(/marker-\d+(?:-\d+)?/g, "marker-<MINT>")
        .replace(/msg-fix-[0-9a-f]+/g, "msg-fix-<MINT>")
        .replace(STAMP_ATTR_RE, "").replace(STAMP_SPAN_RE, "").replace(FOLDED_AT_RE, "");
}

// #4316 PR3/3 (380ef4dac): a full-mode cold load re-homes citation numbers
// once (one-time ledger alignment) — that renumbering is the ONLY permitted
// wire delta vs the legacy restart. Wire-parity proofs therefore pin a second
// digest per turn with every citation number masked to <REF>: equality says
// "only the citation numbers may differ", everything else stays byte-exact.
// All m\d{5} tokens are masked (not just tag payloads) because summaries cite
// numbers in prose too; user content is identical across legs, so the wider
// mask cannot hide a real divergence.
function citeNormBody(body: string): string {
    return body.replace(/\bm\d{5}\b/g, "<REF>").replace(STAMP_ATTR_RE, "").replace(STAMP_SPAN_RE, "").replace(FOLDED_AT_RE, "");
}

/** Timestamps (ms-epoch magnitude) and UUIDs become placeholders; everything
 *  else — refs, block ids, coverage sets, stats — must be byte-stable. */
// canonicalize/sha256 live in ./golden-canonical.ts (shared with the storage-corpus pins).

// ---------------------------------------------------------------------------
// Deterministic judge upstream (per-wire SSE framing lifted from the
// identity-proof harness; replies are pure functions of turn number).
// ---------------------------------------------------------------------------

interface JudgeState { wire: Wire; bodies: string[]; turn: number }

function startJudgeUpstream(state: JudgeState, shouldFold: (body: string, turn: number, calls: number) => boolean, foldArgs: (refs: string[]) => string): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            state.bodies.push(body);
            const idx = state.bodies.length;
            const prompt = Math.max(1, Math.ceil(body.length / 4));
            const label = replyLabel(body);
            const reply = `Reply Turn ${label}: done. ` + FILLER(Number(label), 0.2);
            const compressArgs = shouldFold(body, state.turn, 0) ? foldArgs(parseRefIds(body)) : undefined;
            switch (state.wire) {
                case "responses": {
                    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                    const blk = (type: string, data: Record<string, unknown>): void => { res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`); };
                    const usage = { input_tokens: prompt, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } };
                    if (compressArgs !== undefined) {
                        blk("response.created", { response: { id: `resp_${idx}`, status: "in_progress" } });
                        blk("response.output_item.added", { output_index: 0, item: { type: "function_call", id: `fc_${idx}`, call_id: `call_cmp_${idx}`, name: "compress", arguments: "", status: "in_progress" } });
                        blk("response.function_call_arguments.delta", { item_id: `fc_${idx}`, output_index: 0, delta: compressArgs });
                        blk("response.function_call_arguments.done", { item_id: `fc_${idx}`, output_index: 0, arguments: compressArgs });
                        blk("response.output_item.done", { output_index: 0, item: { type: "function_call", id: `fc_${idx}`, call_id: `call_cmp_${idx}`, name: "compress", arguments: compressArgs, status: "completed" } });
                        blk("response.completed", { response: { id: `resp_${idx}`, status: "completed", usage, output: [{ type: "function_call", id: `fc_${idx}`, call_id: `call_cmp_${idx}`, name: "compress", arguments: compressArgs, status: "completed" }] } });
                    } else {
                        blk("response.created", { response: { id: `resp_${idx}`, status: "in_progress" } });
                        blk("response.output_item.added", { output_index: 0, item: { type: "message", id: `msg_${idx}`, role: "assistant", status: "in_progress", content: [] } });
                        blk("response.output_text.delta", { item_id: `msg_${idx}`, output_index: 0, content_index: 0, delta: reply });
                        blk("response.output_text.done", { item_id: `msg_${idx}`, output_index: 0, text: reply });
                        blk("response.output_item.done", { output_index: 0, item: { type: "message", id: `msg_${idx}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] } });
                        blk("response.completed", { response: { id: `resp_${idx}`, status: "completed", usage, output: [{ type: "message", id: `msg_${idx}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply }] }] } });
                    }
                    res.end();
                    return;
                }
                case "chat": {
                    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                    const line = (o: unknown): void => { res.write(`data: ${JSON.stringify(o)}\n\n`); };
                    const usage = { prompt_tokens: prompt, completion_tokens: 5, total_tokens: prompt + 5 };
                    if (compressArgs !== undefined) {
                        line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_cmp_${idx}`, type: "function", function: { name: "compress", arguments: compressArgs } }] } }] });
                        line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage });
                    } else {
                        line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: reply } }] });
                        line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
                    }
                    res.write("data: [DONE]\n\n");
                    res.end();
                    return;
                }
                case "anthropic": {
                    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                    const ev = (event: string, data: unknown): void => { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
                    ev("message_start", { type: "message_start", message: { id: `msg_a_${idx}`, role: "assistant", usage: { input_tokens: prompt, cache_read_input_tokens: 0 } } });
                    if (compressArgs !== undefined) {
                        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_cmp_${idx}`, name: "compress", input: {} } });
                        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: compressArgs.slice(0, 20) } });
                        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: compressArgs.slice(20) } });
                        ev("content_block_stop", { type: "content_block_stop" });
                        ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } });
                    } else {
                        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
                        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } });
                        ev("content_block_stop", { type: "content_block_stop" });
                        ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
                    }
                    ev("message_stop", { type: "message_stop" });
                    res.end();
                    return;
                }
                case "google": {
                    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
                    const frame = (parts: Item[], finishReason?: string): void => {
                        const candidate: Record<string, unknown> = { content: { role: "model", parts }, index: 0 };
                        if (finishReason) candidate.finishReason = finishReason;
                        res.write(`data: ${JSON.stringify({ candidates: [candidate], modelVersion: "gemini-test", usageMetadata: { promptTokenCount: prompt, cachedContentTokenCount: 0, candidatesTokenCount: 50, thoughtsTokenCount: 0, totalTokenCount: prompt + 55 } })}\n\n`);
                    };
                    if (compressArgs !== undefined) {
                        const args = JSON.parse(compressArgs) as Item;
                        frame([{ functionCall: { id: `fcg_cmp_${idx}`, name: "compress", args } }]);
                        frame([], "STOP");
                    } else {
                        frame([{ text: reply }]);
                        frame([], "STOP");
                    }
                    res.end();
                    return;
                }
            }
        });
    });
}

// ---------------------------------------------------------------------------
// Client-side wire ops (fixed script).
// ---------------------------------------------------------------------------

function extractReply(wire: Wire, raw: string): string {
    let out = "";
    for (const block of raw.split("\n\n")) {
        const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
        if (!dataLine || dataLine.includes("[DONE]")) continue;
        try {
            if (wire === "responses") {
                const d = JSON.parse(dataLine.slice(5).trim()) as { type?: string; delta?: string };
                if (d.type === "response.output_text.delta" && d.delta) out += d.delta;
            } else if (wire === "chat") {
                const d = JSON.parse(dataLine.slice(5).trim()) as { choices?: Array<{ delta?: { content?: string } }> };
                const c = d.choices?.[0]?.delta?.content;
                if (typeof c === "string") out += c;
            } else if (wire === "anthropic") {
                const d = JSON.parse(dataLine.slice(5).trim()) as { delta?: { type?: string; text?: string } };
                if (d.delta?.type === "text_delta" && d.delta.text) out += d.delta.text;
            } else {
                const d = JSON.parse(dataLine.slice(5).trim()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
                for (const cand of d.candidates ?? []) for (const pt of cand.content?.parts ?? []) if (typeof pt.text === "string" && pt.thought !== true) out += pt.text;
            }
        } catch { /* ignore */ }
    }
    return out;
}

interface WireOps {
    initHistory: () => void;
    pushUser: (t: number) => void;
    pushAssistant: (t: number, reply: string) => void;
    pushToolPair: (t: number, result: string) => void;
    editMidHistory: () => void;
    payload: (url: string) => Item;
}

function makeOps(wire: Wire, hist: Item[]): WireOps {
    const SHELL_ARGS = (t: number): string => JSON.stringify({ command: `ls -la mod-${t}`, cwd: `/ws/${t}` });
    switch (wire) {
        case "responses":
            return {
                initHistory: () => undefined,
                pushUser: (t) => { hist.push({ type: "message", role: "user", content: `Turn ${t}: please analyze module ${t}. ` + FILLER(t, 5) }); },
                pushAssistant: (t, reply) => {
                    hist.push({ type: "reasoning", id: `rs_${t}`, encrypted_content: `enc_${t}_` + "x".repeat(200) });
                    hist.push({ type: "message", id: `msg_a${t}`, role: "assistant", content: reply });
                },
                pushToolPair: (t, result) => {
                    hist.push({ type: "function_call", id: `fc_t${t}`, call_id: `call_t${t}`, name: "shell", arguments: SHELL_ARGS(t), status: "completed" });
                    hist.push({ type: "function_call_output", id: `fco_t${t}`, call_id: `call_t${t}`, output: result });
                },
                editMidHistory: () => {
                    const u = hist.find((it) => it.type === "message" && it.role === "user" && typeof it.content === "string" && it.content.includes("Turn 2:")) as { content: string } | undefined;
                    if (u) u.content = u.content.replace("Turn 2:", `Turn 2 [${EDIT_SENTINEL}]:`);
                },
                payload: () => ({ model: MODEL_A, stream: true, instructions: "You are a coding agent operating in a sandbox.", tools: [{ type: "function", name: "shell", description: "run a shell command", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }], input: [...hist] }),
            };
        case "chat":
            return {
                initHistory: () => { hist.push({ role: "system", content: "You are a coding agent operating in a sandbox. Follow repo conventions strictly." }); },
                pushUser: (t) => { hist.push({ role: "user", content: `Turn ${t}: please analyze module ${t}. ` + FILLER(t, 5) }); },
                pushAssistant: (t, reply) => { hist.push({ role: "assistant", content: reply }); },
                pushToolPair: (t, result) => {
                    hist.push({ role: "assistant", content: null, tool_calls: [{ id: `call_t${t}`, type: "function", function: { name: "shell", arguments: SHELL_ARGS(t) } }] });
                    hist.push({ role: "tool", tool_call_id: `call_t${t}`, content: result });
                },
                editMidHistory: () => {
                    const u = hist.find((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Turn 2:")) as { content: string } | undefined;
                    if (u) u.content = u.content.replace("Turn 2:", `Turn 2 [${EDIT_SENTINEL}]:`);
                },
                payload: () => ({ model: MODEL_A, stream: true, messages: [...hist] }),
            };
        case "anthropic":
            return {
                initHistory: () => undefined,
                pushUser: (t) => { hist.push({ role: "user", content: `Turn ${t}: please analyze module ${t}. ` + FILLER(t, 5) }); },
                pushAssistant: (t, reply) => { hist.push({ role: "assistant", content: [{ type: "text", text: reply }] }); },
                pushToolPair: (t, result) => {
                    hist.push({ role: "assistant", content: [{ type: "text", text: "running a check" }, { type: "tool_use", id: `tu_${t}`, name: "shell", input: { command: `ls -la mod-${t}`, cwd: `/ws/${t}` } }] });
                    hist.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `tu_${t}`, content: result }] });
                },
                editMidHistory: () => {
                    const u = hist.find((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("Turn 2:")) as { content: string } | undefined;
                    if (u) u.content = u.content.replace("Turn 2:", `Turn 2 [${EDIT_SENTINEL}]:`);
                },
                payload: () => ({ model: MODEL_A, max_tokens: 1024, stream: true, system: "You are a test assistant.", messages: [...hist] }),
            };
        case "google":
            return {
                initHistory: () => undefined,
                pushUser: (t) => { hist.push({ role: "user", parts: [{ text: `Turn ${t}: please analyze module ${t}. ` + FILLER(t, 5) }] }); },
                pushAssistant: (t, reply) => { hist.push({ role: "model", parts: [{ text: reply }] }); },
                pushToolPair: (t, result) => {
                    hist.push({ role: "model", parts: [{ functionCall: { id: `fcg_${t}`, name: "shell", args: { command: `ls -la mod-${t}`, cwd: `/ws/${t}` } } }] });
                    hist.push({ role: "user", parts: [{ functionResponse: { name: "shell", response: { result } } }] });
                },
                editMidHistory: () => {
                    for (const c of hist) if (c.role === "user") for (const pt of asArr(c.parts)) {
                        const tx = pt.text as string | undefined;
                        if (typeof tx === "string" && tx.includes("Turn 2:")) { pt.text = tx.replace("Turn 2:", `Turn 2 [${EDIT_SENTINEL}]:`); return; }
                    }
                },
                payload: (url) => ({ model: url.split("/models/")[1]?.split(":")[0] ?? MODEL_A, contents: [...hist], systemInstruction: { parts: [{ text: "you are a test assistant" }] }, generationConfig: { maxOutputTokens: 4096 } }),
            };
    }
}

function urlForWire(wire: Wire, base: string, model = MODEL_A): string {
    return wire === "responses" ? `${base}/v1/responses`
        : wire === "chat" ? `${base}/v1/chat/completions`
        : wire === "anthropic" ? `${base}/v1/messages`
        : `${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`;
}

function listen(server: http.Server): Promise<void> {
    return once(server, "listening").then(() => undefined);
}

function closeServer(s: http.Server | undefined): Promise<void> {
    return s ? new Promise<void>((resolve, reject) => {
        s.closeAllConnections?.();
        s.close((e) => (e ? reject(e) : resolve()));
    }) : Promise.resolve();
}

function goldenProxyOptions(upstreamPort: number, ctx: number): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL_A]: { context: ctx } } } },
        modelContextLimit: ctx,
        kernelConfig: defaultConfig(ctx),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    };
}

/** Drive one wire and produce the golden record.
 *
 *  opts.storageUnified ("shadow"|"full") flips BILI_STORAGE_UNIFIED for the
 *  whole drive (storage-engine proof leg: the per-turn outbound digests and
 *  the final state digest must equal the legacy baseline's — storage mode is
 *  invisible on the wire). opts.reloadAfterEdit additionally simulates a
 *  process restart right after the mid-history edit: flush + close the
 *  store, reset the session pool, optionally drop the legacy file
 *  ("dropFile" — the unified index must be self-sufficient), then continue
 *  the conversation through a fresh SessionStore. */
// Scratch root for drive runs (#3147-B): workspace-local + gitignored, NOT
// os.tmpdir(). On Windows hosted runners %TEMP% is an AV/indexer hot path
// AND is shared by all c=4 test legs, so external locks on the golden tree
// have repeatedly outlasted the rmrf retry budget (~9.8s, #2908 family) and
// false-red'd the leg in cleanup. A cwd-relative dir sees none of that.
const SCRATCH_ROOT = path.resolve(process.cwd(), "tmp", "golden-drive");

/** Best-effort sweep of scratch dirs left by an aborted earlier run (> 6h
 *  old). Never touches live dirs, never throws. */
function sweepStaleScratch(): void {
    try {
        const cutoff = Date.now() - 6 * 60 * 60 * 1000;
        for (const entry of fs.readdirSync(SCRATCH_ROOT)) {
            const p = path.join(SCRATCH_ROOT, entry);
            try {
                if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
            } catch { /* locked or already gone — leave it */ }
        }
    } catch { /* root absent — nothing to sweep */ }
}
sweepStaleScratch();

interface DriveOpts {
    dumpStateTo?: string;
    storageUnified?: "shadow" | "full";
    reloadAfterEdit?: "keepFile" | "dropFile";
}

/** authority "kernel" (default): the kernel state is the rendering AND
 *  persistence authority (plane off) — the dumb client's mid-history edit
 *  must honestly re-enter the wire, and the persisted-state pin is the
 *  loaded session. authority "ledger" (#9439 eg-on corpus): the egress
 *  ledger is the authority (7439-5) — the swap serves ledger bytes at every
 *  paired slot so a dumb client's edit CANNOT re-enter, and the
 *  persisted-state pin is the ledger view itself. */
// Overload order matters (#9439 review F4): the LEDGER overload must come
// first — a non-fresh variable of type DriveOpts & { authority: "ledger" }
// also matches the kernel overload (extra props are assignable), and would
// silently type as GoldenRecord. Fresh literals resolve identically either
// way; putting the ledger overload first makes the resolution total.
export async function driveWire(wire: Wire, sessionId: string | undefined, opts: DriveOpts & { authority: "ledger" }): Promise<EgonGoldenRecord>;
export async function driveWire(wire: Wire, sessionId?: string, opts?: DriveOpts): Promise<GoldenRecord>;
export async function driveWire(wire: Wire, sessionId = `golden-${wire}`, opts: DriveOpts & { authority?: "kernel" | "ledger" } = {}): Promise<GoldenRecord | EgonGoldenRecord> {
    __goldenGuard();
    fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
    const tmp = fs.mkdtempSync(path.join(SCRATCH_ROOT, `${wire}-`));
    const sessionsDir = path.join(tmp, "sessions");
    const prevXdg = process.env.XDG_STATE_HOME;
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.XDG_STATE_HOME = tmp;
    if (opts.storageUnified) process.env.BILI_STORAGE_UNIFIED = opts.storageUnified;
    delete process.env.ACP_DUMP_BODY;
    const hist: Item[] = [];
    const ops = makeOps(wire, hist);
    const bodies: string[] = [];
    const state: JudgeState = { wire, bodies, turn: 0 };
    let folds = 0;
    let foldAt = -1;
    // #9439 eg-on: the responses wire serves INCREMENTAL delta tails under
    // the egress plane (#9382 wire-tail CONTINUE) — no single body ever
    // crosses THRESHOLD, so the per-body size gate never fires. A real
    // client accumulates context across responses, so under ledger
    // authority the judge accounts CUMULATIVE bytes and accumulates refs
    // (deduped, first occurrence wins) across every body it has seen.
    // Full-body wires are unaffected in outcome: their last body already
    // carried the full ref set, and the cumulative gate fires at the same
    // MIN_FOLD_T turn.
    const cum = { bytes: 0, refs: [] as string[] };
    const seen = new Set<string>();
    const shouldFold = (body: string, turn: number): boolean => {
        cum.bytes += Buffer.byteLength(body, "utf8");
        for (const r of parseRefIds(body)) if (!seen.has(r)) { seen.add(r); cum.refs.push(r); }
        if (opts.authority === "ledger") return folds === 0 && turn >= MIN_FOLD_T && cum.bytes > THRESHOLD;
        return folds === 0 && turn >= MIN_FOLD_T && Buffer.byteLength(body, "utf8") > THRESHOLD;
    };
    const foldArgs = (refs: string[]): string => {
        // #9460: cum.refs accumulates refs across every body the judge has seen,
        // but some later die — the anthropic wire merges consecutive assistant
        // messages, so a merged-away ref is no longer anchorable and the kernel
        // refuses a fold whose start is dead (danglingMessageRefs). Filter to the
        // refs still present in the current body — the live set — so the fold range
        // only cites anchorable refs. Full-body wires hold the whole conversation in
        // the current body, so the filtered live set is complete; delta-tail wires
        // (#9382 responses) serve only a short tail, so the filtered set is too
        // small to form a range (start=use[2], end=use[len-6] need len>=9) — fall
        // back to the accumulated cum.refs, which for those wires holds every live
        // ref (no merging) and is exactly the full history the fold should span.
        const live = opts.authority === "ledger" ? cum.refs.filter((r) => refs.includes(r)) : refs;
        const use = live.length >= 9 ? live : cum.refs;
        const start = use[2]!;
        const end = use[use.length - 6]!;
        return JSON.stringify({
            content: [{
                startId: start,
                endId: end,
                topic: "storage render golden fold",
                summary: `Golden fold covering ${start}..${end}: turns exercised the pipeline, builds stayed green, row markers unique per turn.`,
            }],
        });
    };
    let upstream: http.Server | undefined;
    let proxy: http.Server | undefined;
    let store: SessionStore | undefined;
    try {
        upstream = startJudgeUpstream(state, (b, t) => {
            if (shouldFold(b, t)) { folds++; foldAt = bodies.length; return true; }
            return false;
        }, foldArgs);
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const upstreamPort = (upstream.address() as { port: number }).port;
        store = new SessionStore({ dir: sessionsDir, debounceMs: 1, enabled: true });
        _setStoreForTest(store);
        setRegistryForTest({});
        proxy = await startServer(goldenProxyOptions(upstreamPort, 200_000));
        await listen(proxy);
        const proxyPort = (proxy.address() as { port: number }).port;
        const base = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}`;
        const url = urlForWire(wire, base);
        const post = async (t: number): Promise<string> => {
            const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-acp-session": sessionId }, body: JSON.stringify(ops.payload(url)) });
            if (!res.ok) throw new Error(`${wire} turn ${t}: HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
            return res.text();
        };
        const sendTurn = async (t: number): Promise<void> => {
            state.turn = t;
            ops.pushUser(t);
            const raw = await post(t);
            const reply = extractReply(wire, raw);
            if (reply.length === 0) throw new Error(`${wire} turn ${t}: empty reply`);
            ops.pushAssistant(t, reply);
            if (t % 2 === 0) ops.pushToolPair(t, TOOL_RESULT_OK(t));
        };

        ops.initHistory();
        // GROW until one fold fires and settles.
        let t = 0;
        let stampsAtFold: { threads: unknown; responses: unknown } | undefined;
        for (; t < GROW_TURNS; t++) {
            await sendTurn(t);
            if (folds === 1 && stampsAtFold === undefined) {
                // #9439: snapshot the moment the fold lands — the stamps are
                // consumed by the next turn's relay decision and cleared at
                // its res-done commit (handoff-response.ts), so the
                // end-of-drive read alone cannot prove they were ever set.
                stampsAtFold = {
                    threads: store!.getSessionExt(sessionId, THREADS_REANCHOR_KEY),
                    responses: store!.getSessionExt(sessionId, RESPONSES_REANCHOR_KEY),
                };
            }
            if (folds > 0 && bodies.length - foldAt > SETTLE_TURNS) break;
        }
        if (folds === 0) throw new Error(`${wire}: fold never fired within ${GROW_TURNS} turns`);
        // EDIT: mid-history edit. Where it lands depends on who owns the
        // wire: kernel-authority runs (default, plane off) pin the re-enter
        // contract — the edited original must honestly reach the wire;
        // ledger-authority runs (#9439 eg-on corpus) pin the 7439-5
        // contract — the swap serves ledger bytes at every paired slot, so
        // a dumb client's edit CANNOT re-enter (its resend reads as an echo
        // of the server's conversation, egress-lane-io.ts:538), and the
        // corpus pins the served bytes exactly.
        ops.editMidHistory();
        await sendTurn(t + 1);
        const editedAt = bodies.length - 1;
        const editedBody = bodies[editedAt]!;
        if (opts.authority === "ledger") {
            if (editedBody.includes(EDIT_SENTINEL)) throw new Error(`${wire}: edited original re-entered the wire — ledger-authority leak (7439-5)`);
        } else if (!editedBody.includes(EDIT_SENTINEL)) {
            throw new Error(`${wire}: edited original did not re-enter the wire`);
        }
        if (opts.reloadAfterEdit) {
            // Storage-engine proof leg (#2690 read path): restart the process's
            // storage mid-conversation. flushAllSessions mirrors the graceful
            // SIGTERM path; _resetSessionsForTest drops the resident pool so
            // the next request re-hydrates via loadSync (unified-first in full
            // mode). "dropFile" goes one step further: with the legacy file
            // gone the load can ONLY come from index.db — if that leg still
            // produces identical wire bytes, the index is self-sufficient.
            await flushAllSessions();
            _resetSessionsForTest();
            store!.cancelAll();
            store!.closeQuietly();
            if (opts.reloadAfterEdit === "dropFile") {
                for (const f of fs.readdirSync(sessionsDir, { recursive: true })) {
                    const fp = path.join(sessionsDir, f as string);
                    if (fs.statSync(fp).isFile() && (f as string).endsWith(".json") && !fs.existsSync(fp + ".tmp")) fs.rmSync(fp, { force: true });
                }
            }
            store = new SessionStore({ dir: sessionsDir, debounceMs: 1, enabled: true });
            _setStoreForTest(store);
        }
        // Post-edit growth: 2 trailing turns. Also load-bearing for the
        // STATE digest: the persist layer does not reliably write the final
        // turn's mutations on their own (missing final markDirty — #2671
        // defect ② family, hotfix candidate); production papers over it via
        // the NEXT request's save, and this script exercises exactly that.
        await sendTurn(t + 2);
        await sendTurn(t + 3);
        const postEdit = bodies[bodies.length - 1]!;
        if (opts.authority === "ledger") {
            // #9439 eg-on: delta-tail wires (#9382) serve only NEW items —
            // the carrier was served exactly once (the fold round) and later
            // tails never re-serve it. "Summary retained" under ledger mode
            // therefore means the carrier was served at least once across
            // all served bodies; durable retention is pinned by the corpus
            // (ledgerShape.carriers === 1, golden-storage-render-egon.test).
            // Full-body wires pass the same check via their last body.
            if (!bodies.some((b) => b.includes(SUMMARY_MARKER))) throw new Error(`${wire}: summary carrier was never served — the fold round lost it`);
        } else if (!postEdit.includes(SUMMARY_MARKER)) throw new Error(`${wire}: post-edit growth lost the summary carrier`);

        const turns = bodies.map((b, i) => {
            const cb = canonicalBody(b);
            return { i, sha: sha256(cb), bytes: Buffer.byteLength(b, "utf8"), shaCiteNorm: sha256(canonicalBody(citeNormBody(b))) };
        });
        const summaryFrom = bodies.findIndex((b) => b.includes(SUMMARY_MARKER));
        if (opts.authority === "ledger") {
            // #9439 eg-on corpus: under ledger authority the persisted state IS
            // the egress ledger — egress-authority sessions deliberately land
            // no loadable sessions row (persist.ts egressProjectionFrozen: the
            // per-turn unified-index ingest is frozen; the identity-consolidate
            // restart leg pins loadAsync(sid) === null), so the corpus pins the
            // ledger view itself. ts (first-observed wall clock, #7577 D3) is
            // ephemeral and stripped from every digest; bytes ride separately
            // so a content-only drift localizes to viewBytes.
            // Read BEFORE the flush: ledger writes are synchronous on the
            // record leg (node:sqlite, record-before-serve), and flushAll
            // CLOSES the sidecar afterwards (persist.ts flushAll:
            // this.shadow?.close()) — reading after it would hit the closed
            // handle. The ledger the next process reads is this same view.
            const ust = store!.egressOpLogStore();
            if (!ust) throw new Error(`${wire}: no unified store under ledger authority`);
            const view = ust.egressStateView(sessionId);
            if (view.length === 0) throw new Error(`${wire}: ledger view empty after the drive`);
            if (view.some((r) => r.bytes.includes(EDIT_SENTINEL))) throw new Error(`${wire}: edited original reached the ledger — ledger-authority leak (7439-5)`);
            const normLedger = (v: unknown): string =>
                (JSON.stringify(canonicalize(sortObjectKeys(v))) ?? "null")
                    .replace(STAMP_ATTR_RE, "").replace(STAMP_SPAN_RE, "").replace(FOLDED_AT_RE, "")
                    .replace(/"bd":"[0-9a-f]{64}"/g, '"bd":"<BD>"')
                    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
                    .split(JSON.stringify(sessionId).slice(1, -1)).join("<SID>");
            const stripTs = view.map(({ ts: _ts, ...rest }) => rest);
            const ledgerStateDigest = sha256(normLedger(stripTs));
            const ledgerShape = {
                rows: view.length,
                maxRid: ust.egressStateMaxRid(sessionId),
                maxSeq: ust.egressStateMaxSeq(sessionId),
                systemRows: view.filter((r) => r.rid === 0).length,
                carriers: view.filter((r) => r.type === "acp_summary").length,
            };
            // #9439 (owner): pin the DB-side fold contract, not just the
            // materialized view — the D retirements the fold wrote into
            // egress_flow, the summary-carrier I op, the fold event in
            // egress_usage, the block lifecycle rows, the materialized
            // block state, and the re-anchor stamps.
            const flowOps = ust.egressFlowOps(sessionId);
            const usageRows = ust.egressUsageRows(sessionId);
            const blockFlow = ust.egressBlockFlowOps(sessionId);
            const blockStateRows = ust.egressBlockStateRows(sessionId);
            const countByType = (rows: readonly { rowType: string }[]): { I: number; D: number; U: number } => ({
                I: rows.filter((r) => r.rowType === "I").length,
                D: rows.filter((r) => r.rowType === "D").length,
                U: rows.filter((r) => r.rowType === "U").length,
            });
            const dbShape = {
                flowOps: countByType(flowOps),
                carrierOps: flowOps.filter((r) => r.rowType === "I" && r.type === "acp_summary").map((r) => r.rid as number),
                dOps: flowOps.filter((r) => r.rowType === "D").map((r) => ({ opSeq: r.opSeq, rid: r.rid })),
                foldEvents: usageRows.filter((r) => r.rowType === "F").length,
                blockFlowOps: countByType(blockFlow),
                blockState: blockStateRows.map((r) => ({ pos: r.pos, blockId: r.blockId })),
                stampsAtFold: stampsAtFold!,
                stampsFinal: {
                    threads: ust.getSessionExt(sessionId, THREADS_REANCHOR_KEY),
                    responses: ust.getSessionExt(sessionId, RESPONSES_REANCHOR_KEY),
                },
            };
            if (opts.dumpStateTo) fs.writeFileSync(opts.dumpStateTo, JSON.stringify({ ledgerView: view, flowOps, blockState: blockStateRows }, null, 1));
            return {
                wire,
                turns,
                foldAt,
                editedAt,
                summaryFrom,
                stateDigest: ledgerStateDigest,
                sectionDigests: {
                    viewShape: sha256(normLedger(stripTs.map(({ bytes: _b, ...rest }) => rest))).slice(0, 16),
                    viewBytes: sha256(normLedger(view.map((r) => r.bytes))).slice(0, 16),
                    ledgerMeta: sha256(normLedger({ rows: ledgerShape.rows, maxRid: ledgerShape.maxRid, maxSeq: ledgerShape.maxSeq })).slice(0, 16),
                    dbShape: sha256(normLedger(dbShape)).slice(0, 16),
                },
                ledgerShape,
                dbShape,
            };
        }
        // Final persisted session → digest. Take the REAL graceful-shutdown
        // path (SIGTERM → flushAllSessions) instead of polling: the debounced
        // writers otherwise race the read, and the LAST turn's state can
        // simply never hit disk inside the window — a snapshot that depends
        // on which debounce window won is not a golden, it is a coin flip
        // (write-side races are #2671 defect ②, pinned separately).
        await flushAllSessions();
        const session = store.loadSync(sessionId);
        if (!session) throw new Error(`${wire}: session not persisted`);
        // #3113: pin logical content, not serialization order. canonicalize()
        // is shared runtime code (src/storage/canonical.ts) and keeps insertion
        // order, so a harmless field-reorder commit (#3093) red all four
        // goldens. Deep-sort object keys harness-side only; array order is
        // preserved (foldAnchorOrder & co are ordered contracts).

        const lastView = JSON.stringify(canonicalize(sortObjectKeys({
            state: session.state,
            blockContents: [...session.blockContents.entries()],
            stats: session.stats,
            metadata: session.metadata,
        })))
            // Ephemeral environment, not contract: the judge upstream's
            // ephemeral port and this drive's session id appear inside ledger
            // lines / stats origins. Normalize before hashing.
            .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
            .replace(STAMP_ATTR_RE, "").replace(STAMP_SPAN_RE, "").replace(FOLDED_AT_RE, "")
            // #4313: cacheLedger.bd hashes wire bytes that now carry stamped
            // display strings — wall-clock-entangled, not contract; mask it.
            .replace(/"bd":"[0-9a-f]{64}"/g, '"bd":"<BD>"');
        const stateDigest = sha256(lastView);
        // #4316 PR3/3: parallel digest modulo the one-time ledger alignment —
        // cross-mode proofs compare states that may differ only in ref numbering.
        const stateDigestAligned = sha256(
            JSON.stringify(canonicalize(sortObjectKeys(stripOneTimeAlignment({
                state: session.state,
                blockContents: [...session.blockContents.entries()],
                stats: session.stats,
                metadata: session.metadata,
            }))))
                .replace(/127\.0\.0\.1:\d+/g, "127.0.0\.1:<PORT>")
                .split(JSON.stringify(sessionId).slice(1, -1)).join("<SID>")
                .replace(STAMP_ATTR_RE, "").replace(STAMP_SPAN_RE, "").replace(FOLDED_AT_RE, "")
                .replace(/"bd":"[0-9a-f]{64}"/g, '"bd":"<BD>"'),
        );
        // Localization aid for cross-machine digest drift: per-section and
        // per-top-level-state-key digests under the SAME normalization, so a
        // CI failure message pinpoints the divergent subtree without needing
        // the golden to carry the full view.
        const norm = (v: unknown) =>
            (JSON.stringify(canonicalize(sortObjectKeys(v))) ?? "null")
                .replace(STAMP_ATTR_RE, "").replace(STAMP_SPAN_RE, "").replace(FOLDED_AT_RE, "")
                .replace(/"bd":"[0-9a-f]{64}"/g, '"bd":"<BD>"')
                .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<PORT>")
                .split(JSON.stringify(sessionId).slice(1, -1)).join("<SID>");
        const sectionDigests = {
            state: sha256(norm(session.state)).slice(0, 16),
            blockContents: sha256(norm([...session.blockContents.entries()])).slice(0, 16),
            stats: sha256(norm(session.stats)).slice(0, 16),
            metadata: sha256(norm(session.metadata)).slice(0, 16),
        };
        const stateKeyDigests: Record<string, string> = {};
        for (const [k, v] of Object.entries(session.state as unknown as Record<string, unknown>)) {
            stateKeyDigests[k] = sha256(norm(v)).slice(0, 16);
        }
        if (opts.dumpStateTo) fs.writeFileSync(opts.dumpStateTo, JSON.stringify(JSON.parse(lastView), null, 1));
        const st = session.state as { messageRefs?: { byRaw?: Record<string, string>; byRef?: Record<string, string> }, blocks?: Array<{ blockId: string; active: boolean; effectiveMessageIds?: string[] }>, deadRefs?: string[] };
        const active = st.blocks?.filter((b) => b.active) ?? [];
        return {
            wire,
            turns,
            foldAt,
            editedAt,
            summaryFrom,
            stateDigest,
            stateDigestAligned,
            sectionDigests,
            stateKeyDigests,
            stateShape: {
                refs: Object.keys(st.messageRefs?.byRaw ?? {}).length,
                blocks: st.blocks?.length ?? 0,
                activeBlocks: active.length,
                deadRefs: st.deadRefs?.length ?? 0,
                blockContents: session.blockContents.size,
                coveredRefSample: active[0]?.effectiveMessageIds?.slice(0, 8) ?? [],
            },
        };
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
        _resetSessionsForTest();
        if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdg;
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        // Kill the in-process re-creators BEFORE rmrf (#3147-B root cause):
        // startServer configures the tee logger unconditionally and its file
        // stream targets tmp/billion-context/bili.log for the process life —
        // after deletion any later log line makes getStream() detect the
        // orphaned inode and REOPEN the deleted path, resurrecting the tree
        // mid-rmrf (the #1646/#1910 ENOTEMPTY/EBUSY race class). The detach
        // + target-clear below are synchronous, so no interleaving window.
        // The 1ms-debounced store writer races the same way (recreating
        // sessions/<provider>/ after the final flush).
        try { store?.cancelAll(); } catch { /* no store on early-exit paths */ }
        void closeLogger();
        configureLogger("off");
        // Cleanup is best-effort (#3147-B): every assertion has already run by
        // now, so an external lock outlasting the rmrf ladder must not turn a
        // green run red. Leftovers are inert gitignored scratch — the next
        // process importing this module sweeps ones > 6h old.
        try {
            rmrf(tmp);
        } catch (err) {
            console.warn(`[golden-storage-drive] leftover scratch ${tmp} (cleanup failed: ${(err as Error).message})`);
        }
    }
}
