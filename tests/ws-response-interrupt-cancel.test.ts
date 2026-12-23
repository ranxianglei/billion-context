import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { codexResponsesCodec, ResponsesWsSession } from "../src/responses-ws.js";
import { currentFetchTransport } from "../src/fetch-transport.js";

test("ResponsesWsSession ignores late response.interrupt/response.cancel while idle and still rejects unknown frames", () => {
    const sent: string[] = [];
    const fakePeer = {
        readyState: WebSocket.OPEN,
        send: (msg: string) => sent.push(msg),
        close: () => {},
    } as unknown as WebSocket;

    let dispatched = 0;
    const session = new ResponsesWsSession({
        codec: codexResponsesCodec,
        peer: fakePeer,
        source: {
            url: "/bili/http://127.0.0.1:9999/v1/responses",
            headers: {},
            socket: new http.IncomingMessage(null as never).socket,
        } as unknown as http.IncomingMessage,
        upstreamUrl: "http://127.0.0.1:9999/v1/responses",
        dispatch: async () => { dispatched++; },
        log: () => {},
    });

    session.onMessage(Buffer.from(JSON.stringify({ type: "response.interrupt", response_id: "resp_1", mode: "discard_partial_items" }), "utf8"), false);
    session.onMessage(Buffer.from(JSON.stringify({ type: "response.cancel", response_id: "resp_1" }), "utf8"), false);
    assert.equal(sent.length, 0, `idle control frames must not emit 400 error frames, got: ${JSON.stringify(sent)}`);
    assert.equal(dispatched, 0);

    // Unknown frame types while idle must still return 400 invalid_request.
    session.onMessage(Buffer.from(JSON.stringify({ type: "response.bogus" }), "utf8"), false);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /expected a response\.create frame, got response\.bogus/);
});

test("ResponsesWsSession forwards response.interrupt verbatim to active upstream WS while busy without 409", { timeout: 10_000 }, async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;

    const upstreamGotInterrupt = new Promise<string>((resolve) => {
        wss.on("connection", (ws) => {
            ws.on("message", (raw) => {
                const txt = String(raw);
                const parsed = JSON.parse(txt) as { type?: string };
                if (parsed.type === "response.create") {
                    ws.send(JSON.stringify({ type: "response.created", response: { id: "resp_live_1", status: "in_progress" } }));
                } else if (parsed.type === "response.interrupt") {
                    resolve(txt);
                    ws.send(JSON.stringify({ type: "response.incomplete", response: { id: "resp_live_1", status: "incomplete", output: [] } }));
                }
            });
        });
    });

    try {
        const clientFrames: string[] = [];
        let createdResolve!: () => void;
        const createdSeen = new Promise<void>((r) => { createdResolve = r; });
        let incompleteResolve!: () => void;
        const incompleteSeen = new Promise<void>((r) => { incompleteResolve = r; });

        const peer = {
            readyState: WebSocket.OPEN,
            send: (msg: string) => {
                clientFrames.push(msg);
                if (msg.includes("response.created")) createdResolve();
                if (msg.includes("response.incomplete")) incompleteResolve();
            },
            close: () => {},
        } as unknown as WebSocket;

        const session = new ResponsesWsSession({
            codec: codexResponsesCodec,
            peer,
            source: {
                url: `/bili/http://127.0.0.1:${port}/v1/responses`,
                headers: {},
                socket: new http.IncomingMessage(null as never).socket,
            } as unknown as http.IncomingMessage,
            upstreamUrl: `http://127.0.0.1:${port}/v1/responses`,
            dispatch: async (_req, res) => {
                const transportFetch = currentFetchTransport()!;
                const upstreamResp = await transportFetch(`http://127.0.0.1:${port}/v1/responses`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ model: "gpt-5.2", input: [{ type: "message", role: "user", content: "hi" }], stream: true }),
                });
                res.writeHead(200, { "content-type": "text/event-stream" });
                const reader = upstreamResp.body!.getReader();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    res.write(value);
                }
                res.end();
            },
            log: () => {},
        });

        session.onMessage(Buffer.from(JSON.stringify({ type: "response.create", model: "gpt-5.2", input: [{ type: "message", role: "user", content: "hi" }], stream: true }), "utf8"), false);
        await createdSeen;

        // A second response.create while busy must still be rejected with 409.
        session.onMessage(Buffer.from(JSON.stringify({ type: "response.create", model: "gpt-5.2", input: [] }), "utf8"), false);
        assert.equal(clientFrames.some((f) => f.includes("response_in_progress")), true);

        const interruptPayload = JSON.stringify({ type: "response.interrupt", response_id: "resp_live_1", mode: "discard_partial_items" });
        session.onMessage(Buffer.from(interruptPayload, "utf8"), false);

        const forwarded = await upstreamGotInterrupt;
        await incompleteSeen;
        assert.equal(forwarded, interruptPayload);
        assert.equal(clientFrames.some((f) => f.includes("expected a response.create")), false);
        session.shutdown("test-done");
    } finally {
        await new Promise<void>((r) => wss.close(() => r()));
    }
});

test("ResponsesWsSession cancels active non-WS fallback exchange on response.cancel while busy", async () => {
    const clientFrames: string[] = [];
    const peer = {
        readyState: WebSocket.OPEN,
        send: (msg: string) => clientFrames.push(msg),
        close: () => {},
    } as unknown as WebSocket;

    let closeResolve!: () => void;
    const responseClosed = new Promise<void>((r) => { closeResolve = r; });

    const session = new ResponsesWsSession({
        codec: codexResponsesCodec,
        peer,
        source: {
            url: "/bili/http://127.0.0.1:9999/v1/responses",
            headers: {},
            socket: new http.IncomingMessage(null as never).socket,
        } as unknown as http.IncomingMessage,
        upstreamUrl: "http://127.0.0.1:9999/v1/responses",
        dispatch: async (_req, res) => {
            res.on("close", () => closeResolve());
            await responseClosed;
        },
        log: () => {},
    });

    session.onMessage(Buffer.from(JSON.stringify({ type: "response.create", model: "gpt-5.2", input: [{ type: "message", role: "user", content: "hi" }] }), "utf8"), false);
    await new Promise((r) => setTimeout(r, 20));

    session.onMessage(Buffer.from(JSON.stringify({ type: "response.cancel", response_id: "resp_http_1" }), "utf8"), false);
    await responseClosed;
    assert.equal(clientFrames.some((f) => f.includes("response_in_progress")), false);
    session.shutdown("test-done");
});
