// #10009: on the egress plane (default ON) the incremental probe synth-nulled
// the conversation array, blinding the codex client entry's compaction-form
// detection: a compaction_trigger request lost its trigger (or 500ed against a
// non-empty ledger) and a compact-prompt turn lost its forge. The probe must
// decline those tail shapes so the legacy full parse reaches the client entry
// intact.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
import { DiscardedBodyError, probeFromScan, probeIncrResend, type IncrBodySource, type IncrGate, type ProbeScanView } from "../src/server/egress-incremental.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { codexCompactForm } from "../src/server/codex-forge.ts";
import { CODEX_COMPACT_PROMPT_ANCHOR } from "../src/codex-compact.ts";

const CODEX_UA = "codex_cli_rs/0.1.0 (linux x86_64)";
const gate = (): IncrGate => ({ protocol: "responses", pfOwned: false, responsesCompact: false });
const resContent = (rid: number, text: string): string => acpTag(indexToRef(rid), 1, "assistant", undefined, "res") + "\n" + text + renderAnchorTag(rid);

test("probe #10009: responses bodies ending on compaction_trigger decline (no-anchor and anchored)", () => {
    const noAnchor = JSON.stringify({
        model: "gpt-resp",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
            { type: "compaction_trigger" },
        ],
    });
    assert.equal(probeIncrResend({ gate: gate(), bodyText: noAnchor, gateOn: true }), null,
        "a no-anchor trigger body is a one-shot compaction request, not a bootstrap");

    const anchored = JSON.stringify({
        model: "gpt-resp",
        input: [
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(2, "world") },
            { type: "compaction_trigger" },
        ],
    });
    assert.equal(probeIncrResend({ gate: gate(), bodyText: anchored, gateOn: true }), null,
        "an anchored trigger body also declines — it must never be served as a delta");

    const promptForm = JSON.stringify({
        model: "gpt-resp",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
            { type: "message", role: "user", content: [{ type: "input_text", text: CODEX_COMPACT_PROMPT_ANCHOR + "\n\nsummarize" }] },
        ],
    });
    assert.equal(probeIncrResend({ gate: gate(), bodyText: promptForm, gateOn: true }), null,
        "a prompt-form compaction turn also declines (the entry must read its real input)");
});

test("probe #10009: non-compaction responses bodies keep the incremental arm (no false positive)", () => {
    const ordinary = JSON.stringify({
        model: "gpt-resp",
        input: [
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(2, "world") },
            { role: "user", content: "third" },
        ],
    });
    const hit = probeIncrResend({ gate: gate(), bodyText: ordinary, gateOn: true });
    assert.ok(hit !== null && hit.hit.anchorRid === 2, "an ordinary anchored body still arms the incremental probe");

    const nonTail = JSON.stringify({
        model: "gpt-resp",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
            { type: "compaction_trigger" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "after" }] },
        ],
    });
    const r = probeIncrResend({ gate: gate(), bodyText: nonTail, gateOn: true });
    assert.ok(r !== null && r.hit.bootstrap === true, "a trigger that is not the last item is not a compaction trigger");

    assert.equal(codexCompactForm([{ type: "message", role: "user" }, { type: "compaction_trigger" }]), "trigger");
    assert.equal(codexCompactForm([{ type: "message", role: "user" }]), undefined);
});

// Streaming + discarded prefix: the tail element lives in the discard
// controller's retained tail window, so the probe can still decline a trigger.
// An unreadable tail (DiscardedBodyError) or a malformed tail must NOT be
// swallowed (that would re-arm the probe over an unreadable input) — it fails
// closed by propagating.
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

test("probe #10009: discarded prefix still declines a retained trigger tail; unreadable/malformed tails propagate", () => {
    const tail = JSON.stringify({ type: "compaction_trigger" });
    const spans = [{ start: 0, end: 12 }, { start: 12, end: 12 + tail.length }] as const;
    const view: ProbeScanView = { total: 2, fieldSpans: new Map(), messageSpans: [...spans] };
    const retainedTail: IncrBodySource = syntheticSource({
        discardedBody: true,
        sliceText: (start, end) => {
            if (start === spans[1].start && end === spans[1].end) return tail;
            throw new DiscardedBodyError("streaming read discarded byte range [0,12) — fail closed (#8991)");
        },
    });
    assert.equal(probeFromScan({ gate: gate(), gateOn: true, view, anchors: [], body: retainedTail, imageProbeHit: false }), null,
        "a retained trigger tail declines even when the body prefix was discarded");

    const discardedTail: IncrBodySource = syntheticSource({
        discardedBody: true,
        sliceText: () => { throw new DiscardedBodyError("streaming read discarded byte range — fail closed (#8991)"); },
    });
    assert.throws(() => probeFromScan({ gate: gate(), gateOn: true, view, anchors: [], body: discardedTail, imageProbeHit: false }),
        DiscardedBodyError, "a discarded tail must propagate, never be swallowed into an armed probe");

    const malformedTail: IncrBodySource = syntheticSource({
        sliceText: (start, end) => (start === spans[1].start && end === spans[1].end ? "not-json" : '{"type":"message","role":"user"}'),
    });
    assert.throws(() => probeFromScan({ gate: gate(), gateOn: true, view, anchors: [], body: malformedTail, imageProbeHit: false }),
        SyntaxError, "a malformed tail must propagate (JSON.parse is not swallowed)");
});

test("entry #10009: egress ON forwards a codex compaction_trigger request verbatim", async () => {
    assert.ok(egressPlaneGateOn(), "test requires the egress plane ON");
    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            upstreamBodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.end("event: response.completed\ndata: {\"response\":{\"id\":\"resp_done\",\"status\":\"completed\",\"output\":[],\"usage\":{\"input_tokens\":10,\"output_tokens\":1,\"total_tokens\":11}}}\n\n");
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const prevMode = process.env.BILI_CODEX_COMPACT;
    process.env.BILI_CODEX_COMPACT = "pass";
    const storeDir = mkdtempSync(path.join(tmpdir(), "issue10009-entry-"));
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
        const rawBody = JSON.stringify({
            model: "gpt-resp",
            stream: true,
            session_id: "issue10009-trig-sess",
            instructions: "You are the test coding agent.",
            input: [
                { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
                { type: "message", role: "assistant", content: [{ type: "output_text", text: "world" }] },
                { type: "message", role: "user", content: [{ type: "input_text", text: "compact now" }] },
                { type: "compaction_trigger" },
            ],
        });
        const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": CODEX_UA },
            body: rawBody,
        });
        assert.equal(r.status, 200, await r.clone().text());
        await r.text();
        assert.equal(upstreamBodies.length, 1, "compact request forwarded to upstream once");
        assert.equal(upstreamBodies[0], rawBody, "upstream receives the EXACT trigger body (no synth drop, no rebuild)");
        const sent = JSON.parse(upstreamBodies[0]!) as { input: Array<{ type?: string }> };
        assert.equal(sent.input[sent.input.length - 1]?.type, "compaction_trigger", "trigger preserved");
        assert.ok(!upstreamBodies[0]!.includes("<acp"), "no render tag injected");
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
