// #9963 / #10197: a fold can be the last thing the client sees before
// reconnecting. Replay the actual receipt as a single assistant message.
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createCore, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressTurnDelta } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { runCompressLoop, createOpenaiAdapter, createResponsesAdapter } from "../src/loop/index.ts";
import { streamReadBody, scanStreamed, probeStreamedBody } from "../src/server/body-stream.ts";
import { createSession } from "../src/session.ts";
import { withFetchTransport } from "../src/fetch-transport.ts";
import { renderAnchorTag, scanAnchorTags } from "../src/server/egress-anchor.ts";
import { probeIncrResend, assembleIncrementalView, readLastAnchorRid } from "../src/server/egress-incremental.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { registerEgressPending } from "../src/server/egress-pending.ts";
import { buildVisibilityMarker } from "../src/loop/core.ts";
import { compressLoopResponsesJson } from "../src/compress-loop-responses.ts";
import { compressLoopAnthropicJson } from "../src/compress-loop-anthropic.ts";
import type { LoopCtx } from "../src/loop/index.ts";

setRegistryForTest({});

function msg(i: number, role: "user" | "assistant"): CoreMessage {
    return { id: `r${i}`, role, text: `message ${i} ` + "A".repeat(400), ts: 1_700_000_000_000 + i * 1000 } as unknown as CoreMessage;
}
function hermeticConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}
const frame = (delta: Record<string, unknown>, finishReason?: string) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta, finish_reason: finishReason ?? null }] })}\n\n`;

const request = { url: "https://model.invalid/turn", headers: { "content-type": "application/json" } };
const range = { startRef: "m00001", endRef: "m00005", summary: "Folded early exchange " + "S".repeat(120) };

async function withFold(
    protocol: "openai" | "responses" | "anthropic",
    exercise: (ctx: LoopCtx, store: SessionStore) => Promise<void>,
) {
    const dir = mkdtempSync(join(tmpdir(), "bili-9963c-"));
    const sid = "sess-" + dir.slice(-6);
    const previousConfig = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = join(dir, "config.json");
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    try {
        const kernel = createCore({ timestamps: true });
        const config = hermeticConfig();
        const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
        const session = createSession(sid, { protocol });
        session.metadata.egressAuthority = true;
        session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
        const warm = kernel.processTurn({ messages: msgs, state: session.state, config, tokenCount: 800, tokenCountSource: "usage" });
        session.state = warm.state;
        recordEgressTurn(planEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid, prev: undefined, conversation: msgs, systemText: "sys", nowMs: 5_000_000 }));
        const messages = egressOpLogSource(session)!;
        await exercise({ core: kernel, config, messages, session, log: () => {}, protocol }, store);
    } finally {
        _resetStoreForTest();
        if (previousConfig === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = previousConfig;
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
}

async function openaiFold(ctx: LoopCtx, ranges = [range], before = "") {
    const args = JSON.stringify({ content: ranges });
    const call = { index: 0, id: "call_cmp", type: "function", function: { name: "compress", arguments: args } };
    const stream = (before ? frame({ role: "assistant", content: before }) : "")
        + frame({ role: "assistant", content: null, tool_calls: [call] }) + frame({}, "tool_calls") + "data: [DONE]\n\n";
    const chunks: Buffer[] = [];
    const body = { model: "gpt", messages: [], stream: true };
    for await (const chunk of runCompressLoop(new Response(stream).body!, ctx, body, request, createOpenaiAdapter({ model: "gpt" }))) {
        chunks.push(chunk);
    }
    const deltas = Buffer.concat(chunks).toString("utf8").split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)).choices[0].delta);
    return {
        role: "assistant",
        content: deltas.map((d) => d.content).join(""),
        reasoning_content: deltas.map((d) => d.reasoning_content).join(""),
    };
}

function completedTurn(content = "continued") {
    const text = content ? frame({ role: "assistant", content }) : "";
    return new Response(text + frame({}, "stop") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
    });
}

function carrierRid(store: SessionStore, sid: string): number {
    const rows = store.egressOpLogStore()!.egressStateView(sid).filter((r) => r.msgid?.startsWith("acp_summary_"));
    assert.equal(rows.length, 1);
    assert.ok(typeof rows[0].rid === "number");
    return rows[0].rid;
}

function beginReply(ctx: LoopCtx, store: SessionStore, withPrior = true) {
    const { session } = ctx;
    const sessionId = session.id;
    session.stats.requests = 1;
    if (withPrior) {
        const previous = createHandoffReply(session, () => true, ctx.protocol);
        previous.append("0", "text", "prior answer");
        const previousRid = previous.save();
        assert.ok(previousRid);
        assert.equal(readLastAnchorRid(sessionId), previousRid);
        session.stats.requests++;
    }
    recordEgressTurn(planEgressTurn({
        store: store.egressOpLogStore()!, sessionId, prev: undefined, systemText: "sys", nowMs: 5_001_000,
        conversation: [{ id: "", role: "user", contentType: "text", text: "fold now" }],
        incrementalResend: true, reanchor: false,
        deferTo: (batch) => { ctx.egressPendingHandle = registerEgressPending(sessionId, batch, "turn:fold"); },
    }));
    assert.ok(ctx.egressPendingHandle);
    ctx.reply = createHandoffReply(session, () => true, ctx.protocol, ctx.egressPendingHandle);
}

async function replayView(ctx: LoopCtx, store: SessionStore, ...history: Record<string, unknown>[]) {
    const bodyText = JSON.stringify({ messages: [...history, { role: "user", content: "resume" }] });
    const gate = { protocol: "openai" as const, pfOwned: false, responsesCompact: false };
    const probe = probeIncrResend({ gate, bodyText, gateOn: true });
    assert.ok(probe);
    const assemble = (hit: typeof probe.hit) => assembleIncrementalView({
        hit, st: store.egressOpLogStore()!, sessionId: ctx.session.id,
        log: () => {}, lastAnchorRid: readLastAnchorRid(ctx.session.id),
    });
    const view = assemble(probe.hit);
    const raw = Buffer.from(bodyText);
    const req = Readable.from([raw.subarray(0, 35), raw.subarray(35)]) as IncomingMessage;
    req.headers = { "content-length": String(raw.length) };
    const streamed = await streamReadBody("openai", req, { decodingSignal: new AbortController().signal, admission: { observe() {} } });
    try {
        const streamedProbe = probeStreamedBody(scanStreamed(streamed), streamed, "openai", gate);
        assert.ok(streamedProbe);
        assert.equal(streamedProbe.hit.anchorRid, probe.hit.anchorRid);
        assert.equal(streamedProbe.hit.replyAnchorRid, probe.hit.replyAnchorRid);
        assert.deepEqual(assemble(streamedProbe.hit), view);
    } finally {
        streamed.dispose();
    }
    return view;
}

async function replay(ctx: LoopCtx, store: SessionStore, ...history: Record<string, unknown>[]) {
    const view = await replayView(ctx, store, ...history);
    assert.equal(view.reconcile, false);
    assert.equal(view.tailCount, 1);
    assert.equal(view.core.at(-1)?.text, "resume");
    assert.ok(view.seed.some((message) => message.text?.includes(range.summary)), "folded summary is in the replay seed");
    assert.equal(view.seed.filter((message) => message.text?.includes("message 20 ")).length, 1);
    assert.equal(view.seed.filter((message) => message.text?.includes("fold now")).length, 1);
    return view.seed;
}

for (const visible of [true, false]) {
    for (const phase of ["before", "continued", "empty"] as const) {
        test("#9963: replay a booked fold, reply=" + phase + ", visibilityMarkers=" + visible, () => withFold("openai", async (ctx, store) => {
            if (!visible) ctx.visibilityMarkers = false;
            beginReply(ctx, store);
            const previous = readLastAnchorRid(ctx.session.id);
            const bodies: string[] = [];
            const assistant = await withFetchTransport(async (_url, options) => {
                bodies.push(String(options.body));
                return completedTurn(phase === "continued" ? phase : "");
            }, () => openaiFold(ctx, [range], phase === "before" ? phase : ""));
            assert.equal(bodies.length, 1);
            assert.deepEqual(scanAnchorTags(bodies[0]), []);
            const carrier = carrierRid(store, ctx.session.id);
            const issued = readLastAnchorRid(ctx.session.id);
            assert.ok(issued);
            if (phase === "empty") {
                assert.equal(issued, previous);
                assert.equal(ctx.reply?.anchorTag(), null);
            } else {
                assert.ok(phase === "before" ? issued < carrier : issued > carrier);
                assert.ok(assistant.content.includes(phase));
            }
            if (visible) assert.match(assistant.content, /📦 \[ACP\] Compressed/);
            else assert.doesNotMatch(assistant.content, /\[ACP\]/);
            assert.deepEqual(scanAnchorTags(assistant.content).map((tag) => tag.rid), visible ? [carrier] : []);
            const final = phase === "empty" ? [] : [issued];
            assert.deepEqual(scanAnchorTags(assistant.reasoning_content).map((tag) => tag.rid), visible ? final : [carrier, ...final]);
            const { role, content, reasoning_content } = assistant;
            for (const message of [assistant, { role, reasoning_content, content }]) {
                const seed = await replay(ctx, store, message);
                if (phase !== "empty") assert.equal(seed.filter((row) => row.text?.includes(phase)).length, 1);
            }
        }));
    }
}

test("#9963: a first fold interrupted before any reply is replayable", () => withFold("openai", async (ctx, store) => {
    beginReply(ctx, store, false);
    const assistant = await withFetchTransport(async () => completedTurn(""), () => openaiFold(ctx));
    assert.equal(readLastAnchorRid(ctx.session.id), undefined);
    assert.ok(assistant.content.includes(renderAnchorTag(carrierRid(store, ctx.session.id))));
    await replay(ctx, store, assistant);
}));

for (const phase of ["before", "continued"] as const) {
    test("#9963: a content-only client keeps the booked reply, phase=" + phase, () => withFold("openai", async (ctx, store) => {
        beginReply(ctx, store);
        const { role, content } = await withFetchTransport(async () => completedTurn(phase === "before" ? "" : phase),
            () => openaiFold(ctx, [range], phase === "before" ? phase : ""));
        assert.ok(content.includes(renderAnchorTag(carrierRid(store, ctx.session.id))));
        assert.ok(content.includes('dir="res"'));
        const seed = await replay(ctx, store, { role, content });
        assert.equal(seed.filter((row) => row.text?.includes(phase)).length, 1);
    }));
}

test("#1086: a content-only replay advances past the booked text turns after a fold", () => withFold("openai", async (ctx, store) => {
    beginReply(ctx, store);
    const { role, content } = await withFetchTransport(async () => completedTurn(), () => openaiFold(ctx));
    const receipt = { role, content };
    const sessionId = ctx.session.id;
    const user = { role: "user", content: "second question" };
    ctx.session.stats.requests++;
    recordEgressTurn(planEgressTurn({
        store: store.egressOpLogStore()!, sessionId, prev: undefined, systemText: "sys", nowMs: 5_002_000,
        conversation: [{ id: "", role: "user", contentType: "text", text: user.content }],
        incrementalResend: true, reanchor: false,
        deferTo: (batch) => { ctx.egressPendingHandle = registerEgressPending(sessionId, batch, "turn:second"); },
    }));
    const reply = createHandoffReply(ctx.session, () => true, ctx.protocol, ctx.egressPendingHandle);
    reply.append("0", "text", "second answer");
    const tag = reply.mintEarly();
    assert.ok(tag);
    assert.ok(reply.save());
    const second = { role, content: tag + "second answer" };
    const seed = await replay(ctx, store, receipt, user, second);
    for (const text of ["continued", user.content, "second answer"]) {
        assert.equal(seed.filter((row) => row.text?.includes(text)).length, 1);
    }
    for (const result of ["[Compression no-op: already folded]", "[Compression FAILED: invalid range]"]) {
        const marker = buildVisibilityMarker("compress", result);
        const marked = await replay(ctx, store, receipt, user, { role, content: marker + second.content });
        assert.deepEqual(marked, seed);
    }
    const ending = renderAnchorTag(carrierRid(store, sessionId)) + "\n";
    const receiptOnly = content.slice(0, content.indexOf(ending) + ending.length);
    const swapped = await replayView(ctx, store, { role, content: receiptOnly + second.content });
    assert.equal(swapped.reconcile, true);
    assert.equal(swapped.seed.some((row) => row.text?.includes(user.content)), false);
    assert.ok(swapped.core.some((row) => row.text?.includes("second answer")));
    for (const [middle, last] of [
        [{ ...user, content: "edited question" }, second],
        [user, { ...second, role: "user" }],
        [user, { ...second, role: "tool", tool_call_id: "call_other" }],
        [user, { ...second, content: "quoted " + second.content }],
        [user, { ...second, content: second.content + " edited" }],
        [user, { ...second, content: tag + second.content }],
        [user, { ...second, content: "", reasoning_content: second.content }],
        [user, { ...second, content: "\n📦 [ACP] unrelated\n" + second.content }],
        [user, { ...second, content: "\n❌ [ACP] Compression FAILED-anything\n" + second.content }],
    ]) {
        const view = await replayView(ctx, store, receipt, middle, last);
        assert.equal(view.reconcile, true);
        assert.equal(view.tailCount, 3);
        assert.equal(view.seed.filter((row) => row.text?.includes("continued")).length, 1);
    }
}));

test("#9963: an edit on the receipt message stays in the unbooked tail", () => withFold("openai", async (ctx, store) => {
    beginReply(ctx, store);
    const { role, content } = await withFetchTransport(async () => completedTurn(), () => openaiFold(ctx));
    const view = await replayView(ctx, store, { role, content: content + " edited" });
    assert.equal(view.reconcile, true);
    assert.equal(view.tailCount, 2);
    assert.equal(view.seed.some((row) => row.text?.includes("continued")), false);
    assert.ok(view.seed.some((row) => row.text?.includes("fold now")));
    assert.ok(view.core.some((row) => row.text?.includes("continued edited")));
    const tool_calls = [{ id: "call_public", type: "function", function: { name: "public_tool", arguments: "{}" } }];
    const withCall = await replayView(ctx, store, { role, content, tool_calls });
    assert.ok(withCall.core.some((row) => row.toolCallId === "call_public"));
    const ledger = store.egressOpLogStore()!;
    const sessionId = ctx.session.id;
    const carrier = carrierRid(store, sessionId);
    recordEgressTurnDelta(planEgressTurn({
        store: ledger, sessionId, prev: undefined, systemText: "sys", nowMs: 5_002_000,
        conversation: view.core.slice(view.seedCount), incrementalResend: true,
        reconcileAnchorRid: view.reconcileAnchorRid, reanchor: false,
    }));
    const saved = ledger.egressStateView(sessionId);
    assert.equal(carrierRid(store, sessionId), carrier);
    assert.equal(saved.filter((row) => row.bytes.includes("continued")).length, 1);
    assert.equal(saved.filter((row) => row.bytes.includes("continued edited")).length, 1);
    assert.equal(saved.filter((row) => row.bytes.includes("fold now")).length, 1);
}));

test("#9963: a rejected endpoint named FAILED cannot turn a booked fold into a failure receipt", () => withFold("openai", async (ctx, store) => {
    beginReply(ctx, store);
    const bodies: string[] = [];
    const invalid = { ...range, startRef: "FAILED", endRef: "m00009" };
    const { role, content } = await withFetchTransport(async (_url, options) => {
        bodies.push(String(options.body));
        return completedTurn();
    }, () => openaiFold(ctx, [range, invalid]));
    const carrier = carrierRid(store, ctx.session.id);
    assert.match(content, /📦 \[ACP\] Compressed/);
    assert.deepEqual(scanAnchorTags(content).map((tag) => tag.rid), [carrier]);
    assert.equal(bodies.length, 1);
    assert.deepEqual(scanAnchorTags(bodies[0]), []);
    const seed = await replay(ctx, store, { role, content });
    assert.equal(seed.filter((row) => row.text?.includes("continued")).length, 1);
}));

test("#9963: a repeated reasoning anchor before the receipt still fails closed", () => {
    const reply = renderAnchorTag(23);
    const assistant = { role: "assistant", reasoning_content: reply + reply, content: renderAnchorTag(22) };
    const bodyText = JSON.stringify({ messages: [assistant, { role: "user", content: "resume" }] });
    const gate = { protocol: "openai" as const, pfOwned: false, responsesCompact: false };
    assert.throws(() => probeIncrResend({ gate, bodyText, gateOn: true }), /duplicate reply anchor rid 23/);
});

test("#9963: invalid endpoints cannot issue a cut point on failure or retry", () => withFold("openai", async (ctx, store) => {
    const invalid = { ...range, startRef: "x\n" + renderAnchorTag(7) + "\ny" };
    const bodies: string[] = [];
    const assistant = await withFetchTransport(async (_url, options) => {
        bodies.push(String(options.body));
        return completedTurn();
    }, () => openaiFold(ctx, [invalid]));
    assert.equal(store.egressOpLogStore()!.egressStateView(ctx.session.id).some((row) => row.type === "acp_summary"), false);
    assert.match(assistant.content, /\[ACP\] Compression (no-op|FAILED)/);
    assert.equal(bodies.length, 1);
    assert.deepEqual(scanAnchorTags(JSON.stringify(assistant)), []);
    assert.deepEqual(scanAnchorTags(bodies[0]), []);
}));

test("#9963: only the appended receipt stamp follows a successful heading", () => {
    const heading = "[Compressed m00001–m00005 → 1 block(s)]";
    const receipt = [heading, "quoted FAILED", renderAnchorTag(7), renderAnchorTag(21)].join("\n");
    assert.equal(buildVisibilityMarker("compress", receipt), "\n📦 [ACP] Compressed m00001–m00005 → 1 block(s)\n" + renderAnchorTag(21) + "\n");
    assert.equal(buildVisibilityMarker("compress", { text: receipt }), "\n📦 [ACP] Compressed m00001–m00005 → 1 block(s)\n");
    assert.equal(buildVisibilityMarker("compress", { text: "[Compression FAILED]\n" + renderAnchorTag(7) }), "\n❌ [ACP] Compression FAILED\n");
});

test("#9963: a tag quoted in a summary cannot become the receipt anchor", () => withFold("openai", async (ctx, store) => {
    ctx.visibilityMarkers = false;
    const quoted = { ...range, summary: range.summary + " quoted " + renderAnchorTag(7) };
    const receipts: string[] = [];
    const assistant = await withFetchTransport(async (_url, options) => {
        const body = JSON.parse(String(options.body));
        receipts.push(body.messages.find((item: { tool_call_id?: string }) => item.tool_call_id === "call_cmp")?.content);
        return completedTurn();
    }, () => openaiFold(ctx, [quoted]));
    assert.equal(receipts.length, 1);
    assert.deepEqual(scanAnchorTags(receipts[0]).map((tag) => tag.rid), [7]);
    assert.equal(assistant.reasoning_content, renderAnchorTag(carrierRid(store, ctx.session.id)));
}));

test("#9963: a fold without a carrier cannot mint an anchor from a summary", () => withFold("openai", async (ctx, store) => {
    ctx.skipCarrierBooking = true;
    const quoted = { ...range, summary: range.summary + " quoted " + renderAnchorTag(7) };
    const assistant = await withFetchTransport(async () => completedTurn(), () => openaiFold(ctx, [quoted]));
    assert.equal(store.egressOpLogStore()!.egressStateView(ctx.session.id).some((r) => r.msgid?.startsWith("acp_summary_")), false);
    assert.match(assistant.content, /Compressed/);
    assert.deepEqual(scanAnchorTags(JSON.stringify(assistant)), []);
}));

function sse(type: string, data: object) {
    return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

for (const visible of [true, false]) {
    test("#9963: Responses SSE delivers one receipt and one reply, visibilityMarkers=" + visible, () => withFold("responses", async (ctx, store) => {
        ctx.visibilityMarkers = visible;
        beginReply(ctx, store);
        const call = { type: "function_call", id: "fc_cmp", call_id: "call_cmp", name: "compress" };
        const args = JSON.stringify({ content: [range] });
        const done = sse("response.completed", { response: { id: "resp_done", status: "completed", output: [] } });
        const first = sse("response.output_item.added", { item: call, output_index: 0 })
            + sse("response.function_call_arguments.delta", { item_id: call.id, delta: args })
            + sse("response.output_item.done", { item: { ...call, arguments: args }, output_index: 0 }) + done;
        const item = { type: "message", id: "msg_2", role: "assistant" };
        const second = sse("response.output_item.added", { item: { ...item, content: [] }, output_index: 0 })
            + sse("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "continued" })
            + sse("response.output_item.done", { item: { ...item, content: [{ type: "output_text", text: "continued" }] }, output_index: 0 }) + done;
        const chunks: Buffer[] = [];
        const bodies: string[] = [];
        await withFetchTransport(async (_url, options) => {
            bodies.push(String(options.body));
            return new Response(second, { headers: { "content-type": "text/event-stream" } });
        }, async () => {
            const body = { model: "gpt", input: [], stream: true };
            for await (const chunk of runCompressLoop(new Response(first).body!, ctx, body, request, createResponsesAdapter())) chunks.push(chunk);
        });
        assert.equal(bodies.length, 1);
        assert.deepEqual(scanAnchorTags(bodies[0]), []);
        const items = Buffer.concat(chunks).toString().split("\n").filter((line) => line.startsWith("data: {"))
            .map((line) => JSON.parse(line.slice(6))).filter((event) => event.type === "response.output_item.done").map((event) => event.item);
        const carrier = carrierRid(store, ctx.session.id);
        const issued = readLastAnchorRid(ctx.session.id);
        assert.ok(issued && issued !== carrier);
        assert.deepEqual(scanAnchorTags(JSON.stringify(items)).map((tag) => tag.rid), [carrier, issued]);
        assert.equal(items[0].type, visible ? "message" : "reasoning");
        assert.match(JSON.stringify(items), /continued/);
    }));
}

async function jsonFold(ctx: LoopCtx, ranges = [range]) {
    const input = { content: ranges };
    if (ctx.protocol === "responses") {
        const call = { type: "function_call", id: "fc_cmp", call_id: "call_cmp", name: "compress", arguments: JSON.stringify(input) };
        await compressLoopResponsesJson({ output: [call] }, ctx, { input: [] }, request);
    } else {
        const call = { type: "tool_use", id: "call_cmp", name: "compress", input };
        await compressLoopAnthropicJson({ content: [call] }, ctx, {}, { messages: [] }, request);
    }
}

for (const protocol of ["responses", "anthropic"] as const) {
    test("#9963: " + protocol + " JSON sends a receipt without the new client anchor", () => withFold(protocol, async (ctx, store) => {
        const bodies: string[] = [];
        await withFetchTransport(async (_url, options) => {
            bodies.push(String(options.body));
            return Response.json({ id: "final", output: [], content: [] });
        }, () => jsonFold(ctx));
        carrierRid(store, ctx.session.id);
        assert.equal(bodies.length, 1);
        const body = JSON.parse(bodies[0]);
        if (protocol === "responses") {
            assert.equal(body.input.length, 1);
            assert.equal(body.input[0].type, "message");
            assert.equal(body.input[0].role, "user");
            assert.match(body.input[0].content, /^\n📦 \[ACP\] Compressed m00001–m00005/);
        } else {
            const response = body.messages.at(-1);
            assert.equal(response.role, "user");
            assert.equal(response.content.length, 1);
            const [result] = response.content;
            assert.equal(result.type, "tool_result");
            assert.equal(result.tool_use_id, "call_cmp");
            assert.match(result.content, /^\[Compressed m00001–m00005/);
        }
        assert.deepEqual(scanAnchorTags(bodies[0]), []);
    }));
}

const warning = "[External summary: 1 selected range(s) were not compressed.]";
for (const protocol of ["openai", "responses"] as const) {
    for (const visible of [true, false]) {
        test("#9963: " + protocol + " external partial fold, visibilityMarkers=" + visible, () => withFold(protocol, async (ctx, store) => {
            const target = { name: "local", protocol: "openai", url: "https://summary.invalid/v1/chat/completions", model: "summary", apiKey: "fixture" };
            Object.assign(ctx.config, { externalSummary: { enabled: true, targets: [target] } });
            ctx.visibilityMarkers = visible;
            const ranges = [range, { ...range, startRef: "m00007", endRef: "m00010" }];
            const receipts: string[] = [];
            let attempts = 0;
            const assistant = await withFetchTransport(async (url, options) => {
                if (url === target.url) {
                    attempts++;
                    if (attempts === 2) return Response.json({ error: { message: "range refused" } }, { status: 400 });
                    const message = { role: "assistant", content: "A shorter summary of the selected exchange." };
                    return Response.json({ choices: [{ index: 0, message, finish_reason: "stop" }] });
                }
                const body = JSON.parse(String(options.body));
                if (protocol === "responses") {
                    receipts.push(body.input.find((item: { role: string }) => item.role === "user")?.content);
                    return Response.json({ id: "final", output: [] });
                }
                receipts.push(body.messages.find((item: { tool_call_id?: string }) => item.tool_call_id === "call_cmp")?.content);
                return completedTurn();
            }, async () => protocol === "openai" ? openaiFold(ctx, ranges) : jsonFold(ctx, ranges));
            assert.equal(attempts, 2);
            assert.equal(receipts.length, 1);
            if (protocol === "responses" && !visible) assert.equal(receipts[0], warning);
            else {
                assert.match(receipts[0], /Compressed/);
                assert.equal(receipts[0].split(warning).length, 2);
            }
            assert.deepEqual(scanAnchorTags(receipts[0]), []);
            const carrier = carrierRid(store, ctx.session.id);
            if (assistant) {
                assert.deepEqual(scanAnchorTags(JSON.stringify(assistant)).map((tag) => tag.rid), [carrier]);
                if (visible) assert.ok(assistant.content.includes(warning));
                else assert.equal(assistant.reasoning_content, renderAnchorTag(carrier));
            }
        }));
    }
}
