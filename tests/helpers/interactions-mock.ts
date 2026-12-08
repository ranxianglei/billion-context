// Mock stateful Interactions upstream for SSE-egress tests (owner ruling
// 2026-12-07). Speaks the Google Interactions SSE protocol over plain HTTP so
// the outbound client (`src/server/sse-egress/outbound.ts`) and the inbound
// adapter can be tested end-to-end without a real Google endpoint.
//
// Stateful: tracks an interaction chain keyed by `previous_interaction_id`, so
// `continue` turns see the prior steps. Supports:
//   - create  → interaction.created + step/content events + interaction.completed
//   - continue → appends to the chain, streams the new turn
//   - continuation → emits REQUIRES_CONTINUATION + a continuation_token, then a
//     follow-up create with that token completes the turn
//   - forked_interaction → a reforge: a NEW chain seeded from a prior one
//
// It can ALSO serve an OpenAI-compatible `/v1/chat/completions` shape (the
// user's "mock 上游转 openai 协议" idea) so a single mock exercises both the
// Interactions lane and a generic OpenAI lane.

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MockInteraction {
    interactionId: string;
    steps: Array<Record<string, unknown>>;
    previousId?: string;
    completed: boolean;
}

/** Parsed `forked_interaction` reference on a create request (reforge primitive). */
interface MockForkRef {
    interaction_id: string;
    step_filter?: { max_step_index?: number };
}

export interface InteractionsMockOpts {
    /** Force the next create to emit REQUIRES_CONTINUATION once (decode-limit
     *  simulation). The follow-up create carrying the token completes. */
    forceContinuationOnce?: boolean;
    /** Artificial per-event delay (ms) for streaming tests. */
    eventDelayMs?: number;
}

const TOKEN_PREFIX = "mock-cont-";

export class InteractionsMock {
    readonly interactions = new Map<string, MockInteraction>();
    private server: http.Server | null = null;
    private port = 0;
    private continuationArmed = false;
    private issuedTokens = new Map<string, string>();

    constructor(private readonly opts: InteractionsMockOpts = {}) {
        this.continuationArmed = opts.forceContinuationOnce === true;
    }

    async start(): Promise<string> {
        this.server = http.createServer((req, res) => this.handle(req, res));
        await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
        const addr = this.server.address() as AddressInfo;
        this.port = addr.port;
        return `http://127.0.0.1:${this.port}`;
    }

    async stop(): Promise<void> {
        if (this.server) {
            await new Promise<void>((resolve) => this.server!.close(() => resolve()));
            this.server = null;
        }
    }

    get url(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            let parsed: Record<string, unknown> = {};
            try { parsed = JSON.parse(body); } catch { /* empty body */ }
            const url = req.url ?? "";
            if (url.includes("chat/completions")) {
                this.serveOpenAi(res);
                return;
            }
            // Interactions stream create (REST :streamCreate or bidi wrapper).
            this.serveInteractions(parsed, res);
        });
    }

    private serveOpenAi(res: http.ServerResponse): void {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            id: "chatcmpl-mock",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "mock openai reply" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
    }

    private serveInteractions(parsed: Record<string, unknown>, res: http.ServerResponse): void {
        const previousId = typeof parsed["previous_interaction_id"] === "string" ? parsed["previous_interaction_id"] : undefined;
        const clientProposedId = typeof parsed["interaction_id"] === "string" ? parsed["interaction_id"] : undefined;
        const continuationToken = typeof parsed["continuation_token"] === "string" ? parsed["continuation_token"] : undefined;
        const forkRaw = typeof parsed["forked_interaction"] === "object" && parsed["forked_interaction"] !== null
            ? parsed["forked_interaction"] as Record<string, unknown>
            : undefined;
        const forkRef: MockForkRef | undefined = forkRaw && typeof forkRaw["interaction_id"] === "string"
            ? {
                interaction_id: forkRaw["interaction_id"] as string,
                step_filter: typeof forkRaw["step_filter"] === "object" && forkRaw["step_filter"] !== null
                    ? forkRaw["step_filter"] as { max_step_index?: number }
                    : undefined,
            }
            : undefined;
        const forkedFrom = forkRef?.interaction_id;

        // Continuation resume: a create carrying the token completes the turn
        // that was interrupted by REQUIRES_CONTINUATION.
        if (continuationToken && this.issuedTokens.has(continuationToken)) {
            const interactionId = this.issuedTokens.get(continuationToken)!;
            this.sseStream(res, interactionId, previousId, clientProposedId, true);
            return;
        }

        // Decode-limit simulation: arm once, then interrupt this turn.
        if (this.continuationArmed && !continuationToken) {
            this.continuationArmed = false;
            const interactionId = clientProposedId ?? `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const token = TOKEN_PREFIX + interactionId;
            this.issuedTokens.set(token, interactionId);
            this.interruptWithContinuation(res, interactionId, token);
            return;
        }

        const interactionId = clientProposedId
            ?? (forkedFrom ? `fork-${forkedFrom}-${Date.now()}` : `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        this.sseStream(res, interactionId, previousId, clientProposedId, false, forkRef);
    }

    private sseStream(res: http.ServerResponse, interactionId: string, previousId: string | undefined, _clientProposed: string | undefined, isContinuation: boolean, forkRef?: MockForkRef): void {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        // Seed the new interaction's steps. A reforge (forked_interaction) seeds
        // from the FORK SOURCE's server state, sliced to the step boundary
        // (step_filter.max_step_index); a chain (previous_interaction_id) seeds
        // from the prior turn. Neither mutates the source interaction.
        const steps: Array<Record<string, unknown>> = [];
        if (forkRef) {
            const forked = this.interactions.get(forkRef.interaction_id);
            if (forked) {
                const maxIdx = forkRef.step_filter?.max_step_index;
                const seeded = maxIdx !== undefined ? forked.steps.slice(0, maxIdx + 1) : [...forked.steps];
                steps.push(...seeded);
            }
        } else if (previousId) {
            const prior = this.interactions.get(previousId);
            if (prior) steps.push(...prior.steps);
        }
        // Echo the client's new input as a user step, then a model step.
        steps.push({ type: "user_input", content: isContinuation ? "(continued)" : "mock user turn" });
        const modelStepIndex = steps.length;
        steps.push({ type: "model_output", content: "mock assistant reply" });
        this.interactions.set(interactionId, { interactionId, steps, previousId, completed: true });

        const send = (event: string, data: unknown): void => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        send("interaction.created", { interaction_id: interactionId, status: 2 });
        send("step.start", { index: modelStepIndex, step: { type: "model_output" } });
        // Proto StepDeltaData shape: { text: { text } } (TextDelta{text=1}), the
        // real wire form. reconstructModelMessage also accepts the flat
        // { text: string } form (unit-tested separately), so this exercises the
        // proto path end-to-end through capture.
        send("step.delta", { index: modelStepIndex, delta: { text: { text: "mock assistant reply" } } });
        send("step.stop", { index: modelStepIndex, usage: { input_tokens: 10, output_tokens: 5 } });
        send("interaction.completed", { interaction_id: interactionId, status: 3 });
        res.end();
    }

    private interruptWithContinuation(res: http.ServerResponse, interactionId: string, token: string): void {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const send = (event: string, data: unknown): void => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        send("interaction.created", { interaction_id: interactionId, status: 2 });
        send("interaction.status_update", { interaction_id: interactionId, status: 17, continuation_token: token });
        res.end();
    }
}