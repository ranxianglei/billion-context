/**
 * #9882 — the plugin compression channel (x-bili-plugin-compression: proxy)
 * is ARMED on the egress flow, pinned end to end with the plane ON.
 *
 * Before #9882 this lane sat in internalFallback and stayed unarmed —
 * conservative only because no test pinned its replay fidelity with the
 * plane on (the plugin-protocol suite runs the plane OFF). The re-adjudication
 * condition named in the old isCompressionProxyLane comment is exactly what
 * this file carries: a plane-on install where the proxy executes the
 * compression loop server-side, folds the range, and the NEXT client replay
 * is assembled against that ledger (summary carrier in the wire view, no
 * re-booking, no drifted bytes served).
 *
 * Observable differences pinned here (all absent before #9882):
 *   - the turn acks its record (x-bili-ack): the ack gate is
 *     \`egressArmed && egressRecordOk\`, and unarmed lanes never ack;
 *   - the session carries the egressAuthority latch;
 *   - the server-side compression loop runs (compress tool_use executed by
 *     the proxy, re-request carries the tool_result, the final answer is
 *     what the client sees);
 *   - the fold lands in the ledger: an acp_summary carrier row appears and
 *     the folded rids are retired (the D-run), pinned on the fold turn itself;
 *   - paired rows are not re-booked on the fold turn.
 *
 * The NEXT replay after the fold (T3) is the #9886 regression pin: the fold
 * turn used to lose its own reply row (the fold advances the ledger mid-turn
 * and the deferred save() then CAS-rejected on the stale req batch), so the
 * next [anchor+delta] replay misaligned into a 500. With the fix the req batch
 * is not re-flushed and the reply row lands on a fresh post-fold number.
 *
 * The text-before-compress edge (#9886) is the second pin: the intermediate
 * text streams first and draws the speculative res number BEFORE the fold
 * moves the ledger -- the fold yields to the in-flight draw and the reply row
 * lands on the number the wire tag cites.
 *
 * Turn shape (the fold can only BOOK on turn >= 2: the first turn's rows
 * record at res-done, so a mid-first-turn fold finds an empty flow and
 * commits UNBOOKED — the #9501 no-flow path):
 *   T1 cold full body (books the history) -> plain reply.
 *   T2 [anchor + delta] replay; the model asks compress; the proxy folds
 *      server-side (flow now non-empty -> the delta books) and re-requests.
 *   T3 [anchor + delta] replay after the fold: aligns (#9886 fix), the fold
 *      turn's own reply row is booked, booking stays exactly-once.
 *   Edge: text + compress in one response -- the pre-fold draw survives the
 *      fold (the fold books above it) and the cited number lands in the ledger.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.NODE_ENV = "test";
// Same env pins as the pi-subagent arm suite: plane ON + unified store, or
// the arming claims below are vacuous (no ledger, no ack, no latch).
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import assert from "node:assert";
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
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";

const MODEL = "claude-test";
const CONV = "plug-channel-arm-conv";
const WINDOW = 400_000;
const SUMMARY = "plugin e2e compress summary with enough context about the folded range";

// Test-source hex escapes per AGENTS.md KDD 2 (\x3c / \x3e).
const LT = "\x3c";
const GT = "\x3e";

const testRoot = mkdtempSync(join(tmpdir(), "bili-plug-channel-arm-"));
test.after(() => { _resetStoreForTest(); rmSync(testRoot, { recursive: true, force: true }); });

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}
data: ${JSON.stringify(data)}

`;
}

function textScript(text: string): string[] {
    return [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_arm_t", role: "assistant", usage: { input_tokens: 55, cache_read_input_tokens: 11 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}

function compressToolScript(): string[] {
    const compressArgs = JSON.stringify({ startId: "m00001", endId: "m00002", topic: "plug-arm-topic", summary: SUMMARY });
    return [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_arm_c", role: "assistant", usage: { input_tokens: 55 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_c_1", name: "compress", input: {} } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: compressArgs } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}

// The #9886 edge variant: the model emits text AND the compress tool_use in the
// SAME response. The intermediate text streams first (the speculative res
// number is drawn on it, before the fold), then compress executes.
function textThenCompressScript(): string[] {
    const compressArgs = JSON.stringify({ startId: "m00001", endId: "m00002", topic: "plug-arm-topic", summary: SUMMARY });
    return [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_arm_tc", role: "assistant", usage: { input_tokens: 55 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "let me compress this range" } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_c_1", name: "compress", input: {} } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: compressArgs } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 1 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}


// A conversation big enough that the model's compress call (m00001–m00002)
// folds a real range outside the preserve-recent window (default
// minCompressRange is 5000 chars; each marker message is ~3600).
function sizedHistory(): Array<{ role: string; content: string }> {
    const headFiller = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ".repeat(28);
    const tailFiller = "enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat duis aute irure dolor in reprehenderit in voluptate. ".repeat(28);
    const out: Array<{ role: string; content: string }> = [];
    for (let i = 1; i <= 2; i++) {
        out.push({ role: "user", content: `turn-${i}-marker question: ${headFiller}` });
        out.push({ role: "assistant", content: `turn-${i}-marker answer: ${headFiller}` });
    }
    for (let i = 3; i <= 5; i++) {
        out.push({ role: "user", content: `turn-${i} padding question: ${tailFiller}` });
        out.push({ role: "assistant", content: `turn-${i} padding answer: ${tailFiller}` });
    }
    return out;
}

/** Collect the served reply's text and thinking channels from the SSE stream
 *  (the proxy stamps the res tag into the text and the wire anchor into the
 *  think channel — #9041/#9471). The host echoes exactly what it received. */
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

/** The assistant element as a real host stores it: the served text (res tag
 *  included) plus the think-channel anchor. */
function replyElement(text: string, thinking: string): { role: string; content: Array<Record<string, string>> } {
    const content: Array<Record<string, string>> = [];
    if (text.length > 0) content.push({ type: "text", text });
    if (thinking.length > 0) content.push({ type: "thinking", thinking });
    return { role: "assistant", content };
}

async function harness(scriptsOverride?: string[][]) {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    _resetSessionsForTest();
    _resetPluginStateForTest();
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    _setForTest({});
    const forwardedRaw: string[] = [];
    const scripts = scriptsOverride ?? [textScript("first plain answer"), compressToolScript(), textScript("second plain answer"), textScript("third plain answer")];
    let call = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            forwardedRaw.push(Buffer.concat(chunks).toString("utf8"));
            const script = scripts[Math.min(call, scripts.length - 1)]!;
            call += 1;
            res.writeHead(200, { "content-type": "text/event-stream" });
            for (const line of script) res.write(line);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: `http://127.0.0.1:${upstreamPort}`,
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL]: { context: WINDOW } } } },
        modelContextLimit: WINDOW, kernelConfig: defaultConfig(WINDOW),
        // The compression channel's lifeline: the lane is NOT pluginMode, so
        // the ACP tools ride the wire (same mechanism as #4855).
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
    const post = async (messages: Array<Record<string, unknown>>): Promise<{ status: number; header: (n: string) => string | null; raw: string }> => {
        const resp = await fetch(`${base}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-bili-plugin": "opencode",
                "x-bili-plugin-conversation": CONV,
                // The #9882 delegation stamp: compression moves server-side.
                "x-bili-plugin-compression": "proxy",
            },
            body: JSON.stringify({
                model: MODEL, max_tokens: 1024, stream: true,
                system: "You are a test assistant.",
                messages,
                // A deferred toolset: NONE of the ACP names (the host stops
                // registering them locally — that is the whole point of #9882).
                tools: [{ name: "read_file", description: "read a file", input_schema: { type: "object", properties: {} } }],
            }),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await resp.text();
        const h = new Map([...resp.headers].map(([k, v]) => [k.toLowerCase(), v]));
        return { status: resp.status, header: (n) => h.get(n) ?? null, raw: text };
    };
    const settle = async (): Promise<void> => {
        const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
        assert.equal(await race(store.afterNextFlush(CONV), 20_000), true, "flush landed");
        assert.equal(await race(store.afterNextFlush(CONV), 20_000), true, "second flush settled");
    };
    const live = () => store.egressOpLogStore()?.egressStateView(CONV) ?? [];
    const rowsWith = (needle: string) => live().filter((v) => (v.bytes ?? "").includes(needle)).length;
    return { post, forwardedRaw, settle, live, rowsWith, close: async () => { store.cancelAll(); proxy.close(); proxy.closeIdleConnections?.(); await once(proxy, "close"); upstream.close(); upstream.closeIdleConnections?.(); await once(upstream, "close"); } };
}

test("the plugin compression channel is armed with the plane ON: server-side loop + fold + ledger-authoritative replay (#9882)", async () => {
    const h = await harness();
    try {
        // ---- T1: cold full body on the channel — deferred toolset plus the
        // delegation stamp. The proxy injects the ACP tools; no compression
        // this turn.
        const r1 = await h.post(sizedHistory());
        assert.equal(r1.status, 200, `T1 -> ${r1.status}: ${r1.raw.slice(0, 300)}`);
        assert.ok(r1.raw.includes("first plain answer"), "T1 serves the plain answer");
        assert.equal(h.forwardedRaw.length, 1, "T1 is a single upstream call (no compression loop)");
        // ARMED evidence 1: the ack gate is \`egressArmed && egressRecordOk\` —
        // an unarmed lane never acks.
        assert.match(r1.header("x-bili-ack") ?? "", /^\d+$/, "the channel turn acks its record (armed; an unarmed lane never acks)");
        // The channel's lifeline: ACP tools ride the wire (not pluginMode),
        // the host's own tools survive.
        const up1 = JSON.parse(h.forwardedRaw[0]!) as { tools?: Array<{ name?: string }> };
        const wireNames = (up1.tools ?? []).map((t) => String(t.name ?? ""));
        for (const name of ["compress", "decompress", "acp_status"]) {
            assert.ok(wireNames.includes(name), `the channel must inject ${name}; got ${wireNames.join(",")}`);
        }
        assert.ok(wireNames.includes("read_file"), "the host's own tools survive the injection");
        // ARMED evidence 2: the latch.
        assert.equal(peekSession(CONV)?.metadata?.egressAuthority, true, "the armed turn latches egressAuthority on the session");
        await h.settle();
        assert.ok(h.live().some((v) => v.msgid === "egress-system" && v.rid === 0), "the system sentinel row (rid 0)");
        assert.equal(h.rowsWith("turn-5 padding question"), 1, "T1 books the history exactly once");
        const reply1 = collectReply(r1.raw);
        assert.ok(reply1.thinking.includes("bili-anchor"), `T1's reply carries the wire anchor on the think channel (got: ${reply1.thinking.slice(0, 120)}`);
        assert.ok(reply1.text.includes('dir="res"'), "T1's reply carries the res citation tag");

        // ---- T2: [anchor + delta] replay (the envelope-SDK shape) + the model
        // asks compress. The proxy executes the fold SERVER-SIDE — the flow is
        // non-empty now, so the fold delta books — and re-requests.
        const r2 = await h.post([
            replyElement(reply1.text, reply1.thinking),
            { role: "user", content: "please compress the earlier history" },
        ]);
        assert.equal(r2.status, 200, `T2 -> ${r2.status}: ${r2.raw.slice(0, 300)}`);
        assert.ok(r2.raw.includes("second plain answer"), "T2 serves the post-compression answer");
        assert.equal(h.forwardedRaw.length, 3, `the proxy re-requested after executing compress; calls=${h.forwardedRaw.length}`);
        const up3 = JSON.parse(h.forwardedRaw[2]!) as { messages?: Array<{ role?: string; content?: unknown }> };
        assert.ok(JSON.stringify(up3.messages ?? []).includes("toolu_c_1"), "the re-request carries the executed compress tool_result");
        assert.match(r2.header("x-bili-ack") ?? "", /^\d+$/, "the fold turn acks its record");
        await h.settle();
        // The fold booked: an acp_summary carrier row + the folded rids retired.
        const view2 = h.live();
        assert.ok(view2.some((v) => v.type === "acp_summary"), "the compress fold booked an acp_summary carrier row");
        assert.ok(view2.some((v) => (v.bytes ?? "").includes(SUMMARY)), "the carrier row carries the summary");
        // The fold range [m00001, m00002] is the OPENING user turn. The kernel's
        // first-user pin (kernel/src/prune.ts rebuildMessages — the pin check
        // deliberately PRECEDES the covered check, #3640/DESIGN.md §8.1: strict
        // providers reject a conversation with no user message) keeps the
        // opening user row alive even when the block covers it; the D-run
        // retires the rest of the range (the assistant row).
        assert.equal(h.rowsWith("turn-1-marker answer"), 0, "the fold's D-run retired the covered row");
        assert.equal(h.rowsWith("turn-1-marker question"), 1, "the first-user pin keeps the opening user row (#3640)");
        assert.equal(h.rowsWith("turn-5 padding question"), 1, "the surviving history is NOT re-booked");

        // ---- T3 (post-fold incremental replay): the #9886 regression pin.
        // The fold turn (T2) used to LOSE its own reply row: the fold advances
        // the ledger mid-turn, so save()'s re-flush of the already-booked req
        // batch CAS-rejected on the stale baseSeq and the row stranded -- then
        // the next [anchor+delta] replay misaligned into a 500 (#9886). With
        // the fix, the fold turn's req batch is not re-flushed and the reply
        // row lands on a fresh post-fold number: T3 aligns again.
        const reply2 = collectReply(r2.raw);
        assert.ok(reply2.thinking.includes("bili-anchor"), `T2's reply carries the wire anchor on the think channel (got: ${reply2.thinking.slice(0, 120)}`);
        assert.ok(reply2.text.includes('dir="res"'), "T2's reply carries the res citation tag");
        const r3 = await h.post([
            replyElement(reply2.text, reply2.thinking),
            { role: "user", content: "follow-up question after the fold" },
        ]);
        assert.equal(r3.status, 200, `T3 -> ${r3.status}: ${r3.raw.slice(0, 300)}`);
        assert.match(r3.header("x-bili-ack") ?? "", /^\d+$/, "T3 acks its record");
        const up4 = JSON.parse(h.forwardedRaw[3]!) as { messages?: Array<{ role?: string; content?: unknown }> };
        const up4Text = JSON.stringify(up4.messages ?? []);
        assert.ok(up4Text.includes(SUMMARY), "T3's wire view carries the fold summary");
        assert.ok(!up4Text.includes("turn-1-marker answer"), "the retired row does not come back into the wire view");
        await h.settle();
        // Exactly-once booking across the replay: the surviving history is not
        // re-booked, the new tail lands once, and the fold turn's own reply row
        // (the one #9886 used to strand) is now in the ledger.
        assert.equal(h.rowsWith("turn-5 padding question"), 1, "the surviving history is NOT re-booked by the replay");
        assert.equal(h.rowsWith("follow-up question after the fold"), 1, "the new tail booked exactly once");
        // #9886: the fold turn's (T2) OWN reply row is the one that used to be
        // stranded (its save() CAS-threw on the fold's pre-flush) -- pin it in
        // the ledger, not just on the wire. "third plain answer" is T3's own
        // reply (a different row), asserted separately below.
        assert.ok(h.rowsWith("second plain answer") >= 1, "the fold turn's (T2) reply row booked in the ledger (#9886 -- was stranded before the fix)");
        assert.ok(h.rowsWith("third plain answer") >= 1, "T3's own reply row booked");
    } finally {
        await h.close();
    }
});

// The #9886 edge variant: the model emits text AND the compress tool_use in
// the SAME response -- the intermediate text streams first, so the speculative
// res number is drawn BEFORE the fold moves the ledger. The fold must yield to
// the in-flight draw (it books on the numbers ABOVE it, never reusing the
// frontier the turn already holds), and the reply row must still land on the
// number the wire tag cites -- otherwise the next replay misaligns into a 500.
test("text-before-compress edge (#9886): the fold turn's reply row books on the number the wire tag cites even when the model emits text before the compress call in the same response", async () => {
    const h = await harness([textScript("first plain answer"), textThenCompressScript(), textScript("second plain answer")]);
    try {
        const r1 = await h.post(sizedHistory());
        assert.equal(r1.status, 200, `T1 -> ${r1.status}: ${r1.raw.slice(0, 300)}`);
        const reply1 = collectReply(r1.raw);
        await h.settle();

        const r2 = await h.post([
            replyElement(reply1.text, reply1.thinking),
            { role: "user", content: "please compress the earlier history" },
        ]);
        assert.equal(r2.status, 200, `T2 -> ${r2.status}: ${r2.raw.slice(0, 300)}`);
        assert.equal(h.forwardedRaw.length, 3, `the proxy re-requested after executing compress; calls=${h.forwardedRaw.length}`);
        await h.settle();

        const reply2 = collectReply(r2.raw);
        const cited = reply2.text.match(/dir="res"[^>]*>m(\d+)</);
        assert.ok(cited, `T2's reply cites a res number on the wire (got: ${reply2.text.slice(0, 200)})`);
        const r3 = await h.post([
            replyElement(reply2.text, reply2.thinking),
            { role: "user", content: "follow-up question after the fold" },
        ]);
        assert.equal(r3.status, 200, `T3 -> ${r3.status}: ${r3.raw.slice(0, 300)}`);
        await h.settle();
        // The cited number resolved to a booked row in the ledger, so the
        // [anchor+delta] replay aligned. (A stranded row does NOT 500 in this
        // edge variant -- master returns 200 with the turn silently suppressed
        // and the follow-up never booked; the 500 shape belongs to the main
        // test. The discriminator is the exactly-once booking below.) The row's
        // bytes carry the very tag the wire cited (save() prefixes the minted
        // earlyTag), so the cited ref appears as >m<digits>< in the ledger.
        assert.ok(h.rowsWith(`>m${cited[1].padStart(5, "0")}<`) >= 1, `the cited res row m${cited[1]} is booked in the ledger`);
        assert.equal(h.rowsWith("turn-5 padding question"), 1, "the surviving history is NOT re-booked");
        assert.equal(h.rowsWith("follow-up question after the fold"), 1, "the new tail booked exactly once");
        // #9886: the fold's carrier row survives the reply's explicit-rid booking.
        // If the carrier did NOT yield to the in-flight mint (a regressed
        // inflightRidFloor), the reply's explicit rid would BIND to the carrier
        // row and U-overwrite its summary bytes -- the cited-row and exactly-once
        // assertions above would still pass (false green), so pin the carrier via
        // T3's wire view, which is rebuilt from the ledger and carries the summary.
        const up4 = JSON.parse(h.forwardedRaw[3]!) as { messages?: Array<{ role?: string; content?: unknown }> };
        assert.ok(JSON.stringify(up4.messages ?? []).includes(SUMMARY), "T3's wire view carries the fold summary -- the carrier survived the reply booking");
    } finally {
        await h.close();
    }
});
