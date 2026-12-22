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
import { createSession } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function parseV1SseParts(sse: string): Array<Record<string, unknown>> {
    const parts: Array<Record<string, unknown>> = [];
    for (const line of sse.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        const parsed = JSON.parse(raw) as { response?: { candidates?: Array<{ content?: { parts?: Array<Record<string, unknown>> } }> } };
        const candParts = parsed.response?.candidates?.[0]?.content?.parts;
        if (Array.isArray(candParts)) parts.push(...candParts);
    }
    return parts;
}

test("createHandoffReply suppressWireTags disables mintEarly, citation, and anchorTag while still booking res rows in egress_state", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-issue9088-reply-unit-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    const prevEnv = {
        BILI_CONFIG_FILE: process.env.BILI_CONFIG_FILE,
        BILI_STORAGE_UNIFIED: process.env.BILI_STORAGE_UNIFIED,
        BILI_TEST_FORCE_FULL_DDL: process.env.BILI_TEST_FORCE_FULL_DDL,
        BILI_ROLLOUT_EGRESS_PLANE: process.env.BILI_ROLLOUT_EGRESS_PLANE,
        BILI_PERSIST_ZSTD: process.env.BILI_PERSIST_ZSTD,
    };
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_PERSIST_ZSTD = "0";

    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    try {
        const st = store.egressOpLogStore()!;
        const seedSession = (sid: string) => {
            const session = createSession(sid, { protocol: "google" });
            session.stats.requests = 1;
            recordEgressTurn({
                store: st,
                sessionId: sid,
                prev: undefined,
                conversation: [{ id: "", role: "user", contentType: "text", text: "hello" }],
                systemText: "SYS",
                nowMs: 1000,
            });
            return session;
        };

        // Suppressed mode (v1internal): wire getters return null, save() still books res row.
        const suppressedSession = seedSession("sess-9088-suppressed");
        const suppressed = createHandoffReply(suppressedSession, () => true, "google", undefined, { suppressWireTags: true });
        suppressed.setText("text_0", "clean answer");
        assert.equal(suppressed.mintEarly("text_0"), null, "mintEarly must return null when suppressWireTags is true");
        suppressed.save();
        assert.equal(suppressed.citation(), null, "citation must return null when suppressWireTags is true");
        assert.equal(suppressed.anchorTag(), null, "anchorTag must return null when suppressWireTags is true");
        const suppressedRows = st.egressStateView("sess-9088-suppressed");
        assert.ok(suppressedRows.some((r) => r.direction === "res"), "reply.save() must still book res row into egress_state");

        // Default mode (non-v1internal): wire getters still emit res citation + anchor tags.
        const normalSession = seedSession("sess-9088-normal");
        const normal = createHandoffReply(normalSession, () => true, "google");
        normal.setText("text_0", "tagged answer");
        const early = normal.mintEarly("text_0");
        assert.ok(early !== null && early.includes("\x3cacp"), "default mode keeps mintEarly res citation tag");
        normal.save();
        assert.ok(normal.citation()?.includes("\x3cacp"), "default mode keeps citation tag");
        assert.ok(normal.anchorTag()?.includes("\x3cbili-anchor"), "default mode keeps anchorTag");
    } finally {
        store.closeQuietly();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

test("v1internal suppresses res citation tags and bili-anchor across SSE, tool-call-only, non-SSE JSON, and non-injected pass while native Google keeps them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-issue9088-v1internal-e2e-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    const savedEnv: Record<string, string | undefined> = {};
    for (const k of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_CONFIG_FILE", "BILI_STORAGE_UNIFIED", "BILI_TEST_FORCE_FULL_DDL", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_PERSIST_ZSTD"]) {
        savedEnv[k] = process.env[k];
    }
    for (const k of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[k] = dir;
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_PERSIST_ZSTD = "0";

    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);

        let callNum = 0;
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                callNum++;
                const isV1 = (req.url ?? "").includes("/v1internal:");
                const isStream = (req.url ?? "").includes("streamGenerateContent");
                const wrap = (innerResp: Record<string, unknown>) => isV1 ? { response: innerResp, traceId: `trace-${callNum}`, metadata: {} } : innerResp;

                if (!isStream) {
                    res.writeHead(200, { "content-type": "application/json" });
                    res.end(JSON.stringify(wrap({
                        candidates: [{
                            content: { role: "model", parts: [{ text: "non-stream clean answer" }] },
                            finishReason: "STOP",
                        }],
                        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 },
                    })));
                    return;
                }

                res.writeHead(200, { "content-type": "text/event-stream" });
                let parts: Array<Record<string, unknown>>;
                if (callNum === 1) {
                    parts = [
                        { thought: true, text: "thinking turn 1", thoughtSignature: "SIG-T1" },
                        { text: "Checking file A now." },
                        { functionCall: { name: "read_file", id: "call_1", args: { path: "a.ts" } }, thoughtSignature: "SIG-FC1" },
                    ];
                } else if (callNum === 2) {
                    // Tool-call-only turn: no visible text part.
                    parts = [
                        { thought: true, text: "thinking turn 2", thoughtSignature: "SIG-T2" },
                        { functionCall: { name: "read_file", id: "call_2", args: { path: "b.ts" } }, thoughtSignature: "SIG-FC2" },
                    ];
                } else {
                    parts = [{ text: `reply-${callNum}` }];
                }
                const frame = wrap({
                    candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 100 + callNum * 50, candidatesTokenCount: 20, totalTokenCount: 120 + callNum * 50 },
                });
                res.end(`data: ${JSON.stringify(frame)}\n\n`);
            });
        });
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: { [llmUrl]: { models: { "gemini-2.5-pro": { context: 300_000 } } } },
            modelContextLimit: 300_000, kernelConfig: defaultConfig(300_000),
            compress: { injectTool: true, injectNudge: false },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: true, debug: true, passthrough: false, autoUpdate: false,
            compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
            autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        srv = await startServer(opts);
        await listen(srv);
        const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        const v1StreamUrl = `${base}/bili/${llmUrl}/v1internal:streamGenerateContent?alt=sse`;
        const v1JsonUrl = `${base}/bili/${llmUrl}/v1internal:generateContent`;
        const convId = "11111111-2222-4333-8444-555555555555";
        const mkV1Body = (contents: unknown[], reqSeq: number, cid = convId) => JSON.stringify({
            project: "proj-test",
            model: "gemini-2.5-pro",
            requestId: `agent/2026-12-22T00:00:0${reqSeq}Z/${cid}/${cid}`,
            userAgent: "antigravity",
            requestType: "agent",
            request: {
                sessionId: "-3750763034362895579",
                systemInstruction: { parts: [{ text: `system prompt\n<user_information>\nConversation ID: ${cid}\n</user_information>` }] },
                contents,
            },
        });

        const history: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
            { role: "user", parts: [{ text: "inspect a.ts and b.ts" }] },
        ];

        // Turn 1: text + signed functionCall
        const r1 = await fetch(v1StreamUrl, { method: "POST", headers: { "content-type": "application/json" }, body: mkV1Body(history, 1), signal: AbortSignal.timeout(30_000) });
        const sse1 = await r1.text();
        assert.equal(r1.status, 200, `Turn 1 status ${r1.status}: ${sse1}`);
        assert.equal(sse1.includes("\x3cacp"), false, `v1internal Turn 1 SSE leaked <acp tag: ${sse1}`);
        assert.equal(sse1.includes("\x3cbili-anchor"), false, `v1internal Turn 1 SSE leaked <bili-anchor: ${sse1}`);
        const p1 = parseV1SseParts(sse1);
        assert.ok(p1.some((p) => p.text === "Checking file A now."));
        history.push({ role: "model", parts: p1 });
        history.push({ role: "user", parts: [{ functionResponse: { name: "read_file", id: "call_1", response: { output: "content A" } } }] });

        // Turn 2: tool-call-only model turn — must NOT inject synthetic text/anchor bubble
        const r2 = await fetch(v1StreamUrl, { method: "POST", headers: { "content-type": "application/json" }, body: mkV1Body(history, 2), signal: AbortSignal.timeout(30_000) });
        const sse2 = await r2.text();
        assert.equal(r2.status, 200, `Turn 2 status ${r2.status}: ${sse2}`);
        assert.equal(sse2.includes("\x3cacp"), false, `v1internal Turn 2 SSE leaked <acp tag: ${sse2}`);
        assert.equal(sse2.includes("\x3cbili-anchor"), false, `v1internal Turn 2 SSE leaked <bili-anchor: ${sse2}`);
        const p2 = parseV1SseParts(sse2);
        const nonThoughtTextP2 = p2.filter((p) => typeof p.text === "string" && p.thought !== true);
        assert.equal(nonThoughtTextP2.length, 0, `tool-call-only Turn 2 must emit zero text parts, got ${JSON.stringify(nonThoughtTextP2)}`);

        await new Promise((r) => setTimeout(r, 80));

        // Egress ledger booking remains active despite wire tag suppression.
        const db = new DatabaseSync(join(dir, "sessions", "index.db"), { readOnly: true });
        const resCount = db.prepare("SELECT count(*) AS cnt FROM egress_state WHERE session_id = ? AND direction = 'res'").get(convId) as { cnt: number };
        db.close();
        assert.ok(resCount.cnt >= 1, `expected reply.save() to persist res rows in egress_state, got ${resCount.cnt}`);

        // Non-streaming v1internal:generateContent also suppresses wire tags & anchor.
        const convJson = "22222222-3333-4444-8555-666666666666";
        const rJson = await fetch(v1JsonUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: mkV1Body([{ role: "user", parts: [{ text: "say hi" }] }], 1, convJson),
            signal: AbortSignal.timeout(30_000),
        });
        const jsonText = await rJson.text();
        assert.equal(rJson.status, 200, `v1internal JSON status ${rJson.status}: ${jsonText}`);
        assert.equal(jsonText.includes("\x3cacp"), false, `v1internal JSON leaked <acp tag: ${jsonText}`);
        assert.equal(jsonText.includes("\x3cbili-anchor"), false, `v1internal JSON leaked <bili-anchor: ${jsonText}`);
        assert.ok(jsonText.includes("non-stream clean answer"));

        // Non-injected (!useRewriter) v1internal streaming also suppresses wire tags & anchor.
        const srvNoInject = await startServer({ ...opts, compress: { injectTool: false, injectNudge: false } });
        await listen(srvNoInject);
        try {
            const noInjectBase = `http://127.0.0.1:${(srvNoInject.address() as { port: number }).port}`;
            const convNoInject = "33333333-4444-4555-8666-777777777777";
            const rNoInject = await fetch(`${noInjectBase}/bili/${llmUrl}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: mkV1Body([{ role: "user", parts: [{ text: "plain pass" }] }], 1, convNoInject),
                signal: AbortSignal.timeout(30_000),
            });
            const sseNoInject = await rNoInject.text();
            assert.equal(rNoInject.status, 200, `v1internal no-inject status ${rNoInject.status}: ${sseNoInject}`);
            assert.equal(sseNoInject.includes("\x3cacp"), false, `v1internal no-inject SSE leaked <acp tag: ${sseNoInject}`);
            assert.equal(sseNoInject.includes("\x3cbili-anchor"), false, `v1internal no-inject SSE leaked <bili-anchor: ${sseNoInject}`);
        } finally {
            srvNoInject.closeAllConnections?.();
            await new Promise<void>((resolve) => srvNoInject.close(() => resolve()));
        }

        // Negative gate: native non-v1internal Google SSE still emits res wire tags and anchor.
        const nativeUrl = `${base}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`;
        const rNative = await fetch(nativeUrl, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "native-google-res-tag-check" },
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: "sys" }] },
                contents: [{ role: "user", parts: [{ text: "hello native" }] }],
            }),
            signal: AbortSignal.timeout(30_000),
        });
        assert.equal(rNative.status, 200);
        const nativeSse = await rNative.text();
        assert.equal(nativeSse.includes("\x3cacp"), true, "native non-v1internal Google SSE must keep res citation tags");
        assert.equal(nativeSse.includes("\x3cbili-anchor"), true, "native non-v1internal Google SSE must keep wire anchor");
    } finally {
        store?.closeQuietly();
        srv?.closeAllConnections?.();
        await new Promise<void>((resolve) => { if (srv) srv.close(() => resolve()); else resolve(); });
        upstream?.closeAllConnections?.();
        await new Promise<void>((resolve) => { if (upstream) upstream.close(() => resolve()); else resolve(); });
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});
