import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions } from "../src/session.ts";
import { egressPlaneGateOn } from "../src/knobs.ts";

// #9568 (review round 1, M1+M3): the overflow refold rescue on a TURN >= 2
// session — the common production case. Every other overflow e2e overflows on
// TURN 1 (fresh session), where the bootstrap carve-out alone un-skips
// preflight on both the first forward and the rescue re-prepare (the flow is
// still empty — the pending batch only flushes at res-done). This test drives
// a session whose flow ALREADY has committed content (turn 1 landed), then
// overflows turn 2 — and pins what the rescue HONESTLY does there:
//   - the #9103 skip HOLDS (no fold): the rescue re-prepare's preflight fold
//     would walk prepared.originalMessages (the client view) while the armed
//     turn's outbound renders from the SWAPPED table view — the fold's ranges
//     miss the table rows (carrier lands in the wrong slot, nothing deletes,
//     wire and ledger split) and a permissive upstream would turn the
//     nudge-only resend into a FALSE 200 over an unfolded payload. This test
//     witnessed exactly that before the carve-out was narrowed (the fold
//     committed 0→1, the resend grew 75401→84946 bytes with 17 messages, the
//     carrier sat inside T0's slot while the ledger booked the fold
//     separately — wire/ledger split). Established-flow eg self-heal needs a
//     LEDGER-SUBSTRATE fold (#9103's tracked over-window follow-up), not a
//     blind-view fold.
//   - the fold gate (compressionCount must grow inside the refold hook) blocks
//     the nudge-only body change from re-sending → the upstream's 400 passes
//     through to the client, which owns its context. No false 200, no wasted
//     round-trip (strictly better than master, which re-sent the nudge-only
//     body and only then surfaced the 400).
// Wire assertions: exactly the raw forward + the 400 (no summary call, no
// resend, no fold text on the wire). Ledger assertions (M3): the flow is
// intact and consistent after the declined rescue — no divergent carrier
// booked, rid sequence unique, turn-1 rows untouched.

const STATED_OVERFLOW_BODY_128K = JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "prompt is too long: 130000 tokens > 128000 maximum" },
});

function okSse(): string {
    return (
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 5000 } } })}\n\n` +
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n` +
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })}\n\n` +
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`
    );
}

const SUMMARY_TEXT =
    "PREFLIGHT SUMMARY: the segment covered a multi-step debugging session. Key decisions: chose the preflight approach over lossy truncation because the payload must stay coherent. Files touched: src/a.ts:10, src/b.ts:20. Outcome: fixed and verified by tests.";

function summaryJson(): string {
    return JSON.stringify({
        id: "msg_summary",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [{ type: "text", text: SUMMARY_TEXT }],
        stop_reason: "end_turn",
        usage: { input_tokens: 500, output_tokens: 50 },
    });
}

function bigConversation(): Array<{ role: string; content: string }> {
    const msgs: Array<{ role: string; content: string }> = [];
    for (let i = 0; i < 12; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        msgs.push({ role, content: `Message ${i} of the long conversation. ` + `MARKER_${i}_content_`.repeat(250) });
    }
    return msgs;
}

function proxyBaseOptions(upstreamPort: number, window: number): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "claude-test": { context: window } } } },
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
    } as ProxyOptions;
}

interface RecordedUpstream {
    server: http.Server;
    port: number;
    bodies: string[];
}

// Records every request body in order. Streaming requests are answered by
// `onStreaming(body)`; stream:false (summarization) requests by the in-band
// summary response.
async function recordedUpstream(
    onStreaming: (res: http.ServerResponse, body: string) => void,
    summarize = summaryJson,
): Promise<RecordedUpstream> {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            bodies.push(raw);
            let parsed: { stream?: boolean } = {};
            try {
                parsed = JSON.parse(raw) as { stream?: boolean };
            } catch {
                parsed = {};
            }
            if (parsed.stream === false) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(summarize());
                return;
            }
            onStreaming(res, raw);
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return { server, port: (server.address() as { port: number }).port, bodies };
}

function rowText(row: { bytes: string }): string {
    try {
        const parsed = JSON.parse(row.bytes) as { text?: unknown };
        return typeof parsed.text === "string" ? parsed.text : "";
    } catch {
        return "";
    }
}

// The decline behaviour pinned here is egress-plane-specific: it exists only
// because the #9103 skip holds on an established flow (the swapped table view
// is the render substrate). With the plane off the same scenario is rescued
// in-request by the ordinary preflight fold (client view == render substrate)
// — a path the 13-test overflow family already covers in OFF mode.
test("e2e #9568: turn>=2 overflow on an established egress flow — the rescue declines the blind fold; the 400 passes through and nothing divergent is booked", { timeout: 60_000, skip: egressPlaneGateOn() ? false : "the #9103 skip (and its rescue decline) only exists on the egress plane" }, async (t) => {
    const upstream = await recordedUpstream((res, raw) => {
        // Turn 1 (small) → 200. The raw oversized forward (full history echo +
        // the big tail, no summary) → the stated 400. If the fix ever regressed
        // to a blind-view fold + resend on an established flow, the resend
        // would carry the fold summary and land in the else branch (200) — the
        // wire assertions below catch that as a third body.
        if (raw.includes("MARKER_1_")) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(STATED_OVERFLOW_BODY_128K);
        } else {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(okSse());
        }
    });

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    // The operator declared 400k; the upstream's 400 states the real 128k.
    const proxy = await startServer(proxyBaseOptions(upstream.port, 400_000));
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    t.after(async () => {
        proxy.close();
        proxy.closeIdleConnections?.();
        await once(proxy, "close");
        upstream.server.close();
        upstream.server.closeIdleConnections?.();
        await once(upstream.server, "close");
    });

    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstream.port}/v1/messages`;
    const headers = { "content-type": "application/json", "x-acp-session": "refold-t2" };

    // ===== turn 1: small, fits — lands in the flow and latches authority =====
    const small = [
        { role: "user", content: "hello — short first turn" },
        { role: "assistant", content: "hi! how can I help?" },
        { role: "user", content: "thanks, one more short question" },
    ];
    const r1 = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: true, messages: small }) });
    assert.equal(r1.status, 200, "turn 1 fits the declared window");
    await r1.text();

    const s = listSessions().find((x) => x.id === "refold-t2");
    assert.ok(s, "session exists");
    assert.equal(s!.metadata["egressAuthority"], true, "turn 1 latched egress authority (armed, non-side)");

    const st = getStore().egressOpLogStore();
    assert.ok(st, "ephemeral egress op-log store present (preload #8950)");
    const sid = "refold-t2";
    const view1 = st.egressStateView(sid);
    assert.ok(view1.length >= 4, `turn 1's rows landed in the flow (system + 3 req + res) — turn 2 is NOT a bootstrap: ${view1.length}`);

    // ===== turn 2: the client RESENDS THE FULL HISTORY (real anthropic clients
    // echo the conversation back; the swap pairs the flow rows against the
    // echoed prefix) + the oversized fresh tail (upstream claims a 128k wall) =====
    const turn2Messages = [...small, { role: "assistant", content: "ok" }, ...bigConversation()];
    const r2 = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: true, messages: turn2Messages }) });
    // #9568 (turn>=2 finding): on an ESTABLISHED flow the rescue DECLINES the
    // blind-view fold — the #9103 skip holds (the preflight fold would walk the
    // client view while the outbound renders from the swapped table view: the
    // ranges miss, wire and ledger split, and a permissive upstream turns the
    // nudge-only resend into a false 200 over an unfolded payload). The fold
    // gate blocks that resend, so the upstream's 400 passes through to the
    // client — which owns its context. Established-flow eg self-heal needs a
    // LEDGER-SUBSTRATE fold (#9103's tracked over-window follow-up).
    assert.equal(r2.status, 400, "the established-flow rescue declines the blind fold — the upstream 400 passes through (no false 200)");
    const r2text = await r2.text();
    assert.ok(r2text.includes("prompt is too long"), "the 400 body passes through verbatim");

    // ---- wire: exactly the raw oversized forward + the 400 — no summary
    // call, no resend, no fold text (the fold gate blocked the nudge-only
    // body change from re-sending) ----
    assert.equal(upstream.bodies.length, 2, `exactly two upstream requests (turn 1 + turn 2's raw forward) — no summarization call, no resend: ${upstream.bodies.length}`);
    assert.ok(!upstream.bodies.some((b) => { try { return (JSON.parse(b) as { stream?: boolean }).stream === false; } catch { return false; } }), "no summarization call was made (the rescue declined the blind fold)");
    const forwarded = upstream.bodies[1]!;
    assert.ok(forwarded.includes("MARKER_1_"), "turn 2's raw oversized payload was forwarded (and rejected)");
    assert.ok(!forwarded.includes("Compressed conversation section"), "no fold reached the wire (the declined rescue did not fold the rendered substrate)");

    // ---- ledger (M3): the declined rescue left the flow intact and
    // consistent — no divergent carrier booked, rid sequence unique, turn-1
    // rows untouched ----
    const view2 = st.egressStateView(sid);
    const carriers = view2.filter((r) => r.msgid.startsWith("acp_summary_"));
    assert.equal(carriers.length, 0, `no summary carrier was booked — a blind-view fold on an established flow would have split wire from ledger (carriers: ${carriers.map((c) => c.rid)})`);
    const rids = view2.map((r) => r.rid).filter((x): x is number => typeof x === "number");
    assert.equal(new Set(rids).size, rids.length, "the committed rid sequence is unique — nothing re-issued");
    assert.ok(view1.every((r) => view2.some((v) => v.rid === r.rid && v.msgid === r.msgid && rowText(v) === rowText(r))), "turn 1's rows survived the declined rescue untouched");

    const s2 = listSessions().find((x) => x.id === "refold-t2");
    assert.ok(s2, "session still exists");
    assert.equal(s2!.metadata.confirmedContextLimits, undefined, "#987: nothing learned — the declared window keeps governing");
});
