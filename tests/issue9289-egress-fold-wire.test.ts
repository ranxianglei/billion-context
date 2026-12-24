// #9289: multi-turn egress session — wire visibility after a fold.
//
// The bug (symptom A, over-visible): a stateless client resends its FULL history
// after a fold; the rows the fold retired have no live view row to pair against, so
// they used to pass through the egress "swap" as fresh and re-enter the outbound
// wire with NEW refs (the folded content leaks back, the preserved tail is
// duplicated). The fix REMOVED the pairing/passthrough path entirely
// (resolveEgressAuthority): the incremental arm — the client echoes the server-issued
// rid anchor — is the only warm-turn reconciliation, cold start boots from the client
// core, and a warm turn whose resend carries NO rid anchor against a non-empty ledger
// now FAILS LOUD (IncrementalResendError -> 500, x-bili-egress: incremental) per rule
// 0. The silent re-record leak path is gone.
//
// Symptom B (under-visible) is fixed separately in the durable classifiers
// (durable-message-guards semanticText: they classify the citation-free body, so a
// mid-history durable baseline keeps its BLOCKED stamp through the fold-replay path,
// where the row carries the recorder's leading citation tag).
//
// The issue2481/issue2447 rigs run WITHOUT an op-log (BILI_PERSIST=0,
// SessionStore({enabled:false})) — the egress authority seam is skipped entirely.
// This rig runs the scenarios with a LIVE unified store so the seam is armed.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { getSession, _resetSessionsForTest } from "../src/session.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";

const MODEL = "gpt-test";
const MAIN_SYSTEM = "You are DeepSeek Harness, the main coding agent.";

// #2481 runtime-context snapshot (verbatim from the report):
const RT_MSG = `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.

Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.

Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set \`sandbox_permissions\`). `;

// #2447 workspace-instructions baseline:
const RULE_MARKER = "$HOME/.agents/rules/web-access-rules/web-access-rules.md";
const INSTR_MSG = `<system-reminder>
Instructions from: ~/.dsh/AGENTS.md

## 规则
- 每次访问网页前必须先读取 ${RULE_MARKER}
- always run lint before committing

Instructions from: AGENTS.md

## 项目约定
- 提交信息使用中文
</system-reminder> `;

function filler(tag: string): string {
    return `${tag}-` + "z".repeat(900);
}

type Rig = { proxyPort: number; upstreamPort: number; proxy: http.Server; upstream: http.Server; bodies: string[]; store: SessionStore };

async function startRig(tag: string): Promise<Rig> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bili-9289-${tag}-`));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
    setLogCapture(() => {});

    setRegistryForTest({});
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present (the seam must be armed for this repro)");

    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        let b = "";
        req.on("data", (c: Buffer) => (b += c.toString("utf8")));
        req.on("end", () => {
            bodies.push(b);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _resetPluginStateForTest();
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: {} },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000, {
            preserveRecentMessages: 3,
            preserveRecentTokens: 0,
            compress: { minCompressRange: 500, maxSummaryLength: 20_000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    return { proxyPort: (proxy.address() as { port: number }).port, upstreamPort, proxy, upstream, bodies, store };
}

async function closeRig(rig: Rig): Promise<void> {
    rig.store.closeQuietly();
    rig.proxy.close();
    rig.proxy.closeIdleConnections?.();
    await once(rig.proxy, "close");
    rig.upstream.close();
    rig.upstream.closeIdleConnections?.();
    await once(rig.upstream, "close");
    setLogCapture(null);
}

function parseRefIds(body: string): string[] {
    let messages: Array<{ role?: string; content?: unknown }> = [];
    try {
        messages = (JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
    } catch {
        return [];
    }
    const text = messages
        .filter((m) => m.role !== "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
    const ids: string[] = [];
    const re = /<(?:acp|dcp-message-id)[^>]*>\s*(m\d+)\s*<\/(?:acp|dcp-message-id)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) ids.push(m[1]!);
    return ids;
}

function countOccurrences(haystack: string, needle: string): number {
    let count = 0;
    let idx = haystack.indexOf(needle);
    while (idx !== -1) { count++; idx = haystack.indexOf(needle, idx + needle.length); }
    return count;
}

// Cold start: an empty ledger boots from the client core and records it (no anchor
// required — there is nothing to reconcile against yet).
test("#9289-A: cold start boots and records the client core", { timeout: 120_000 }, async () => {
    const rig = await startRig("cold");
    try {
        const conv = "i9289-cold";
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        const msgs = [{ role: "user", content: filler("F1") }, { role: "assistant", content: filler("A1") }];
        const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...msgs] }) });
        assert.equal(r.status, 200, `cold-start turn -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.ok(refIds.length >= 1, `cold start must assign refs, got ${refIds.length}`);
    } finally {
        await closeRig(rig);
    }
});

// The leak path is gone: once the ledger is non-empty, a warm resend that carries NO
// rid anchor can no longer be silently re-paired/re-recorded. It fails loud (rule 0)
// and — critically — NOTHING leaks onto the wire: the folded/resend content is not
// re-emitted, the client gets a 500 it must handle, not a corrupted context.
test("#9289-A: a warm full resend with no rid anchor fails loud and leaks nothing", { timeout: 120_000 }, async () => {
    const rig = await startRig("loudfail");
    try {
        const conv = "i9289-loudfail";
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        const post = (messages: Array<{ role: string; content: string }>) =>
            fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });
        // Turn 1 (cold start) populates the ledger so turn 2 is a WARM turn.
        const r1 = await post([{ role: "user", content: filler("F1") }, { role: "assistant", content: filler("A1") }]);
        assert.equal(r1.status, 200, `turn 1 -> ${r1.status}`);
        await r1.text();
        // Turn 2: a full-history resend with NO rid anchor against a non-empty ledger.
        const fullResend = [
            { role: "user", content: filler("F1") }, { role: "assistant", content: filler("A1") },
            { role: "user", content: RT_MSG }, { role: "assistant", content: filler("A2") },
            { role: "user", content: filler("F3") }, { role: "assistant", content: filler("A3") },
            { role: "user", content: filler("F4") }, { role: "assistant", content: filler("A4") },
            { role: "user", content: filler("F5") }, { role: "assistant", content: filler("A5") },
            { role: "user", content: filler("F6") }, { role: "assistant", content: filler("A6") },
            { role: "user", content: filler("F7") }, { role: "assistant", content: filler("A7") },
            { role: "user", content: filler("F8") },
        ];
        const r2 = await post(fullResend);
        const body = await r2.text();
        assert.equal(r2.status, 500, `warm anchor-less resend must fail loud, got ${r2.status}`);
        assert.equal(r2.headers.get("x-bili-egress"), "incremental", "the failure must be tagged as the incremental-arm rejection");
        assert.ok(/egress_incremental_failed/.test(body), `body must carry the incremental failure type, got: ${body.slice(0, 300)}`);
        // No leak: the rejected warm resend must NEVER reach the upstream. The
        // egress seam rejects it (500) before any forwarding, so the mock upstream
        // — which stands in for the model — sees only turn 1. (Asserting on the 500
        // error body would be vacuous: it is JSON {error:{message,type}} and can
        // never carry conversation content; the request count is what actually
        // proves "nothing leaks onto the wire".)
        assert.equal(rig.bodies.length, 1, `the rejected warm resend must never reach the upstream (only turn 1 booked), got ${rig.bodies.length} upstream requests`);
    } finally {
        await closeRig(rig);
    }
});

// Symptom B: a durable carrier that arrives MID-history must keep its BLOCKED stamp
// through a fold. The fold-replay path hands the kernel the flow rows, which carry
// the recorder's leading citation tag; the durable classifier must see the citation-
// free body (semanticText) so the baseline is still recognized as protected and is
// never migrated to a foldable ref. Asserted at the mechanism level (live session
// state) — the BLOCKED stamp survives the compress tool call.
test("#9289-B: a mid-history durable baseline keeps its BLOCKED stamp through a fold", { timeout: 120_000 }, async () => {
    const rig = await startRig("symB");
    try {
        const conv = "i9289-symB";
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        // A SINGLE cold-start turn carries the whole history (empty ledger ->
        // bootstrap, so no anchor is required). The durable baseline (INSTR_MSG) sits
        // mid-history; it is protected at assignment (BLOCKED) on this turn.
        const fullHistory = [
            { role: "user", content: filler("F1") }, { role: "assistant", content: filler("A1") },
            { role: "user", content: INSTR_MSG }, { role: "assistant", content: filler("A2") },
            { role: "user", content: filler("F3") }, { role: "assistant", content: filler("A3") },
            { role: "user", content: filler("F4") }, { role: "assistant", content: filler("A4") },
            { role: "user", content: filler("F5") }, { role: "assistant", content: filler("A5") },
            { role: "user", content: filler("F6") }, { role: "assistant", content: filler("A6") },
            { role: "user", content: filler("F7") }, { role: "assistant", content: filler("A7") },
            { role: "user", content: filler("F8") }, { role: "assistant", content: filler("A8") },
        ];
        const r1 = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...fullHistory] }) });
        const r1Text = await r1.text();
        if (r1.status !== 200) console.error("SYM-B COLD-START FAIL", r1.status, r1Text.slice(0, 600));
        assert.equal(r1.status, 200, `cold-start full-history turn -> ${r1.status}`);
        // The baseline must be protected (BLOCKED) right after assignment.
        const sBefore = getSession(conv);
        const blockedBefore = !!sBefore && Object.entries(sBefore.state.messageRefs.byRaw).filter(([, ref]) => ref === "BLOCKED");
        assert.ok(blockedBefore.length >= 1, `the durable baseline must be BLOCKED at assignment, got ${JSON.stringify(blockedBefore)}`);
        // Fold: compress covers the middle (refIds[0]..refIds[len-4]) — the baseline
        // (mid-history) is inside the covered range. The fold-replay path is where the
        // citation-tag prefix used to defeat the classifier and migrate the stamp.
        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.ok(refIds.length >= 10, `expected >= 10 tagged messages, got ${refIds.length}`);
        const toolRes = await fetch(`http://127.0.0.1:${rig.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: conv,
                tool: "compress",
                args: {
                    topic: "9289 fold",
                    content: [{ startId: refIds[0], endId: refIds[refIds.length - 4], topic: "9289 fold", summary: "9289 fold summary: filler turns F1..F8 were discussed and consumed; the durable baseline survived this range." }],
                },
            }),
        });
        const toolJson = (await toolRes.json()) as Record<string, unknown>;
        assert.ok(toolRes.status === 200 && toolJson.ok === true, `compress must succeed: HTTP ${toolRes.status} ${JSON.stringify(toolJson).slice(0, 400)}`);
        // Mechanism-level assertion: the BLOCKED stamp SURVIVED the fold (never
        // migrated to a foldable ref). This is the exact failure the semanticText fix
        // prevents — pre-fix the replay path saw the citation-tagged body, the
        // classifier's frame check failed, and BLOCKED migrated to mNNNNN.
        const sAfter = getSession(conv);
        const blockedAfter = !!sAfter && Object.entries(sAfter.state.messageRefs.byRaw).filter(([, ref]) => ref === "BLOCKED");
        assert.ok(blockedAfter.length >= 1, `the durable baseline must keep its BLOCKED stamp through the fold (symptom B), got ${JSON.stringify(blockedAfter)}`);
    } finally {
        await closeRig(rig);
    }
});
