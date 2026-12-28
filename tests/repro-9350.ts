// #9350 repro probe: egress session, anchor-less full-history warm resend.
// T1 cold (books user F1 + captured reply). T2 resends the FULL history with
// the anchor stripped from the echoed assistant content. Observations:
//  - T2 status + upstream-received body (exit bytes)
//  - egress_flow rows before/after T2 (duplicate booking?)
//  - invariant-judge verdicts (I1 mid-history-rewrite?)
//  - probeIncrResend result for T2's body
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { probeIncrResend } from "../src/server/egress-incremental.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_9350_DEBUG = "1";

const MODEL = "gpt-test";
const MAIN_SYSTEM = "You are DeepSeek Harness, the main coding agent.";
const CONV = "s9350-repro";
function filler(tag: string): string { return tag + "-" + "z".repeat(900); }

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9350-repro-"));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
const logLines: Array<{ level: string; msg: string }> = [];
setLogCapture((level, msg) => logLines.push({ level, msg }));

setRegistryForTest({});
const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
_setStoreForTest(store);
const st = store.egressOpLogStore()!;
if (!st) throw new Error("no egress op-log store");

const bodies: string[] = [];
const upstream = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c: Buffer) => (b += c.toString("utf8")));
    req.on("end", () => {
        bodies.push(b);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            id: "chatcmpl-1", object: "chat.completion",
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
    port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
    routes: { [`http://127.0.0.1:${upstreamPort}`]: {} },
    modelContextLimit: 200_000,
    kernelConfig: defaultConfig(200_000, {
        preserveRecentMessages: 3, preserveRecentTokens: 0,
        compress: { minCompressRange: 500, maxSummaryLength: 20_000, minSummaryLength: 50 },
    }),
    compress: { injectTool: true, injectNudge: false },
    promptCache: { routing: "auto" },
    sessionHeader: "x-acp-session",
    log: false, debug: false, passthrough: false, autoUpdate: false,
    compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
    autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false,
    releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
} as ProxyOptions);
await once(proxy, "listening");
const proxyPort = (proxy.address() as { port: number }).port;

const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-bili-plugin": "dsh",
    "x-bili-plugin-conversation": CONV,
    "x-acp-session": CONV,
};
const post = (messages: Array<{ role: string; content: string }>) =>
    fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });

function dumpView(label: string): void {
    const rows = st.egressStateView(CONV) ?? [];
    console.log(`--- ${label}: egressStateView rows=${rows.length} maxSeq=${st.egressStateMaxSeq(CONV)}`);
    for (const r of rows) {
        console.log(`    row ${JSON.stringify(r)}`);
    }
}

// ---- T1: cold turn ----
const r1 = await post([{ role: "user", content: filler("F1") }]);
const body1 = await r1.text();
console.log(`T1 status=${r1.status}`);
if (r1.status !== 200) { console.log("T1 body:", body1.slice(0, 500)); process.exit(1); }
const json1 = JSON.parse(body1) as { choices?: Array<{ message?: { content?: unknown } }> };
const content1 = (json1.choices?.[0]?.message?.content as string) ?? "";
console.log(`T1 reply content=${JSON.stringify(content1)}`);
const anchorMatch = content1.match(/<bili-anchor rid="(\d+)"><\/bili-anchor>/);
console.log(`T1 anchor=${anchorMatch ? anchorMatch[0] : "NONE"}`);
dumpView("after T1");

// ---- T2: anchor-less full resend ----
const echoed = anchorMatch ? content1.replace(/<bili-anchor rid="\d+"><\/bili-anchor>/g, "") : content1;
console.log(`T2 echoed assistant content=${JSON.stringify(echoed.slice(0, 120))}`);
const t2Body = JSON.stringify({
    model: MODEL, max_tokens: 64_000,
    messages: [{ role: "system", content: MAIN_SYSTEM },
        { role: "user", content: filler("F1") },
        { role: "assistant", content: echoed },
        { role: "user", content: filler("F2") }],
});
const probe = probeIncrResend({
    gate: { protocol: "openai", hasIdentity: true, pfOwned: false, responsesCompact: false },
    bodyText: t2Body, gateOn: true,
});
console.log(`T2 probeIncrResend=${probe === null ? "null (gate miss → full parse)" : JSON.stringify(probe.hit)}`);
const r2 = await post2(t2Body);
async function post2(bodyText: string) {
    return fetch(url, { method: "POST", headers, body: bodyText });
}
const body2 = await r2.text();
console.log(`T2 status=${r2.status}`);
if (r2.status !== 200) console.log("T2 body:", body2.slice(0, 800));
dumpView("after T2");

// ---- T3: another anchor-less full resend (client history now holds the T2 reply too) ----
const json2 = JSON.parse(body2) as { choices?: Array<{ message?: { content?: unknown } }> };
const content2 = (json2.choices?.[0]?.message?.content as string) ?? "";
const echoed2 = content2.replace(/<bili-anchor rid="\d+"><\/bili-anchor>/g, "");
console.log(`T3 reply-of-T2 content=${JSON.stringify(echoed2.slice(0, 120))}`);
const r3 = await fetch(url, { method: "POST", headers, body: JSON.stringify({
    model: MODEL, max_tokens: 64_000,
    messages: [{ role: "system", content: MAIN_SYSTEM },
        { role: "user", content: filler("F1") },
        { role: "assistant", content: echoed },
        { role: "user", content: filler("F2") },
        { role: "assistant", content: echoed2 },
        { role: "user", content: filler("F3") }],
}) });
console.log(`T3 status=${r3.status}`);
if (r3.status !== 200) console.log("T3 body:", (await r3.text()).slice(0, 500));
dumpView("after T3");

// ---- raw upstream bytes for EVERY turn (content dumped RAW, not String()) ----
for (let bi = 0; bi < bodies.length; bi++) {
    try {
        const ej = JSON.parse(bodies[bi]) as { messages?: Array<{ role?: string; content?: unknown }> };
        console.log(`--- upstream body #${bi} (${(ej.messages ?? []).length} msgs):`);
        for (const m of ej.messages ?? []) {
            const c = m.content;
            const shown = typeof c === "string" ? c.slice(0, 60) : JSON.stringify(c).slice(0, 120);
            console.log(`    role=${m.role} contentType=${Array.isArray(c) ? "ARRAY" : typeof c} content=${JSON.stringify(shown)}`);
        }
    } catch { console.log(`body #${bi} unparseable:`, bodies[bi].slice(0, 200)); }
}

// ---- judge verdicts + log lines ----
console.log("--- log lines (warn/error + egress/invariant related):");
for (const l of logLines) {
    if (l.level === "warn" || l.level === "error" || /invariant|egress|I1|violation|rewrite/i.test(l.msg)) {
        console.log(`    [${l.level}] ${l.msg.slice(0, 400)}`);
    }
}

store.closeQuietly();
proxy.close();
proxy.closeIdleConnections?.();
upstream.close();
upstream.closeIdleConnections?.();
