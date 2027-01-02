// [#10010] deferred-tools announcement × egress-incremental synth body.
//
// Claude Code defers its MCP tools (#6958): the bili tool names appear in a
// "deferred tools are now available via ToolSearch" announcement block inside
// the request messages, not in tools[]. On the egress plane the incremental
// probe hands the lane a SYNTH body whose conversation array is null-marked
// (`synthFromScan`), so `extractDeferredBiliToolNames(parsed)` saw no messages
// and the lane decided reachability/dialect from an empty observation: zcode's
// host-scoped compress surface went OFF (standing prompt dropped) and the CC
// dialect note disappeared (bare `compress` taught — rejected by CC).
//
// The fix bridges the assembled flow core (`incrView.core`) into the decision
// as `deferredAnnouncementMessages` — the same shape as the #5527 × #9633
// `deferredPreambleItems` bridge — so the synth and full-body paths resolve
// identical decisions. The incremental wire body is cut at the anchor
// (KDD #27), so on follow-up turns the announcement lives ONLY in the ledger
// seed; the E2E pins that path too.
//
// Pinned here:
//   - unit positive: synth + bridge === full-body decisions (zcode + CC lane);
//   - unit negative: a body with no announcement stays unreachable / no dialect;
//   - unit control: a declared bare `compress` still wins over the bridge;
//   - e2e: EG=0 vs EG=1 system prompt parity (single turn + incremental turn).

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { extractDeferredBiliToolNames, resolveLaneDecisions } from "../src/server/lane-decisions.ts";
import { mcpBiliToolName } from "../src/compress-tool.ts";

const MODEL = "claude-test";
const WINDOW = 200_000;
const CONV = "issue10010-deferred-synth-conv";
const MCP_DIALECT_MARKER = "MCP-prefixed names";

const CC_ANNOUNCEMENT = [
    "The following deferred tools are now available via ToolSearch. Their schemas are NOT loaded",
    "into your tool list yet. Use ToolSearch with query \"select:<name>[,<name>...]\" to load",
    "their schemas before calling them:",
    mcpBiliToolName("compress"),
    mcpBiliToolName("acp_status"),
].join("\n");

const plainBody = {
    model: "m",
    system: "You are a test assistant.",
    messages: [{ role: "user", content: "do the task" }],
    tools: [],
};

const announcedBody = {
    model: "m",
    system: "You are a test assistant.",
    messages: [{ role: "user", content: CC_ANNOUNCEMENT + "\n\nNow finish the task." }],
    tools: [],
};

// The probe synth shape: every top-level scalar decoded, the conversation array
// null-marked (`synthFromScan`).
const synthAnnounced = { ...announcedBody, messages: null };
const synthPlain = { ...plainBody, messages: null };

function decide(parsed: unknown, pluginAgent: string | undefined, extra?: Record<string, unknown>) {
    return resolveLaneDecisions({
        protocol: "anthropic",
        pluginMode: true,
        pluginAgent,
        parsed,
        shouldInject: true,
        pluginHeaderPresent: true,
        ...extra,
    });
}

test("#10010 unit: synth body alone blinds the deferred announcement (reproducer)", () => {
    const full = decide(announcedBody, "zcode");
    assert.equal(full.toolsReachable.compress, true);
    assert.equal(full.compressSurfaceOn, true);
    assert.equal(full.mcpDialect, true);

    const synth = decide(synthAnnounced, "zcode");
    assert.equal(synth.toolsReachable.compress, false, "synth messages:null hides the announcement");
    assert.equal(synth.compressSurfaceOn, false);
    assert.equal(synth.mcpDialect, false);
});

test("#10010 unit: assembled flow core bridges the announcement on the synth body", () => {
    for (const pluginAgent of ["zcode", undefined]) {
        const full = decide(announcedBody, pluginAgent);
        const core = [{ id: "m1", role: "user", contentType: "text", text: CC_ANNOUNCEMENT + "\n\nNow finish the task." }];
        const bridged = decide(synthAnnounced, pluginAgent, { deferredAnnouncementMessages: core });
        assert.equal(bridged.toolsReachable.compress, full.toolsReachable.compress, `reachable parity for ${String(pluginAgent)}`);
        assert.equal(bridged.compressSurfaceOn, full.compressSurfaceOn);
        assert.equal(bridged.mcpDialect, full.mcpDialect);
        assert.equal(bridged.compressSurfaceOn, true);
        assert.equal(bridged.mcpDialect, true);
    }
});

test("#10010 unit: system-role core message (CC fixture shape) bridges too", () => {
    const core = [{ id: "m1", role: "system", contentType: "text", text: CC_ANNOUNCEMENT }];
    const bridged = decide(synthAnnounced, "zcode", { deferredAnnouncementMessages: core });
    assert.equal(bridged.compressSurfaceOn, true);
    assert.equal(bridged.mcpDialect, true);
});

test("#10010 unit: no announcement stays unchanged with or without the bridge (negative)", () => {
    const core = [{ id: "m1", role: "user", contentType: "text", text: "do the task" }];
    const zcodeFull = decide(plainBody, "zcode");
    const zcodeBridged = decide(synthPlain, "zcode", { deferredAnnouncementMessages: core });
    assert.equal(zcodeBridged.compressSurfaceOn, zcodeFull.compressSurfaceOn);
    assert.equal(zcodeBridged.mcpDialect, zcodeFull.mcpDialect);
    assert.equal(zcodeBridged.compressSurfaceOn, false, "zcode: nothing declared, nothing announced");
    assert.equal(zcodeBridged.mcpDialect, false);

    // The wire-client lane (undefined pluginAgent) is reachable by profile
    // default; the announcement is what flips its dialect, so absence keeps
    // the dialect note off on both paths.
    const ccFull = decide(plainBody, undefined);
    const ccBridged = decide(synthPlain, undefined, { deferredAnnouncementMessages: core });
    assert.equal(ccBridged.compressSurfaceOn, ccFull.compressSurfaceOn);
    assert.equal(ccBridged.mcpDialect, ccFull.mcpDialect);
    assert.equal(ccBridged.mcpDialect, false);
});

test("#10010 unit: declared bare compress still wins over the bridged announcement", () => {
    const synth = {
        ...synthAnnounced,
        tools: [{ type: "function", function: { name: "compress", description: "d" } }],
    };
    const core = [{ id: "m1", role: "user", contentType: "text", text: CC_ANNOUNCEMENT }];
    const bridged = decide(synth, "zcode", { deferredAnnouncementMessages: core });
    assert.equal(bridged.toolsReachable.compress, true);
    assert.equal(bridged.mcpDialect, false, "bare compress is directly callable — the dialect note must not rebrand it");
});

test("#10010 unit: extractDeferredBiliToolNames reads extraMessages", () => {
    const core = [{ id: "m1", role: "user", contentType: "text", text: CC_ANNOUNCEMENT }];
    const names = extractDeferredBiliToolNames(synthAnnounced, core);
    assert.ok(names.has(mcpBiliToolName("compress")));
    assert.ok(names.has(mcpBiliToolName("acp_status")));
    assert.equal(extractDeferredBiliToolNames(synthAnnounced).size, 0);
});

const testRoot = mkdtempSync(join(tmpdir(), "bili-10010-"));
test.after(() => { _resetStoreForTest(); rmSync(testRoot, { recursive: true, force: true }); });

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function textScript(text: string): string {
    return [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_10010", role: "assistant", usage: { input_tokens: 55, cache_read_input_tokens: 11 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ].join("");
}

function collectReply(raw: string): { text: string; thinking: string } {
    let text = "";
    let thinking = "";
    for (const block of raw.split("\n\n")) {
        let event = "";
        const dataLines: string[] = [];
        for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        if (!event) continue;
        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>; } catch { continue; }
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (!delta) continue;
        if (event === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string") text += delta.text;
        if (event === "content_block_delta" && delta.type === "thinking_delta" && typeof delta.thinking === "string") thinking += delta.thinking;
    }
    return { text, thinking };
}

function replyElement(text: string, thinking: string): { role: string; content: Array<Record<string, string>> } {
    const content: Array<Record<string, string>> = [];
    if (text.length > 0) content.push({ type: "text", text });
    if (thinking.length > 0) content.push({ type: "thinking", thinking });
    return { role: "assistant", content };
}

async function harness(planeOn: boolean) {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = planeOn ? "1" : "0";
    const dir = mkdtempSync(join(testRoot, planeOn ? "eg-on-" : "eg-off-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    _resetSessionsForTest();
    _resetPluginStateForTest();
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 0 });
    _setStoreForTest(store);
    _setForTest({});
    const forwarded: Array<{ system?: unknown; messages?: unknown; tools?: unknown }> = [];
    let call = 0;
    const scripts = [textScript("first plain answer"), textScript("second plain answer")];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            try { forwarded.push(JSON.parse(raw) as { system?: unknown; messages?: unknown; tools?: unknown }); } catch { forwarded.push({}); }
            const script = scripts[Math.min(call, scripts.length - 1)]!;
            call += 1;
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(script);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: `http://127.0.0.1:${upstreamPort}`,
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL]: { context: WINDOW } } } },
        modelContextLimit: WINDOW, kernelConfig: defaultConfig(WINDOW),
        compress: { injectTool: true, injectNudge: false },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const post = async (messages: unknown[], system: string) => {
        const resp = await fetch(`${base}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-bili-plugin": "zcode",
                "x-bili-plugin-conversation": CONV,
                "x-acp-session": CONV,
            },
            body: JSON.stringify({ model: MODEL, max_tokens: 1024, stream: true, system, messages, tools: [] }),
            signal: AbortSignal.timeout(30_000),
        });
        const raw = await resp.text();
        return { status: resp.status, raw };
    };
    const settle = async (): Promise<void> => {
        const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
        assert.equal(await race(store.afterNextFlush(CONV), 20_000), true, "flush landed");
    };
    const close = async () => {
        store.cancelAll();
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    };
    return { post, forwarded, settle, close };
}

function systemText(sys: unknown): string {
    if (typeof sys === "string") return sys;
    if (Array.isArray(sys)) {
        return sys.map((b) => (b !== null && typeof b === "object" ? String((b as { text?: unknown }).text ?? "") : "")).join("\n");
    }
    return "";
}

test("#10010 e2e: EG=1 system prompt matches EG=0 on the deferred announcement (bootstrap + incremental seed)", { timeout: 60000 }, async () => {
    const off = await harness(false);
    let egOffSystem = "";
    try {
        const r = await off.post(announcedBody.messages, announcedBody.system);
        assert.equal(r.status, 200, `EG=0 turn failed: ${r.raw.slice(0, 300)}`);
        egOffSystem = systemText(off.forwarded[0]?.system);
        assert.ok(egOffSystem.includes(MCP_DIALECT_MARKER), `EG=0 full body enables the MCP dialect note; sys(${egOffSystem.length})=${egOffSystem.slice(0, 400)}`);
        assert.ok(egOffSystem.includes(mcpBiliToolName("compress")), "EG=0 full body teaches the MCP compress name");
    } finally {
        await off.close();
    }

    const on = await harness(true);
    try {
        // Turn 1: cold full body (bootstrap view — the whole conversation books).
        const r1 = await on.post(announcedBody.messages, announcedBody.system);
        assert.equal(r1.status, 200, `EG=1 turn 1 failed: ${r1.raw.slice(0, 300)}`);
        await on.settle();
        const egOnSystem = systemText(on.forwarded[0]?.system);
        assert.ok(egOnSystem.includes(MCP_DIALECT_MARKER), "EG=1 bootstrap synth keeps the MCP dialect note");
        assert.ok(egOnSystem.includes(mcpBiliToolName("compress")), "EG=1 bootstrap synth teaches the MCP compress name");
        assert.equal(egOnSystem, egOffSystem, "EG=1 bootstrap decisions match the full-body path");

        // Turn 2: [anchor + delta] incremental replay — the wire body carries NO
        // announcement (cut at the anchor, KDD #27); it lives only in the ledger
        // seed that assembles into incrView.core.
        const reply1 = collectReply(r1.raw);
        assert.ok(reply1.thinking.includes("bili-anchor"), `turn 1 reply carries the wire anchor (got: ${reply1.thinking.slice(0, 120)})`);
        const r2 = await on.post([replyElement(reply1.text, reply1.thinking), { role: "user", content: "follow-up question" }], announcedBody.system);
        assert.equal(r2.status, 200, `EG=1 turn 2 failed: ${r2.raw.slice(0, 300)}`);
        await on.settle();
        const incrSystem = systemText(on.forwarded[1]?.system);
        const incrMessages = JSON.stringify(on.forwarded[1]?.messages ?? []);
        assert.ok(incrMessages.includes(mcpBiliToolName("compress")), "precondition: the incremental turn's outbound view is rebuilt from the ledger seed (the client wire body carried only [reply, follow-up])");
        assert.ok(incrSystem.includes(MCP_DIALECT_MARKER), "EG=1 incremental turn reads the announcement from the ledger seed");
        assert.ok(incrSystem.includes(mcpBiliToolName("compress")), "EG=1 incremental turn teaches the MCP compress name");
        assert.equal(incrSystem, egOffSystem, "EG=1 incremental decisions match the full-body path");
    } finally {
        await on.close();
    }
});
