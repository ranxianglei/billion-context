// Model-backed Interactions SSE ↔ OpenAI bridge.
//
// PURPOSE: simulate an **Interactions SSE environment** backed by a REAL local
// OpenAI-compatible model (e.g. sglang), so the bili Interactions lane can be
// driven end-to-end against a local model and real compression tasks run. It is
// the model-backed successor to the synthetic `tests/helpers/interactions-mock.ts`
// (same Interactions SSE wire, but the model_output step comes from a live model
// call, not canned text).
//
//   frontend (client side):  Google Interactions SSE — REST `…/interactions`
//                            and `…/interactions:streamCreate`
//   backend  (model side):   any OpenAI `/v1/chat/completions` (stream:true)
//
// Conversion path (reuses the tested bili primitives, nothing re-implemented):
//   Interactions create request
//     → interactionsToCore()      (src/server/sse-egress/convert.ts)
//     → coreToOpenai()            (acp-kernel/wire)
//     → POST <upstream>/v1/chat/completions {messages, stream:true}
//     → parse OpenAI SSE delta.content
//     → emit Interactions SSE (interaction.created / step.start / step.delta
//                              / step.stop / interaction.completed)
//
// Stateful like the mock: a chain keyed by `previous_interaction_id` is tracked
// so `continue`-style turns see the prior steps; a reforge
// (`forked_interaction`) seeds a NEW chain from a prior one. State is in-memory
// only (a test/sim shim, not a durable store).
//
// Run:  BRIDGE_UPSTREAM=http://127.0.0.1:8399 BRIDGE_MODEL=qwen4-35b-a3b \
//       npx tsx scripts/interactions-bridge.ts
//
// NOTE: dev/sim tool — lives under scripts/ (like bench-*.ts), NOT in src/, so
// it never rides the production build. Run with tsx (transpile-only).

import http from "node:http";
import { interactionsToCore } from "../src/server/sse-egress/convert.js";
import { coreToOpenai, type OpenAIMessage } from "acp-kernel/wire";
import {
    InteractionStatus,
    type CreateInteractionRequest,
    type InteractionStep,
} from "../src/server/sse-egress/wire.js";

const MODEL = process.env["BRIDGE_MODEL"] ?? "qwen4-35b-a3b";
const UPSTREAM = (process.env["BRIDGE_UPSTREAM"] ?? "http://127.0.0.1:8399").replace(/\/+$/, "");
const PORT = Number(process.env["BRIDGE_PORT"] ?? "18800");
const SYSTEM_PROMPT = process.env["BRIDGE_SYSTEM"] ?? "";
// Optional upstream API key (forwarded as Bearer when set; empty = no auth).
const API_KEY = process.env["BRIDGE_API_KEY"] ?? "";

/** A tracked interaction chain (in-memory; a sim shim, not durable). */
interface ChainState {
    steps: InteractionStep[];
}
const chains = new Map<string, ChainState>();

/** Extract a text rendering from an arbitrary step/content value (mirrors the
 *  tolerant shapes convert.ts handles; local copy keeps this file standalone). */
function contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (content == null) return "";
    if (Array.isArray(content)) return content.map(contentText).filter((t) => t.length > 0).join("\n");
    if (typeof content === "object") {
        const obj = content as Record<string, unknown>;
        if (typeof obj["text"] === "string") return obj["text"];
        if (obj["text"] !== null && typeof obj["text"] === "object") {
            const t = contentText(obj["text"]);
            if (t.length > 0) return t;
        }
        if (typeof obj["content_string"] === "string") return obj["content_string"];
        if (obj["content_list"] !== undefined) return contentText(obj["content_list"]);
        if (obj["contents"] !== undefined) return contentText(obj["contents"]);
        if (obj["content"] !== undefined) return contentText(obj["content"]);
        if (obj["summary"] !== undefined) return contentText(obj["summary"]);
    }
    return "";
}

/** The NEW user-input steps for this turn (Connect `inputs` / REST `input`),
 *  kept so the chain can store the user turn alongside the model output. */
function currentUserSteps(req: CreateInteractionRequest): InteractionStep[] {
    const out: InteractionStep[] = [];
    if (Array.isArray(req.inputs)) out.push(...(req.inputs as InteractionStep[]));
    const input = (req as Record<string, unknown>)["input"];
    if (typeof input === "string") out.push({ type: "user_input", text: input });
    else if (Array.isArray(input)) out.push(...(input as InteractionStep[]));
    else if (input !== null && typeof input === "object") {
        const rec = input as Record<string, unknown>;
        const inner = rec["steps"];
        if (Array.isArray(inner)) out.push(...(inner as InteractionStep[]));
        else {
            const text = contentText(input);
            if (text.length > 0) out.push({ type: "user_input", text });
        }
    }
    return out;
}

/** Every step the client sent THIS turn (history `initial_steps`/`step_list`
 *  ++ the new `inputs`/`input`). Used to persist the chain so a later
 *  `previous_interaction_id` turn still sees the whole conversation — storing
 *  only `currentUserSteps` would drop the user turn of a stateless create. */
function requestSteps(req: CreateInteractionRequest): InteractionStep[] {
    const hist = Array.isArray(req.initial_steps)
        ? req.initial_steps
        : Array.isArray(req.step_list)
            ? req.step_list
            : [];
    return [...hist, ...currentUserSteps(req)];
}

/** Build the OpenAI chat messages for one turn: prior chain (if any) ++ this
 *  request's history ++ this turn's new input, via the tested bili converters. */
function buildOpenAiMessages(req: CreateInteractionRequest, previousId: string | undefined): OpenAIMessage[] {
    const prior = previousId ? chains.get(previousId)?.steps ?? [] : [];
    const reqHistory = Array.isArray(req.initial_steps)
        ? req.initial_steps
        : Array.isArray(req.step_list)
            ? req.step_list
            : [];
    // Prepend the prior chain's steps so a stateful `continue` turn still sees
    // the whole conversation. (A stateless client that resends full history in
    // initial_steps simply has no previousId — prior stays empty.)
    const merged: CreateInteractionRequest =
        prior.length > 0 ? { ...req, initial_steps: [...prior, ...reqHistory] } : req;
    const { msgs, systemText } = interactionsToCore(merged);
    const out: OpenAIMessage[] = [];
    const sys = systemText.length > 0 ? systemText : SYSTEM_PROMPT;
    if (sys.length > 0) out.push({ role: "system", content: sys });
    out.push(...coreToOpenai(msgs));
    return out;
}

/** Call the OpenAI upstream and yield its streamed text deltas. */
async function* callModel(
    messages: OpenAIMessage[],
    signal: AbortSignal | undefined,
): AsyncGenerator<string, void, void> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (API_KEY.length > 0) headers["authorization"] = `Bearer ${API_KEY}`;
    const resp = await fetch(`${UPSTREAM}/v1/chat/completions`, {
        method: "POST",
        headers,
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
                    // Only the assistant TEXT (content) becomes the model_output
                    // step; reasoning_content (thinking) is ignored for now.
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

async function handleCreate(parsed: Record<string, unknown>, res: http.ServerResponse): Promise<void> {
    const req = parsed as unknown as CreateInteractionRequest;
    const previousId = typeof req.previous_interaction_id === "string" ? req.previous_interaction_id : undefined;
    // InteractionReference declares `interaction_id: string` (wire.ts:45), so read
    // it off the declared type instead of casting to Record<string, unknown> —
    // that cast is a TS2352 under --strict (the interface has no index signature).
    const fork = req.forked_interaction;
    const forkId = fork && typeof fork.interaction_id === "string" ? fork.interaction_id : undefined;
    const clientProposedId = typeof req.interaction_id === "string" ? req.interaction_id : undefined;

    // Seed the new chain: a reforge seeds from the fork source; a continue seeds
    // from the prior; otherwise start fresh. Neither mutates the source.
    //
    // KNOWN SIM-SHIM DIVERGENCES (forked_interaction is not exercised by the gate
    // lane, and the combine-with-initial_steps semantics are a flagged runtime
    // uncertainty — wire.ts:98-102 §5.2 / docs/sse-egressplane.md §3.1):
    //   - `forked_interaction.step_filter.max_step_index` is NOT applied (the mock
    //     slices the seed to it; this bridge seeds the full source chain).
    //   - on a reforge carrying a folded `initial_steps`, those steps are APPENDED
    //     after the full raw seed, so the model sees raw prefix + folded summary
    //     rather than the folded prefix REPLACING the raw prefix. Modeling the
    //     replace needs the §5.2 semantics resolved first; left deliberately.
    const seedSource = forkId ?? previousId;
    const seed = seedSource ? chains.get(seedSource)?.steps ?? [] : [];

    const interactionId =
        clientProposedId ??
        (seedSource ? `fork-${seedSource}-${Date.now()}` : `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

    const messages = buildOpenAiMessages(req, forkId ?? previousId);
    if (process.env["BRIDGE_DEBUG"]) {
        // eslint-disable-next-line no-console
        console.error(`[bridge-debug] turn for ${interactionId} seed=${seed.length} messages=${JSON.stringify(messages)}`);
    }

    res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
    });
    const send = (event: string, data: unknown): void => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send("interaction.created", { interaction_id: interactionId, status: InteractionStatus.IN_PROGRESS });
    send("step.start", { index: 0, step: { type: "model_output" } });

    let full = "";
    // Cancel the upstream model call if the client disconnects mid-stream. The
    // `signal` param callModel already accepts was otherwise always undefined, so
    // a dead client left the generator yielding into a closed response (burning
    // tokens). writableEnded is false until res.end(), so this fires only on an
    // actual disconnect, not normal completion.
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    try {
        for await (const text of callModel(messages, ac.signal)) {
            full += text;
            // Proto StepDeltaData shape: { text: { text } } (the real wire form;
            // reconstructModelMessage also accepts the flat { text } form).
            send("step.delta", { index: 0, delta: { text: { text } } });
        }
    } catch (err) {
        // Only write the error frame if the response is still open: a client
        // disconnect (AbortController above) destroys it, and writing to a closed
        // response would just error. Upstream failures with a live client still
        // get the frame.
        if (res.writable && !res.writableEnded) {
            send("error", { message: err instanceof Error ? err.message : String(err) });
            res.end();
        }
        return;
    }

    // Rough ~4 chars/token estimate — a sim shim, not exact tokenization. (The
    // gate lane does not assert usage; this just avoids reporting the raw char
    // count as tokens, which would overcount ~4x for English.)
    send("step.stop", { index: 0, usage: { output_tokens: Math.ceil(full.length / 4) } });

    // Persist the chain: seeded (prior/fork) steps ++ every step this turn sent
    // (history ++ new input) ++ the model output. Storing all of them is what
    // lets a later `previous_interaction_id` turn recall earlier turns.
    chains.set(interactionId, {
        steps: [...seed, ...requestSteps(req), { type: "model_output", content: full }],
    });
    if (process.env["BRIDGE_DEBUG"]) {
        // eslint-disable-next-line no-console
        console.error(`[bridge-debug] saved ${interactionId} steps=${chains.get(interactionId)?.steps.length} chainsSize=${chains.size} keys=[${[...chains.keys()].join(", ")}]`);
    }

    send("interaction.completed", { interaction_id: interactionId, status: InteractionStatus.COMPLETED });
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
        // Model list passthrough (clients probe /v1/models or /v1beta/models).
        if (/\/v1(beta)?\/models\/?$/.test(url)) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
            return;
        }
        // Interactions surface: …/interactions, …/interactions:streamCreate, …
        if (/\/interactions(?=[/:]|$)/.test(url) || url.includes(":streamCreate")) {
            handleCreate(parsed, res).catch((err) => {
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
    console.error(`[interactions-bridge] http://127.0.0.1:${PORT} → ${UPSTREAM} (model=${MODEL})`);
});