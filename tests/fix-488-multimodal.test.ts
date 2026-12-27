import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions } from "../src/session.ts";
import { REMOTE_IMAGE_TOKENS, imageTokensInParsedBody, imageTokensInRawBody } from "../src/image-tokens.ts";
import { responsesToCore, patchResponsesInput } from "acp-kernel/wire";
import { makeFoldHarness } from "./helpers/preflight-fold.ts";

// Issue #488: (A) image bytes were invisible to every payload-size decision
// while being forwarded verbatim, so multimodal payloads blew past the window
// unintercepted; (B) the preflight summary request for the Responses protocol
// omitted store:false, which codex relays reject with 400, killing the rescue.

const B64_8K = "A".repeat(8000);
const DATA_URL = `data:image/png;base64,${B64_8K}`;

// Minimal parseable PNG header (signature + IHDR dims, CRC unchecked by the
// dimension decoder) — needed by the #488-A2 scenario because #1843 made the
// auto billing mode resolve to pixels: an unparsable base64 blob now bills at
// the flat 16,384 fallback (≥ this suite's 10k window), which would disable
// the output clamp entirely instead of shrinking it.
function realPngB64(w: number, h: number): string {
    const b = Buffer.alloc(24);
    b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    b.writeUInt32BE(13, 8);
    b.write("IHDR", 12, "ascii");
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b.toString("base64");
}

test("image-tokens: base64 data URLs count as ceil(b64len/4) across protocols", () => {
    assert.equal(
        imageTokensInParsedBody("responses", { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }, { type: "input_image", image_url: DATA_URL }] }] }),
        2000);
    assert.equal(
        imageTokensInParsedBody("openai", { messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: DATA_URL } }] }] }),
        2000);
    assert.equal(
        imageTokensInParsedBody("openai", { messages: [{ role: "user", content: [{ type: "image_url", image_url: DATA_URL }] }] }),
        2000);
    assert.equal(
        imageTokensInParsedBody("anthropic", { messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image", source: { type: "base64", media_type: "image/png", data: B64_8K } }] }] }),
        2000);
});

test("image-tokens: remote URLs get a flat cost; multiple images sum; string content ignored", () => {
    assert.equal(imageTokensInParsedBody("responses", { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }] }), REMOTE_IMAGE_TOKENS);
    assert.equal(imageTokensInParsedBody("anthropic", { messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }] }), REMOTE_IMAGE_TOKENS);
    const du = `data:image/png;base64,${"B".repeat(4000)}`;
    assert.equal(
        imageTokensInParsedBody("responses", { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: du }, { type: "input_image", image_url: du }] }] }),
        2000);
    assert.equal(imageTokensInParsedBody("responses", { input: [{ type: "message", role: "user", content: "plain string body" }] }), 0);
    assert.equal(imageTokensInParsedBody("openai", { messages: [{ role: "user", content: "plain string body" }] }), 0);
    assert.equal(imageTokensInParsedBody("anthropic", { messages: [{ role: "user", content: [{ type: "text", text: "no images here" }] }] }), 0);
});

test("image-tokens: raw-body gate skips parsing when no image marker is present", () => {
    const noImage = JSON.stringify({ model: "m", input: [{ type: "message", role: "user", content: "hello world, no pictures" }] });
    assert.equal(imageTokensInRawBody("responses", noImage), 0);
    const du = `data:image/png;base64,${"C".repeat(12000)}`;
    const withImage = JSON.stringify({ model: "m", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: du }] }] });
    assert.equal(imageTokensInRawBody("responses", withImage), 3000);
    assert.equal(imageTokensInRawBody("responses", Buffer.from(withImage)), 3000);
    assert.equal(imageTokensInRawBody("responses", '{"input_image": broken'), 0);
});

test("image-tokens: BILI_IMAGE_TOKEN_CAP clamps each image's cost", () => {
    process.env.BILI_IMAGE_TOKEN_CAP = "500";
    try {
        assert.equal(
            imageTokensInParsedBody("responses", { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: DATA_URL }, { type: "input_image", image_url: DATA_URL }] }] }),
            1000);
        assert.equal(
            imageTokensInParsedBody("responses", { input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }] }),
            500);
    } finally {
        delete process.env.BILI_IMAGE_TOKEN_CAP;
    }
});

const SUMMARY_TEXT =
    "PREFLIGHT SUMMARY: the segment covered a multi-step debugging session. Key decisions: chose the preflight approach over lossy truncation because the payload must stay coherent. Files touched: src/a.ts:10, src/b.ts:20. Outcome: fixed and verified by tests.";

function sse(type: string, data: unknown): string {
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function completed(inputTokens: number): string {
    return sse("response.completed", {
        response: { id: "resp_done", status: "completed", output: [], usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 } },
    });
}

function longInput() {
    const input: { type: string; role: string; content: string }[] = [];
    for (let i = 0; i < 12; i++) {
        input.push({ type: "message", role: i % 2 === 0 ? "user" : "assistant", content: `Message ${i} of the long conversation. ` + `MARKER_${i}_content_`.repeat(250) });
    }
    return input;
}

async function startProxy(upstreamPort: number, window: number = 10_000): Promise<{ proxy: http.Server; url: string }> {
    _setStoreForTest(new SessionStore({ enabled: false }));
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
    return { proxy, url: `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses` };
}

test("e2e #488-B (Responses): preflight summary requests carry store:false so codex relays accept them", async () => {
    // #9437: egress is default-ON, so a plain e2e request (startServer + fetch)
    // ALWAYS latches the session and preflight skips the fold by design. Drive
    // preflightCompressIfNeeded directly over a NON-latched session whose
    // messages come from responsesToCore. The contract this test pins is the
    // fold MECHANISM: every preflight summary request keeps store:false (codex
    // relays reject store-ful summary requests with 400, killing the rescue).
    const body = { model: "gpt-resp", stream: true, instructions: "You are the test coding agent.", input: longInput() };
    const projection = responsesToCore(body, {});
    const h = await makeFoldHarness({
        messages: projection.msgs,
        mode: "overflow",
        protocol: "responses",
        model: "gpt-resp",
        summaryText: SUMMARY_TEXT,
        fixedWindow: 10_000,
        configWindow: 10_000,
        wireBodyFor: (msgs) => JSON.stringify({ ...body, input: patchResponsesInput(projection, msgs) }),
        preparedExtra: { responsesProjection: projection },
    });
    try {
        await h.run();
        assert.ok(h.summaryCalls() >= 1, "preflight summarization ran (got " + h.summaryCalls() + ")");
        for (const raw of h.summaryRequests) {
            const b = JSON.parse(raw) as { store?: unknown };
            assert.equal(b.store, false, "preflight summary request keeps store:false");
        }
        assert.ok(h.activeBlocks().length > 0, "compression block recorded from preflight");
    } finally {
        await h.teardown();
    }
});

test("e2e #488-A/#496 (Responses): image-dominated payload with no overflow evidence is forwarded once; tile upstream accepts", async () => {
    const streamForwards: boolean[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
            streamForwards.push(parsed.stream === true);
            // Upstream that bills far below bili's estimate: accepts the payload
            // and reports a SMALL real input cost despite the large base64 body
            // (an unparsable 60k-char blob bills at the flat 16,384 pixel-fallback
            // per image since #1843, not b64/4's 15K — same order, right direction).
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(completed(3000));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const { proxy, url } = await startProxy(upstreamPort);

    try {
        // 7 unparsable 60k-base64-char blobs = 7 × 16_384 = 114_688 ESTIMATED image
        // tokens (flat pixel fallback, #1843) against a 10_000 window. Text is
        // trivially small, so images are the sole over-window component. Fresh
        // session (lastInputTokens=0, no learned limit) → no upstream overflow
        // evidence → #496/#1800 arbitration forwards for the upstream to settle the
        // true billing instead of a hard 502 (#488's original expectation was
        // withheld+never-forwarded; that was the false positive for tile-billed
        // upstreams those issues fixed).
        const bigB64 = "A".repeat(60_000);
        const input = [
            {
                type: "message",
                role: "user",
                content: [
                    { type: "input_text", text: "here are seven screenshots of the failing screen" },
                    ...Array.from({ length: 7 }, () => ({ type: "input_image", image_url: `data:image/png;base64,${bigB64}` })),
                ],
            },
        ];
        const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "img-sess-a", instructions: "You are the test coding agent.", input }),
        });
        assert.equal(r.status, 200, "tile-billed upstream accepts the forwarded payload (#496: no hard 502)");
        await r.text();
        assert.ok(streamForwards.includes(true), "the image-dominated payload was forwarded once for the upstream to arbitrate");

        // Steady state: a follow-up turn on the same session also forwards and succeeds
        // (real usage stays under the window), so multimodal sessions keep working.
        const r2 = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                model: "gpt-resp", stream: true, session_id: "img-sess-a", instructions: "You are the test coding agent.",
                input: [
                    ...input,
                    { type: "message", role: "assistant", content: "I see the failing screen." },
                    { type: "message", role: "user", content: [{ type: "input_text", text: "and one more screenshot" }, { type: "input_image", image_url: `data:image/png;base64,${bigB64}` }] },
                ],
            }),
        });
        assert.equal(r2.status, 200, "follow-up multimodal turn still succeeds (no fail-fast regression)");
        await r2.text();
        assert.ok(streamForwards.filter(Boolean).length >= 2, "both turns were forwarded");
    } finally {
        await closeAll(proxy, upstream);
    }
});

test("e2e #488-A2 (Responses): image tokens count toward the output-budget clamp", async () => {
    const forwardedMaxOutput: number[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean; max_output_tokens?: number };
            if (parsed.stream === true && typeof parsed.max_output_tokens === "number") forwardedMaxOutput.push(parsed.max_output_tokens);
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(completed(100));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    // The clamp window must sit where the text-only control still fits a 5k
    // output request but an image-bearing turn does not. Under egress-on the
    // responses wire rebuild currently duplicates input (#9493), so this turn's
    // estimate is inflated (~11.7k tok: 3 image slots, not the 2 the client
    // sent). 16_000 is chosen so the clamp still fires on the inflated estimate
    // (->4096) AND keeps firing once #9493 is fixed (2 images, ~9.6k tok, still
    // clamped), while the text-only control (~5.3k tok) stays unclamped. If a
    // kernel prompt change grows the injected system+tools estimate the control
    // can clamp too — the assertion below says so explicitly rather than
    // failing as a bare number mismatch.
    const { proxy, url } = await startProxy(upstreamPort, 16_000);

    try {
        // Control: text-only input vs the 16k window — a 5k output request fits, no clamp.
        const r1 = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "img-sess-c1", instructions: "You are the test coding agent.", input: [{ type: "message", role: "user", content: "hello there" }], max_output_tokens: 5_000 }),
        });
        assert.equal(r1.status, 200);
        await r1.text();

        // Same shape plus two 2048×1536 screenshots. Under egress-on the wire
        // rebuild duplicates the image (#9493), and even the two client images
        // alone push input+output past the 16k window, so the outgoing
        // max_output_tokens must be clamped.
        const shot = `data:image/png;base64,${realPngB64(2048, 1536)}`;
        const r2 = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: "img-sess-c2", instructions: "You are the test coding agent.", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "screenshots attached" }, { type: "input_image", image_url: shot }, { type: "input_image", image_url: shot }] }], max_output_tokens: 5_000 }),
        });
        assert.equal(r2.status, 200);
        await r2.text();

        assert.equal(forwardedMaxOutput[0], 5_000, "text-only request keeps its requested output budget (a clamp here means the window is too small for the current system+tools size — see the band note above startProxy)");
        assert.ok(forwardedMaxOutput.length >= 2, "image-bearing request was forwarded");
        assert.ok(forwardedMaxOutput[1] < 5_000, `image tokens shrink the output budget (got ${forwardedMaxOutput[1]})`);
        assert.ok(forwardedMaxOutput[1] >= 1024, "clamp stays above the floor");
    } finally {
        await closeAll(proxy, upstream);
    }
});

async function closeAll(...servers: http.Server[]): Promise<void> {
    for (const s of servers) {
        s.close();
        s.closeIdleConnections?.();
        await once(s, "close");
    }
}
