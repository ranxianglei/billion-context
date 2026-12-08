// interactions-client.mjs — minimal, reusable Google-Interactions-protocol client.
//
// PURPOSE
//   A clean-room client for the `genai.InteractionService` wire (REST
//   CreateInteraction + SSE CreateInteractionStream response) with ZERO deps.
//   Built for the bili "Interactions lane" E2E work (synthetic-client task,
//   2026-12-08): drive a real Interactions-speaking endpoint (a local probe,
//   the bili Interactions lane, or a model-backed bridge) without Google
//   login. Intended to become the "agy stand-in" client in the bili gate.
//
// WIRE CONTRACT (matches bili-official src/server/sse-egress/{wire,convert,
// outbound}.ts and tests/helpers/interactions-mock.ts):
//   Request  POST <base>/v1beta/interactions
//            { model?, system_instruction?, initial_steps?, inputs?,
//              previous_interaction_id?, interaction_id?, continuation_token?,
//              store?, generation_config? }
//   Response text/event-stream, frames `event: <name>\ndata: <json>\n\n`:
//            interaction.created {interaction_id, status}
//            step.start          {index, step}
//            step.delta          {index, delta: {text: {text}}}   (flat {text}
//                                and bare string also accepted)
//            step.stop           {index, usage}
//            interaction.status_update {status, continuation_token?}
//            interaction.completed {interaction_id, status}
//            error               {message}
//   Status codes: 0 UNSPECIFIED, 2 IN_PROGRESS, 3 COMPLETED, 4 FAILED,
//   10 CANCELLED, 5 REQUIRES_ACTION, 11 INCOMPLETE, 12 BUDGET_EXCEEDED,
//   14 IDLE, 17 REQUIRES_CONTINUATION (resume via continuation_token).
//
//   Steps are sent in the FLAT shape convert.ts accepts:
//   {type:"user_input", content:"..."} / {type:"model_output", content:"..."}.
//
// USAGE (library)
//   import { InteractionsClient, userStep, assistantStep } from "./interactions-client.mjs";
//   const c = new InteractionsClient("http://127.0.0.1:18810/bili/http://127.0.0.1:18811");
//   const t = await c.runTurn({
//       systemInstruction: "you are terse",
//       initialSteps: [userStep("hi"), assistantStep("hello")],  // full history
//       inputs: [userStep("what next?")],                        // this turn's delta
//       previousInteractionId: prevId,                           // stateful chain
//       model: "some-model",
//   });
//   console.log(t.reply, t.interactionId, t.status);
//
// USAGE (CLI, single turn)
//   node interactions-client.mjs --base http://127.0.0.1:18811 \
//        --model qwen4-35b-a3b --session synth-cli \
//        --system "be brief" --turn "say hello"
//   (--history "u:...\na:..." optional flat history; --prev <interaction-id>
//    to continue a chain; --path to override the REST path.)
//
// The base URL is used verbatim + path: routing through bili uses the
// zero-config /bili/<upstream> prefix, e.g. base
// "http://127.0.0.1:18810/bili/http://127.0.0.1:18811" (the embedded URL is
// passed through RAW — do not percent-encode it).

export const InteractionStatus = Object.freeze({
    UNSPECIFIED: 0,
    IN_PROGRESS: 2,
    COMPLETED: 3,
    FAILED: 4,
    REQUIRES_ACTION: 5,
    INCOMPLETE: 11,
    BUDGET_EXCEEDED: 12,
    IDLE: 14,
    CANCELLED: 10,
    REQUIRES_CONTINUATION: 17,
});

const TERMINAL_STATUSES = new Set([
    InteractionStatus.COMPLETED,
    InteractionStatus.FAILED,
    InteractionStatus.CANCELLED,
]);

/** Flat user-input step (convert.ts user_input shape). */
export function userStep(content) {
    return { type: "user_input", content };
}

/** Flat model-output step (convert.ts model_output shape). */
export function assistantStep(content) {
    return { type: "model_output", content };
}

/** Tolerant text extraction — mirrors convert.ts contentText shapes. */
export function contentText(content) {
    if (typeof content === "string") return content;
    if (content == null) return "";
    if (Array.isArray(content)) return content.map(contentText).filter((t) => t.length > 0).join("\n");
    if (typeof content === "object") {
        const o = content;
        if (typeof o.text === "string") return o.text;
        if (o.text != null && typeof o.text === "object") {
            const t = contentText(o.text);
            if (t.length > 0) return t;
        }
        for (const k of ["content_string", "content_list", "contents", "content", "summary"]) {
            if (o[k] !== undefined) {
                const t = contentText(o[k]);
                if (t.length > 0) return t;
            }
        }
    }
    return "";
}

/** Extract reply text from a step.delta payload ({text:{text}} | {text} | string). */
export function deltaText(delta) {
    return contentText(delta);
}

export class InteractionsClient {
    /**
     * @param {string} baseUrl  e.g. "http://127.0.0.1:18811" or, routed through
     *        bili, "http://127.0.0.1:18810/bili/http://127.0.0.1:18811"
     * @param {object} [opts]   { path="/v1beta/interactions", headers={}, fetchImpl }
     */
    constructor(baseUrl, opts = {}) {
        this.baseUrl = String(baseUrl).replace(/\/+$/, "");
        this.path = opts.path ?? "/v1beta/interactions";
        this.headers = opts.headers ?? {};
        this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    }

    url() {
        return `${this.baseUrl}${this.path}`;
    }

    /**
     * POST one Interactions create request and yield parsed SSE events.
     * @param {object} body  CreateInteractionRequest fields.
     * @yields {{event: string, data: any}}
     */
    async *events(body, { signal, extraHeaders } = {}) {
        const resp = await this.fetchImpl(this.url(), {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "text/event-stream",
                ...this.headers,
                ...extraHeaders,
            },
            body: JSON.stringify(body),
            signal,
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => "");
            throw new Error(`interactions: HTTP ${resp.status} ${resp.statusText}: ${text.slice(0, 500)}`);
        }
        if (!resp.body) throw new Error("interactions: empty response body (no SSE stream)");
        let buf = "";
        const decoder = new TextDecoder();
        for await (const chunk of resp.body) {
            buf += decoder.decode(chunk, { stream: true });
            let nl;
            while ((nl = buf.indexOf("\n\n")) >= 0) {
                const frame = buf.slice(0, nl);
                buf = buf.slice(nl + 2);
                const ev = parseFrame(frame);
                if (ev) yield ev;
            }
        }
        const tail = buf.trim();
        if (tail.length > 0) {
            const ev = parseFrame(tail);
            if (ev) yield ev;
        }
    }

    /**
     * Run one turn end-to-end: POST + consume the full SSE stream.
     * Resolves when the stream ends or a terminal status arrives.
     * @returns {Promise<{interactionId?: string, reply: string, status: number,
     *                    events: Array<{event: string, data: any}>,
     *                    continuationToken?: string, error?: string,
     *                    steps: Array<{index?: number, type?: string, text?: string}>}>}
     */
    async runTurn(params = {}, { signal, extraHeaders } = {}) {
        const body = buildRequestBody(params);
        const events = [];
        const stepTextByIndex = new Map();
        let interactionId;
        let reply = "";
        let status = InteractionStatus.UNSPECIFIED;
        let continuationToken;
        let error;
        for await (const ev of this.events(body, { signal, extraHeaders })) {
            events.push(ev);
            const d = ev.data ?? {};
            switch (ev.event) {
                case "interaction.created":
                case "interaction.completed":
                    if (typeof d.interaction_id === "string") interactionId = d.interaction_id;
                    if (typeof d.status === "number") status = d.status;
                    if (typeof d.continuation_token === "string") continuationToken = d.continuation_token;
                    break;
                case "interaction.status_update":
                    if (typeof d.status === "number") status = d.status;
                    if (typeof d.continuation_token === "string") continuationToken = d.continuation_token;
                    break;
                case "step.start": {
                    const s = d.step ?? {};
                    const idx = d.index ?? 0;
                    stepTextByIndex.set(idx, { type: s.type, text: "" });
                    break;
                }
                case "step.delta":
                case "content.delta": {
                    const idx = d.index ?? 0;
                    const txt = deltaText(d.delta ?? d);
                    if (txt.length > 0) {
                        const acc = stepTextByIndex.get(idx) ?? { type: undefined, text: "" };
                        acc.text += txt;
                        stepTextByIndex.set(idx, acc);
                        reply += txt;
                    }
                    break;
                }
                case "error":
                    error = typeof d.message === "string" ? d.message : JSON.stringify(d);
                    break;
                default:
                    break; // step.stop / unknown events are recorded but need no action
            }
            if (TERMINAL_STATUSES.has(status)) break;
        }
        const steps = [...stepTextByIndex.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([index, v]) => ({ index, type: v.type, text: v.text }));
        return { interactionId, reply, status, events, continuationToken, error, steps };
    }
}

/** Build a CreateInteractionRequest body from friendly params (omits empties). */
export function buildRequestBody(params) {
    const body = {};
    if (typeof params.model === "string") body.model = params.model;
    if (typeof params.interactionId === "string") body.interaction_id = params.interactionId;
    if (typeof params.previousInteractionId === "string") body.previous_interaction_id = params.previousInteractionId;
    if (typeof params.systemInstruction === "string") body.system_instruction = params.systemInstruction;
    if (Array.isArray(params.initialSteps) && params.initialSteps.length > 0) body.initial_steps = params.initialSteps;
    if (params.inputs !== undefined) body.inputs = params.inputs;
    if (params.input !== undefined) body.input = params.input;
    if (typeof params.continuationToken === "string") body.continuation_token = params.continuationToken;
    if (typeof params.forkedInteractionId === "string") body.forked_interaction = { interaction_id: params.forkedInteractionId };
    if (params.store !== undefined) body.store = params.store;
    if (params.generationConfig !== undefined) body.generation_config = params.generationConfig;
    // Gateway-compat shim: extra body fields merged last (e.g. `messages: []`).
    // Needed ONLY when routing through a proxy that gates on a vendor conversation
    // field before protocol dispatch (bili #1284 verbatim-relay gate: an Interactions
    // body has no `messages`, so without the shim the proxy forwards it unprepared).
    // The field is inert for the Interactions upstream — it rides through verbatim.
    if (params.extraFields && typeof params.extraFields === "object") {
        for (const [k, v] of Object.entries(params.extraFields)) if (!(k in body)) body[k] = v;
    }
    return body;
}

/** Parse one SSE frame ("event: X\ndata: {...}" lines; multi-line data joined). */
export function parseFrame(frame) {
    let event = "message";
    const dataLines = [];
    for (const line of frame.split("\n")) {
        if (line.startsWith(":")) continue; // comment / keep-alive
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (dataLines.length === 0) return null;
    const raw = dataLines.join("\n");
    let data;
    try {
        data = JSON.parse(raw);
    } catch {
        data = raw; // non-JSON data (e.g. "[DONE]" or plain text)
    }
    return { event, data };
}

// ---------------------------------------------------------------------------
// CLI: one-shot single turn.
// ---------------------------------------------------------------------------
async function cli() {
    const args = process.argv.slice(2);
    const opt = (name, dflt) => {
        const i = args.indexOf(`--${name}`);
        return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
    };
    const base = opt("base", null);
    if (!base) {
        console.error("usage: node interactions-client.mjs --base <url> [--model M] [--session ID] [--system S] [--turn TEXT] [--history 'u:..\\na:..'] [--prev ID] [--path P]");
        process.exit(2);
    }
    const turn = opt("turn", "say hello in one short sentence");
    const historyRaw = opt("history", "");
    const initialSteps = historyRaw
        ? historyRaw.split("\n").filter((l) => l.trim().length > 0).map((l) => {
              const m = l.match(/^\s*(u|a):\s*(.*)$/);
              if (!m) return userStep(l);
              return m[1] === "u" ? userStep(m[2]) : assistantStep(m[2]);
          })
        : undefined;
    const client = new InteractionsClient(base, {
        path: opt("path", "/v1beta/interactions"),
        headers: opt("session", null) ? { "x-session-id": opt("session", null) } : {},
    });
    const t = await client.runTurn({
        model: opt("model", undefined),
        systemInstruction: opt("system", undefined),
        initialSteps,
        inputs: [userStep(turn)],
        previousInteractionId: opt("prev", undefined),
    });
    console.log(JSON.stringify({
        interactionId: t.interactionId,
        status: t.status,
        statusName: Object.keys(InteractionStatus).find((k) => InteractionStatus[k] === t.status),
        reply: t.reply,
        error: t.error,
        continuationToken: t.continuationToken,
        eventCount: t.events.length,
        eventNames: t.events.map((e) => e.event),
    }, null, 2));
    if (t.error || t.status === InteractionStatus.FAILED) process.exit(1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
    cli().catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}