// End-to-end streaming-pipeline equivalence tests for #8966 directions 1/4:
// streamReadBody (prefix never enters the heap) + scanStreamed +
// probeStreamedBody must produce the SAME incremental-resend probe result as
// the legacy full-buffer probeIncrResend path, and BufferBodySource must round-
// trip the decompressed bytes exactly. Also exercises evaluateStreamCandidate's
// gate and the gzip + zstd decompression legs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import * as zlib from "node:zlib";
import { acpTag, indexToRef } from "acp-kernel";
import {
    streamReadBody,
    scanStreamed,
    probeStreamedBody,
    evaluateStreamCandidate,
    type StreamedBody,
    type StreamCandidateInfo,
} from "../src/server/body-stream.ts";
import {
    probeIncrResend,
    INCR_MIN_BODY_BYTES,
    type IncrGate,
} from "../src/server/egress-incremental.ts";
import type { WireProtocol } from "../src/util.ts";

const resContent = (rid: number, text: string, tokens = 1): string =>
    acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + String.fromCharCode(10) + text;
const openaiBody = (messages: unknown[], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ model: "test-model", messages, ...extra });
const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    bodyBytes: INCR_MIN_BODY_BYTES,
    hasIdentity: true,
    pfOwned: false,
    pluginLane: false,
    responsesCompact: false,
    ...over,
});

function bigBody(): string {
    const pad = "x".repeat(INCR_MIN_BODY_BYTES);
    return openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(7, "world") },
        { role: "user", content: pad },
        { role: "user", content: "third" },
    ]);
}

function mockReq(body: Buffer | string, headers: Record<string, string>): any {
    const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
    const mid = Math.max(1, Math.floor(buf.length / 3));
    const req = Readable.from([buf.subarray(0, mid), buf.subarray(mid, 2 * mid), buf.subarray(2 * mid)]) as any;
    req.headers = headers;
    req.method = "POST";
    req.url = "/v1/chat/completions";
    return req;
}

async function streamOnce(body: Buffer | string, headers: Record<string, string>, protocol: WireProtocol = "openai"): Promise<StreamedBody> {
    const req = mockReq(body, headers);
    const ac = new AbortController();
    // streamReadBody returns the StreamedBody directly — the anomaly union is gone
    // (issue #8966 direction 1 removed the verbatim-relay fallback). The byte-level
    // scan is FUSED into this single pass: decompression + scan together, off-heap.
    return await streamReadBody(protocol, req, { decodingSignal: ac.signal, admission: { observe: () => {} } });
}

test("streaming(identity): probeStreamedBody === probeIncrResend on the same body", async () => {
    const body = bigBody();
    const bodyBytes = Buffer.byteLength(body, "utf8");
    const gate = baseGate({ bodyBytes });
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null, "legacy probe arms");
    const streamed = await streamOnce(body, { "content-length": String(bodyBytes), "x-bili-conversation": "conv-1" });
    assert.equal(streamed.decompressedBytes, bodyBytes, "identity: dec bytes == raw bytes");
    assert.equal(streamed.decoded, false, "identity: not decoded");
    const scan = scanStreamed(streamed, "openai");
    assert.ok(scan.view !== null, "streaming scan produces a probe view");
    const probe = probeStreamedBody(scan, streamed, "openai", gate);
    assert.ok(probe !== null, "streaming probe arms on the echoed res tag");
    assert.equal(probe.hit.anchorRid, legacy.hit.anchorRid);
    assert.equal(probe.hit.anchorIndex, legacy.hit.anchorIndex);
    assert.equal(probe.hit.total, legacy.hit.total);
    assert.equal(probe.hit.arrayKey, legacy.hit.arrayKey);
    assert.equal(probe.hit.bodySystemText, legacy.hit.bodySystemText);
    assert.equal(await probe.hit.body.fullText(), body, "fullText round-trips the body");
    assert.equal(probe.hit.body.totalBytes, bodyBytes);
    // Precision win: the streaming image probe is exact, so an image-free body
    // reserves "" (=> imageReserveFor counts 0) instead of the legacy's whole
    // 100MB string. Functionally identical reserve count, far less memory.
    assert.equal(probe.hit.imageProbeHit, false, "no image markers => imageProbeHit false");
    assert.equal(await probe.hit.body.imageReserveText("openai"), "", "image-free body reserves empty");
    streamed.dispose();
});

test("streaming(gzip): decompresses in-flight and matches the legacy probe", async () => {
    const body = bigBody();
    const bodyBytes = Buffer.byteLength(body, "utf8");
    const gz = zlib.gzipSync(body);
    const gate = baseGate({ bodyBytes });
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null);
    const streamed = await streamOnce(gz, {
        "content-encoding": "gzip",
        "content-length": String(gz.length),
        "x-bili-conversation": "conv-1",
    });
    assert.equal(streamed.decoded, true, "gzip: decoded flag set");
    assert.equal(streamed.rawBytes, gz.length, "gzip: raw bytes == compressed length");
    assert.equal(streamed.decompressedBytes, bodyBytes, "gzip: decompressed bytes == original length");
    assert.equal(await streamed.body.fullText(), body, "gzip: BufferBodySource yields the ORIGINAL bytes");
    const scan = scanStreamed(streamed, "openai");
    const probe = probeStreamedBody(scan, streamed, "openai", gate);
    assert.ok(probe !== null, "gzip stream arms");
    assert.equal(probe.hit.anchorRid, legacy.hit.anchorRid);
    assert.equal(probe.hit.total, legacy.hit.total);
    streamed.dispose();
});

test("streaming(zstd): non-stream-decompressable coding decodes whole into an off-heap Buffer and matches the legacy probe", { skip: typeof zlib.createZstdDecompress !== "function" }, async () => {
    const body = bigBody();
    const bodyBytes = Buffer.byteLength(body, "utf8");
    const gate = baseGate({ bodyBytes });
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null);
    const z = zlib.zstdCompressSync(Buffer.from(body, "utf8"));
    const streamed = await streamOnce(z, {
        "content-encoding": "zstd",
        "content-length": String(z.length),
        "x-bili-conversation": "conv-1",
    }, "openai");
    assert.equal(streamed.decoded, true, "zstd: decoded flag set");
    assert.equal(streamed.rawBytes, z.length, "zstd: raw bytes == compressed length");
    assert.equal(streamed.decompressedBytes, bodyBytes, "zstd: decompressed bytes == original length");
    // The whole compressed body accumulated off-heap, then decodeRequestBody
    // produced the decompressed Buffer in ONE shot (no streaming decoder, no disk).
    assert.equal(await streamed.body.fullText(), body, "zstd: BufferBodySource yields the ORIGINAL bytes");
    const scan = scanStreamed(streamed, "openai");
    const probe = probeStreamedBody(scan, streamed, "openai", gate);
    assert.ok(probe !== null, "zstd stream arms");
    assert.equal(probe.hit.anchorRid, legacy.hit.anchorRid);
    assert.equal(probe.hit.total, legacy.hit.total);
    streamed.dispose();
});

test("streaming(wireHash): sha256 over decompressed bytes matches the legacy hash", async () => {
    const body = bigBody();
    const gz = zlib.gzipSync(body);
    const streamed = await streamOnce(gz, { "content-encoding": "gzip", "content-length": String(gz.length) });
    const { createHash } = await import("node:crypto");
    const expected = createHash("sha256").update(body, "utf8").digest("hex");
    assert.equal(streamed.wireHash, expected, "wireHash is sha256 over the DECOMPRESSED body");
    streamed.dispose();
});

test("evaluateStreamCandidate: arms a qualifying request", () => {
    const req = mockReq("", { "content-length": String(INCR_MIN_BODY_BYTES) });
    const ok = evaluateStreamCandidate({
        method: "POST",
        urlPath: "/v1/chat/completions",
        rewrittenUrl: undefined,
        responsesCompact: false,
        passthroughMark: false,
        declaredWire: undefined,
        contentEncoding: undefined,
        contentLength: INCR_MIN_BODY_BYTES,
        tunnel: false,
        req,
    });
    assert.equal(ok, true, "a qualifying POST clears the gate");
});

test("evaluateStreamCandidate: excludes each disqualifier", () => {
    const base: Omit<StreamCandidateInfo, "req"> = {
        method: "POST",
        urlPath: "/v1/chat/completions",
        rewrittenUrl: undefined,
        responsesCompact: false,
        passthroughMark: false,
        declaredWire: undefined,
        contentEncoding: undefined,
        contentLength: INCR_MIN_BODY_BYTES,
        tunnel: false,
    };
    const mk = (over: Partial<typeof base>, headers: Record<string, string> = {}) =>
        evaluateStreamCandidate({ ...base, ...over, req: mockReq("", headers) });
    assert.equal(mk({ passthroughMark: true }), false, "passthrough excluded");
    assert.equal(mk({}, { "x-bili-hop": "1" }), false, "hop excluded");
    assert.equal(mk({}, { "x-bili-plugin": "1" }), false, "plugin lane excluded");
    assert.equal(mk({}, { "x-bili-pf-count": "5" }), false, "pf lane excluded");
    assert.equal(mk({ responsesCompact: true }), false, "responses-compact excluded");
    assert.equal(mk({ urlPath: "/v1/messages/count_tokens" }), false, "count-tokens excluded");
    assert.equal(mk({ tunnel: true }), false, "tunnel excluded");
    assert.equal(mk({ declaredWire: "commandcode" }), false, "commandcode excluded");
    assert.equal(mk({ contentLength: 1024 }), false, "below the 1MiB floor excluded");
    // issue #8966 direction 1: EVERY content-encoding now streams. Streamable
    // codings (gzip/x-gzip/br/identity) decompress+scan in one pass; non-streamable
    // ones (zstd/deflate/multi-coding) decompress whole into an off-heap Buffer.
    assert.equal(mk({ contentEncoding: "zstd" }), true, "zstd streams (whole-decode off-heap)");
    assert.equal(mk({ contentEncoding: "gzip, br" }), true, "multi-coding chain streams (whole-decode)");
    assert.equal(mk({ urlPath: "/v1internal:streamGenerateContent" }), false, "v1internal excluded");
    assert.equal(mk({ contentLength: undefined }), true, "chunked/unknown size streamable");
});
