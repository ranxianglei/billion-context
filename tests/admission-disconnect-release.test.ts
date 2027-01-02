import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { DecodedRequestAdmission, LARGE_DECODED_ADMISSION_BYTES } from "../src/request-body-budget.ts";

process.env.BILI_UPSTREAM_TIMEOUT_MS = "2000";
process.env.BILI_RECEIVE_BODY_BYTES = "104857600";
process.env.BILI_DECODED_BODY_BYTES = "209715200";
process.env.BILI_OUTBOUND_BODY_BYTES = "104857600";

const isolation = mkdtempSync(join(tmpdir(), "bili-admission-disconnect-release-"));
process.env.XDG_STATE_HOME = join(isolation, "state");
process.env.XDG_DATA_HOME = join(isolation, "data");
process.env.XDG_CACHE_HOME = join(isolation, "cache");
process.env.XDG_CONFIG_HOME = join(isolation, "config");
test.after(() => rmSync(isolation, { recursive: true, force: true }));

function largeBody(): Buffer {
    const raw = Buffer.from(JSON.stringify({ model: "deepseek-flash", max_tokens: 256000, stream: true, messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD".repeat((LARGE_DECODED_ADMISSION_BYTES + 1024 * 1024) / 4) } }, { type: "text", text: "Continue" }] }] }));
    assert.ok(raw.length > LARGE_DECODED_ADMISSION_BYTES);
    return gzipSync(raw);
}

test("client disconnect mid-stream releases admission even when the upstream stream stalls", async () => {
    _setStoreForTest(new SessionStore({ enabled: true }));
    setRegistryForTest({});
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1:9",
        routes: { "http://127.0.0.1:9": { models: { "deepseek-flash": { context: 1_048_576 } } } },
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false,
        passthroughSource: null, autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest",
        advisoryCheck: true, releaseNotesCheck: true, compat: { roles: {} }, streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const origFetch = globalThis.fetch;
    const origObserve = DecodedRequestAdmission.prototype.observe;
    const origRelease = DecodedRequestAdmission.prototype.release;
    try {
        const observed: DecodedRequestAdmission[] = [];
        let released!: () => void;
        const releaseSeen = new Promise<void>(resolve => { released = resolve; });
        let releaseCount = 0;
        DecodedRequestAdmission.prototype.observe = function (bytes: number) {
            origObserve.call(this, bytes);
            if (bytes > LARGE_DECODED_ADMISSION_BYTES) observed.push(this);
        };
        DecodedRequestAdmission.prototype.release = function () {
            origRelease.call(this);
            if (observed.includes(this)) { releaseCount++; released(); }
        };
        const sse = [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","model":"deepseek-flash","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":100,"output_tokens":1}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            ...Array.from({ length: 80 }, (_, i) => `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"chunk-${i}-${"z".repeat(100)}"}}\n\n`),
        ].join('');
        // An upstream stream that yields enough SSE to start the response, then stalls forever.
        // Its body is deliberately not wired to init.signal: aborting the fetch cannot end it.
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (!url.includes("127.0.0.1:9")) return origFetch(input as never);
            const bytes = new TextEncoder().encode(sse);
            const stuck = new ReadableStream<Uint8Array>({
                start(controller) { controller.enqueue(bytes); },
                pull() { return new Promise<void>(() => {}); },
            });
            return new Response(stuck, { status: 200, headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch;
        const body = largeBody();
        const client = http.request(`${base}/bili/http://127.0.0.1:9/anthropic/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "content-encoding": "gzip", "session-id": "admission-disconnect-test", "x-acp-session": "admission-disconnect-test", "content-length": String(body.length) },
        });
        client.on("error", () => {});
        const response = new Promise<http.IncomingMessage>(resolve => client.on("response", resolve));
        client.end(body);
        const res = await response;
        assert.equal(res.statusCode, 200);
        await new Promise<void>(resolve => res.once("data", () => resolve()));
        res.destroy();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("admission release not observed within 5s")), 5_000);
        });
        try {
            await Promise.race([releaseSeen, timeout]);
        } finally {
            clearTimeout(timer);
        }
        assert.ok(releaseCount >= 1);
        const a = new DecodedRequestAdmission();
        const b = new DecodedRequestAdmission();
        try {
            a.observe(LARGE_DECODED_ADMISSION_BYTES + 1);
            b.observe(LARGE_DECODED_ADMISSION_BYTES + 1);
        } finally {
            a.release();
            b.release();
        }
    } finally {
        globalThis.fetch = origFetch;
        DecodedRequestAdmission.prototype.observe = origObserve;
        DecodedRequestAdmission.prototype.release = origRelease;
        proxy.closeAllConnections();
        await new Promise<void>(resolve => proxy.close(() => resolve()));
    }
});
