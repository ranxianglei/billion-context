import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions } from "../src/session.ts";
import { responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import { parseJsonBuffer, serializeJsonToBuffer, serializeBodySafe, safeJsonKey } from "../src/large-json.ts";
import type { ProxyOptions } from "../src/config.ts";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-large-json-512mb-"));
process.env.XDG_CONFIG_HOME = testHome;
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;

test("parseJsonBuffer & serializeJsonToBuffer round-trip nested UTF-8, escapes, and primitives in chunked mode", () => {
    const sample = {
        type: "response.create",
        model: "gpt-5.2",
        stream: true,
        nullable: null,
        flag: false,
        num: -123.45e6,
        nested: { emptyArr: [], emptyObj: {}, quote: 'a\\"b\nc\t中文🚀' },
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "hello \"world\" \\ path" }] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok\u2028\u2029" }] },
        ],
    };
    const raw = Buffer.from(JSON.stringify(sample), "utf8");
    const parsed = parseJsonBuffer(raw, 1); // force chunked Buffer parser
    assert.deepEqual(parsed, sample);

    const serialized = serializeJsonToBuffer(parsed, 1); // force chunked Buffer serializer
    assert.equal(serialized.toString("utf8"), raw.toString("utf8"));
    assert.equal(serializeBodySafe(sample), JSON.stringify(sample));
    assert.equal(safeJsonKey(sample), JSON.stringify(sample));
});

test("parseJsonBuffer & serializeJsonToBuffer handle a real >512 MiB (>0x1fffffe8) payload without V8 string overflow", { timeout: 60000 }, () => {
    const chunk = "A".repeat(256 * 1024);
    const count = 2250; // ~563 MiB > 0x1fffffe8 (536,870,888)
    const parts: Buffer[] = [Buffer.from('{"model":"gpt-5.2","input":[', "utf8")];
    for (let i = 0; i < count; i++) {
        if (i > 0) parts.push(Buffer.from(","));
        parts.push(Buffer.from(`{"type":"message","role":"user","content":"${chunk}"}`, "utf8"));
    }
    parts.push(Buffer.from("]}", "utf8"));
    const giant = Buffer.concat(parts);
    parts.length = 0;

    assert.ok(giant.length > 0x1fffffe8, `expected > 0x1fffffe8, got ${giant.length}`);
    assert.throws(() => giant.toString("utf8"), /0x1fffffe8|Invalid string length/);

    const parsed = parseJsonBuffer(giant) as { model: string; input: Array<{ content: string }> };
    assert.equal(parsed.model, "gpt-5.2");
    assert.equal(parsed.input.length, count);
    assert.equal(parsed.input[0].content.length, chunk.length);

    const key = safeJsonKey(parsed.input);
    assert.ok(key.startsWith("bili-large-json-sha256:"), `expected hashed key for >512MiB, got ${key.slice(0, 40)}`);

    const out = serializeJsonToBuffer(parsed);
    assert.equal(out.length, giant.length);
});

test("end-to-end: >512 MiB (>0x1fffffe8) Codex WebSocket and HTTP requests succeed without V8 string-length crash", { timeout: 120000 }, async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});

    const prevEg = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const assistantOutput = [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }];
    let upstreamWsBytes = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const first = chunks.length > 0 ? chunks[0].subarray(0, 256).toString("utf8") : "";
            const last = chunks.length > 0 ? chunks[chunks.length - 1].subarray(Math.max(0, chunks[chunks.length - 1].length - 256)).toString("utf8") : "";
            const isStream = first.includes('"stream":true') || last.includes('"stream":true');
            if (isStream) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_http_sse_563mb", status: "completed", output: assistantOutput } })}\n\n`);
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ id: "resp_http_563mb", status: "completed", output: assistantOutput }));
            }
        });
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 * 1024 });
    upstream.on("upgrade", (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
            ws.on("message", (d) => {
                upstreamWsBytes = Buffer.isBuffer(d) ? d.length : Buffer.byteLength(String(d));
                ws.send(JSON.stringify({ type: "response.completed", response: { id: "resp_ws_563mb", status: "completed", output: assistantOutput } }));
            });
        });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upPort = (upstream.address() as { port: number }).port;

    const opts = {
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upPort}`,
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const pPort = (proxy.address() as { port: number }).port;
    const sid = `codex-563mb-${randomUUID()}`;

    try {
        const onePayload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk" + "A".repeat(256 * 1024);
        const itemCount = 4500;
        const inputObjs: unknown[] = [];
        const chunks: Buffer[] = [Buffer.from('{"type":"response.create","model":"gpt-5.2","instructions":"You are Codex","store":false,"stream":true,"input":[', "utf8")];
        for (let i = 0; i < itemCount; i++) {
            const item = {
                type: "message",
                role: i % 2 === 0 ? "user" : "assistant",
                content: i % 2 === 0
                    ? [{ type: "input_text", text: `turn-${i}-中文` }, { type: "input_image", image_url: `data:image/png;base64,${onePayload}` }]
                    : [{ type: "output_text", text: `ack-${i}` }],
            };
            inputObjs.push(item);
            if (i > 0) chunks.push(Buffer.from(","));
            chunks.push(Buffer.from(JSON.stringify(item), "utf8"));
        }
        chunks.push(Buffer.from("]}", "utf8"));
        const giantWsBuf = Buffer.concat(chunks);
        chunks.length = 0;
        assert.ok(giantWsBuf.length > 0x1fffffe8, "payload must exceed V8 0x1fffffe8 string limit");
        assert.throws(() => giantWsBuf.toString("utf8"), /0x1fffffe8|Invalid string length/);

        const proj = responsesToCoreWithToolImages({ model: "gpt-5.2", input: inputObjs } as never, { egressPlaneOn: false });
        inputObjs.length = 0;

        // Open WS and send one tiny turn so proxy binds the exact session key (including any instructions fingerprint),
        // then seed an active block covering the 4,490 historical messages.
        const ws = new WebSocket(`ws://127.0.0.1:${pPort}/bili/http://127.0.0.1:${upPort}/backend-api/codex/responses`, {
            headers: {
                "session-id": sid,
                "thread-id": sid,
                "openai-beta": "responses_websockets=2026-02-06",
                "user-agent": "codex_exec/0.147.0",
            },
            maxPayload: 1024 * 1024 * 1024,
        });
        await once(ws, "open");
        const sendAndWait = (payload: string | Buffer) => new Promise<Record<string, unknown>>((resolve, reject) => {
            const onMsg = (d: WebSocket.RawData) => {
                const m = JSON.parse(d.toString()) as Record<string, unknown>;
                if (m.type === "response.completed") {
                    ws.off("message", onMsg);
                    ws.off("close", onClose);
                    resolve(m);
                } else if (m.type === "error") {
                    ws.off("message", onMsg);
                    ws.off("close", onClose);
                    reject(new Error(JSON.stringify(m)));
                }
            };
            const onClose = (code: number) => {
                ws.off("message", onMsg);
                reject(new Error(`closed ${code}`));
            };
            ws.on("message", onMsg);
            ws.once("close", onClose);
            ws.send(payload, { binary: false });
        });
        await sendAndWait(JSON.stringify({
            type: "response.create",
            model: "gpt-5.2",
            instructions: "You are Codex",
            store: false,
            stream: true,
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "seed" }] }],
        }));
        const s = listSessions().find((sess) => sess.id.includes(sid));
        assert.ok(s, `expected proxy session for ${sid}`);
        const coveredIds = proj.msgs.slice(0, proj.msgs.length - 6).map((m) => m.id);
        s.state.blocks.push({
            blockId: "b1",
            tier: 1,
            summary: "Folded 4490 historical messages + screenshots.",
            topic: "long-history",
            coveredMessageIds: coveredIds,
            directMessageIds: coveredIds,
            directBlockIds: [],
            effectiveMessageIds: coveredIds,
            childBlockIds: [],
            originalTokens: 500_000,
            summaryTokens: 20,
            createdAt: Date.now(),
            active: true,
        } as never);
        s.state.nextBlockId = 2;

        // 1. WebSocket lane > 0x1fffffe8
        const wsRes = await sendAndWait(giantWsBuf);
        assert.equal((wsRes.response as { status?: string }).status, "completed");
        assert.ok(upstreamWsBytes > 0 && upstreamWsBytes < 2 * 1024 * 1024, `expected folded WS bytes < 2 MiB, got ${upstreamWsBytes}`);
        ws.close();

        // 2. HTTP lane > 0x1fffffe8
        const httpBody = Buffer.concat([
            Buffer.from('{"model":"gpt-5.2","instructions":"You are Codex","store":false,"stream":false,'),
            giantWsBuf.subarray(giantWsBuf.indexOf('"input":[')),
        ]);
        assert.ok(httpBody.length > 0x1fffffe8);
        const httpStatus = await new Promise<number>((resolve, reject) => {
            const req = http.request({
                hostname: "127.0.0.1",
                port: pPort,
                path: `/bili/http://127.0.0.1:${upPort}/backend-api/codex/responses`,
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "content-length": String(httpBody.length),
                    "session-id": sid,
                    "thread-id": sid,
                    "user-agent": "codex_exec/0.147.0",
                },
            }, (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
            });
            req.on("error", reject);
            req.end(httpBody);
        });
        assert.equal(httpStatus, 200);
    } finally {
        if (prevEg === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEg;
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});
