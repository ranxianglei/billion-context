// #8784: the server-side overflow refold (#1195 in-request rescue) must survive
// an ENVELOPE create session. The refold hook re-runs prepare+preflight within
// the SAME request under the window the upstream STATED, folding the oversized
// first turn below the real ceiling and re-sending it — the client sees the
// retry's 200, never the 400. But the refold re-prepare runs through
// runPreparedPipeline, which (before the fix) never marked the re-run as a
// server-side re-prepare. The envelope was captured (and stripped from the
// shared body) on the FIRST prepare; without the re-prepare mark the re-run
// does NOT re-inject it, so the lane re-prepares an envelope-less, message-less
// body and the turn dies instead of folding — relay swallows the fault and the
// client eats the original overflow 400. The first message that needs folding
// can then NEVER ship.
//
// This file pins the contract end-to-end on the openai lane (the lane the
// envelope e2e + recordEgressTurn path is proven on): a create-envelope
// session whose first turn is oversized gets rescued IN-REQUEST — the re-sent
// body carries the fold summary AND the client's own entry ids (the envelope
// was re-injected, not re-derived to h_ hashes), and the client sees 200.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

const MODEL = "gpt-test";
process.env.NODE_ENV = "test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1"; // mixed egress/legacy control DB

// A STATED-window overflow (the cleaner #1195 path: rejection.window drives the
// refold target instead of the numberless payload-estimate arm).
const OVERFLOW_BODY = JSON.stringify({
    error: {
        code: "context_length_exceeded",
        message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 13000 tokens.",
    },
});

const SUMMARY_TEXT =
    "PREFLIGHT SUMMARY: the segment covered a multi-step debugging session. Key decisions: chose the preflight approach over lossy truncation because the payload must stay coherent. Files touched: src/a.ts:10, src/b.ts:20. Outcome: fixed and verified by tests.";

// The summary side-call is NON-STREAMING; the OpenAI lane reads the text from
// choices[0].message.content (preflight.ts extractSummaryText).
function summaryJson(): string {
    return JSON.stringify({
        id: "msg_summary",
        object: "chat.completion",
        model: MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: SUMMARY_TEXT }, finish_reason: "stop" }],
        usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 },
    });
}

// The OpenAI-lane streaming success reply (the re-sent folded turn). The proxy
// relays it to the client; usage rides the terminal chunk.
function okOpenAiSse(): string {
    return (
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5000, completion_tokens: 3, total_tokens: 5003 } })}\n\n` +
        `data: [DONE]\n\n`
    );
}

// A create envelope carrying a foldable branch: 12 sizeable entries. The first
// prepare records them (non-empty ledger); the refold re-prepare must re-inject
// this SAME envelope to fold + re-pin the client ids.
const entry = (id: string, role: "user" | "assistant", text: string) => ({ id, msg: { role, content: text } });
function bigCreateEntries(): Array<{ id: string; msg: { role: string; content: string } }> {
    const entries: Array<{ id: string; msg: { role: string; content: string } }> = [];
    for (let i = 0; i < 12; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        entries.push({ id: `e${i}`, msg: { role, content: `Entry ${i} of the long branch. ` + `MARKER_${i}_content_`.repeat(250) } });
    }
    return entries;
}

test("e2e #8784: an oversized create-envelope turn is refolded in-request — envelope re-injected, client ids preserved, client sees 200", async () => {
    const dir = mkdtempSync(join(tmpdir(), "issue8784-refold-"));
    test.after(() => {
        _resetStoreForTest(); // close the index.db handle BEFORE rmSync
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";

    let streamingCall = 0;
    let summaryCalls = 0;
    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            bodies.push(raw);
            let parsed: { stream?: boolean; x_bili_env?: unknown } = {};
            try {
                parsed = JSON.parse(raw);
            } catch {
                parsed = {};
            }
            if (parsed.stream === false) {
                // the preflight fold's summary side-call
                summaryCalls += 1;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(summaryJson());
                return;
            }
            if (streamingCall === 0) {
                // first send of the oversized turn → the stated-window overflow
                res.writeHead(400, { "content-type": "application/json" });
                res.end(OVERFLOW_BODY);
            } else {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.end(okOpenAiSse());
            }
            streamingCall += 1;
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);

        // Declared window far above the payload: preflight skips the first turn
        // (nothing over 100K), the gateway 400s the RAW body anyway (its real
        // ceiling is 8192 — stated), and the rescue must come from the
        // recognized error: refold under the STATED window folds the branch and
        // re-sends within the same request.
        const opts: ProxyOptions = {
            port: 0,
            host: "127.0.0.1",
            upstream: llmUrl,
            routes: { [llmUrl]: { models: { [MODEL]: { context: 100_000 } } } },
            modelContextLimit: 100_000,
            kernelConfig: defaultConfig(100_000),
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
        };
        srv = await startServer(opts);
        await once(srv, "listening");
        const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        const SID = "conv-8784-refold";

        const post = async (body: Record<string, unknown>): Promise<{ status: number; header: (n: string) => string | null; body: string }> => {
            const resp = await fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": SID },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            });
            const text = await resp.text();
            const h = new Map([...resp.headers].map(([k, v]) => [k.toLowerCase(), v]));
            return { status: resp.status, header: (n) => h.get(n) ?? null, body: text };
        };
        const settle = async (): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "flush landed");
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "flush settled");
        };
        const dbPath = join(dir, "sessions", "index.db");
        const stateMsgids = (): string[] => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return (db.prepare("SELECT msgid FROM egress_state WHERE session_id = ? ORDER BY rid").all(SID) as { msgid: string }[]).map((r) => r.msgid);
            } finally {
                db.close();
            }
        };

        // The oversized create-envelope turn. stream:true so the summary
        // side-call (stream:false) is unambiguous; the first send 400s, the
        // refold must fold + re-send within this request.
        const body = { model: MODEL, stream: true, x_bili_env: { v: 1, cmd: "create", entries: bigCreateEntries() } };
        const r1 = await post(body);

        assert.equal(r1.status, 200, `#8784: the oversized create-envelope turn must be refolded in-request, not surfaced as the 400 (got ${r1.status}: ${r1.body.slice(0, 300)})`);
        assert.equal(r1.header("content-type"), "text/event-stream", "the retry's SSE is what the client sees");
        assert.ok(summaryCalls >= 1, "the rescue ran a preflight fold");

        // The re-sent body is the LAST streamed body (the one that got the 200).
        const lastStreamed = [...bodies].reverse().find((b) => {
            try {
                return JSON.parse(b).stream === true;
            } catch {
                return false;
            }
        });
        assert.ok(lastStreamed !== undefined, "a streamed re-send was captured");
        assert.ok(lastStreamed!.includes(SUMMARY_TEXT), "the re-sent body carries the fold summary");

        // The envelope was re-injected on the re-prepare: the ledger holds the
        // CLIENT's entry ids, never hash-derived h_ ids. The fold (window 8192 is
        // tight) merges most of the branch into summary carriers, so we assert the
        // identity channel survived — at least one client entry id is still in the
        // ledger and NO h_ hash id ever appeared (the pre-fix re-run lost the
        // envelope and faulted on the missing client id channel instead).
        await settle();
        const ids = stateMsgids();
        assert.ok(!ids.some((m) => m.startsWith("h_")), `a re-injected-envelope session has no hash ids (got ${JSON.stringify(ids)})`);
        assert.ok(bigCreateEntries().some((e) => ids.includes(e.id)), `the ledger holds at least one client entry id after the refold (got ${JSON.stringify(ids)})`);

        // REVERSE GUARD (the fix threads isReprepare, which skips the create
        // fence — prove that skip stays a SERVER-side re-prepare privilege). The
        // ledger is now non-empty, so a genuine CLIENT re-sending a create is
        // still the fenced re-seed the 2026-12-15 ruling seals off: hard 400
        // envelope_create_not_first, nothing recorded.
        const r2 = await post({ model: MODEL, stream: true, x_bili_env: { v: 1, cmd: "create", entries: [entry("z1", "user", "re-seed attempt")] } });
        assert.equal(r2.status, 400, `a client create on the now-spent ledger must stay fenced (got ${r2.status}: ${r2.body.slice(0, 200)})`);
        assert.equal(r2.header("x-bili-env-fault"), "envelope_create_not_first", `the create fence still fires for a genuine client re-send (body=${r2.body.slice(0, 300)})`);
        await settle();
        const ids2 = stateMsgids();
        assert.ok(!ids2.includes("z1"), `the fenced re-seed records nothing (got ${JSON.stringify(ids2)})`);
    } finally {
        if (srv) {
            srv.close();
            srv.closeIdleConnections?.();
            await once(srv, "close");
        }
        upstream.close();
        upstream.closeIdleConnections?.();
        await once(upstream, "close");
    }
});
