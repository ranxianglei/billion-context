// [#9392] responses continuation self-heal — FULL-SERVER e2e.
//
// The incident: an upstream that does not honour previous_response_id (sglang
// answers HTTP 404 {error:{code:404,param:"response_id",message:"Response with
// id '...' not found."}}) rejected every delta-lane CONTINUE. The rejection was
// surfaced to the client verbatim and the ONLY recovery was restarting bili —
// which is what turned the opencode2proxyreview gate lane into ENV-BLOCKED.
//
// The fix, pinned here end-to-end through a real server + real egress ledger +
// real delta lane: the relay detects the continuation rejection in-band, the
// handle hook clears the PERSISTED wire tail (session_ext, #9392) and
// re-prepares a full CREATE, and the SAME request resends once. The client
// never sees the dead chain. A second rejection passes through verbatim — one
// bounded attempt, no loop.
//
// Companion pins: tests/responses-delta-lane-9382.test.ts (detector shapes,
// tail persistence round-trip) and tests/responses-delta-lane-e2e-9382.test.ts
// (probe → assemble → relay decision chain). This file drives the RELAY BLOCK +
// HANDLE HOOK, which nothing else covers — reverting either leaves CI green.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { acpTag, indexToRef, defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { RESPONSES_WIRE_TAIL_KEY } from "../src/server/responses-delta-lane.ts";
import type { ProxyOptions } from "../src/config.ts";

// The egress plane must be ON for the delta lane (probeIncrResend gates on it),
// and the ledger must be REAL (unified store) — the client echo forks at the
// booked reply's anchor and assembleIncrementalView reads the ledger rows.
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9392-selfheal-home-"));
process.env.XDG_STATE_HOME = testHome;
process.env.XDG_DATA_HOME = testHome;
process.env.XDG_CACHE_HOME = testHome;
process.env.BILI_CONFIG_FILE = path.join(testHome, "no-such-bili-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_PERSIST_DEBOUNCE_MS = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

type Step = { status: number; body: string; contentType?: string };

function sseDone(respId: string, text: string): string {
    const sse = (type: string, data: unknown): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    return [
        sse("response.created", { response: { id: respId, status: "in_progress", output: [] } }),
        sse("response.output_item.added", { item: { type: "message", id: `msg_${respId}`, role: "assistant", content: [] }, output_index: 0 }),
        sse("response.output_text.delta", { item_id: `msg_${respId}`, output_index: 0, content_index: 0, delta: text }),
        sse("response.output_text.done", { item_id: `msg_${respId}`, output_index: 0, content_index: 0, text }),
        sse("response.output_item.done", { item: { type: "message", id: `msg_${respId}`, role: "assistant", content: [{ type: "output_text", text }] }, output_index: 0 }),
        sse("response.completed", { response: { id: respId, object: "response", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }),
    ].join("");
}

// The exact sglang rejection shape from issue #9392.
function sglang404(id: string): Step {
    return {
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: 404, param: "response_id", message: `Response with id '${id}' not found.` } }),
    };
}

async function fixture(script: Step[]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9392-selfheal-"));
    // A UNIQUE store dir per fixture — a shared dir leaks ledger rows across
    // tests with the same sid (the fold-delta suite's own lesson).
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9392-store-"));
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ dir: path.join(sdir, "sessions"), enabled: true, debounceMs: 0 }));
    setRegistryForTest({});
    const upstreamCalls: Array<{ url: string; body: string }> = [];
    let call = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const idx = call++;
            upstreamCalls.push({ url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
            const step = script[Math.min(idx, script.length - 1)];
            res.writeHead(step.status, { "content-type": step.contentType ?? "application/json" });
            res.end(step.body);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const config = defaultConfig(200000);
    config.preserveRecentTokens = 0;
    const opts: ProxyOptions = { host: "127.0.0.1", port: 0, upstream: "http://127.0.0.1", routes: {}, modelContextLimit: 200000, kernelConfig: config, compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: true, logFile: path.join(tmp, "bili.log"), debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyBase = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const sid = `sess-9392-${Math.random().toString(36).slice(2)}`;
    const post = async (body: unknown): Promise<{ status: number; text: string }> => {
        const r = await fetch(`${proxyBase}/bili/${upstreamOrigin}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "session-id": sid, "x-acp-session": sid, authorization: "Bearer fake-credential" },
            body: JSON.stringify(body),
        });
        return { status: r.status, text: await r.text() };
    };
    const close = async (): Promise<void> => {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
    };
    // The booked reply's ledger rid — the anchor a record-only client (the gate
    // lane's opencode2proxyreview shape) echoes back on the next turn.
    const bookedResRid = (): number => {
        const rows = (getStore()?.egressOpLogStore()?.egressStateView(sid) ?? []) as Array<{ rid?: number; direction?: string }>;
        const resRow = rows.find((row) => row.direction === "res");
        assert.ok(resRow?.rid !== undefined, `the reply must be booked in the ledger; rows=${JSON.stringify(rows.map((x) => ({ rid: x.rid, dir: x.direction })))}`);
        return resRow.rid as number;
    };
    return { post, upstreamCalls, close, sid, bookedResRid };
}

// The client echo shape proven by tests/responses-delta-lane-e2e-9382.test.ts:
// the record-time citation tag + the reply text + the reply-end wire anchor the
// probe forks at, then the new tail.
function echoInput(resRid: number, replyText: string, tail: string): unknown[] {
    return [
        { role: "user", content: "hello PREFIX" },
        { role: "assistant", content: acpTag(indexToRef(resRid), 1, "assistant", undefined, "res") + "\n" + replyText + renderAnchorTag(resRid) },
        { role: "user", content: tail },
    ];
}

test("#9392 e2e: a rejected CONTINUE self-heals in-request — one full CREATE resend, the client sees the accepted stream", { timeout: 60000 }, async () => {
    const f = await fixture([
        { status: 200, contentType: "text/event-stream", body: sseDone("resp_turn1", "ok one") },
        sglang404("resp_turn1"),
        { status: 200, contentType: "text/event-stream", body: sseDone("resp_turn2", "ok two") },
    ]);
    try {
        // Turn 1: plain CREATE with the full conversation.
        const r1 = await f.post({ model: "gpt-test", stream: true, input: [{ role: "user", content: "hello PREFIX" }] });
        assert.equal(r1.status, 200, `turn 1 failed: ${r1.text.slice(0, 300)}`);
        assert.ok(r1.text.includes("ok one"), "turn 1 streamed the upstream text");

        // The wire tail is PERSISTED (#9392: session_ext, not memory) — a bili
        // restart keeps it, and the next turn's CONTINUE references it.
        const tail = getStore()?.getSessionExt(f.sid, RESPONSES_WIRE_TAIL_KEY) as { tail?: string } | undefined;
        assert.equal(tail?.tail, "resp_turn1", "turn 1 persisted the observed wire response id");

        // Turn 2: the client echoes the booked reply WITH its anchor and appends
        // a new tail — the delta lane CONTINUEs on the persisted reference, and
        // the mock upstream rejects the dead chain (the sglang 404 shape).
        const resRid = f.bookedResRid();
        const r2 = await f.post({ model: "gpt-test", stream: true, input: echoInput(resRid, "ok one", "NEW TAIL DELTA") });
        assert.equal(r2.status, 200, `the self-heal must rescue the turn; got ${r2.status}: ${r2.text.slice(0, 300)}`);
        assert.ok(r2.text.includes("ok two"), "the client sees the re-anchored CREATE's stream");

        // Exactly three upstream calls: CREATE, rejected CONTINUE, CREATE retry.
        assert.equal(f.upstreamCalls.length, 3, `expected 3 upstream calls, got ${f.upstreamCalls.length}: ${f.upstreamCalls.map((c) => c.body.slice(0, 120))}`);
        const cont = JSON.parse(f.upstreamCalls[1].body) as { previous_response_id?: string };
        assert.equal(cont.previous_response_id, "resp_turn1", "the rejected call was the delta CONTINUE on the persisted reference");
        const retry = JSON.parse(f.upstreamCalls[2].body) as { previous_response_id?: string; input?: unknown[] };
        assert.equal(retry.previous_response_id, undefined, "the self-heal resend is a full CREATE — no wire reference");
        assert.ok(JSON.stringify(retry.input).includes("hello PREFIX"), "the CREATE re-uploads the full history");
        assert.ok(JSON.stringify(retry.input).includes("NEW TAIL DELTA"), "the CREATE carries the new tail");

        // The dead chain's id must not survive as the wire reference.
        const tailAfter = getStore()?.getSessionExt(f.sid, RESPONSES_WIRE_TAIL_KEY) as { tail?: string } | undefined;
        assert.notEqual(tailAfter?.tail, "resp_turn1", "the rejected chain id is gone after the self-heal");
    } finally {
        await f.close();
    }
});

test("#9392 e2e: a second rejection passes through verbatim — one bounded attempt, no retry loop", { timeout: 60000 }, async () => {
    const f = await fixture([
        { status: 200, contentType: "text/event-stream", body: sseDone("resp_turn1", "ok one") },
        sglang404("resp_turn1"),
        sglang404("resp_reanchored"),
    ]);
    try {
        const r1 = await f.post({ model: "gpt-test", stream: true, input: [{ role: "user", content: "hello PREFIX" }] });
        assert.equal(r1.status, 200, `turn 1 failed: ${r1.text.slice(0, 300)}`);
        const resRid = f.bookedResRid();
        const r2 = await f.post({ model: "gpt-test", stream: true, input: echoInput(resRid, "ok one", "NEW TAIL DELTA") });
        assert.equal(r2.status, 404, "the turn surfaces the upstream rejection");
        assert.ok(r2.text.includes("resp_reanchored"), `the LATEST (second) rejection answers verbatim, not the first: ${r2.text.slice(0, 200)}`);
        // CREATE + CONTINUE + CREATE — exactly one self-heal attempt.
        assert.equal(f.upstreamCalls.length, 3, `exactly one self-heal attempt expected, got ${f.upstreamCalls.length}`);
    } finally {
        await f.close();
    }
});
