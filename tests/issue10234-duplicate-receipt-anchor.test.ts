/**
 * #10234 / #10247 regression: bili mints the same compress receipt anchor
 * twice on ONE assistant element — the visible receipt marker content line AND
 * the reasoning channel copy (both contracts stay). The incremental probe must
 * treat that REAL pair (exactly one content copy + exactly one reasoning copy
 * on one server-reply element) as one logical anchor, while every other
 * repeat/quoted/look-alike shape still rejects loudly (#10247 narrowing:
 * same channel twice, >2 copies overall, copies split across elements, copies
 * on an unattributable carrier field, copies on non-server-reply elements) and
 * signed reasoning bytes are never rewritten.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.NODE_ENV = "test";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpTag, defaultConfig, indexToRef } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest, peekSession } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { probeIncrResend, type IncrGate } from "../src/server/egress-incremental.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { probeStreamedBody, scanStreamed, streamReadBody } from "../src/server/body-stream.ts";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";

const MODEL = "claude-test";
const CONV = "issue10234-conv";
const WINDOW = 400_000;
const SUMMARY = "plugin e2e compress summary with enough context about the folded range";

const testRoot = mkdtempSync(join(tmpdir(), "bili-10234-"));
test.after(() => { _resetStoreForTest(); rmSync(testRoot, { recursive: true, force: true }); });

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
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
    const compressArgs = JSON.stringify({ startId: "m00001", endId: "m00010", topic: "plug-arm-topic", summary: SUMMARY });
    return [
        anthropicSse("message_start", { type: "message_start", message: { id: "msg_arm_c", role: "assistant", usage: { input_tokens: 55 } } }),
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_c_1", name: "compress", input: {} } }),
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: compressArgs } }),
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }),
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } }),
        anthropicSse("message_stop", { type: "message_stop" }),
    ];
}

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

function replyElement(text: string, thinking: string, signature?: string): { role: string; content: Array<Record<string, string>> } {
    const content: Array<Record<string, string>> = [];
    if (thinking.length > 0) {
        content.push(signature === undefined
            ? { type: "thinking", thinking }
            : { type: "thinking", thinking, signature });
    }
    if (text.length > 0) content.push({ type: "text", text });
    return { role: "assistant", content };
}

test("#10234 real HTTP round-trip: duplicate receipt anchor on one assistant element succeeds and stays ledger-consistent", async () => {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    _resetSessionsForTest();
    _resetPluginStateForTest();
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    _setForTest({});
    const forwardedRaw: string[] = [];
    let call = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            forwardedRaw.push(rawBody);
            const n = call++;
            if (n === 0) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                for (const line of textScript("first plain answer")) res.write(line);
                res.end();
                return;
            }
            if (n === 1) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                for (const line of compressToolScript()) res.write(line);
                res.end();
                return;
            }
            if (!rawBody.includes("follow-up question after the fold")) {
                res.writeHead(500, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "boom" } }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            for (const line of textScript("follow-up plain answer")) res.write(line);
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
    const post = async (messages: Array<Record<string, unknown>>): Promise<{ status: number; raw: string; header: (n: string) => string | null }> => {
        const resp = await fetch(`${base}/bili/http://127.0.0.1:${upstreamPort}/v1/messages`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-bili-plugin": "opencode",
                "x-bili-plugin-conversation": CONV,
                "x-bili-plugin-compression": "proxy",
            },
            body: JSON.stringify({
                model: MODEL, max_tokens: 1024, stream: true,
                system: "You are a test assistant.",
                messages,
                tools: [{ name: "read_file", description: "read a file", input_schema: { type: "object", properties: {} } }],
            }),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await resp.text();
        const h = new Map([...resp.headers].map(([k, v]) => [k.toLowerCase(), v]));
        return { status: resp.status, raw: text, header: (n) => h.get(n) ?? null };
    };
    const settle = async (): Promise<void> => {
        const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
        assert.equal(await race(store.afterNextFlush(CONV), 20_000), true, "flush landed");
        assert.equal(await race(store.afterNextFlush(CONV), 20_000), true, "second flush settled");
    };
    try {
        const r1 = await post(sizedHistory());
        assert.equal(r1.status, 200, r1.raw.slice(0, 300));
        const reply1 = collectReply(r1.raw);
        await settle();

        const r2 = await post([
            {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: reply1.thinking },
                    { type: "text", text: reply1.text },
                    { type: "tool_use", id: "read_1", name: "read_file", input: { path: "README.md" } },
                ],
            },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "read_1", content: "tool output before the fold" }] },
        ]);
        assert.equal(r2.status, 200, r2.raw.slice(0, 300));
        const reply2 = collectReply(r2.raw);
        const ridMatch = /rid=\\?"(\d{1,15})\\?"/.exec(reply2.thinking);
        assert.ok(ridMatch, `the reasoning channel carries the receipt anchor (got ${reply2.thinking.slice(0, 120)})`);
        const rid = Number(ridMatch[1]);
        const anchor = renderAnchorTag(rid);
        assert.ok(reply2.text.includes(anchor), "the visible marker content carries the same receipt anchor");
        assert.ok(reply2.thinking.includes(anchor), "the reasoning channel carries the same receipt anchor");
        await settle();

        const r3 = await post([
            replyElement(reply2.text, reply2.thinking, "sig-issue10234"),
            { role: "user", content: "follow-up question after the fold" },
        ]);
        assert.equal(r3.status, 200, `follow-up after duplicate receipt anchor must succeed: ${r3.raw.slice(0, 500)}`);
        assert.ok(r3.raw.includes("follow-up plain answer"), "the follow-up is served from upstream");
        assert.match(r3.header("x-bili-ack") ?? "", /^\d+$/, "the follow-up turn acks its record");
        const followUpForwarded = forwardedRaw.filter((b) => b.includes("follow-up question after the fold"));
        assert.equal(followUpForwarded.length, 1, "the follow-up hits upstream exactly once");
        const up = JSON.parse(followUpForwarded[0]!) as { messages?: Array<{ role?: string; content?: unknown }> };
        const upText = JSON.stringify(up.messages ?? []);
        assert.ok(upText.includes(SUMMARY), "the ledger seed carries the fold summary");
        assert.ok(upText.includes("follow-up question after the fold"), "the tail carries the new user turn");
        assert.ok(!upText.includes("turn-1-marker answer"), "the retired row does not come back");
        assert.ok(!upText.includes(anchor), "the echoed wire anchor does not reach the model");
        await settle();
        const live = store.egressOpLogStore()?.egressStateView(CONV) ?? [];
        const rowsWith = (needle: string) => live.filter((v) => (v.bytes ?? "").includes(needle)).length;
        assert.equal(rowsWith(SUMMARY), 1, "the fold carrier row stays booked exactly once");
        assert.equal(rowsWith("turn-1-marker question"), 1, "the pinned opening user row stays booked once");
        assert.equal(rowsWith("turn-5 padding question"), 0, "the folded history is not re-booked");
        assert.equal(rowsWith("first plain answer"), 1, "the surviving pre-fold reply is not re-booked");
        assert.equal(rowsWith("follow-up question after the fold"), 1, "the new tail is booked exactly once");
        assert.equal(rowsWith("follow-up plain answer"), 1, "the follow-up reply is booked exactly once");
        assert.equal(rowsWith("turn-1-marker answer"), 0, "the folded row stays retired");
        assert.equal(peekSession(CONV)?.metadata?.egressAuthority, true, "the egress session stays armed");
    } finally {
        store.cancelAll();
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});

function gate(protocol: IncrGate["protocol"]): IncrGate {
    return { protocol, pfOwned: false, responsesCompact: false };
}

function resContent(rid: number, text: string): string {
    return acpTag(indexToRef(rid), 1, "assistant", undefined, "res") + "\n" + text + renderAnchorTag(rid);
}

function openaiBody(messages: unknown[]): string {
    return JSON.stringify({ model: "test-model", messages });
}
function anthropicBody(messages: unknown[]): string {
    return JSON.stringify({ model: "test-model", max_tokens: 64, messages });
}
function googleBody(contents: unknown[]): string {
    return JSON.stringify({ model: "test-model", contents });
}
function responsesBody(input: unknown[]): string {
    return JSON.stringify({ model: "test-model", input });
}

async function streamProbe(protocol: IncrGate["protocol"], body: string) {
    const bytes = Buffer.from(body, "utf8");
    const req = Readable.from([bytes.subarray(0, 7), bytes.subarray(7)]) as unknown as IncomingMessage;
    req.headers = { "content-length": String(bytes.length) };
    req.method = "POST";
    req.url = protocol === "anthropic" ? "/v1/messages" : "/v1/chat/completions";
    const streamed = await streamReadBody(protocol, req, {
        decodingSignal: new AbortController().signal,
        admission: { observe: () => undefined },
    });
    return probeStreamedBody(scanStreamed(streamed), streamed, protocol, gate(protocol));
}

test("#10247 probe: the REAL dual channel (one content + one reasoning copy) on one server-reply element arms", () => {
    const rid = 13;
    const anchor = renderAnchorTag(rid);
    const bodies: Array<{ protocol: IncrGate["protocol"]; body: string }> = [
        {
            protocol: "openai",
            body: openaiBody([
                { role: "user", content: "hello" },
                // reasoning_content serialized BEFORE content puts the receipt copy
                // last in scan order — still one assistant element, two channels.
                { role: "assistant", reasoning_content: anchor, content: resContent(rid, "visible") },
            ]),
        },
        {
            protocol: "anthropic",
            body: anthropicBody([
                { role: "user", content: [{ type: "text", text: "hello" }] },
                {
                    role: "assistant",
                    content: [
                        { type: "thinking", thinking: anchor, signature: "sig-abc" },
                        { type: "text", text: resContent(rid, "visible") },
                    ],
                },
            ]),
        },
        {
            protocol: "google",
            body: googleBody([
                { role: "user", parts: [{ text: "hello" }] },
                { role: "model", parts: [{ text: anchor, thought: true }, { text: resContent(rid, "visible") }] },
            ]),
        },
        // NOTE the responses wire renders the pair in TWO SEPARATE items (a
        // `message` item + a `reasoning` item), so a dual-channel pair inside ONE
        // responses item does not exist — that wire has no positive row (its
        // repeats are asserted under the rejection table below).
    ];
    for (const { protocol, body } of bodies) {
        const before = body;
        const r = probeIncrResend({ gate: gate(protocol), bodyText: body, gateOn: true });
        assert.ok(r !== null, `${protocol}: the real dual-channel pair must arm`);
        assert.equal(r.hit.anchorRid, rid, `${protocol}: forks at the receipt anchor rid`);
        assert.equal(r.hit.anchorIndex, 1, `${protocol}: forks on the assistant element`);
        assert.equal(body, before, `${protocol}: probe leaves request bytes untouched`);
    }
});

test("#10247 probe: a lone rendered copy still arms (the duplicate gate does not over-trigger)", () => {
    const rid = 7;
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(rid, "one visible copy") },
    ]);
    const r = probeIncrResend({ gate: gate("openai"), bodyText: body, gateOn: true });
    assert.ok(r !== null, "a single content anchor arms");
    assert.equal(r.hit.anchorRid, rid);
    assert.equal(r.hit.anchorIndex, 1);
});

test("#10247 probe: every other repeat shape still hard-rejects (narrowed from #10234)", () => {
    const rid = 13;
    const anchor = renderAnchorTag(rid);
    const rejects: Array<{ protocol: IncrGate["protocol"]; body: string; why: string }> = [
        {
            protocol: "openai",
            why: "two copies inside the CONTENT channel",
            body: openaiBody([
                { role: "user", content: "hello" },
                { role: "assistant", content: `${resContent(rid, "visible")}\n${anchor}` },
            ]),
        },
        {
            protocol: "anthropic",
            why: "two copies inside the REASONING channel",
            body: anthropicBody([
                { role: "user", content: [{ type: "text", text: "hello" }] },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: resContent(rid, "visible") },
                        { type: "thinking", thinking: `${anchor}\n${anchor}`, signature: "sig-abc" },
                    ],
                },
            ]),
        },
        {
            protocol: "google",
            why: "two copies inside the REASONING channel",
            body: googleBody([
                { role: "user", parts: [{ text: "hello" }] },
                {
                    role: "model",
                    parts: [
                        { text: resContent(rid, "visible") },
                        { text: anchor, thought: true },
                        { text: anchor, thought: true },
                    ],
                },
            ]),
        },
        {
            protocol: "openai",
            why: "three copies overall (dual channel + one extra content copy)",
            body: openaiBody([
                { role: "user", content: "hello" },
                { role: "assistant", reasoning_content: anchor, content: `${resContent(rid, "visible")}\n${anchor}` },
            ]),
        },
        {
            protocol: "anthropic",
            why: "the second copy rides a non-channel field (tool_use input)",
            body: anthropicBody([
                { role: "user", content: [{ type: "text", text: "hello" }] },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: resContent(rid, "visible") },
                        { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: anchor } },
                    ],
                },
            ]),
        },
        {
            protocol: "responses",
            why: "two copies inside one output_text block (responses has no in-item dual channel)",
            body: responsesBody([
                { role: "user", content: "hello" },
                { type: "message", role: "assistant", content: [{ type: "output_text", text: `${resContent(rid, "visible")}\n${anchor}` }] },
            ]),
        },
    ];
    for (const { protocol, body, why } of rejects) {
        assert.throws(() => probeIncrResend({ gate: gate(protocol), bodyText: body, gateOn: true }),
            /ambiguous cut point/,
            `${protocol}: ${why} must hard-reject`);
    }
});

test("#10247 streaming arm: the same narrowing holds where only the LAST anchor is resolved", async () => {
    // body-stream.ts resolveLastAnchor hands the probe ONE anchor, so the
    // anchor-set count alone cannot see a repeat — the element-local carrier
    // scan must judge the pair identically on the streaming arm.
    const rid = 13;
    const anchor = renderAnchorTag(rid);
    const dual = anthropicBody([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        {
            role: "assistant",
            content: [
                { type: "thinking", thinking: anchor, signature: "sig-abc" },
                { type: "text", text: resContent(rid, "visible") },
            ],
        },
    ]);
    const sameChannel = anthropicBody([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: `${resContent(rid, "visible")}\n${anchor}` }] },
    ]);
    const dualProbe = await streamProbe("anthropic", dual);
    assert.ok(dualProbe !== null, "streaming arm: the real dual-channel pair arms");
    assert.equal(dualProbe.hit.anchorRid, rid);
    assert.equal(dualProbe.hit.anchorIndex, 1);
    await assert.rejects(() => streamProbe("anthropic", sameChannel), /ambiguous cut point/,
        "streaming arm: two content copies still hard-reject");
});

test("#10234 probe: same rid on two different assistant elements still hard-rejects", () => {
    const rid = 13;
    const anchor = renderAnchorTag(rid);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(rid, "first reply") },
        { role: "assistant", content: `second reply ${anchor}` },
    ]);
    assert.throws(() => probeIncrResend({ gate: gate("openai"), bodyText: body, gateOn: true }),
        /ambiguous cut point/,
        "two distinct server-reply elements with one rid are ambiguous");
});

test("#10234 probe: user quotes and duplicated non-server-reply anchors still hard-reject", () => {
    const rid = 9;
    const anchor = renderAnchorTag(rid);
    const quoted = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(rid, "real reply") },
        { role: "user", content: `quoted ${anchor}` },
    ]);
    assert.throws(() => probeIncrResend({ gate: gate("openai"), bodyText: quoted, gateOn: true }),
        /ambiguous cut point/,
        "assistant copy + user quote with the same rid still rejects");
    const sameUserElement = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: `first ${anchor} second ${anchor}` },
    ]);
    assert.throws(() => probeIncrResend({ gate: gate("openai"), bodyText: sameUserElement, gateOn: true }),
        /ambiguous cut point/,
        "repeated anchors on a user element are not deduped as a server-reply anchor");
});

test("#10234 probe: tool look-alike collision still forks the real reply (#9072-H1)", () => {
    const rid = 2;
    const anchor = renderAnchorTag(rid);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(rid, "real reply") },
        { role: "tool", tool_call_id: "call_1", content: `docstring:\n${anchor}\n...\n${anchor}\n` },
    ]);
    const r = probeIncrResend({ gate: gate("openai"), bodyText: body, gateOn: true });
    assert.ok(r !== null, "the look-alike collision must not wedge the probe");
    assert.equal(r.hit.anchorRid, rid);
    assert.equal(r.hit.anchorIndex, 1);
});
