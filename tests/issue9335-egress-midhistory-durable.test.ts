// #9335: mid-history durable baselines lose their protection on the EGRESS
// plane fold-replay path and get wrongly folded.
//
// The mechanism (to be confirmed by this repro): the recorder stamps EVERY
// addressable flow row with a leading \x3cacp …\x3e citation tag (#8856 invariant
// "the flow table renders exactly what it holds" — stampEgressOpCitations in
// src/storage/egress-record.ts, no exemption for protected/BLOCKED rows). The
// kernel's own renderer NEVER tags a BLOCKED message (kernel render-refs:
// !ref || ref === BLOCKED_REF → pass through). So on every replay the kernel
// consumes — the warm-turn swap (resolveEgressAuthority feeds the RECORDED
// bytes) and the fold input (egressOpLogSource → rebuildCoreFromLog) — the
// durable baseline arrives with the recorder's tag prefix, the dsh
// system-reminder frame gate (opensSystemReminderFrame, #7153) misses, the
// BLOCKED stamp migrates to a numeric ref (kernel assignRefs), and the next
// fold covering the position retires the baseline: the model silently loses
// the hard constraint (AGENTS.md rules). Fixed in cea47c9da (#9561: the frame
// gate sees the semantic body behind the recorder tag).
//
// #9575 update: the BLOCKED sentinel is retired — the baseline now ALWAYS gets
// a numeric ref and is tagged on the wire. Protection is enforced at fold time
// (filterProtectedToolMessages / buildCompressibleRanges), not by a withheld
// ref, so the "stamp migrates / is lost at warm replay" state is no longer
// observable. These tests pin the premise (the recorded row carries the
// citation tag) and that the tagged baseline is still recognized as durable and
// survives warm replay + fold.
//
// The issue2447/issue2481 rigs run WITHOUT an op-log (BILI_PERSIST=0,
// SessionStore({enabled:false})) — the egress authority seam is skipped
// entirely and the classifier sees clean client bytes, so they never caught
// this. This rig runs the scenarios with a LIVE unified store so the seam is
// armed, and asserts at the STATE level (messageRefs.byRaw, kernel fold
// blocks, flow rows) — the post-fold wire surface carries the #9289 symA
// passthrough leak and is not a clean observation surface here.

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
import { getSession, peekSession, _resetSessionsForTest } from "../src/session.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";

const MODEL = "gpt-test";
const MAIN_SYSTEM = "You are DeepSeek Harness, the main coding agent.";

// #9675/#9633: the full-history path is retired. A warm resend carries the last
// server-STAMPED reply as the fork point (echo) instead of re-bootstrapping the
// whole conversation. Keyed per conversation; the warm replay below has NO new
// tail, so the echo is the fork and the delta is empty — the durable baseline
// stays in the canonical prefix the flow serves.
const stampedReply = new Map<string, { content: string; sentLen: number }>();

// #2447 workspace-instructions baseline (the durable AGENTS.md hard constraint).
const RULE_MARKER = "$HOME/.agents/rules/web-access-rules/web-access-rules.md";
const INSTR_MSG = `\x3csystem-reminder\x3e
Instructions from: ~/.dsh/AGENTS.md

## 规则
- 每次访问网页前必须先读取 ${RULE_MARKER}
- always run lint before committing

Instructions from: AGENTS.md

## 项目约定
- 提交信息使用中文
\x3c/system-reminder\x3e `;

function filler(tag: string): string {
    return `${tag}-` + "z".repeat(900);
}

type Rig = { proxyPort: number; upstreamPort: number; proxy: http.Server; upstream: http.Server; bodies: string[]; store: SessionStore };

async function startRig(tag: string): Promise<Rig> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bili-9335-${tag}-`));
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
    const re = /\x3c(?:acp|dcp-message-id)[^\x3e]*>\s*(m\d+)\s*\x3c\/(?:acp|dcp-message-id)\x3e/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) ids.push(m[1]!);
    return ids;
}

// #9575: protected messages now get a numeric ref and are tagged on the wire,
// so a message is locatable by its content's leading <acp> ref tag (the BLOCKED
// sentinel that used to mark them is retired). Returns the ref, or undefined.
function findRefForContent(body: string, marker: string): string | undefined {
    let messages: Array<{ role?: string; content?: unknown }> = [];
    try {
        messages = (JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
    } catch {
        return undefined;
    }
    for (const m of messages) {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
        if (!text.includes(marker)) continue;
        const match = text.match(/\x3cacp[^\x3e]*>\s*(m\d+)\s*\x3c\/acp\x3e/);
        if (match) return match[1];
    }
    return undefined;
}

function fullHistory(): Array<{ role: string; content: string }> {
    return [
        { role: "user", content: filler("F1") }, { role: "assistant", content: filler("A1") },
        { role: "user", content: INSTR_MSG }, { role: "assistant", content: filler("A2") },
        { role: "user", content: filler("F3") }, { role: "assistant", content: filler("A3") },
        { role: "user", content: filler("F4") }, { role: "assistant", content: filler("A4") },
        { role: "user", content: filler("F5") }, { role: "assistant", content: filler("A5") },
        { role: "user", content: filler("F6") }, { role: "assistant", content: filler("A6") },
        { role: "user", content: filler("F7") }, { role: "assistant", content: filler("A7") },
        { role: "user", content: filler("F8") }, { role: "assistant", content: filler("A8") },
    ];
}

// ---------------------------------------------------------------------------
// Test 1: the repro's premise + basic survival. The recorder stamps the flow
// row with a leading citation tag (the divergence #9335 was about). #9575
// retires the BLOCKED sentinel: the baseline now gets a numeric ref and is
// tagged on the wire, so "the stamp is lost at warm replay" is no longer an
// observable state — protection moved to fold time and is pinned by #9335-2
// below. This test pins the premise (the recorded row carries the citation
// tag) and that the baseline's ref survives the warm replay.
// ---------------------------------------------------------------------------
test("#9335-1: recorded baseline bytes carry the recorder citation tag; the baseline gets a numeric ref and survives the warm replay (#9575)", { timeout: 120_000 }, async () => {
    const rig = await startRig("timing");
    try {
        const conv = "i9335-timing";
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        const post = (messages: Array<{ role: string; content: string }>) => {
            const full = [{ role: "system", content: MAIN_SYSTEM }, ...messages];
            const echo = stampedReply.get(conv);
            const sendMessages = echo && full.length >= echo.sentLen ? [full[0], { role: "assistant", content: echo.content }, ...full.slice(echo.sentLen)] : full;
            return fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: sendMessages }), signal: AbortSignal.timeout(60_000) }).then(async (resp) => {
                try { const t = await resp.clone().text(); const reply = (JSON.parse(t) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content; if (typeof reply === "string" && reply.includes('dir="res"')) stampedReply.set(conv, { content: reply, sentLen: full.length }); } catch { /* capture is best-effort */ }
                return resp;
            });
        };

        // Turn 1: cold start with the baseline mid-history.
        const r1 = await post(fullHistory());
        assert.equal(r1.status, 200, `cold-start turn -> ${r1.status}: ${(await r1.text()).slice(0, 300)}`);
        // #9575: the baseline gets a numeric ref (BLOCKED is retired) and is
        // tagged on the wire. Find its ref by content, map ref -> raw id.
        const baselineRef = findRefForContent(rig.bodies.at(-1)!, "Instructions from:");
        assert.ok(baselineRef, `the baseline must be tagged on the wire after #9575 (ref findable by content); body tail: ${rig.bodies.at(-1)!.slice(-300)}`);
        const baselineId = Object.entries(getSession(conv)!.state.messageRefs.byRaw).find(([, ref]) => ref === baselineRef)?.[0];
        assert.ok(baselineId, `the baseline ref ${baselineRef} must map to a raw id in byRaw`);

        // The recorded flow row for the baseline: does it carry the citation tag?
        const rows = rig.store.egressOpLogStore()!.egressStateView(conv);
        const instrRow = rows.find((r) => typeof r.bytes === "string" && r.bytes.includes("Instructions from:"));
        assert.ok(instrRow, "the baseline must be recorded in the flow");
        console.log("9335-1 recorded baseline row bytes prefix:", instrRow!.bytes!.slice(0, 160));
        // The repro's premise, ASSERTED (not just logged): the recorded row's
        // text must carry the recorder's leading citation tag — else the
        // warm-replay assertion below would pass vacuously.
        const rowText = (JSON.parse(instrRow!.bytes!) as { text?: string }).text;
        assert.ok(typeof rowText === "string" && rowText.startsWith("\x3cacp "), `the recorded baseline row's text must start with the recorder's citation tag (the repro's premise), got ` + JSON.stringify(typeof rowText === "string" ? rowText.slice(0, 80) : rowText));

        // Turn 2: the SAME full history resent warm (the stateless client
        // protocol). Master pairs rows against the base and swaps in the
        // RECORDED bytes — tagged. No fold has happened yet.
        const r2 = await post(fullHistory());
        assert.equal(r2.status, 200, `warm replay turn -> ${r2.status}: ${(await r2.text()).slice(0, 300)}`);
        // #9575: the baseline's ref must survive the warm replay (no retirement).
        // Protection itself is fold-time and is pinned by #9335-2 below.
        const byRawAfter = getSession(conv)!.state.messageRefs.byRaw;
        assert.equal(byRawAfter[baselineId!], baselineRef, `the baseline ref must survive the warm replay (no retirement), got ${JSON.stringify(byRawAfter[baselineId])}`);
    } finally {
        await closeRig(rig);
    }
});

// ---------------------------------------------------------------------------
// Test 2: the USER-VISIBLE symptom — the first fold covering the baseline
// RETIRES it. Asserted at the state level (the fold block's covered message
// set / flow retirement), not the wire (the post-fold wire carries the #9289
// symA passthrough leak and is not a clean surface).
// ---------------------------------------------------------------------------
test("#9335-2: the first fold covering the mid-history baseline no longer retires it (state-level: fold block skips the baseline)", { timeout: 120_000 }, async () => {
    const rig = await startRig("fold1");
    try {
        const conv = "i9335-fold1";
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        const post = (messages: Array<{ role: string; content: string }>) => {
            const full = [{ role: "system", content: MAIN_SYSTEM }, ...messages];
            const echo = stampedReply.get(conv);
            const sendMessages = echo && full.length >= echo.sentLen ? [full[0], { role: "assistant", content: echo.content }, ...full.slice(echo.sentLen)] : full;
            return fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: sendMessages }), signal: AbortSignal.timeout(60_000) }).then(async (resp) => {
                try { const t = await resp.clone().text(); const reply = (JSON.parse(t) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content; if (typeof reply === "string" && reply.includes('dir="res"')) stampedReply.set(conv, { content: reply, sentLen: full.length }); } catch { /* capture is best-effort */ }
                return resp;
            });
        };

        const r1 = await post(fullHistory());
        assert.equal(r1.status, 200, `cold-start turn -> ${r1.status}`);

        // #9575: the baseline now gets a numeric ref (the BLOCKED sentinel is
        // retired) and is tagged on the wire. Find its ref by content, then map
        // ref -> raw id via byRaw.
        const baselineRef = findRefForContent(rig.bodies.at(-1)!, "Instructions from:");
        assert.ok(baselineRef, `the baseline must be tagged on the wire after #9575 (ref findable by content); body tail: ${rig.bodies.at(-1)!.slice(-300)}`);
        const baselineId = Object.entries(getSession(conv)!.state.messageRefs.byRaw).find(([, ref]) => ref === baselineRef)?.[0];
        assert.ok(baselineId, `the baseline ref ${baselineRef} must map to a raw id in byRaw`);

        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.ok(refIds.length >= 10, `expected >= 10 tagged messages, got ${refIds.length}`);

        // Fold covers the middle INCLUDING the baseline (index 2):
        // refIds[0]..refIds[len-4] (last 3 stay as the recency buffer).
        const toolRes = await fetch(`http://127.0.0.1:${rig.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: conv,
                tool: "compress",
                args: {
                    topic: "9335 fold",
                    content: [{ startId: refIds[0]!, endId: refIds[refIds.length - 4]!, topic: "9335 fold", summary: "9335 fold summary: filler turns were consumed; the durable baseline must survive this range." }],
                },
            }),
            signal: AbortSignal.timeout(60_000),
        });
        const toolJson = (await toolRes.json()) as Record<string, unknown>;
        assert.ok(toolRes.status === 200 && toolJson.ok === true, `compress must succeed: HTTP ${toolRes.status} ${JSON.stringify(toolJson).slice(0, 400)}`);

        // State-level: what did the fold block consume?
        const blocks = (peekSession(conv)?.state?.blocks ?? []) as Array<{ blockId: string; startSeq?: number; endSeq?: number; active: boolean; directMessageIds: string[]; coveredRanges?: Array<{ start: number; end: number }> }>;
        // The baseline (message id captured at assignment) must NOT be consumed
        // by the fold: it is durable state, the protected zone must skip it even
        // when the range positionally covers it. #9575: the baseline now carries
        // a numeric ref and is tagged on the wire; protection is enforced at fold
        // time, not by a withheld ref. Pre-#9335-fix the fold consumed it: the
        // reproduction.
        assert.ok(blocks.length >= 1, `the fold must have run for this test to be meaningful (blocks: ${JSON.stringify(blocks.map((b) => ({ id: b.blockId, active: b.active, n: (b.directMessageIds ?? []).length })))})`);
        const consumed = blocks.some((b) => b.active !== false && (b.directMessageIds ?? []).includes(baselineId!));
        assert.ok(!consumed, `the durable baseline ${baselineId} must NOT be consumed by a fold that positionally covers it (blocks: ${JSON.stringify(blocks.map((b) => [b.blockId, b.directMessageIds]))})`);
        // #9575: the baseline's ref must survive the fold — it is durable state,
        // not retired. (Pre-#9575 this pinned the BLOCKED stamp; now it pins that
        // the ref entry persists unchanged.)
        const byRawAfter = getSession(conv)!.state.messageRefs.byRaw;
        assert.equal(byRawAfter[baselineId!], baselineRef, `the baseline ref must survive the fold (no retirement), got ${JSON.stringify(byRawAfter[baselineId])}`);
    } finally {
        await closeRig(rig);
    }
});
