// #9166: #2563 lets a permitlisted host (pi) own the recovery from a mid-stream cut, but
// that verdict never reached the Responses WebSocket sink. The socket has no "clean end",
// so the sink answered every cut with a synthesized error frame; pi reads an error frame as
// an API verdict, keeps the WebSocket transport and burns its retries on it. A CLOSED socket
// is what makes pi fall back to SSE. This suite pins, over the real server:
//   - cut:      the upstream died without a verdict -> the client socket closes with 1011
//               (an HTTP client gets a clean end), nothing is synthesized;
//   - verdict:  the upstream ANSWERED with an error -> it is delivered, the socket stays open;
//   - recovery: the compress loop's own one-shot re-fetch (#413) and tool continuation run
//               first; only a cut that survives them is handed to the host;
//   - other hosts keep their in-band signal byte-for-byte.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _resetStoreForTest, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { peekSession } from "../src/session.ts";

type Item = Record<string, unknown>;
/** One upstream answer. `ws` is absent when bili reached the mock over HTTP. */
interface Leg { id: string; send: (event: Item) => void; cut: () => void; end: () => void; reject: (status: number) => void; ws?: WebSocket }
type Step = (leg: Leg) => void;
type Client = "main" | "sub" | "side" | "proxied" | "codex" | "dsh" | "plain";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9166-"));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// --- upstream scripts -------------------------------------------------------------------

/** Give the frames already sent time to reach the client before the leg dies. */
const soon = (run: () => void): void => { setTimeout(run, 50); };
const created = ({ id, send }: Leg): void => send({ type: "response.created", response: { id, status: "in_progress", output: [] } });
const say = (leg: Leg, text: string): Item => {
    const item = { type: "message", id: `msg_${leg.id}`, role: "assistant" };
    leg.send({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } });
    leg.send({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text });
    return { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
};
const complete = (leg: Leg, item: Item, inputTokens = 5000): void => {
    leg.send({ type: "response.output_item.done", output_index: 0, item });
    leg.send({ type: "response.completed", response: { id: leg.id, status: "completed", output: [item], usage: { input_tokens: inputTokens, output_tokens: 20, total_tokens: inputTokens + 20 } } });
    leg.end();
};
/** Runs `then` after some visible text has been streamed. */
const afterText = (then: Step): Step => leg => { created(leg); say(leg, "partial"); soon(() => then(leg)); };

const answerWith = (inputTokens: number): Step => leg => { created(leg); complete(leg, say(leg, "all good"), inputTokens); };
const answer = answerWith(5000);
const cut: Step = leg => leg.cut();
const cutAfterText = afterText(cut);
const cutAfterCreated: Step = leg => { created(leg); soon(leg.cut); };
const errorAfterCreated: Step = leg => { created(leg); errorEvent(400)(leg); soon(leg.cut); };
const close1009: Step = leg => leg.ws!.close(1009, "too big");
const badFrame: Step = leg => leg.ws!.send("{not json");
const runaway: Step = leg => leg.send({ type: "response.output_text.delta", item_id: `msg_${leg.id}`, output_index: 0, content_index: 0, delta: "=".repeat(400) });
const errorEvent = (status?: number): Step => leg => leg.send({ type: "error", ...(status === undefined ? {} : { status }), error: { type: "invalid_request_error", code: "probe_error", message: "probe says no" } });
const failed: Step = leg => leg.send({ type: "response.failed", response: { id: leg.id, status: "failed", output: [], error: { code: "server_error", message: "probe failed" } } });
const incomplete: Step = leg => leg.send({ type: "response.incomplete", response: { id: leg.id, status: "incomplete", output: [], incomplete_details: { reason: "max_output_tokens" } } });

/** A bili-executed tool call that gets as far as `upTo` before the leg completes or dies. */
const statusCall = (upTo: "completed" | "whole call" | "half the arguments"): Step => leg => {
    const args = JSON.stringify({ note: "probe" });
    const item = { type: "function_call", id: `fc_${leg.id}`, call_id: `call_${leg.id}`, name: "acp_status", arguments: args };
    created(leg);
    leg.send({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
    leg.send({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: upTo === "half the arguments" ? args.slice(0, args.length >> 1) : args });
    if (upTo === "completed") return complete(leg, item);
    if (upTo === "whole call") leg.send({ type: "response.output_item.done", output_index: 0, item });
    soon(leg.cut);
};

// --- harness ----------------------------------------------------------------------------

async function startProxy(name: string, persisted: boolean): Promise<{ origin: string; logFile: string; proxy: http.Server }> {
    const dir = fs.mkdtempSync(path.join(root, `${name}-`));
    _setStoreForTest(new SessionStore(persisted ? { dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 } : { enabled: false }));
    setRegistryForTest({});
    const logFile = path.join(dir, "bili.log");
    const opts: ProxyOptions = { host: "127.0.0.1", port: 0, upstream: "http://127.0.0.1", routes: {}, modelContextLimit: 200000, kernelConfig: defaultConfig(200000), compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: true, logFile, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } };
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    return { origin: `127.0.0.1:${(proxy.address() as { port: number }).port}`, logFile, proxy };
}

interface Turn { events: Item[]; text: string; end: string; peer?: WebSocket }
interface Rig {
    sid: string;
    /** Transport of every model request the mock received, in order. */
    seen: string[];
    turn: (opts?: { on?: WebSocket; maxOutputTokens?: number; purpose?: string }) => Promise<Turn>;
    httpTurn: (wire?: { path: string; body: Item }) => Promise<{ status: number; events: Item[] }>;
    log: (pattern: RegExp) => Promise<string>;
    logText: () => string;
}

const isTerminal = (event: Item): boolean => /^(error|response\.(completed|failed|incomplete))$/.test(String(event.type));
const terminals = (turn: { events: Item[] }): string[] => turn.events.filter(isTerminal).map(event => String(event.type));

/** Every case gets its own upstream port (bili's circuit breaker is per host) and session id. */
async function rig(t: TestContext, client: Client, steps: Step[], opts: { persisted?: boolean; refuseUpgrade?: boolean } = {}): Promise<Rig> {
    const { origin, logFile, proxy } = await startProxy(client, opts.persisted === true);
    const script = [...steps];
    const seen: string[] = [];
    let n = 0;
    const next = (transport: string, leg: Omit<Leg, "id">): void => {
        seen.push(transport);
        const step = script.shift();
        assert.ok(step, `unscripted upstream request #${seen.length} over ${transport}`);
        step({ ...leg, id: `resp_${++n}` });
    };
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            if (req.method !== "POST") return void res.writeHead(404).end();
            const head = (): void => { if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" }); };
            next("http", {
                send: event => { head(); res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`); },
                cut: () => res.destroy(),
                end: () => { head(); res.end(); },
                reject: status => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "invalid_request_error", code: "probe_error", message: "probe says no" } })); },
            });
        });
    });
    const wss = opts.refuseUpgrade ? undefined : new WebSocketServer({ server: upstream });
    if (wss === undefined) upstream.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
    wss?.on("connection", ws => {
        ws.on("error", () => {});
        ws.on("message", () => next("ws", { ws, send: event => ws.send(JSON.stringify(event)), cut: () => ws.terminate(), end: () => {}, reject: () => assert.fail("an open WebSocket cannot answer with an HTTP status") }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const base = `${origin}/bili/http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const peers: WebSocket[] = [];
    t.after(async () => {
        for (const peer of peers) peer.terminate();
        for (const ws of wss?.clients ?? []) ws.terminate();
        proxy.closeAllConnections();
        upstream.closeAllConnections();
        await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
        // Releases index.db: Windows refuses to delete an open file.
        _resetStoreForTest();
    });

    const sid = `9166-${client}-${randomUUID()}`;
    const headers: Record<string, string> = { authorization: "Bearer fake-credential", "session-id": sid };
    if (client === "codex") Object.assign(headers, { "thread-id": sid, "user-agent": "codex_exec/0.164.0" });
    else if (client !== "plain") Object.assign(headers, { "x-bili-plugin": client === "dsh" ? "dsh" : "pi", "x-bili-plugin-conversation": sid });
    if (client === "main") headers["x-bili-plugin-purpose"] = "conversation";
    if (client === "side") headers["x-bili-plugin-purpose"] = "title";
    if (client === "proxied") headers["x-bili-plugin-compression"] = "proxy";
    const body: Item = {
        model: "gpt-5.2",
        instructions: client === "sub" ? '<active_agent name="worker"/> Do the task.' : "Do the task.",
        store: false,
        stream: true,
        // A sub-agent brings its own allowlist without the compress tool: bili runs it (compress loop).
        ...(client === "sub" ? { tools: [{ type: "function", name: "read", parameters: { type: "object", properties: {} } }] } : {}),
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
    };

    return {
        sid, seen,
        turn: async ({ on, maxOutputTokens, purpose } = {}) => {
            const sent = { ...headers, ...(purpose === undefined ? {} : { "x-bili-plugin-purpose": purpose }) };
            const peer = on ?? new WebSocket(`ws://${base}/v1/responses`, { headers: sent });
            if (on === undefined) { peers.push(peer); peer.on("error", () => {}); await once(peer, "open"); }
            const events: Item[] = [];
            const onMessage = (raw: WebSocket.RawData): void => { events.push(JSON.parse(raw.toString()) as Item); if (isTerminal(events.at(-1)!)) finish(String(events.at(-1)!.type)); };
            const onClose = (code: number): void => finish(`close ${code}`);
            let finish: (how: string) => void = () => {};
            const ended = new Promise<string>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`the client was left hanging after ${JSON.stringify(events.map(event => event.type))}`)), 15000);
                finish = how => { clearTimeout(timer); resolve(how); };
            });
            peer.on("message", onMessage);
            peer.once("close", onClose);
            peer.send(JSON.stringify({ type: "response.create", ...body, ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }) }));
            const end = await ended;
            // A second, synthesized terminal (or a late close) would trail the first one.
            await sleep(150);
            peer.off("message", onMessage);
            peer.off("close", onClose);
            const text = events.filter(event => event.type === "response.output_text.delta").map(event => String(event.delta)).join("");
            return { events, text, end, peer };
        },
        httpTurn: async (wire = { path: "/v1/responses", body }) => {
            const response = await fetch(`http://${base}${wire.path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(wire.body) });
            const text = await response.text();
            return { status: response.status, events: [...text.matchAll(/^data: (\{.*\})$/gm)].map(match => JSON.parse(match[1]!) as Item) };
        },
        logText: () => fs.readFileSync(logFile, "utf8"),
        log: async pattern => {
            for (let waited = 0; ; waited += 25) {
                const line = fs.readFileSync(logFile, "utf8").split("\n").find(candidate => pattern.test(candidate));
                if (line !== undefined) return line;
                assert.ok(waited < 5000, `no log line matches ${pattern}`);
                await sleep(25);
            }
        },
    };
}

const executions = (turn: Turn): number => turn.text.split("acp_status result").length - 1;
const isOpen = async (turn: Turn): Promise<boolean> => {
    if (turn.peer?.readyState !== WebSocket.OPEN) return false;
    const reply = Promise.race([once(turn.peer, "pong"), once(turn.peer, "close")]);
    turn.peer.ping();
    await reply;
    return turn.peer.readyState === WebSocket.OPEN;
};
function assertLeftToHost(turn: Turn): void {
    assert.equal(turn.end, "close 1011");
    assert.deepEqual(terminals(turn), [], "nothing may be synthesized: pi reads an error frame as an API verdict");
}
async function assertInBand(turn: Turn, expected: string[]): Promise<void> {
    assert.deepEqual(terminals(turn), expected);
    assert.equal(await isOpen(turn), true, "a delivered verdict must not cost the client its socket");
}
const soleError = (turn: Turn): Item => turn.events.find(event => event.type === "error")!.error as Item;
const PI: Client[] = ["main", "sub", "side"];
const LOOP_LINE = /\[acp-loop\]/;
const SIDE_LINE = /side request \(.*passthrough/;

// --- the cut is the host's: every case below fails without the fix ------------------------

for (const client of PI) for (const persisted of [false, true]) {
    test(`A1 pi ${client}: a cut after partial output closes the socket (persistence ${persisted ? "on" : "off"})`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [cutAfterText], { persisted });
        const turn = await r.turn();
        assertLeftToHost(turn);
        // With persistence on, bili prefixes the reply with its message tag.
        assert.ok(turn.text.endsWith("partial"), "what already arrived is delivered");
        assert.deepEqual(r.seen, ["ws"], "bili must not replay a started generation itself (#3342)");
        if (client === "sub") await r.log(LOOP_LINE);
        else assert.doesNotMatch(r.logText(), LOOP_LINE);
        if (client === "side") await r.log(SIDE_LINE);
    });

    test(`A2 pi ${client}: a cut before the first event closes the socket (persistence ${persisted ? "on" : "off"})`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [cut], { persisted });
        const turn = await r.turn();
        assertLeftToHost(turn);
        assert.deepEqual(turn.events, []);
        assert.deepEqual(r.seen, ["ws"]);
    });
}

test("A3 pi main: close 1009 after partial output is a cut, not an oversize verdict", { timeout: 30000 }, async t => {
    const r = await rig(t, "main", [afterText(close1009)]);
    const turn = await r.turn();
    assertLeftToHost(turn);
    assert.equal(turn.text, "partial");
    assert.deepEqual(r.seen, ["ws"]);
});

for (const client of ["main", "sub"] as const) {
    test(`A4 pi ${client}: a malformed frame after partial output closes the socket`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [afterText(badFrame)]);
        const turn = await r.turn();
        assertLeftToHost(turn);
        assert.equal(turn.text, "partial");
        assert.deepEqual(r.seen, ["ws"]);
    });

    test(`A5 pi ${client}: bili's own runaway-output cut closes the socket`, { timeout: 30000 }, async t => {
        assertLeftToHost(await (await rig(t, client, [afterText(runaway)])).turn());
    });
}

for (const client of PI) for (const [how, end] of [["is cut", cut], ["ends without a terminal event", (leg: Leg) => leg.end()]] as [string, Step][]) {
    test(`A6 pi ${client}: refused WS handshake, then the HTTP stream ${how}`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [afterText(end)], { refuseUpgrade: true });
        const turn = await r.turn();
        assertLeftToHost(turn);
        assert.equal(turn.text, "partial");
        assert.deepEqual(r.seen, ["http"]);
    });

    if (client !== "main") test(`A9 pi ${client} over HTTP: a stream that ${how} reaches the client as a clean end`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [afterText(end)]);
        const turn = await r.httpTurn();
        assert.equal(turn.status, 200);
        assert.deepEqual(terminals(turn), []);
        assert.ok(turn.events.some(event => event.delta === "partial"));
        assert.deepEqual(r.seen, ["http"]);
    });
}

for (const client of ["sub", "side"] as const) {
    test(`A10 pi ${client}: an in-stream error event is delivered once, without a trailing truncation error`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [afterText(errorEvent())]);
        const turn = await r.turn();
        await assertInBand(turn, ["error"]);
        assert.equal(soleError(turn).code, "probe_error");
        if (client === "sub") {
            await r.log(LOOP_LINE);
            assert.doesNotMatch(r.logText(), /\[acp-loop\] round 1: upstream stream truncated/, "a delivered error is not a truncation");
        }
    });
}

/** The cut is left to the host only after bili's own recovery; the host then re-issues the turn. */
const loopCuts: { name: string; steps: Step[]; executed: number; log: RegExp[] }[] = [
    { name: "A7 round 2 cut after visible text", steps: [statusCall("completed"), cutAfterText], executed: 1, log: [/round 2: upstream stream truncated \(no completion event; round 2, 7 text chars/] },
    { name: "A8 round 2 cut before its first event", steps: [statusCall("completed"), cut], executed: 1, log: [/round 1: re-request transport failure \(\w+\); leaving recovery to the host/, /\[error\].*re-request transport failure after 1 round\(s\): .*Responses WebSocket upstream disconnected/] },
    { name: "A11 round 2 cut after response.created, twice", steps: [statusCall("completed"), cutAfterCreated, cutAfterCreated], executed: 1, log: [/round 2: upstream truncated with no visible output reaching the client; retrying fetch once/, /round 2: upstream stream truncated/] },
    { name: "A11 round 2 error event after response.created, twice", steps: [statusCall("completed"), errorAfterCreated, errorAfterCreated], executed: 1, log: [/round 2: upstream truncated with no visible output reaching the client; retrying fetch once/, /round 2: upstream stream truncated/] },
    { name: "A12 whole tool call without completion, round 2 cut after visible text", steps: [statusCall("whole call"), cutAfterText], executed: 1, log: [/round 2: upstream stream truncated/] },
    { name: "A12 whole tool call without completion, round 2 cut before its first event", steps: [statusCall("whole call"), cut], executed: 1, log: [/re-request transport failure \(\w+\); leaving recovery to the host/] },
    { name: "A13 half a tool call is never executed", steps: [statusCall("half the arguments")], executed: 0, log: [/round 1: upstream stream truncated \(no completion event; round 1, 0 text chars/] },
    // The adapter forwards an in-stream error event on round 1 only; later rounds already
    // classify it as a truncation, so the host sees a cut instead of a synthesized failure.
    { name: "A14 round 2 error event after visible text counts as a cut", steps: [statusCall("completed"), afterText(leg => { errorEvent(400)(leg); soon(leg.cut); })], executed: 1, log: [/round 2: upstream stream truncated/] },
];
for (const { name, steps, executed, log } of loopCuts) {
    test(`${name}: closes the socket and the host's retry succeeds`, { timeout: 30000 }, async t => {
        const r = await rig(t, "sub", [...steps, answer]);
        const turn = await r.turn();
        assertLeftToHost(turn);
        assert.equal(executions(turn), executed);
        assert.deepEqual(r.seen, steps.map(() => "ws"));
        for (const pattern of log) await r.log(pattern);
        const retry = await r.turn();
        assert.equal(retry.end, "response.completed");
        assert.match(retry.text, /all good/);
        assert.equal(r.seen.length, steps.length + 1);
    });
}

// --- verdicts, recovered turns and other hosts: identical with and without the fix ----------

for (const client of ["main", "sub"] as const) {
    test(`B1 pi ${client}: close 1009 before any event stays an oversize verdict`, { timeout: 30000 }, async t => {
        const turn = await (await rig(t, client, [close1009])).turn();
        await assertInBand(turn, ["error"]);
        assert.match(String(soleError(turn).message), /close 1009/);
    });

    test(`B2 pi ${client}: a malformed first frame stays an error frame`, { timeout: 30000 }, async t => {
        const turn = await (await rig(t, client, [badFrame])).turn();
        await assertInBand(turn, ["error"]);
        assert.equal(soleError(turn).code, "proxy_failure");
    });

    test(`B3 pi ${client}: an upstream 429 before any event is delivered`, { timeout: 30000 }, async t => {
        const turn = await (await rig(t, client, [errorEvent(429)])).turn();
        await assertInBand(turn, ["error"]);
        assert.equal(turn.events.at(-1)!.status, 429);
    });

    test(`B4 pi ${client}: refused WS handshake, then HTTP 400 is delivered`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [leg => leg.reject(400)], { refuseUpgrade: true });
        const turn = await r.turn();
        await assertInBand(turn, ["error"]);
        assert.equal(turn.events.at(-1)!.status, 400);
        assert.deepEqual(r.seen, ["http"]);
    });

    test(`B5 pi ${client}: response.failed and response.incomplete are delivered once`, { timeout: 30000 }, async t => {
        await assertInBand(await (await rig(t, client, [afterText(failed)])).turn(), ["response.failed"]);
        await assertInBand(await (await rig(t, client, [afterText(incomplete)])).turn(), ["response.incomplete"]);
    });

    test(`B8 pi ${client}: a completed turn keeps the socket for the next one`, { timeout: 30000 }, async t => {
        const r = await rig(t, client, [answer, answer]);
        const first = await r.turn();
        await assertInBand(first, ["response.completed"]);
        await assertInBand(await r.turn({ on: first.peer }), ["response.completed"]);
        assert.deepEqual(r.seen, ["ws", "ws"]);
    });
}

test("B6 pi main: an in-stream error event is delivered once and is not followed by a 1011 close", { timeout: 30000 }, async t => {
    const turn = await (await rig(t, "main", [afterText(errorEvent())])).turn();
    assert.equal(turn.end, "error");
    assert.deepEqual(terminals(turn), ["error"]);
    assert.equal(soleError(turn).code, "probe_error");
});

for (const [how, step] of [["closes with 1009 before any event", close1009], ["answers response.failed", afterText(failed)], ["opens with an HTTP-status error event", errorEvent(400)]] as [string, Step][]) {
    test(`B7 pi sub: round 2 ${how} -> one response.failed, socket open`, { timeout: 30000 }, async t => {
        const r = await rig(t, "sub", [statusCall("completed"), step]);
        await assertInBand(await r.turn(), ["response.failed"]);
        assert.deepEqual(r.seen, ["ws", "ws"]);
    });
}

const others: [Client, string][] = [["codex", "response.failed"], ["dsh", "error"], ["plain", "response.failed"]];
for (const [client, midCut] of others) {
    test(`B9 ${client}: cuts keep their in-band error and the socket`, { timeout: 30000 }, async t => {
        const mid = await (await rig(t, client, [cutAfterText])).turn();
        await assertInBand(mid, [midCut]);
        if (client === "dsh") assert.equal(mid.events.at(-1)!.code, "upstream_stream_truncated");
        const first = await (await rig(t, client, [cut])).turn();
        await assertInBand(first, ["error"]);
        assert.equal(soleError(first).code, "proxy_failure");
    });
}

for (const [how, steps, line] of [
    ["after visible text", [cutAfterText], /round 2: upstream stream truncated \(no completion event; round 2, 7 text chars/],
    ["before its first event", [cut], /round 1: re-request transport failure \(\w+\); ending turn in-band instead of throwing \(#1453\)/],
    ["after response.created, twice", [cutAfterCreated, cutAfterCreated], /round 2: upstream stream truncated \(no completion event; round 2, 0 text chars/],
] as [string, Step[], RegExp][]) {
    test(`B9 plain: a round 2 cut ${how} still ends in-band`, { timeout: 30000 }, async t => {
        const r = await rig(t, "plain", [statusCall("completed"), ...steps]);
        await assertInBand(await r.turn(), ["response.failed"]);
        await r.log(line);
        assert.equal(r.seen.length, steps.length + 1);
    });
}

test("B10 pi over the Anthropic compress loop keeps its error event", { timeout: 30000 }, async t => {
    const anthropicCut: Step = leg => {
        leg.send({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 10, output_tokens: 1 } } });
        leg.send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        leg.send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } });
        soon(leg.cut);
    };
    // This wire retries once with a continuation nudge first (#413 follow-up).
    const r = await rig(t, "proxied", [anthropicCut, anthropicCut]);
    const turn = await r.httpTurn({ path: "/v1/messages", body: { model: "claude-test", max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hello" }] } });
    assert.equal(turn.status, 200);
    assert.equal(turn.events.filter(event => event.type === "error").length, 1);
    await r.log(/\[acp-loop\] round 1: upstream stream truncated/);
    assert.equal(peekSession(r.sid)?.metadata.pluginAgent, "pi", "the session must be one the Responses wire would leave to the host");
});

for (const [name, steps] of [
    ["B11 round 2 cut after response.created, then a good re-fetch", [statusCall("completed"), cutAfterCreated, answer]],
    ["B11 round 2 error event after response.created, then a good re-fetch", [statusCall("completed"), errorAfterCreated, answer]],
    ["B12 whole tool call without completion, then a good round 2", [statusCall("whole call"), answer]],
] as [string, Step[]][]) {
    test(`${name}: the loop recovers on its own`, { timeout: 30000 }, async t => {
        const r = await rig(t, "sub", steps);
        const turn = await r.turn();
        await assertInBand(turn, ["response.completed"]);
        assert.match(turn.text, /all good/);
        assert.equal(executions(turn), 1);
        assert.deepEqual(r.seen, steps.map(() => "ws"));
    });
}

test("a declared auxiliary purpose takes the side lane and leaves the session's usage alone", { timeout: 30000 }, async t => {
    const r = await rig(t, "main", [answerWith(5000), answerWith(300), answerWith(400)]);
    const lastInput = (): number | undefined => peekSession(r.sid)?.stats.lastInputTokens;
    await r.turn({ maxOutputTokens: 100 });
    assert.equal(lastInput(), 5000);
    assert.doesNotMatch(r.logText(), SIDE_LINE, "a declared conversation is never a side request, however small its budget");
    await r.turn({ maxOutputTokens: 100, purpose: "title" });
    await r.log(SIDE_LINE);
    assert.equal(lastInput(), 5000);
    await r.turn({ maxOutputTokens: 100 });
    assert.equal(lastInput(), 400);
});
