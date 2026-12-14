// dog/billion-context#19 regression — an x-bili-env minimal-body turn must
// forward a NON-EMPTY conversation array to the upstream on EVERY lane. The
// envelope create ships only {model, x_bili_env} (owner ruling 2026-11-30);
// the lane splices the envelope entries into the vendor conversation field,
// rebuilds, and forwards. If the rebuild drops the spliced conversation the
// strict upstream 4xx (sglang: "messages: Field required") and the client
// retries into a stuck loop. envelope-e2e.test.ts asserts the LEDGER but its
// fake upstream 200s unconditionally, so a dropped forwarded conversation is
// invisible there — this test captures the ACTUAL forwarded body per lane.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

const mbody = (env: Record<string, unknown>) => ({ model: MODEL, stream: false, x_bili_env: env });

test("envelope create forwards a non-empty conversation on every lane (#19)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-fwd-"));
    test.after(() => {
        _resetStoreForTest();
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    const captured: Array<{ path: string; body: Record<string, unknown> }> = [];
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        upstream = http.createServer((req, res) => {
            let data = "";
            req.on("data", (c) => { data += c; });
            req.on("end", () => {
                try { captured.push({ path: req.url ?? "", body: JSON.parse(data) as Record<string, unknown> }); } catch { /* non-JSON body */ }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: "chatcmpl-test", object: "chat.completion", model: MODEL,
                    choices: [{ index: 0, message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                }));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: { [llmUrl]: { models: { [MODEL]: { context: 400_000 } } } },
            modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
            compress: { injectTool: false, injectNudge: false },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: true, debug: true, passthrough: false, autoUpdate: false,
            compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
            autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        srv = await startServer(opts);
        await listen(srv);
        const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        const post = async (path: string, sid: string, body: Record<string, unknown>): Promise<{ status: number; text: string }> => {
            const resp = await fetch(`${base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            });
            return { status: resp.status, text: await resp.text() };
        };
        // One fresh-session create per lane; each must forward a non-empty
        // conversation array under that lane's vendor field.
        const lanes: Array<{ path: string; sid: string; key: string; wire: "openai" | "anthropic" | "responses" | "google" }> = [
            { path: "/v1/chat/completions", sid: "fwd-openai", key: "messages", wire: "openai" },
            { path: "/v1/messages", sid: "fwd-anthropic", key: "messages", wire: "anthropic" },
            { path: "/v1/responses", sid: "fwd-responses", key: "input", wire: "responses" },
            { path: `/v1beta/models/${MODEL}:generateContent`, sid: "fwd-google", key: "contents", wire: "google" },
        ];
        // Entries must ride the TARGET lane's own wire shape (assertLaneWireEntry,
        // src/server/envelope.ts): a Google contents item carries `parts`, the
        // other three lanes carry `content`. One shape for all four 400s google.
        const laneEntry = (wire: string) => wire === "google"
            ? { id: "u1", msg: { role: "user", parts: [{ text: "hello" }] } }
            : { id: "u1", msg: { role: "user", content: "hello" } };
        for (const lane of lanes) {
            captured.length = 0;
            const r = await post(lane.path, lane.sid, mbody({ v: 1, cmd: "create", entries: [laneEntry(lane.wire)] }));
            assert.equal(r.status, 200, `create on ${lane.path} must succeed (got ${r.status}: ${r.text.slice(0, 300)})`);
            const fwd = captured[captured.length - 1];
            assert.ok(fwd, `the upstream saw a forwarded request for ${lane.path}`);
            const conv = fwd.body[lane.key];
            assert.ok(Array.isArray(conv) && conv.length > 0,
                `${lane.path} forwarded body must carry a non-empty \`${lane.key}\` (got keys=${JSON.stringify(Object.keys(fwd.body))} body=${JSON.stringify(fwd.body).slice(0, 400)})`);
        }
        const transformFail = logs.filter((l) => l.includes("kernel transform failed"));
        assert.equal(transformFail.length, 0, `no lane may degrade to 'kernel transform failed … forwarding unchanged' (got ${JSON.stringify(transformFail.slice(0, 3))})`);
    } finally {
        const closeQuiet = async (s: http.Server): Promise<void> => {
            s.closeAllConnections?.();
            await Promise.race([s.close(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
        };
        if (srv) await closeQuiet(srv);
        if (upstream) await closeQuiet(upstream);
    }
});