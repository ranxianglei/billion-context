// #8966 direction 1/4 regression guard (Reviewer A #5): drive a REAL streamed
// request end-to-end through startServer and assert the rid-anchored incremental
// lane actually fires - the integration gap that let the protocol=null bug ship.
//
// The unit suite (body-stream-e2e) calls streamReadBody/scanStreamed/
// probeStreamedBody directly against a Readable mock; it never drives the request
// handler, so a protocol-resolution regression (bodyBuffer placeholder length
// forcing protocol=null) is invisible to it. This test closes that gap:
//
//   turn 1 (plain)      records the conversation; the assistant reply carries a
//                       server res rid in the egress ledger.
//   turn 2 (gzip, streamed, >=1MiB) re-sends a CHURNED prefix plus the echoed res
//                       tag and a big tail. The incremental lane anchors on the
//                       rid (NEVER the byte prefix), so the forwarded upstream body
//                       must carry the LEDGER prefix and must NOT carry the churned
//                       prefix. A verbatim/legacy relay (the #1 bug) forwards the
//                       request bytes as-is => the churned prefix would be present.
import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

process.env.NODE_ENV = "test";

import { defaultConfig, acpTag, indexToRef } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

const MODEL = "claude-test";
const NL = String.fromCharCode(10);

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}
async function closeServer(server: http.Server): Promise<void> {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3000);
        server.close(() => { clearTimeout(t); resolve(); });
    });
}

function flowRids(dbPath: string, sessionId: string): number[] {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        const rows = db.prepare(
            "SELECT rid, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq",
        ).all(sessionId) as Array<{ rid: number | null; bytes: string | null }>;
        const rids: number[] = [];
        for (const r of rows) {
            let bytesId = "";
            try { bytesId = (JSON.parse(r.bytes ?? "{}") as { id?: string }).id ?? ""; } catch { /* system row */ }
            if (/^r[0-9]+$/.test(bytesId)) rids.push(Number(bytesId.slice(1)));
        }
        return rids;
    } finally { db.close(); }
}

// Post a JSON body, gzip-compressed, with an explicit content-length. The body is
// padded with high-entropy base64 so the COMPRESSED size also clears the 1 MiB
// streaming floor (compressible padding would compress below it and skip the gate).
function postGzip(base: string, path: string, session: string, body: unknown): Promise<{ status: number; text: string }> {
    const json = Buffer.from(JSON.stringify(body), "utf8");
    const gz = gzipSync(json);
    return new Promise((resolve, reject) => {
        const req = http.request(base + path, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: "Bearer k",
                "x-acp-session": session,
                "content-encoding": "gzip",
                "content-length": String(gz.length),
            },
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        req.end(gz);
    });
}

test("#8966 streaming integration: gzip streamed turn arms the incremental lane (ledger prefix, not churned prefix)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stream-int-"));
    const dbPath = join(dir, "sessions", "index.db");
    const XDG_KEYS = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;
    const savedXdg = XDG_KEYS.map((k) => process.env[k]);
    for (const key of XDG_KEYS) process.env[key] = dir;
    const savedUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "full";
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });

    const seen: Array<{ path: string; body: string }> = [];
    let srv: http.Server | undefined;
    let upstream: http.Server | undefined;
    let store: SessionStore | undefined;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const pathname = new URL(req.url ?? "/", "http://x").pathname;
                seen.push({ path: pathname, body: raw });
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: "msg_test", type: "message", role: "assistant", model: MODEL,
                    content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
                    usage: { input_tokens: 10, output_tokens: 3 },
                }));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const llmUrl = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: { [llmUrl]: { models: { [MODEL]: { context: 2_000_000 } } } },
            modelContextLimit: 2_000_000, kernelConfig: defaultConfig(2_000_000),
            compress: { injectTool: false, injectNudge: false },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: true, debug: true, passthrough: false, autoUpdate: false,
            compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
            autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        srv = await startServer(opts);
        await listen(srv);
        const base = "http://127.0.0.1:" + (srv.address() as { port: number }).port;
        const session = "stream-int-" + randomUUID().slice(0, 8);

        // turn 1 (plain): record the conversation, capture the assistant res rid.
        const u1Ledger = { role: "user", content: [{ type: "text", text: "LEDGER-PREFIX-U1-MARKER" }] };
        let r = await fetch(base + "/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer k", "x-acp-session": session },
            body: JSON.stringify({ model: MODEL, max_tokens: 1024, messages: [u1Ledger] }),
            signal: AbortSignal.timeout(30_000),
        }).then(async (x) => ({ status: x.status, text: await x.text() }));
        assert.equal(r.status, 200, "turn1: " + r.status + " " + r.text.slice(0, 200));
        const rids = flowRids(dbPath, session);
        assert.ok(rids.length > 0, "turn1 recorded no res rid in ledger; logs=" + JSON.stringify(logs.slice(-8)));
        const a1rid = rids[rids.length - 1];

        // turn 2 (gzip, streamed): churned prefix + echoed res tag + high-entropy tail.
        const pad = randomBytes(1_500_000).toString("base64");
        const u1Churned = { role: "user", content: [{ type: "text", text: "CHURNED-PREFIX-U1-MARKER" }] };
        const tag = acpTag(indexToRef(a1rid), 3, "text", undefined, "res");
        const a1Tagged = { role: "assistant", content: [{ type: "text", text: tag + NL + "ok" }] };
        const u2Big = { role: "user", content: [{ type: "text", text: "U2TAILMARKER " + pad }] };
        seen.length = 0;
        r = await postGzip(base, "/v1/messages", session, { model: MODEL, max_tokens: 1024, messages: [u1Churned, a1Tagged, u2Big] });
        assert.equal(r.status, 200, "turn2: " + r.status + " " + r.text.slice(0, 300));
        const up = seen.filter((s) => s.path === "/v1/messages").pop();
        assert.ok(up, "no turn-2 upstream body captured");
        const fwd = up!.body;
        const hasLedger = fwd.includes("LEDGER-PREFIX-U1-MARKER");
        const hasChurned = fwd.includes("CHURNED-PREFIX-U1-MARKER");
        const hasTail = fwd.includes("U2TAILMARKER");
        const incrLogs = JSON.stringify(logs.filter((m) => /8966|incr|anchor|stream/i.test(m)).slice(-8));
        assert.ok(hasTail, "tail not decoded; fwd head=" + fwd.slice(0, 200) + " logs=" + incrLogs);
        assert.ok(!hasChurned, "churned prefix leaked => incremental lane did NOT fire (verbatim/legacy relay); logs=" + JSON.stringify(logs.slice(-12)));
        assert.ok(hasLedger, "ledger prefix absent from forwarded body; hasLedger=" + hasLedger + " hasChurned=" + hasChurned);
    } finally {
        if (srv) await closeServer(srv);
        if (upstream) await closeServer(upstream);
        store?.closeQuietly?.();
        XDG_KEYS.forEach((k, i) => {
            const v = savedXdg[i];
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        });
        if (savedUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = savedUnified;
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
        setLogCapture(null);
        rmSync(dir, { recursive: true, force: true });
    }
});
