// #10030 — streaming anchor distribution: the streaming probe must hand the
// FULL anchor set to probeFromScan (same as legacy scanAnchorTags), so the
// #9072-H1 duplicate / look-alike gates run identically on both paths.
//
// Bug: resolveLastAnchor returned only the body's last anchor, so a tool-result
// look-alike riding after the real reply became the sole anchor: the duplicate
// gate never saw the real reply, the probe anchored on the look-alike (or threw
// ambiguous cut point), and reconcile retired live rows / dropped the tool
// element.
//
// Contract: streaming verdicts must be BYTE-EQUIVALENT to legacy
// probeIncrResend — same anchor set, same hit fields, same loud rejections —
// while the discard controller keeps the bytes the probe can still read.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import * as zlib from "node:zlib";
import { acpTag, indexToRef } from "acp-kernel";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    streamReadBody,
    scanStreamed,
    probeStreamedBody,
    type StreamedBody,
} from "../src/server/body-stream.ts";
import {
    probeIncrResend,
    IncrementalResendError,
    type IncrGate,
    type IncrProbeResult,
} from "../src/server/egress-incremental.ts";
import { renderAnchorTag, scanAnchorTags } from "../src/server/egress-anchor.ts";
import type { WireProtocol } from "../src/util.ts";

const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue10030-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

const resContent = (rid: number, text: string, tokens = 1): string =>
    acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + String.fromCharCode(10) + text + renderAnchorTag(rid);
const openaiBody = (messages: unknown[]): string => JSON.stringify({ model: "test-model", messages });
const anthropicBody = (messages: unknown[]): string => JSON.stringify({ model: "test-model", max_tokens: 64, messages });
const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    pfOwned: false,
    responsesCompact: false,
    ...over,
});

function mockReq(body: Buffer, headers: Record<string, string>, chunkSize?: number): any {
    const buf = body;
    const step = chunkSize !== undefined ? Math.max(1, chunkSize) : Math.max(1, Math.floor(buf.length / 4));
    const chunks: Buffer[] = [];
    for (let i = 0; i < buf.length; i += step) chunks.push(buf.subarray(i, Math.min(i + step, buf.length)));
    if (chunks.length === 0) chunks.push(Buffer.alloc(0));
    const req = Readable.from(chunks) as any;
    req.headers = headers;
    req.method = "POST";
    req.url = "/v1/chat/completions";
    return req;
}

async function streamOnce(body: Buffer, headers: Record<string, string>, protocol: WireProtocol = "openai", chunkSize?: number): Promise<StreamedBody> {
    const req = mockReq(body, headers, chunkSize);
    const ac = new AbortController();
    return await streamReadBody(protocol, req, { decodingSignal: ac.signal, admission: { observe: () => {} } });
}

async function streamProbe(
    bodyText: string,
    protocol: WireProtocol,
    gate: IncrGate,
    coding: "identity" | "gzip" | "zstd" = "identity",
    chunkSize?: number,
): Promise<{ probe: IncrProbeResult | null; streamed: StreamedBody }> {
    const raw = Buffer.from(bodyText, "utf8");
    let payload = raw;
    const headers: Record<string, string> = {};
    if (coding === "gzip") {
        payload = zlib.gzipSync(raw);
        headers["content-encoding"] = "gzip";
    } else if (coding === "zstd") {
        if (typeof zlib.zstdCompressSync !== "function") return { probe: null, streamed: await streamOnce(raw, { "content-length": String(raw.length) }, protocol) };
        payload = zlib.zstdCompressSync(raw);
        headers["content-encoding"] = "zstd";
    }
    headers["content-length"] = String(payload.length);
    const streamed = await streamOnce(payload, headers, protocol, chunkSize);
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, protocol, gate);
    return { probe, streamed };
}

function assertHitsEquivalent(legacy: IncrProbeResult | null, stream: IncrProbeResult | null, label: string): void {
    assert.equal(stream !== null, legacy !== null, label + ": arm/miss parity");
    if (legacy === null || stream === null) return;
    const l = legacy.hit;
    const s = stream.hit;
    assert.equal(s.anchorRid, l.anchorRid, label + ": anchorRid");
    assert.equal(s.anchorIndex, l.anchorIndex, label + ": anchorIndex");
    assert.equal(s.total, l.total, label + ": total");
    assert.equal(s.arrayKey, l.arrayKey, label + ": arrayKey");
    assert.equal(s.protocol, l.protocol, label + ": protocol");
    assert.equal(s.bodySystemText, l.bodySystemText, label + ": bodySystemText");
    assert.equal(s.bootstrap === true, l.bootstrap === true, label + ": bootstrap");
    assert.equal(s.anchorLost === true, l.anchorLost === true, label + ": anchorLost");
    assert.equal(s.anchorLostRid, l.anchorLostRid, label + ": anchorLostRid");
}

function lookAlikeBody(): string {
    return openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(4, "real reply") },
        { role: "tool", tool_call_id: "call_1", content: "docstring:\n" + renderAnchorTag(2) + "\n...\n" + renderAnchorTag(2) + "\n" },
    ]);
}

// --- positive: a normal single-anchor fork stays intact ----------------------

test("#10030 positive: a normal single-anchor fork probes identically on legacy and stream", async () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const gate = baseGate();
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null);
    assert.equal(legacy.hit.anchorRid, 2);
    assert.equal(legacy.hit.anchorIndex, 1);
    for (const coding of ["identity", "gzip", "zstd"] as const) {
        const { probe, streamed } = await streamProbe(body, "openai", gate, coding);
        assertHitsEquivalent(legacy, probe, "single-anchor " + coding);
        streamed.dispose();
    }
});

// --- the #10030 defect: tool-result look-alike after the real reply ----------

test("#10030: duplicate docstring look-alike on a trailing tool element — stream forks on the real reply like legacy", async () => {
    const body = lookAlikeBody();
    const gate = baseGate();
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null, "legacy skips the look-alike and forks on the real reply");
    assert.equal(legacy.hit.anchorRid, 4, "legacy anchors on the assistant rid 4");
    assert.equal(legacy.hit.anchorIndex, 1);

    const legacyAnchors = scanAnchorTags(body).map((a) => ({ rid: a.rid, pos: a.pos }));
    for (const coding of ["identity", "gzip", "zstd"] as const) {
        const { probe, streamed } = await streamProbe(body, "openai", gate, coding);
        const scan = scanStreamed(streamed);
        assert.deepEqual(
            scan.anchors.map((a) => ({ rid: a.rid, pos: a.pos })),
            legacyAnchors,
            coding + ": stream hands over the FULL anchor set in body order (same as scanAnchorTags)",
        );
        assertHitsEquivalent(legacy, probe, "look-alike " + coding);
        assert.equal(probe?.hit.anchorRid, 4, coding + ": stream forks on the real reply, not the tool look-alike");
        assert.equal(probe?.hit.anchorIndex, 1, coding + ": assistant element index 1");
        streamed.dispose();
    }
});

test("#10030: anthropic tool_result look-alike after the real reply — stream matches legacy", async () => {
    const body = anthropicBody([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: resContent(4, "real reply") }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "docstring:\n" + renderAnchorTag(7) + "\n" + renderAnchorTag(7) }] },
    ]);
    const gate = baseGate({ protocol: "anthropic" });
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null);
    assert.equal(legacy.hit.anchorRid, 4);
    assert.equal(legacy.hit.anchorIndex, 1);
    for (const coding of ["identity", "gzip"] as const) {
        const { probe, streamed } = await streamProbe(body, "anthropic", gate, coding);
        assertHitsEquivalent(legacy, probe, "anthropic look-alike " + coding);
        streamed.dispose();
    }
});

// --- negative: duplicate anchors on non-tool elements still hard-reject ------

test("#10030 negative: duplicated rid on a non-tool element hard-rejects on BOTH paths", async () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "first copy " + renderAnchorTag(9) },
        { role: "user", content: "second copy " + renderAnchorTag(9) },
    ]);
    const gate = baseGate();
    assert.throws(
        () => probeIncrResend({ gate, bodyText: body, gateOn: true }),
        /ambiguous cut point/,
        "legacy hard-rejects the duplicated user anchor",
    );
    for (const coding of ["identity", "gzip"] as const) {
        await assert.rejects(
            async () => { await streamProbe(body, "openai", gate, coding); },
            (err: unknown) => err instanceof IncrementalResendError && /ambiguous cut point/.test(String(err)),
            coding + ": stream hard-rejects the duplicated user anchor (#9072-H1 gate restored on the streaming path)",
        );
    }
});

test("#10030 negative: duplicated reply anchor hard-rejects on BOTH paths (later chunk after a slide)", async () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "first reply") },
        { role: "user", content: "x".repeat(4096) },
        { role: "assistant", content: resContent(2, "quoted copy of the reply") },
    ]);
    const gate = baseGate();
    assert.throws(
        () => probeIncrResend({ gate, bodyText: body, gateOn: true }),
        /ambiguous cut point/,
        "legacy hard-rejects the duplicated reply anchor",
    );
    for (const coding of ["identity", "gzip"] as const) {
        await assert.rejects(
            async () => { await streamProbe(body, "openai", gate, coding); },
            (err: unknown) => err instanceof IncrementalResendError && /ambiguous cut point/.test(String(err)),
            coding + ": stream hard-rejects the duplicated reply anchor",
        );
    }
});

// --- look-alike skip variants that depend on the full anchor set -------------

test("#10030: real reply rid COLLIDES with a trailing tool look-alike's rid — both paths fork on the reply", async () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "real reply") },
        { role: "tool", tool_call_id: "call_1", content: "docstring:\n" + renderAnchorTag(2) + "\n...\n" + renderAnchorTag(2) + "\n" },
    ]);
    const gate = baseGate();
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null);
    assert.equal(legacy.hit.anchorRid, 2);
    assert.equal(legacy.hit.anchorIndex, 1);
    for (const coding of ["identity", "gzip"] as const) {
        const { probe, streamed } = await streamProbe(body, "openai", gate, coding);
        assertHitsEquivalent(legacy, probe, "collision " + coding);
        streamed.dispose();
    }
});

test("#10030: ALL anchors are duplicated tool look-alikes — both paths take the anchor-lost fork", async () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: acpTag(indexToRef(4), 1, "assistant", undefined, "res") + "\n" + "real reply" },
        { role: "tool", tool_call_id: "call_1", content: "docstring:\n" + renderAnchorTag(7) + "\n" + renderAnchorTag(7) + "\n" },
    ]);
    const gate = baseGate();
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null);
    assert.equal(legacy.hit.anchorLost, true, "legacy takes the anchor-lost arm");
    assert.equal(legacy.hit.anchorIndex, 1);
    assert.equal(legacy.hit.anchorLostRid, 4);
    for (const coding of ["identity", "gzip"] as const) {
        const { probe, streamed } = await streamProbe(body, "openai", gate, coding);
        assertHitsEquivalent(legacy, probe, "all-look-alike " + coding);
        assert.equal(probe?.hit.anchorLost, true, coding + ": stream takes the anchor-lost arm");
        streamed.dispose();
    }
});

// --- discard controller: classification survives the slide -------------------

test("#10030: the streaming discard keeps the tool look-alike element resident (no slide onto tool carriers)", async () => {
    const body = lookAlikeBody();
    const gate = baseGate();
    const legacy = probeIncrResend({ gate, bodyText: body, gateOn: true });
    assert.ok(legacy !== null);
    const { probe, streamed } = await streamProbe(body, "openai", gate, "identity", 16);
    assertHitsEquivalent(legacy, probe, "discard");
    assert.ok(streamed.residentBytes < streamed.decompressedBytes, "the earlier user element was discarded (slide onto the assistant anchor)");
    // The tool look-alike element must still be readable from the retained bytes.
    const hit = probe?.hit;
    assert.ok(hit !== undefined);
    const toolSpan = hit.elementSpans[2];
    const toolText = hit.body.sliceText(toolSpan.start, toolSpan.end);
    const toolEl = JSON.parse(toolText) as { content?: string };
    assert.ok(typeof toolEl.content === "string" && toolEl.content.includes(renderAnchorTag(2)), "tool look-alike element bytes stayed resident");
    streamed.dispose();
});
