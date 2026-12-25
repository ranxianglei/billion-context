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
const LOGS: Array<{ level: string; msg: string }> = [];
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
    setLogCapture((level, msg) => LOGS.push({ level, msg }));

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


// ===================== #9289 ANCHOR EXPERIMENT (the "stone hammer") =====================
// Question from the user: does the dsh lane actually EMIT the wire anchor, and does a
// client that ECHOES it take the incremental path (no leak, no 500)? This settles whether
// symptom A (the leak) is a real production bug or a test-construction artifact.
test("#9289-EXP: the dsh reply carries a wire anchor; an anchor-echoing client takes the incremental path (200), an anchor-less warm resend fails loud (500)", { timeout: 120_000 }, async () => {
    const rig = await startRig("anchor-exp");
    try {
        const conv = "i9289-anchor-exp";
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        const post = (messages: Array<{ role: string; content: string }>) =>
            fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });

        // ---- Turn 1: cold start. The server books the reply and APPENDS a wire anchor.
        const r1 = await post([{ role: "user", content: filler("F1") }]);
        const r1Body = await r1.text();
        assert.equal(r1.status, 200, `turn 1 -> ${r1.status}: ${r1Body.slice(0, 300)}`);
        const r1Json = JSON.parse(r1Body) as { choices?: Array<{ message?: { content?: unknown } }> };
        const assistantContent = (r1Json.choices?.[0]?.message?.content as string) ?? "";
        console.error("[EXP] T1 assistant content =", JSON.stringify(assistantContent));
        console.error("[EXP] LOGS (anchor/egress/error/warn):");
        for (const l of LOGS) if (/anchor|egress|persist|fail|error/i.test(l.msg) || l.level === "error" || l.level === "warn") console.error("   LOG", `[${l.level}]`, l.msg.slice(0, 400));
        const anchorMatch = assistantContent.match(/<bili-anchor rid="(\d+)"><\/bili-anchor>/);
        assert.ok(anchorMatch,
            `THE DSMH: the dsh reply MUST carry a wire anchor for the client to echo. content=${JSON.stringify(assistantContent).slice(0, 300)}`);
        console.error("[EXP] ANCHOR rid =", anchorMatch![1]);

        // ---- Turn 2: WARM, anchor ECHOED. The conversation includes the server's previous
        // reply (which carries the anchor) — exactly what a real #9051 client does. This MUST
        // take the incremental path and succeed (200). No leak, no 500.
        const r2 = await post([
            { role: "user", content: filler("F1") },
            { role: "assistant", content: assistantContent },
            { role: "user", content: filler("F2") },
        ]);
        const r2Body = await r2.text();
        console.error("[EXP] T2 (anchor echoed) status =", r2.status, "x-bili-egress =", r2.headers.get("x-bili-egress"));
        console.error("[EXP] T2 body =", r2Body.slice(0, 300));
        assert.equal(r2.status, 200,
            `anchor-echoing warm turn MUST succeed via the incremental path, got ${r2.status}: ${r2Body.slice(0, 300)}`);

        // ---- Turn 3 (contrast): WARM, anchor NOT echoed. Per rule 0 this fails loud (500),
        // it does NOT silently re-pair/leak. (This is the path my original repro accidentally
        // took — proving the leak was the no-anchor case, now a loud failure.)
        const r3 = await post([
            { role: "user", content: filler("F1") },
            { role: "assistant", content: "ok" },
            { role: "user", content: filler("F3") },
        ]);
        const r3Body = await r3.text();
        console.error("[EXP] T3 (anchor-less) status =", r3.status, "x-bili-egress =", r3.headers.get("x-bili-egress"));
        assert.equal(r3.status, 500, `warm anchor-less resend must fail loud, got ${r3.status}`);
        assert.equal(r3.headers.get("x-bili-egress"), "incremental");
        console.error("[EXP] RESULT: anchor emitted + echoed => 200 (incremental); anchor-less warm => 500 (loud). The leak was the no-anchor case.");
    } finally {
        await closeRig(rig);
    }
});
