/**
 * #10250 regression: the compress receipt <bili-anchor rid="N"></bili-anchor>
 * is a client/persistence cut point (#9963/#10014) and MUST NOT reach the
 * upstream model context (#9036 "锚点到不了模型").
 *
 * Model-visible loop copies are covered:
 *  - the proxy tool_result message built from pr.result (loop/core.ts);
 *  - the failed-only recovery receipt re-fed from streamedMarkers;
 *  - the Responses JSON compress loop (compress-loop-responses.ts).
 * Client frames / client-visible markers keep the anchor byte-exact, and
 * user-authored look-alike anchors in client message bodies stay byte-exact
 * in upstream requests on both the openai loop and Responses JSON paths.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = "/nonexistent-hermetic-10250.json";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { runCompressLoop, createOpenaiAdapter } from "../src/loop/index.ts";
import { compressLoopResponsesJson } from "../src/compress-loop-responses.ts";
import { stripModelVisibleAnchors } from "../src/loop/core.ts";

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
const ANCHOR_RE = /<bili-anchor rid=\\?"\d{1,15}\\?"><\/bili-anchor>/;

async function bookFold(sid: string, msgs: CoreMessage[]) {
    const dir = mkdtempSync(join(tmpdir(), "bili-10250-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    const kernel = createCore({ timestamps: true });
    const config = hermeticConfig();
    const session = makeSession(sid, msgs, createInitialState());
    session.metadata = { egressAuthority: true };
    session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const warm = kernel.processTurn({ messages: msgs, state: session.state, config, tokenCount: 800, tokenCountSource: "estimate" });
    session.state = warm.state;
    recordEgressTurn(planEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid, prev: undefined, conversation: msgs, systemText: "sys", nowMs: 5_000_000 }));
    const foldSrc = egressOpLogSource(session as never)!;
    return { store, dir, kernel, config, session, foldSrc };
}

function makeSession(id: string, _messages: CoreMessage[], state: ReturnType<typeof createInitialState>) {
    return {
        id, meta: { protocol: "openai" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
        metadata: {},
        state,
        createdAt: Date.now(), lastSeen: Date.now(), blockContents: new Map(), inFlight: 0, persisted: false,
    };
}

test("#10250: successful compress tool_result reaching the model has no <bili-anchor; client frames keep it byte-exact", { timeout: 60_000 }, async () => {
    const sid = "sess-10250-compress";
    const dir = mkdtempSync(join(tmpdir(), "bili-10250-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    try {
        const kernel = createCore({ timestamps: true });
        const config = hermeticConfig();
        const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
        const session = makeSession(sid, msgs, createInitialState());
        session.metadata = { egressAuthority: true };
        session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
        const warm = kernel.processTurn({ messages: msgs, state: session.state, config, tokenCount: 800, tokenCountSource: "estimate" });
        session.state = warm.state;
        recordEgressTurn(planEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid, prev: undefined, conversation: msgs, systemText: "sys", nowMs: 5_000_000 }));
        const foldSrc = egressOpLogSource(session as never)!;

        const origFetch = globalThis.fetch;
        const upstreamBodies: string[] = [];
        globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
            upstreamBodies.push(String(init?.body ?? ""));
            return new Response(frame({ role: "assistant", content: "continued" }) + frame({}, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch;
        try {
            const compressArgs = JSON.stringify({ content: [{ startRef: "m00001", endRef: "m00005", summary: "Folded early exchange " + "S".repeat(120) }] });
            const round1 =
                frame({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_cmp", type: "function", function: { name: "compress", arguments: compressArgs } }] }) +
                frame({}, "tool_calls") + "data: [DONE]\n\n";
            const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {}, protocol: "openai" };
            const chunks: Buffer[] = [];
            for await (const chunk of runCompressLoop(new Response(round1, { status: 200 }).body!, ctx as never, { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))) chunks.push(chunk);
            const wire = Buffer.concat(chunks).toString("utf8");

            assert.equal(upstreamBodies.length, 1, "one re-request body after the compress tool result");
            const body = JSON.parse(upstreamBodies[0]!) as { messages?: Array<{ role?: string; content?: unknown }> };
            const toolMsg = (body.messages ?? []).find((m) => m.role === "tool");
            assert.ok(toolMsg, "re-request carries the proxy tool result as a role=tool message");
            assert.ok(!ANCHOR_RE.test(upstreamBodies[0]!), "model-visible re-request body must not carry the wire anchor");
            assert.ok(String(toolMsg!.content).includes("Compressed"), "receipt heading survives the anchor strip");

            // Client frames are unchanged: the anchor still reaches the client
            // (reasoning channel + visible compress marker).
            const dataLines = wire.split("\n\n").filter((l) => l.startsWith("data: "));
            const reasoningAnchor = dataLines.some((l) => l.includes("reasoning_content") && ANCHOR_RE.test(l));
            assert.ok(reasoningAnchor, "client reasoning_content frame still carries the receipt anchor");
            const markerAnchor = dataLines.some((l) => l.includes("📦") && l.includes("<bili-anchor"));
            assert.ok(markerAnchor, "client visible compress marker frame still carries the receipt anchor");
        } finally { globalThis.fetch = origFetch; }
    } finally { store.closeQuietly?.(); rmSync(dir, { recursive: true, force: true }); }
});

test("#10250: failed-only re-feed recovery receipt strips the anchor upstream while the client marker keeps it", async () => {
    const kernel = createCore({ timestamps: true });
    const config = hermeticConfig();
    const messages = [
        { id: "u1", role: "user", text: "look-alike stays: <bili-anchor rid=\"x\"> not an exact tag", ts: 1_700_000_000_000 } as unknown as CoreMessage,
        msg(2, "assistant"),
    ];
    const session = makeSession("sess-10250-refeed", messages, createInitialState());
    session.state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const rawAnchor = '<bili-anchor rid="7"></bili-anchor>';
    const round1 =
        frame({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_dec", type: "function", function: { name: "decompress", arguments: JSON.stringify({ imageRef: `no-such-image ${rawAnchor}` }) } }] }) +
        frame({}, "tool_calls") + "data: [DONE]\n\n";
    const origFetch = globalThis.fetch;
    const upstreamBodies: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        upstreamBodies.push(String(init?.body ?? ""));
        return new Response(frame({ role: "assistant", content: "continued" }) + frame({}, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const ctx = { core: kernel, config, messages, compressMessages: messages, session: session as never, log: () => {}, protocol: "openai" };
        const chunks: Buffer[] = [];
        for await (const chunk of runCompressLoop(new Response(round1, { status: 200 }).body!, ctx as never, { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))) chunks.push(chunk);
        const wire = Buffer.concat(chunks).toString("utf8");

        assert.equal(upstreamBodies.length, 1, "failed-only mutating round re-requests with a recovery receipt");
        const body = JSON.parse(upstreamBodies[0]!) as { messages?: Array<{ role?: string; content?: unknown }> };
        const rcpt = (body.messages ?? []).find((m) => m.role === "assistant" && String(m.content).includes("decompress FAILED"));
        assert.ok(rcpt, "recovery receipt rides the re-request as assistant text");
        assert.ok(!ANCHOR_RE.test(String(rcpt!.content)), "recovery receipt reaching the model must not carry the wire anchor");
        assert.ok(!ANCHOR_RE.test(upstreamBodies[0]!), "no exact wire anchor anywhere in the model-visible re-request body");
        assert.ok(upstreamBodies[0]!.includes("no-such-image"), "the rest of the recovery receipt survives byte-intact");
        assert.ok(upstreamBodies[0]!.includes('<bili-anchor rid=\\"x\\">') || upstreamBodies[0]!.includes('<bili-anchor rid="x">'), "ordinary look-alike user content is not stripped");
        assert.ok(ANCHOR_RE.test(wire), "client marker frame still carries the exact anchor");
    } finally { globalThis.fetch = origFetch; }
});

test("#10250: compressLoopResponsesJson re-request strips the compress receipt anchor upstream and keeps user literals byte-exact", { timeout: 60_000 }, async () => {
    const literalUser = 'keep two anchors: <bili-anchor rid="11"></bili-anchor> and <bili-anchor rid="12"></bili-anchor>; look-alike <bili-anchor rid="x"></bili-anchor> stays';
    const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
    const { store, dir, kernel, config, session, foldSrc } = await bookFold("sess-10250-responses", msgs);
    const origFetch = globalThis.fetch;
    const upstreamBodies: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        upstreamBodies.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ id: "resp_final", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
        const initial = {
            id: "resp_10250",
            status: "completed",
            output: [{
                type: "function_call",
                id: "fc_cmp",
                call_id: "call_cmp",
                name: "compress",
                arguments: JSON.stringify({ content: [{ startRef: "m00001", endRef: "m00005", summary: "Folded early exchange " + "S".repeat(120) }] }),
            }],
        };
        const requestBody = {
            model: "gpt-5",
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: literalUser }] }],
        };
        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const out = await compressLoopResponsesJson(initial, ctx as never, requestBody, { url: "http://mock", headers: {} });
        assert.equal((out as { id?: string }).id, "resp_final", "re-request response is returned to the client");

        assert.equal(upstreamBodies.length, 1, "one upstream re-request after the compress tool result");
        const raw = upstreamBodies[0]!;
        const forwarded = JSON.parse(raw) as { input?: Array<Record<string, unknown>> };
        const input = forwarded.input ?? [];
        const marker = input.find((i) => i.role === "user" && typeof i.content === "string" && String(i.content).includes("[ACP]") && String(i.content).includes("Compressed"));
        assert.ok(marker, "model-visible compress marker rides the re-request input");
        assert.ok(!String(marker!.content).includes("bili-anchor"), "Responses JSON model-visible marker must not carry the receipt anchor");
        assert.ok(!ANCHOR_RE.test(String(marker!.content)));

        const userItem = input.find((i) => i.type === "message" && i.role === "user" && Array.isArray(i.content));
        assert.ok(userItem, "client user input item survives raw-input replay");
        const text = (userItem!.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("");
        assert.equal(text, literalUser, "user literal <bili-anchor> text is preserved byte-exact (multi-anchor + look-alike)");
        const escapedLiteral = JSON.stringify(literalUser).slice(1, -1);
        assert.ok(raw.includes(escapedLiteral), "JSON-escaped literal boundary preserved verbatim on the wire");
        assert.ok(!raw.replace(escapedLiteral, "").includes("bili-anchor"), "no server receipt anchor leaks anywhere outside the user's original text");
    } finally {
        globalThis.fetch = origFetch;
        store.closeQuietly?.();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("#10250: compressLoopResponsesJson non-re-request path keeps the compress receipt anchor byte-exact in the client-visible output", { timeout: 60_000 }, async () => {
    const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
    const { store, dir, kernel, config, session, foldSrc } = await bookFold("sess-10250-responses-client", msgs);
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => { fetchCalls++; throw new Error("mixed round must not re-request"); }) as typeof fetch;
    try {
        const initial = {
            id: "resp_10250_client",
            status: "completed",
            output: [
                {
                    type: "function_call",
                    id: "fc_cmp",
                    call_id: "call_cmp",
                    name: "compress",
                    arguments: JSON.stringify({ content: [{ startRef: "m00001", endRef: "m00005", summary: "Folded early exchange " + "S".repeat(120) }] }),
                },
                { type: "function_call", id: "fc_shell", call_id: "call_shell", name: "shell", arguments: '{"cmd":"ls"}' },
            ],
        };
        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const out = await compressLoopResponsesJson(initial, ctx as never, { model: "gpt-5", input: [{ type: "message", role: "user", content: "go" }] }, { url: "http://mock", headers: {} });
        assert.equal(fetchCalls, 0, "compress + real call round surfaces the marker without re-requesting");
        const output = Array.isArray(out.output) ? out.output as Array<Record<string, unknown>> : [];
        const markerTexts = output
            .filter((i) => i.type === "message")
            .flatMap((i) => (Array.isArray(i.content) ? i.content as Array<Record<string, unknown>> : []).map((part) => String(part.text ?? "")));
        const marker = markerTexts.find((t) => t.includes("📦"));
        assert.ok(marker, "client-visible output carries the compress marker");
        assert.match(marker!, /^<bili-anchor rid="\d{1,15}"><\/bili-anchor>$/m, "client-visible receipt anchor is byte-exact");
    } finally {
        globalThis.fetch = origFetch;
        store.closeQuietly?.();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("#10250: openai loop keeps user literal <bili-anchor> text byte-exact upstream while stripping the server receipt anchor", { timeout: 60_000 }, async () => {
    const literalUser = 'my two anchors: <bili-anchor rid="11"></bili-anchor> and <bili-anchor rid="12"></bili-anchor>; look-alike <bili-anchor rid="x"></bili-anchor> stays';
    const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
    (msgs[msgs.length - 2] as unknown as { text: string }).text = literalUser;
    const { store, dir, kernel, config, session, foldSrc } = await bookFold("sess-10250-openai-literal", msgs);
    const origFetch = globalThis.fetch;
    const upstreamBodies: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        upstreamBodies.push(String(init?.body ?? ""));
        return new Response(frame({ role: "assistant", content: "continued" }) + frame({}, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;
    try {
        const compressArgs = JSON.stringify({ content: [{ startRef: "m00001", endRef: "m00005", summary: "Folded early exchange " + "S".repeat(120) }] });
        const round1 =
            frame({ role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_cmp", type: "function", function: { name: "compress", arguments: compressArgs } }] }) +
            frame({}, "tool_calls") + "data: [DONE]\n\n";
        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {}, protocol: "openai" };
        const chunks: Buffer[] = [];
        for await (const chunk of runCompressLoop(new Response(round1, { status: 200 }).body!, ctx as never, { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))) chunks.push(chunk);
        const wire = Buffer.concat(chunks).toString("utf8");

        assert.equal(upstreamBodies.length, 1, "one re-request body after the compress tool result");
        const raw = upstreamBodies[0]!;
        const escapedLiteral = JSON.stringify(literalUser).slice(1, -1);
        assert.ok(raw.includes(escapedLiteral), "user literal anchors survive byte-exact in the openai loop upstream body");
        assert.ok(!ANCHOR_RE.test(raw.replace(escapedLiteral, "")), "no server receipt anchor outside the user's original text");
        const body = JSON.parse(raw) as { messages?: Array<Record<string, unknown>> };
        const receipts = (body.messages ?? []).filter((m) => typeof m.content === "string" && String(m.content).includes("Compressed"));
        assert.ok(receipts.length > 0, "model-visible compress result still rides the re-request");
        for (const m of receipts) assert.ok(!String(m.content).includes("bili-anchor"), "server receipt copy has its anchor stripped upstream");
        assert.ok(ANCHOR_RE.test(wire), "client frames keep the receipt anchor byte-exact");
    } finally {
        globalThis.fetch = origFetch;
        store.closeQuietly?.();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("#10250: stripModelVisibleAnchors strips exact server anchors (plain and JSON-escaped) and leaves look-alikes untouched", () => {
    const a1 = '<bili-anchor rid="7"></bili-anchor>';
    const a2 = '<bili-anchor rid="12345"></bili-anchor>';
    const esc = '<bili-anchor rid=\\"9\\"></bili-anchor>';
    assert.equal(stripModelVisibleAnchors(`head ${a1} mid ${a2} tail`), "head  mid  tail");
    assert.equal(stripModelVisibleAnchors(`head ${esc} tail`), "head  tail");
    const lookAlikes = [
        '<bili-anchor rid="x"></bili-anchor>',
        '<bili-anchor rid="7" ></bili-anchor>',
        '<bili-anchor rid="7"></bili-anchorX>',
        '<bili-anchor rid="1234567890123456"></bili-anchor>',
        'bili-anchor rid="7"',
    ];
    for (const s of lookAlikes) assert.equal(stripModelVisibleAnchors(s), s, `look-alike must stay byte-exact: ${s}`);
    assert.equal(stripModelVisibleAnchors("no anchor here"), "no anchor here");
});
