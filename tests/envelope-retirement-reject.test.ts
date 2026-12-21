// Integration: the x-bili-env envelope RETIREMENT assertion actually fires in
// the live request path. A request still carrying the envelope — an envelope
// body field (x_bili_env) or an echoed envelope-only header (x-bili-ack) — is
// rejected with a hard 400 naming the retired protocol, BEFORE the
// envelope/egress pipeline runs. Envelope-free traffic is NOT rejected. This
// complements the pure-function unit suite (envelope-retirement.test.ts) by
// proving the handle.ts wiring rejects end-to-end (#3617 both directions).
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

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

test("envelope retirement: live server rejects envelope requests and passes envelope-free ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-retire-"));
    test.after(() => {
        _resetStoreForTest();
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        upstream = http.createServer((req, res) => {
            req.on("data", () => undefined);
            req.on("end", () => {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: "chatcmpl-test", object: "chat.completion", model: MODEL,
                    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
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
        const post = async (headers: Record<string, string>, body: Record<string, unknown>): Promise<{ status: number; text: string }> => {
            const resp = await fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            });
            return { status: resp.status, text: await resp.text() };
        };
        const isRetirementReject = (r: { status: number; text: string }): boolean =>
            r.status === 400 && /has been retired/.test(r.text);

        // (1) envelope BODY field → hard 400, named as retired.
        const bodyResp = await post(
            { "x-bili-plugin": "pi", "x-acp-session": "conv-retire-body" },
            { model: MODEL, stream: false, x_bili_env: { v: 1, cmd: "create", entries: [] } },
        );
        assert.ok(isRetirementReject(bodyResp), `envelope-body request must be rejected as retired, got ${bodyResp.status}: ${bodyResp.text}`);

        // (2) echoed envelope-only RESPONSE header (x-bili-ack) → hard 400, retired.
        const hdrResp = await post(
            { "x-bili-plugin": "pi", "x-acp-session": "conv-retire-hdr", "x-bili-ack": "3" },
            { model: MODEL, stream: false, messages: [{ role: "user", content: "hi" }] },
        );
        assert.ok(isRetirementReject(hdrResp), `envelope-header request must be rejected as retired, got ${hdrResp.status}: ${hdrResp.text}`);

        // (3) envelope-FREE traffic is NOT retirement-rejected (the gate does
        // not over-fire on the plain proxy path).
        const cleanResp = await post(
            { "x-acp-session": "conv-retire-clean" },
            { model: MODEL, stream: false, messages: [{ role: "user", content: "hi" }] },
        );
        assert.ok(!isRetirementReject(cleanResp), `envelope-free request must NOT be retirement-rejected, got ${cleanResp.status}: ${cleanResp.text}`);
    } finally {
        srv?.close();
        upstream?.close();
    }
});
