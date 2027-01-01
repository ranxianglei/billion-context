import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { anthropicToCore } from "acp-kernel/wire";
import type { AnthropicRequestBody } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { runCompressLoop, createAnthropicAdapter, createGoogleAdapter } from "../src/loop/index.ts";

// #9878: on a signed wire the model may emit a thinking block with EMPTY text
// (Opus 5.5 sends content_block_start(thinking) straight to signature_delta,
// no/only empty thinking_delta). The loop rebuild dropped every reasoning
// segment with `text.length === 0` (core.ts:1586), so the re-request's
// reconstructed assistant message lost its thinking sibling and Anthropic
// rejected it (400 "Expected thinking or redacted_thinking, but found tool_use").
// KDD #10: thinking-family blocks are signature-verified byte-for-byte — an
// empty-text SIGNED block is part of the signed payload and must replay
// verbatim on both wires (Anthropic thinking signature / Gemini thoughtSignature),
// on the re-request body AND the client-visible stream. Unsigned empty
// placeholders keep the old drop rule; non-empty signed blocks are unchanged.

type WireMessage = Record<string, unknown>;

const THINKING_TEXT = "I should compress the old turns first before continuing.";
const SIG = "sig-empty-9878";
const COMPRESS_CALL_ID = "toolu_c9878";
const SYSTEM_TEXT = "You are a coding agent.";

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function gSse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function makeSession(): Session {
    return {
        id: "issue9878-loop-test",
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 100, contextTokens: 100, compressCreditTokens: 0},
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,

        persisted: false,
    };
}

const BIG = (tag: string) => `${tag}\n${"x".repeat(4000)}`;

function inbound(): Record<string, unknown> {
    return {
        model: "claude-sonnet-5",
        stream: true,
        system: SYSTEM_TEXT,
        messages: [
            { role: "user", content: "seed: audit the migration, then answer follow-ups." },
            { role: "user", content: BIG("FOLDABLE-ONE") },
            { role: "assistant", content: BIG("OLD-ANSWER") },
            { role: "user", content: BIG("FOLDABLE-TWO") },
            { role: "assistant", content: "short answer A" },
            { role: "user", content: BIG("MID-Q1") },
            { role: "assistant", content: BIG("MID-A1") },
            { role: "user", content: BIG("MID-Q2") },
            { role: "assistant", content: BIG("MID-A2") },
            { role: "user", content: "and now the follow-up question, please continue" },
        ],
    };
}

function prepareAnthropic(body: Record<string, unknown>, session: Session) {
    const core = createCore();
    const config = defaultConfig(200000);
    const { msgs } = anthropicToCore(body as AnthropicRequestBody) as { msgs: CoreMessage[] };
    const turn = core.processTurn({ messages: msgs, state: session.state, config, tokenCount: 100, renderTags: "text-only" });
    session.state = turn.state;
    return { core, config, processed: turn.messages, original: msgs };
}

function reFetchProbe(respond: (n: number) => Response): { calls: () => number; bodies: () => string[]; restore: () => void } {
    let n = 0;
    const bodies: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
        n++;
        if (init?.body) bodies.push(String(init.body));
        return respond(n);
    }) as typeof fetch;
    return { calls: () => n, bodies: () => bodies, restore: () => { globalThis.fetch = orig; } };
}

const ROUND2_SSE = [
    sse("message_start", { type: "message_start", message: { id: "msg_r2", usage: { input_tokens: 50 } } }),
    sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Continued after compression." } }),
    sse("content_block_stop", { type: "content_block_stop", index: 0 }),
    sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }),
    sse("message_stop", { type: "message_stop" }),
].join("");

const okResponse = () => new Response(ROUND2_SSE, { status: 200, headers: { "content-type": "text/event-stream" } });

// Round 1: thinking block with EMPTY text + signature (Opus 5.5 shape: start →
// an optional empty thinking_delta → signature_delta → stop), then the compress
// tool_use. `signature` is parameterized so the unsigned-placeholder negative
// case can reuse the exact shape with an empty signature.
function round1EmptySigned(compressArgs: string, signature: string): string {
    return [
        sse("message_start", { type: "message_start", message: { id: "msg_r1", usage: { input_tokens: 100 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: COMPRESS_CALL_ID, name: "compress", input: {} } }),
        sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: compressArgs } }),
        sse("content_block_stop", { type: "content_block_stop", index: 1 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }),
        sse("message_stop", { type: "message_stop" }),
    ].join("");
}

// Round 1 shape: thinking WITH text + signature (regression guard).
function round1Plain(compressArgs: string): string {
    return [
        sse("message_start", { type: "message_start", message: { id: "msg_r1", usage: { input_tokens: 100 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: THINKING_TEXT } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: SIG } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: COMPRESS_CALL_ID, name: "compress", input: {} } }),
        sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: compressArgs } }),
        sse("content_block_stop", { type: "content_block_stop", index: 1 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }),
        sse("message_stop", { type: "message_stop" }),
    ].join("");
}

async function runAnthropicLoop(round1: (args: string) => string): Promise<{ out: string; bodies: string[]; calls: number; compressArgs: string }> {
    const session = makeSession();
    const body = inbound();
    const { core, config, processed, original } = prepareAnthropic(body, session);
    const refMap = assignRefs(processed, { existing: emptyRefMap(), nextIndex: 0 }).map;
    session.state.messageRefs = refMap;
    const refsOf = (needle: string) => Object.entries(refMap.byRaw ?? {})
        .filter(([raw]) => processed.find((x) => x.id === raw)?.text?.includes(needle))
        .map(([, r]) => r);
    const f1 = refsOf("FOLDABLE-ONE")[0];
    const f2 = refsOf("FOLDABLE-TWO")[0];
    assert.ok(f1 && f2, "foldable payloads must resolve to refs");
    const compressArgs = JSON.stringify({ content: [{ startId: f1, endId: f2, summary: "SUMMARY-9878: two large old user payloads and one old answer, all fully consumed by later turns." }] });

    const probe = reFetchProbe(okResponse);
    let out = "";
    try {
        const adapter = createAnthropicAdapter(body, SYSTEM_TEXT);
        const ctx = {
            core, config,
            messages: processed,
            session,
            log: () => {},
            protocol: "anthropic" as const,
            refreshFolded: (current: CoreMessage[]) => {
                const t = core.processTurn({ messages: original, state: session.state, config, tokenCount: 100, renderTags: "text-only" });
                session.state = t.state;
                const records = current.filter((m) => typeof m.id === "string" && m.id.startsWith("acp_loop_"));
                return [...t.messages, ...records];
            },
        };
        for await (const c of runCompressLoop(new Response(round1(compressArgs), { status: 200 }).body!, ctx, body, { url: "http://mock", headers: {} }, adapter)) {
            out += c.toString("utf8");
        }
    } finally {
        probe.restore();
    }
    return { out, bodies: probe.bodies(), calls: probe.calls(), compressArgs };
}

// Parse `data: {...}` SSE payloads out of the client-visible stream.
function dataFrames(out: string): Array<Record<string, unknown>> {
    const frames: Array<Record<string, unknown>> = [];
    for (const m of out.matchAll(/data: (\{[^\n]*\})\n/g)) {
        try { frames.push(JSON.parse(m[1]!) as Record<string, unknown>); } catch { /* ignore non-JSON */ }
    }
    return frames;
}

// Reassemble the client's thinking block from the forwarded Anthropic frames
// (content_block_start(thinking) + thinking_delta(s) + signature_delta).
function clientThinkingBlock(out: string): Record<string, unknown> | undefined {
    let block: Record<string, unknown> | undefined;
    for (const f of dataFrames(out)) {
        if (f.type === "content_block_start") {
            const cb = f.content_block as Record<string, unknown> | undefined;
            if (cb?.type === "thinking") block = { type: "thinking", thinking: typeof cb.thinking === "string" ? cb.thinking : "" };
        } else if (f.type === "content_block_delta" && block) {
            const d = f.delta as Record<string, unknown> | undefined;
            if (d?.type === "thinking_delta" && typeof d.thinking === "string") block.thinking = String(block.thinking ?? "") + d.thinking;
            if (d?.type === "signature_delta" && typeof d.signature === "string") block.signature = d.signature;
        }
    }
    return block;
}

const EMPTY_START_FRAME = sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
const EMPTY_SIG_FRAME = sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: SIG } });

test("#9878 anthropic: empty-text signed thinking replays byte-exact on the compress re-request", async () => {
    const { bodies, calls, compressArgs } = await runAnthropicLoop((args) => round1EmptySigned(args, SIG));
    assert.equal(calls, 1, "exactly one re-request after the compress executes");
    const rb = JSON.parse(bodies[0]) as { messages: WireMessage[] };
    const lastAsst = [...rb.messages].reverse().find((m) => m.role === "assistant") as WireMessage | undefined;
    assert.ok(lastAsst && Array.isArray(lastAsst.content), "re-request must end with the reconstructed assistant message");
    // The exact blocks/order the real round-1 response carried: empty-text
    // signed thinking FIRST, then the compress tool_use.
    assert.deepStrictEqual(lastAsst!.content, [
        { type: "thinking", thinking: "", signature: SIG },
        { type: "tool_use", id: COMPRESS_CALL_ID, name: "compress", input: JSON.parse(compressArgs) },
    ]);
    // Byte-level: the serialized thinking block carries the exact fields.
    assert.ok(
        bodies[0]!.includes(`{"type":"thinking","thinking":"","signature":"${SIG}"}`),
        "re-request body serializes the empty-text signed thinking block byte-exact",
    );
});

test("#9878 anthropic: the client-visible stream carries the SAME empty-text signed thinking bytes", async () => {
    const { out } = await runAnthropicLoop((args) => round1EmptySigned(args, SIG));
    // The round-1 thinking block's frames reach the client verbatim (start
    // released together with its signature; signature delta unremapped).
    assert.ok(out.includes(EMPTY_START_FRAME), "client stream carries the upstream thinking start frame byte-exact");
    assert.ok(out.includes(EMPTY_SIG_FRAME), "client stream carries the upstream signature_delta frame byte-exact");
    assert.equal(out.split(EMPTY_SIG_FRAME).length - 1, 1, "signature_delta forwarded exactly once");
    // Reassembled client-side history block === the model's emitted block, and
    // === the block the re-request replays.
    assert.deepStrictEqual(clientThinkingBlock(out), { type: "thinking", thinking: "", signature: SIG });
});

test("#9878 anthropic negative: an UNSIGNED empty placeholder is still dropped from the re-request", async () => {
    const { bodies, calls, compressArgs } = await runAnthropicLoop((args) => round1EmptySigned(args, ""));
    assert.equal(calls, 1, "exactly one re-request after the compress executes");
    const rb = JSON.parse(bodies[0]) as { messages: WireMessage[] };
    const lastAsst = [...rb.messages].reverse().find((m) => m.role === "assistant") as WireMessage | undefined;
    assert.ok(lastAsst && Array.isArray(lastAsst.content));
    assert.deepStrictEqual(lastAsst!.content, [
        { type: "tool_use", id: COMPRESS_CALL_ID, name: "compress", input: JSON.parse(compressArgs) },
    ]);
    assert.ok(!bodies[0]!.includes('"type":"thinking"'), "no thinking block rebuilt for an unsigned empty placeholder");
});

test("#9878 anthropic regression: a NON-EMPTY signed thinking block is unchanged", async () => {
    const { out, bodies, calls } = await runAnthropicLoop(round1Plain);
    assert.equal(calls, 1, "exactly one re-request after the compress executes");
    const rb = JSON.parse(bodies[0]) as { messages: WireMessage[] };
    const lastAsst = [...rb.messages].reverse().find((m) => m.role === "assistant") as WireMessage | undefined;
    assert.ok(lastAsst && Array.isArray(lastAsst.content));
    const thinking = (lastAsst!.content as Array<Record<string, unknown>>)[0];
    assert.deepStrictEqual(thinking, { type: "thinking", thinking: THINKING_TEXT, signature: SIG });
    assert.deepStrictEqual(clientThinkingBlock(out), { type: "thinking", thinking: THINKING_TEXT, signature: SIG }, "client stream unchanged");
});

// ---- Gemini thoughtSignature lane -------------------------------------------

const GSIG = "gsig-empty-9878";
const candidateFrame = (parts: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    candidates: [{ content: { role: "model", parts }, index: 0, ...extra }],
});

const GOOGLE_BODY: Record<string, unknown> = {
    contents: [{ role: "user", parts: [{ text: "orig" }] }],
    tools: [{ functionDeclarations: [{ name: "acp_status", description: "status" }] }],
    generationConfig: { maxOutputTokens: 8192 },
};

function streamOf(text: string): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
            controller.close();
        },
    });
}

async function drainGoogle(first: string, attempts: string[], id: string): Promise<{ out: string; calls: number; bodies: string[] }> {
    let n = 0;
    const bodies: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
        n += 1;
        if (typeof init?.body === "string") bodies.push(init.body);
        return new Response(attempts[n - 1] ?? "", { status: 200 });
    }) as typeof fetch;
    const chunks: Buffer[] = [];
    const session = makeSession();
    session.id = id;
    const ctx = {
        core: createCore(),
        config: { modelContextLimit: 200000 } as never,
        messages: [] as CoreMessage[],
        session,
        log: () => {},
    } as Record<string, unknown>;
    ctx.protocol = "google";
    try {
        for await (const c of runCompressLoop(
            streamOf(first),
            ctx as never,
            GOOGLE_BODY,
            { url: "http://mock", headers: {} },
            createGoogleAdapter(GOOGLE_BODY, undefined, "gemini-3-pro-preview"),
        )) {
            chunks.push(c);
        }
    } finally {
        globalThis.fetch = orig;
    }
    return { out: Buffer.concat(chunks).toString("utf8"), calls: n, bodies };
}

const G_ROUND2 = [
    gSse(candidateFrame([{ text: "loop answer 9878" }])),
    gSse(candidateFrame([], { finishReason: "STOP" })),
].join("");

test("#9878 google: empty-text signed thoughtSignature part replays byte-exact on the re-request", async () => {
    const shapes: Array<[string, (sig: string) => Record<string, unknown>]> = [
        ["signature-only", (sig) => ({ thoughtSignature: sig })],
        ["empty-text signed thought", (sig) => ({ text: "", thought: true, thoughtSignature: sig })],
    ];
    for (let i = 0; i < shapes.length; i++) {
        const [label, makePart] = shapes[i]!;
        const sig = `${GSIG}-${i}`;
        const part = makePart(sig);
        const sigFrame = gSse(candidateFrame([part]));
        const round1 = [
            sigFrame,
            gSse(candidateFrame([{ functionCall: { id: `call_9878_${i}`, name: "acp_status", args: {} } }])),
            gSse(candidateFrame([], { finishReason: "STOP" })),
        ].join("");
        const { out, calls, bodies } = await drainGoogle(round1, [G_ROUND2], `i9878-google-${i}`);
        assert.equal(calls, 1, `${label}: one re-request after the proxy tool`);
        const rb = JSON.parse(bodies[0]!) as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
        const modelParts = rb.contents.filter((c) => c.role === "model").flatMap((c) => c.parts);
        assert.ok(
            modelParts.some((p) => JSON.stringify(p) === JSON.stringify(part)),
            `${label}: re-request carries the empty-text signed part byte-exact (got ${JSON.stringify(modelParts)})`,
        );
        assert.ok(bodies[0]!.includes(JSON.stringify(part)), `${label}: body serializes the part byte-exact`);
        // Client-visible stream: the upstream signature frame is forwarded verbatim exactly once.
        assert.equal(out.split(sigFrame).length - 1, 1, `${label}: client stream carries the upstream signature frame byte-exact exactly once`);
    }
});

test("#9878 google negative: an unsigned empty thought placeholder is still dropped from the re-request", async () => {
    const round1 = [
        gSse(candidateFrame([{ thought: true, text: "" }])),
        gSse(candidateFrame([{ functionCall: { id: "call_9878n", name: "acp_status", args: {} } }])),
        gSse(candidateFrame([], { finishReason: "STOP" })),
    ].join("");
    const { calls, bodies } = await drainGoogle(round1, [G_ROUND2], "i9878-google-neg");
    assert.equal(calls, 1, "one re-request after the proxy tool");
    const rb = JSON.parse(bodies[0]!) as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
    const modelParts = rb.contents.filter((c) => c.role === "model").flatMap((c) => c.parts);
    assert.ok(!modelParts.some((p) => p.thought === true), "no empty thought placeholder rebuilt into the re-request");
});
