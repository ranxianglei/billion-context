// #8100 — the egress_debug ids plane must observe the BODY msgid channel
// (`biliMsgIds`, MSG_IDS_BODY_FIELD). The field is stripped from the outbound
// body during prepare (never forwarded upstream), so the relay can never
// regex it out of the wire — handle.ts hands the inbound count over via
// Prepared.inboundBodyMsgIdsCount. This test sends a request WITH the body
// msgid field and asserts the ids plane records the count; a request WITHOUT
// the field must leave the key absent (a header-only client is observed on
// its header channel instead).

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
import { setLogCapture } from "../src/logger.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

test("issue 8100: egress_debug ids plane observes the body.biliMsgIds channel", async () => {
    const dir = mkdtempSync(join(tmpdir(), "issue8100-egdebug-"));
    test.after(() => {
        _resetStoreForTest();
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    setLogCapture(() => undefined);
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
                    choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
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
        const biliUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

        const post = (body: Record<string, unknown>, sid: string) =>
            fetch(`${biliUrl}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": sid },
                body: JSON.stringify(body),
            }).then(async (r) => ({ status: r.status, body: await r.text() }));

        // 1. Request WITH the body msgid field (3 ids for 3 messages).
        const r1 = await post({
            model: MODEL, stream: false,
            messages: [
                { role: "user", content: "hello" },
                { role: "assistant", content: "hi there" },
                { role: "user", content: "again" },
            ],
            biliMsgIds: ["m1", "m2", "m3"],
        }, "sid-body");
        assert.equal(r1.status, 200, `body-msgid request must succeed (got ${r1.status}: ${r1.body.slice(0, 200)})`);

        // 2. Request WITHOUT the body msgid field (header-only client).
        const r2 = await post({
            model: MODEL, stream: false,
            messages: [
                { role: "user", content: "hello" },
            ],
        }, "sid-nobody");
        assert.equal(r2.status, 200, `no-body-msgid request must succeed (got ${r2.status}: ${r2.body.slice(0, 200)})`);

        // 3. Verify the egress_debug ids plane.
        const db = new DatabaseSync(join(dir, "sessions", "index.db"), { readOnly: true });
        try {
            const rows = (db.prepare("SELECT session_id, ids FROM egress_debug WHERE session_id IN (?, ?) ORDER BY session_id, id").all("sid-body", "sid-nobody") as { session_id: string; ids: string }[]).map((r) => ({ sid: r.session_id, ids: JSON.parse(r.ids) as Record<string, unknown> }));
            const bodyRows = rows.filter((r) => r.sid === "sid-body");
            const noBodyRows = rows.filter((r) => r.sid === "sid-nobody");
            assert.ok(bodyRows.length >= 1, `egress_debug recorded the body-msgid turn (got ${bodyRows.length} rows)`);
            assert.ok(noBodyRows.length >= 1, `egress_debug recorded the no-body-msgid turn (got ${noBodyRows.length} rows)`);
            // The body-msgid turn must carry body.biliMsgIds = 3.
            assert.ok(bodyRows.some((r) => r.ids["body.biliMsgIds"] === 3), `body-msgid turn must record body.biliMsgIds=3 (got ${JSON.stringify(bodyRows.map((r) => r.ids))})`);
            // The no-body-msgid turn must NOT carry body.biliMsgIds.
            assert.ok(noBodyRows.every((r) => r.ids["body.biliMsgIds"] === undefined), `no-body-msgid turn must NOT record body.biliMsgIds (got ${JSON.stringify(noBodyRows.map((r) => r.ids))})`);
        } finally {
            db.close();
        }
    } finally {
        if (upstream) { upstream.close(); await once(upstream, "close").catch(() => undefined); }
        if (srv) { srv.close(); await once(srv, "close").catch(() => undefined); }
    }
});
