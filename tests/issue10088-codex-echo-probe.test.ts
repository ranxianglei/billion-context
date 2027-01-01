// #10088: on the egress plane (default ON) the incremental probe synth-nulled
// the conversation array, blinding the codex client entry's echo normalization:
// a replayed bili compaction item (`id` starting `fc_bili_` or
// `encrypted_content` starting `bili:acp:`) was forwarded raw (upstream 400 on
// strict compaction ids) or bootstrapped against a non-empty ledger (500).
// The probe must decline these echo shapes (all spans, no arbitrary head
// window) so the legacy full parse reaches the entry's normalizeCodexEcho —
// while ordinary bodies keep the incremental arm, markers quoted in prose do
// not decline, and the streaming discard latch keeps the body materializable.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { acpTag, defaultConfig, indexToRef } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { egressPlaneGateOn } from "../src/knobs.ts";
import {
    DiscardedBodyError,
    probeFromScan,
    probeIncrResend,
    type IncrBodySource,
    type IncrGate,
    type ProbeScanView,
} from "../src/server/egress-incremental.ts";
import { streamReadBody, scanStreamed, probeStreamedBody } from "../src/server/body-stream.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { CODEX_COMPACT_ID_PREFIX, CODEX_COMPACT_SENTINEL, CODEX_FORGED_HANDOFF_HEADER } from "../src/codex-compact.ts";

const CODEX_UA = "codex_cli_rs/0.1.0 (linux x86_64)";

const gate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "responses",
    pfOwned: false,
    responsesCompact: false,
    ...over,
});

const resContent = (rid: number, text: string): string =>
    acpTag(indexToRef(rid), 1, "assistant", undefined, "res") + "\n" + text + renderAnchorTag(rid);

const userMsg = (text: string) => ({ type: "message", role: "user", content: text });
const assistantMsg = (text: string) => ({ type: "message", role: "assistant", content: text });
const echoItem = (id = "fc_bili_abc", summary = "SUMMARY-10088") =>
    ({ type: "compaction", id, encrypted_content: CODEX_COMPACT_SENTINEL + summary });
const legacyDropEcho = (id = "fc_bili_legacy-no-blob") => ({ type: "compaction", id });

const anchoredBody = (prefix: unknown[], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
        model: "gpt-resp",
        input: [...prefix, userMsg("hello"), assistantMsg(resContent(2, "world")), userMsg("third")],
        ...extra,
    });

test("probe #10088: bili compaction echo shapes decline (all markers, arbitrary positions, multiples)", () => {
    assert.equal(probeIncrResend({ gate: gate(), bodyText: anchoredBody([echoItem()]), gateOn: true }), null,
        "a fc_bili_ id echo item at the head declines");

    assert.equal(probeIncrResend({ gate: gate(), bodyText: anchoredBody([echoItem("cmp_upstream", "SENTINEL-ONLY")]), gateOn: true }), null,
        "a bili:acp: sentinel echo item (non-fc_bili_ id) declines");

    assert.equal(probeIncrResend({ gate: gate(), bodyText: anchoredBody([legacyDropEcho()]), gateOn: true }), null,
        "a summary-less legacy fc_bili_ compaction item declines");

    const multiple = [echoItem("fc_bili_one", "ONE"), echoItem("cmp_two", "TWO"), legacyDropEcho()];
    assert.equal(probeIncrResend({ gate: gate(), bodyText: anchoredBody(multiple), gateOn: true }), null,
        "multiple echo items at the head decline");

    // Not a fixed head window: 8 ordinary spans precede the echo item.
    const deepPrefix: unknown[] = [];
    for (let i = 0; i < 8; i++) deepPrefix.push(userMsg(`pre-${i}`));
    deepPrefix.push(echoItem("fc_bili_deep", "DEEP"));
    assert.equal(probeIncrResend({ gate: gate(), bodyText: anchoredBody(deepPrefix), gateOn: true }), null,
        "an echo item past any arbitrary head window still declines");

    // Echo after the server-reply anchor (still inside input) also declines.
    const afterAnchor = JSON.stringify({
        model: "gpt-resp",
        input: [
            userMsg("hello"),
            assistantMsg(resContent(2, "world")),
            echoItem("fc_bili_tail", "TAIL"),
            userMsg("third"),
        ],
    });
    assert.equal(probeIncrResend({ gate: gate(), bodyText: afterAnchor, gateOn: true }), null,
        "an echo item after the anchor still declines (whole-body span scan)");
});

test("probe #10088: non-echo bodies keep the incremental arm (no false positive)", () => {
    const ordinary = anchoredBody([userMsg("ordinary conversation start")]);
    const hit = probeIncrResend({ gate: gate(), bodyText: ordinary, gateOn: true });
    assert.ok(hit !== null && hit.hit.anchorRid === 2, "an ordinary anchored body still arms");

    // Marker literals quoted inside user prose are not compaction items.
    const prose = anchoredBody([userMsg(`please explain ${CODEX_COMPACT_ID_PREFIX} and ${CODEX_COMPACT_SENTINEL} markers`),
        userMsg(`{"type":"compaction","id":"${CODEX_COMPACT_ID_PREFIX}quoted"}`)]);
    const proseHit = probeIncrResend({ gate: gate(), bodyText: prose, gateOn: true });
    assert.ok(proseHit !== null && proseHit.hit.anchorRid === 2,
        "marker literals in user prose do not decline (structural check, not substring)");

    // A fc_bili_ id on a non-compaction item is not a bili compaction item.
    const nonCompaction = anchoredBody([{ type: "message", role: "user", id: `${CODEX_COMPACT_ID_PREFIX}msg`, content: "hi" }]);
    const nonHit = probeIncrResend({ gate: gate(), bodyText: nonCompaction, gateOn: true });
    assert.ok(nonHit !== null && nonHit.hit.anchorRid === 2,
        "a fc_bili_ id on a message item does not decline");

    // The gate is responses-only: openai bodies with the marker in prose arm.
    const openai = JSON.stringify({
        model: "gpt-openai",
        messages: [
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(2, "world") },
            { role: "user", content: `${CODEX_COMPACT_ID_PREFIX} quoted` },
        ],
    });
    const openaiHit = probeIncrResend({ gate: gate({ protocol: "openai" }), bodyText: openai, gateOn: true });
    assert.ok(openaiHit !== null && openaiHit.hit.anchorRid === 2,
        "the bili-echo gate applies only to the responses wire");
});

test("probe #10088: marker overflow declines conservatively (bounded scan)", () => {
    const flood = Array.from({ length: 300 }, () => CODEX_COMPACT_ID_PREFIX).join(" ");
    const body = anchoredBody([userMsg(flood)]);
    assert.equal(probeIncrResend({ gate: gate(), bodyText: body, gateOn: true }), null,
        "overflowing the bounded marker scan declines to the legacy path instead of growing unbounded");
});

// Synthetic IncrBodySource for probeFromScan-level checks (no streaming).
function syntheticSource(over: { discardedBody?: boolean; sliceText: (start: number, end: number) => string }): IncrBodySource {
    return {
        totalBytes: 1024,
        discardedBody: over.discardedBody,
        sliceText: over.sliceText,
        fullText: async () => { throw new Error("unused"); },
        materialize: async () => { throw new Error("unused"); },
        imageReserveText: async () => "",
    };
}

test("probe #10088: retained echo declines; discarded/malformed candidates propagate (fail closed)", () => {
    const normal = JSON.stringify(userMsg("normal"));
    const echo = JSON.stringify(echoItem("fc_bili_synth", "SYNTH"));
    const spans = [
        { start: 0, end: normal.length },
        { start: normal.length, end: normal.length + echo.length },
    ] as const;
    const view: ProbeScanView = { total: 2, fieldSpans: new Map(), messageSpans: [...spans] };
    const hits = { positions: [spans[1].start + 1], overflow: false } as const;

    // Echo span retained while an earlier span was discarded: still declines.
    const retainedEcho = syntheticSource({
        discardedBody: true,
        sliceText: (start, end) => {
            if (start === spans[0].start && end === spans[0].end) {
                throw new DiscardedBodyError("streaming read discarded byte range — fail closed (#8991)");
            }
            if (start === spans[1].start && end === spans[1].end) return echo;
            throw new DiscardedBodyError("streaming read discarded byte range — fail closed (#8991)");
        },
    });
    assert.equal(probeFromScan({
        gate: gate(), gateOn: true, view, anchors: [], body: retainedEcho, imageProbeHit: false, biliEcho: hits,
    }), null, "a retained echo span declines even when the body prefix was discarded");

    // A discarded echo candidate span propagates DiscardedBodyError (not swallowed).
    const discardedEcho = syntheticSource({
        discardedBody: true,
        sliceText: (start, end) => {
            if (start === spans[0].start && end === spans[0].end) return normal;
            throw new DiscardedBodyError("streaming read discarded byte range — fail closed (#8991)");
        },
    });
    assert.throws(() => probeFromScan({
        gate: gate(), gateOn: true, view, anchors: [], body: discardedEcho, imageProbeHit: false, biliEcho: hits,
    }), DiscardedBodyError, "a discarded echo candidate must propagate, never be swallowed into an armed probe");

    // A malformed echo candidate span propagates SyntaxError (fail closed).
    const malformedEcho = syntheticSource({
        sliceText: (start, end) => (start === spans[1].start && end === spans[1].end ? "not-json" : normal),
    });
    assert.throws(() => probeFromScan({
        gate: gate(), gateOn: true, view, anchors: [], body: malformedEcho, imageProbeHit: false, biliEcho: hits,
    }), SyntaxError, "a malformed echo candidate must propagate (JSON.parse is not swallowed)");

    // Overflow latch declines conservatively without parsing spans.
    assert.equal(probeFromScan({
        gate: gate(), gateOn: true, view, anchors: [], body: syntheticSource({ sliceText: () => normal }),
        imageProbeHit: false, biliEcho: { positions: [], overflow: true },
    }), null, "marker overflow declines conservatively");
});

const chunkedReq = (body: string): http.IncomingMessage => {
    const buf = Buffer.from(body, "utf8");
    const chunks: Buffer[] = [];
    for (let i = 0; i < buf.length; i += 65536) chunks.push(buf.subarray(i, Math.min(i + 65536, buf.length)));
    const req = Readable.from(chunks) as unknown as http.IncomingMessage;
    req.headers = { "content-type": "application/json", "x-claude-code-session-id": "[REDACTED]" };
    req.method = "POST";
    req.url = "/v1/responses";
    return req;
};

const streamOnce = async (body: string) => {
    const ac = new AbortController();
    return await streamReadBody("responses", chunkedReq(body), {
        decodingSignal: ac.signal,
        admission: { observe: () => { /* noop */ } },
    });
};

const bigResponsesBody = (lead: unknown[]): string => JSON.stringify({
    model: "gpt-resp",
    input: [
        ...lead,
        userMsg("x".repeat(1048576)),
        assistantMsg(resContent(7, "world")),
        userMsg("third"),
    ],
});

test("streaming #10088: echo marker latches discard off so the legacy fallback can materialize", async () => {
    const echoBody = bigResponsesBody([echoItem("fc_bili_stream", "STREAM")]);
    const streamedEcho = await streamOnce(echoBody);
    assert.equal(streamedEcho.body.discardedBody, undefined,
        "the echo marker latch stops the discard before the head echo can be dropped");
    const scanEcho = scanStreamed(streamedEcho);
    assert.ok(scanEcho.view !== null, "scan view");
    assert.equal(probeStreamedBody(scanEcho, streamedEcho, "responses", gate()), null,
        "the streaming probe declines the echo shape");
    const materialized = await streamedEcho.body.materialize();
    assert.equal(materialized.toString("utf8"), echoBody,
        "the full body stays materializable for the legacy parse after the decline");
    streamedEcho.dispose();

    // Control: the same large body without an echo still discards and arms.
    const ordinaryBody = bigResponsesBody([userMsg("ordinary start")]);
    const streamedOrdinary = await streamOnce(ordinaryBody);
    assert.equal(streamedOrdinary.body.discardedBody, true, "a non-echo body still discards its pad");
    const scanOrdinary = scanStreamed(streamedOrdinary);
    assert.ok(scanOrdinary.view !== null, "scan view");
    const probe = probeStreamedBody(scanOrdinary, streamedOrdinary, "responses", gate());
    assert.ok(probe !== null && probe.hit.anchorRid === 7, "a non-echo body still arms the incremental probe");
    streamedOrdinary.dispose();
});

test("entry #10088: egress ON normalizes echoed bili compaction items before forwarding", async () => {
    assert.ok(egressPlaneGateOn(), "test requires the egress plane ON");
    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            upstreamBodies.push(raw);
            const input = (JSON.parse(raw) as { input?: Array<{ type?: string; id?: string }> }).input ?? [];
            const invalid = input.findIndex((item) => item.type === "compaction" && !item.id?.startsWith("cmp"));
            if (invalid >= 0) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    error: {
                        message: `Invalid 'input[${invalid}].id': '${input[invalid].id}'. Expected an ID that begins with 'cmp'.`,
                        type: "invalid_request_error",
                    },
                }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.end("event: response.completed\ndata: {\"response\":{\"id\":\"resp_done\",\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1,\"total_tokens\":11}}}\n\n");
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const prevMode = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_CODEX_COMPACT = "pass";
    const storeDir = mkdtempSync(path.join(tmpdir(), "issue10088-echo-"));
    _setStoreForTest(new SessionStore({ enabled: true, dir: storeDir }));
    _resetSessionsForTest();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-resp": { context: 15_000 } } } },
        modelContextLimit: 15_000,
        kernelConfig: defaultConfig(15_000),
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
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`;
    try {
        const real = { type: "compaction", id: "cmp_upstream", encrypted_content: "opaque-upstream-blob" };
        const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: JSON.stringify({
                model: "gpt-resp",
                stream: true,
                max_output_tokens: 100,
                session_id: "[REDACTED]",
                input: [
                    echoItem("fc_bili_local", "summary retained"),
                    echoItem("cmp_sentinel", "summary sentinel"),
                    real,
                    { type: "message", role: "user", content: "Create a title" },
                ],
            }),
        });
        const text = await r.text();
        assert.equal(r.status, 200, text);
        assert.equal(upstreamBodies.length, 1, "request forwarded to upstream once");
        const raw = upstreamBodies[0]!;
        assert.ok(!raw.includes(CODEX_COMPACT_ID_PREFIX), "no fc_bili_ id reaches upstream");
        assert.ok(!raw.includes(CODEX_COMPACT_SENTINEL), "no bili:acp: sentinel reaches upstream");
        const sent = JSON.parse(raw) as { input: Array<{ type?: string; role?: string; content?: Array<{ text?: string }> }> };
        assert.equal(sent.input[0]?.type, "message");
        assert.match(sent.input[0]?.content?.[0]?.text ?? "", new RegExp(CODEX_FORGED_HANDOFF_HEADER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        assert.match(sent.input[0]?.content?.[0]?.text ?? "", /summary retained/);
        assert.equal(sent.input[1]?.type, "message");
        assert.match(sent.input[1]?.content?.[0]?.text ?? "", /summary sentinel/);
        assert.deepEqual(sent.input[2], real, "the real upstream compaction item is preserved");
    } finally {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
        if (prevMode === undefined) delete process.env.BILI_CODEX_COMPACT;
        else process.env.BILI_CODEX_COMPACT = prevMode;
        rmSync(storeDir, { recursive: true, force: true });
    }
});
