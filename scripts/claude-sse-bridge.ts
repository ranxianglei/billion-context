// Model-backed Anthropic Messages SSE ↔ OpenAI bridge.
//
// PURPOSE: a dev/sim shim that lets a Message-Threads (Anthropic SSE) client
// drive bili's claude egress lane end-to-end against a REAL local
// OpenAI-compatible model (e.g. sglang), with real compression tasks.
//
//   frontend (client side):  Anthropic Messages SSE — POST /v1/messages
//                            with thread:{type:"create"} / thread:{type:
//                            "continue",previous_message_id}, stream:true
//   backend  (model side):   any OpenAI /v1/chat/completions (stream:true)
//
// Conversion path (reuses the tested bili/kernel primitives, nothing
// re-implemented — same converters bili's own claude lane runs):
//   claude threads request
//     → anthropicToCore()    (acp-kernel/wire)
//     → coreToOpenai()       (acp-kernel/wire)
//     → POST <upstream>/v1/chat/completions {messages, stream:true}
//     → parse OpenAI SSE delta.content
//     → emit Anthropic SSE (message_start / content_block_start /
//                           content_block_delta text_delta / content_block_stop
//                           / message_delta / message_stop)
//
// Stateful like the mock: a chain keyed by the emitted message id is tracked so
// `continue` turns (delta-only messages) see the prior conversation; an unknown
// previous_message_id starts a fresh chain (lenient shim — the real API would
// 404 thread_not_found and the client would replay a full create). State is
// in-memory only (a test/sim shim, not a durable store).
//
// Run:  BRIDGE_UPSTREAM=http://127.0.0.1:8499 BRIDGE_MODEL=qwen4-35b-a3b \
//       npx tsx scripts/claude-sse-bridge.ts
//
// NOTE: dev/sim tool — lives under scripts/ (like bench-*.ts), NOT in src/, so
// it never rides the production build. Run with tsx (transpile-only).

import http from "node:http";
import {
    anthropicToCore,
    coreToOpenai,
    extractSystem,
    type AnthropicRequestBody,
    type AnthropicWireMessage,
    type OpenAIMessage,
} from "acp-kernel/wire";

const MODEL = process.env["BRIDGE_MODEL"] ?? "qwen4-35b-a3b";
const UPSTREAM = (process.env["BRIDGE_UPSTREAM"] ?? "http://127.0.0.1:8499").replace(/\/+$/, "");
const PORT = Number(process.env["BRIDGE_PORT"] ?? "18801");
const SYSTEM_PROMPT = process.env["BRIDGE_SYSTEM"] ?? "";

/** A tracked thread chain (in-memory; a sim shim, not durable). */
interface ChainState {
    system: string;
    messages: AnthropicWireMessage[];
}
const chains = new Map<string, ChainState>();

// Cap the in-memory chain history so a long-lived bridge process doesn't grow
// without bound. Eviction is FIFO; a `continue` turn whose previous_message_id
// was evicted starts a fresh chain — the same lenient shim as an unknown id
// (the real API would 404 thread_not_found and the client replays a full create).
const MAX_CHAINS = 256;

let msgCounter = 0;

/** Call the OpenAI upstream and yield its streamed text deltas. */
async function* callModel(
    messages: OpenAIMessage[],
    signal: AbortSignal | undefined,
): AsyncGenerator<string, void, void> {
    const resp = await fetch(`${UPSTREAM}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, messages, stream: true }),
        signal,
    });
    if (!resp.ok || !resp.body) {
        const text = await resp.text().catch(() => "");
        throw new Error(`upstream ${resp.status} ${resp.statusText}: ${text.slice(0, 300)}`);
    }
    const decoder = new TextDecoder();
    let buf = "";
    // Node's fetch body is a web ReadableStream — async-iterable.
    for await (const chunk of resp.body as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, nl);
            buf = buf.slice(nl + 2);
            for (const line of frame.split("\n")) {
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (data === "[DONE]") return;
                try {
                    const j = JSON.parse(data) as {
                        choices?: Array<{ delta?: { content?: unknown } }>;
                    };
                    const delta = j.choices?.[0]?.delta;
                    // Only the assistant TEXT (content) becomes the reply text;
                    // reasoning_content (thinking) is ignored for now.
                    if (delta && typeof delta.content === "string" && delta.content.length > 0) {
                        yield delta.content;
                    }
                } catch {
                    /* skip a malformed keep-alive frame */
                }
            }
        }
    }
}

/** Resolve one turn into the OpenAI message list the upstream sees. */
function buildTurn(req: AnthropicRequestBody): {
    messageId: string;
    system: string;
    mergedMessages: AnthropicWireMessage[];
    openaiMessages: OpenAIMessage[];
} {
    const threadRaw = (req as Record<string, unknown>)["thread"];
    const thread =
        threadRaw !== null && typeof threadRaw === "object"
            ? (threadRaw as Record<string, unknown>)
            : undefined;
    const threadType = typeof thread?.["type"] === "string" ? (thread["type"] as string) : undefined;
    const previousId =
        typeof thread?.["previous_message_id"] === "string"
            ? (thread["previous_message_id"] as string)
            : undefined;

    // A continue turn sees the prior chain; an unknown id starts fresh (the
    // lenient shim stands in for the real API's 404 thread_not_found replay).
    const prior = threadType === "continue" && previousId ? chains.get(previousId) : undefined;
    const system =
        prior !== undefined ? prior.system : extractSystem(req.system) || SYSTEM_PROMPT;
    const mergedMessages: AnthropicWireMessage[] = [
        ...(prior?.messages ?? []),
        ...(req.messages ?? []),
    ];

    const messageId = `msg_bridge_${++msgCounter}_${Date.now().toString(36)}`;
    const { msgs } = anthropicToCore({ ...req, system: system || undefined, messages: mergedMessages });
    const openaiMessages: OpenAIMessage[] = [];
    if (system.length > 0) openaiMessages.push({ role: "system", content: system });
    openaiMessages.push(...coreToOpenai(msgs));
    return { messageId, system, mergedMessages, openaiMessages };
}

/** Persist the chain so a later continue turn recalls the whole conversation. */
function saveChain(messageId: string, system: string, mergedMessages: AnthropicWireMessage[], reply: string): void {
    chains.set(messageId, {
        system,
        messages: [...mergedMessages, { role: "assistant", content: reply }],
    });
    while (chains.size > MAX_CHAINS) {
        const oldest = chains.keys().next().value;
        if (oldest === undefined) break;
        chains.delete(oldest);
    }
    if (process.env["BRIDGE_DEBUG"]) {
        // eslint-disable-next-line no-console
        console.error(
            `[claude-bridge-debug] saved ${messageId} messages=${chains.get(messageId)?.messages.length} chainsSize=${chains.size}`,
        );
    }
}

async function handleMessages(parsed: Record<string, unknown>, res: http.ServerResponse): Promise<void> {
    const req = parsed as unknown as AnthropicRequestBody;
    const { messageId, system, mergedMessages, openaiMessages } = buildTurn(req);
    if (process.env["BRIDGE_DEBUG"]) {
        // eslint-disable-next-line no-console
        console.error(`[claude-bridge-debug] turn ${messageId} messages=${JSON.stringify(openaiMessages).slice(0, 400)}`);
    }

    if (req.stream === false) {
        // Non-streaming: aggregate the whole reply, return one Messages JSON.
        let full = "";
        for await (const text of callModel(openaiMessages, undefined)) full += text;
        saveChain(messageId, system, mergedMessages, full);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify({
                id: messageId,
                type: "message",
                role: "assistant",
                content: [{ type: "text", text: full }],
                model: MODEL,
                stop_reason: "end_turn",
                stop_sequence: null,
                // char counts, shim only — bili measures upstream usage itself
                usage: { input_tokens: 0, output_tokens: full.length },
            }),
        );
        return;
    }

    res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
    });
    const send = (event: string, data: unknown): void => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send("message_start", {
        type: "message_start",
        message: {
            id: messageId,
            type: "message",
            role: "assistant",
            content: [],
            model: MODEL,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
        },
    });
    send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
    });

    let full = "";
    try {
        for await (const text of callModel(openaiMessages, undefined)) {
            full += text;
            send("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text },
            });
        }
    } catch (err) {
        send("error", {
            type: "error",
            error: { type: "api_error", message: err instanceof Error ? err.message : String(err) },
        });
        res.end();
        return;
    }

    send("content_block_stop", { type: "content_block_stop", index: 0 });
    send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        // char counts, shim only — bili measures upstream usage itself
        usage: { output_tokens: full.length },
    });
    send("message_stop", { type: "message_stop" });

    saveChain(messageId, system, mergedMessages, full);
    res.end();
}

const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(body); } catch { /* empty / non-JSON body */ }
        const url = req.url ?? "";
        // Model list passthrough (clients probe /v1/models).
        if (/\/v1\/models\/?$/.test(url)) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
            return;
        }
        // Token-count estimate (clients probe this; a char/4 estimate is enough
        // for a sim shim).
        if (/\/v1\/messages\/count_tokens\/?$/.test(url)) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ input_tokens: Math.ceil(body.length / 4) }));
            return;
        }
        // Anthropic Messages surface: …/v1/messages
        if (/\/v1\/messages\/?$/.test(url)) {
            handleMessages(parsed, res).catch((err) => {
                if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
            });
            return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `bridge: no route for ${req.method} ${url}` } }));
    });
});

server.listen(PORT, "127.0.0.1", () => {
    // eslint-disable-next-line no-console
    console.error(`[claude-sse-bridge] http://127.0.0.1:${PORT} → ${UPSTREAM} (model=${MODEL})`);
});
