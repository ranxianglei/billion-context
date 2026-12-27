import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NODE_ENV = "test";
// #9493 lives on the EGRESS plane: the codec mints "" ids, the host stamps
// r<rid>, and the wire rebuild joins on those ids. With the plane off the codec
// keeps h_ ids and nothing duplicates, so the harness must turn the plane ON
// (env gate + an enabled store whose egressOpLogStore() is non-null) or the test
// silently exercises the eg-off path and passes on master too.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

// #9493 spine anchors. Under egress-plane-on the responses wire rebuild
// duplicated the client input — phantom image copies and a split multipart.
// The two e2e tests below drive the FULL server path (startServer -> runLane
// -> toWire) with the plane on and assert the upstream body; both are RED on
// master and GREEN with the fix. They pin DIFFERENT layers, and only the
// second one pins the seam:
//  - multipart [text,image,image] pins the REBUILD (phantom copies / split).
//    It is MASKED w.r.t. the restamp seam: the toCore positional-binding fix
//    re-keys this slot on its own, so it stays green even if the seam is
//    deleted (verified by mutation — it did NOT catch the seam deletion).
//  - function_call pins the SEAM (the lane-run restampRids call). A
//    function_call is a single-core UNBOUND slot (no responsesPartBinding),
//    so boundProjection never re-keys it; delete the seam and the kernel
//    pushes the client item AND the r<rid> row -> the call duplicates
//    (verified by mutation: got 2 with the seam off, 1 with it on).
// The unit suite (fix-9493-responses-egon-dup.test.ts) calls
// restampProjectionRids directly: it pins the mechanism, never the seam.

const IMG_A = `data:image/png;base64,${"A".repeat(64)}`;
const IMG_B = `data:image/png;base64,${"B".repeat(64)}`;

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
function completed(inputTokens: number): string {
    return sse("response.completed", {
        response: { id: "resp_done", status: "completed", output: [], usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 } },
    });
}

async function startProxy(upstreamPort: number, window: number): Promise<{ proxy: http.Server; url: string; store: InstanceType<typeof SessionStore>; dir: string }> {
    const dir = mkdtempSync(join(tmpdir(), "bili-9493-anchor-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-resp": { context: window } } } },
        modelContextLimit: window,
        kernelConfig: defaultConfig(window),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return { proxy, url: `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`, store, dir };
}

async function closeAll(store: InstanceType<typeof SessionStore>, dir: string, ...servers: http.Server[]): Promise<void> {
    for (const s of servers) {
        s.close();
        s.closeIdleConnections?.();
        await once(s, "close");
    }
    _resetStoreForTest();
    store.closeQuietly();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* transient EBUSY on the OS tmpdir */ }
}

test("e2e #9493 (Responses, egress-on): a multipart [text,image,image] turn reaches upstream as ONE user message with both images — no phantom copies", async () => {
    const forwarded: { input?: unknown }[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            try { forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* non-JSON body */ }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(completed(100));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    // Generous window: the two small images must NOT trip the output clamp, so
    // the forwarded body reflects the rebuild alone (no clamping side effects).
    const { proxy, url, store, dir } = await startProxy(upstreamPort, 200_000);

    try {
        const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                model: "gpt-resp", stream: true, session_id: "9493-anchor", instructions: "You are the test coding agent.",
                input: [{ type: "message", role: "user", content: [
                    { type: "input_text", text: "look" },
                    { type: "input_image", image_url: IMG_A },
                    { type: "input_image", image_url: IMG_B },
                ] }],
            }),
        });
        assert.equal(r.status, 200);
        await r.text();

        // The turn forward is the body carrying an input array with our images.
        const turn = forwarded.find((b) => Array.isArray(b.input) && JSON.stringify(b.input).includes("input_image"));
        assert.ok(turn, "a turn body with the images was forwarded upstream");
        const input = turn!.input as { type: string; role?: string; content?: unknown }[];

        // Exactly one user message — the multipart is neither split nor duplicated.
        const userItems = input.filter((it) => it.type === "message" && it.role === "user");
        assert.equal(userItems.length, 1, `exactly one user message reaches upstream (got ${userItems.length}) — eg-on rebuild duplicated/split the multipart input (#9493)`);

        // Both images, in order, once each — no phantom copy.
        const parts = (userItems[0].content ?? []) as { type: string; image_url?: string; text?: string }[];
        const images = parts.filter((p) => p.type === "input_image");
        assert.equal(images.length, 2, `both images survive exactly once (got ${images.length}) — phantom copy (#9493)`);
        assert.equal(images[0].image_url, IMG_A, "first image is the client's first image (AAAA)");
        assert.equal(images[1].image_url, IMG_B, "second image is the client's second image (BBBB)");
        // The egress plane wraps the user text in an <acp dir="req"> envelope,
        // so the text part carries the reference prefix — match on content.
        assert.ok(parts.some((p) => p.type === "input_text" && typeof p.text === "string" && p.text.includes("look")), "the text part is preserved");
    } finally {
        await closeAll(store, dir, proxy, upstream);
    }
});

// Pins the restamp SEAM itself (the lane-run restampRids call), which the
// multipart case above CANNOT: a function_call is a single-core UNBOUND slot
// (no responsesPartBinding), so boundProjection never re-keys it. With the seam
// deleted the kernel pushes the raw client item AND inserts the r<rid> row ->
// the call is duplicated. RED on master, RED with the seam deleted, GREEN only
// when the fix is wired end to end. This is the discriminating anchor.
test("e2e #9493 (Responses, egress-on): a single-core function_call turn reaches upstream exactly ONCE - pins the restamp seam", async () => {
    const forwarded: { input?: unknown }[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            try { forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* non-JSON body */ }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(completed(100));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const { proxy, url, store, dir } = await startProxy(upstreamPort, 200_000);

    try {
        const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                model: "gpt-resp", stream: true, session_id: "9493-seam", instructions: "You are the test coding agent.",
                input: [{ type: "function_call", call_id: "call_9493", name: "noop_tool", arguments: "{}" }],
            }),
        });
        assert.equal(r.status, 200);
        await r.text();

        const turn = forwarded.find((b) => Array.isArray(b.input) && JSON.stringify(b.input).includes("function_call"));
        assert.ok(turn, "a turn body carrying the function_call was forwarded upstream");
        const input = turn!.input as { type: string; name?: string }[];

        const fcs = input.filter((it) => it.type === "function_call");
        assert.equal(fcs.length, 1, `exactly one function_call reaches upstream (got ${fcs.length}) - the restamp seam is deleted/mis-wired, or master duplicates the single-core unbound slot (#9493)`);
        assert.equal(fcs[0].name, "noop_tool", "the function_call name survives the rebuild");
    } finally {
        await closeAll(store, dir, proxy, upstream);
    }
});
