// Mock Anthropic Messages SSE upstream for the claude sse-egress tests.
//
// Speaks the Anthropic streaming protocol (`message_start` /
// `content_block_start` / `content_block_delta` / `content_block_stop` /
// `message_delta` / `message_stop`) over plain HTTP so the response-capture
// parser (`src/server/sse-egress/claude.ts`) can be exercised end-to-end
// without a real Anthropic endpoint. Mirrors tests/helpers/interactions-mock.ts
// (same start/stop/url lifecycle, same `event:`+`data:` framing).
//
// The streaming events carry BOTH the SSE `event:` line and a `type` field in
// the data JSON, exactly like the real API, so the parser is tested against the
// shape it will actually see on the wire.

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface ClaudeMockOpts {
    /** Assistant text streamed back in a single `text_delta` (default: a fixed phrase). */
    reply?: string;
    /** Message id echoed in `message_start` (the threads tail id). */
    messageId?: string;
    /** Split the reply across multiple `text_delta` events (folding coverage). */
    splitReply?: boolean;
}

export class ClaudeMock {
    /** Every request body the mock received (for assert-on-wire tests). */
    readonly requests: Array<Record<string, unknown>> = [];
    private server: http.Server | null = null;
    private port = 0;

    constructor(private readonly opts: ClaudeMockOpts = {}) {}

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
            this.requests.push(parsed);
            this.serveMessages(res);
        });
    }

    private serveMessages(res: http.ServerResponse): void {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const messageId = this.opts.messageId ?? `msg_01${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        const reply = this.opts.reply ?? "mock claude reply";
        const send = (event: string, data: unknown): void => {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        send("message_start", {
            type: "message_start",
            message: { id: messageId, type: "message", role: "assistant", content: [], model: "claude-mock", stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
        });
        send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        if (this.opts.splitReply === true) {
            // Fold coverage: the same text across two text_delta events.
            const half = Math.ceil(reply.length / 2);
            send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.slice(0, half) } });
            send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.slice(half) } });
        } else {
            send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } });
        }
        send("content_block_stop", { type: "content_block_stop", index: 0 });
        send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
        send("message_stop", { type: "message_stop" });
        res.end();
    }
}
