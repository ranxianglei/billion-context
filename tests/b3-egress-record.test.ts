/** #6181 B3 (pure-chain continuation) × egress plane (PR #7857 review F2 →
 *  fix). The B3 fast path forwards the client's chained Responses round
 *  verbatim and skips prepareResponses — and with it the egress
 *  record/authority seam. A bare-string input on that path is NEW user
 *  content the provider keeps in its retained chain and the client may
 *  never resend; without the fix it is missing from the op log (the
 *  egress transcript, ruling 7439-5) forever. The fix composes an
 *  append-only core (flow view + this turn's fresh cores) and runs the
 *  shared record-only seam; it must:
 *    1. record the string input as exactly ONE new row (deterministic
 *       kernel id), preserving the system row and every prior row;
 *    2. leave the flow untouched for empty-continuation turns;
 *    3. be idempotent — an identical resend (the preflight re-prepare
 *       shape) finds the row already in the flow and records nothing;
 *    4. keep the fast path verbatim (previous_response_id + raw string
 *       input reach the upstream — #6181's whole point);
 *    5. be inert with the egress plane off (default). */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { type EgressViewRow } from "../src/storage/egress-state.ts";

const MODEL = "gpt-test";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function freshDir(): string {
    return mkdtempSync(join(tmpdir(), "b3-egress-record-"));
}

test("B3 × egress plane ON: a no-id turn hits the universal h_ gate and fails atomically (#8452; B3 id support deferred)", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const dir = freshDir();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                seen.push({ url: req.url ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: `resp-${seen.length}`, object: "response", status: "completed", model: MODEL,
                    output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
                    usage: { input_tokens: 10, output_tokens: 5 },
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
        const post = async (path: string, sessionId: string, body: Record<string, unknown>): Promise<{ status: number; body: string }> => {
            const resp = await fetch(`${base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "opencode", "x-acp-session": sessionId },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            });
            return { status: resp.status, body: await resp.text() };
        };
        const view = (): EgressViewRow[] => {
            const st = store!.egressOpLogStore();
            assert.ok(st, "the egress op-log store must exist (BILI_STORAGE_UNIFIED=full + plane on)");
            return st.egressStateView("b3-egress");
        };

        // #8452 (owner ruling 2026-12-09) made the h_ gate UNIVERSAL: any
        // self-generated content-hash (h_) id reaching an egress_flow write
        // fails the whole request — no exemptions, no silent skips. The B3
        // record-only path (string-input continuations off previous_response_id)
        // carries no wire ids, so the kernel mints h_ ids for it — which the
        // universal gate now rejects. Teaching B3 rounds to carry host ids
        // ("没有的客户端 后面想办法搞") is deferred; until then a no-id B3
        // turn fails loudly (400 + x-bili-env-fault) instead of silently
        // logging h_ rows. These assertions pin exactly that.

        // 1. Bootstrap: a FULL-form plugin-lane Responses turn with NO wire
        //    ids — rejected by the universal gate, atomically (nothing lands).
        const r1 = await post("/v1/responses", "b3-egress", {
            model: MODEL, stream: false, instructions: "you are terse",
            input: [{ type: "message", role: "user", content: "first" }],
        });
        assert.equal(r1.status, 400, `a no-id bootstrap must hit the universal h_ gate (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        const v1 = view();
        assert.ok(
            !v1.some((r) => typeof r.msgid === "string" && r.msgid.startsWith("h_")),
            `the rejected bootstrap must leave no h_ row in the flow (atomic zero-write) — got: ${JSON.stringify(v1)}`,
        );

        // 2. B3 round with a BARE-STRING input (the #6181 fast-path shape) —
        //    no wire ids either, so the universal gate rejects it the same
        //    way. The verbatim-forward contract (#6181) still holds for
        //    clients that DO carry host ids; a no-id turn simply cannot
        //    record until B3 id support lands.
        const r2 = await post("/v1/responses", "b3-egress", {
            model: MODEL, stream: false, previous_response_id: "resp-1", input: "hello continuation",
        });
        assert.equal(r2.status, 400, `a no-id B3 string turn must hit the universal h_ gate (got ${r2.status}: ${r2.body.slice(0, 200)})`);
        assert.deepEqual(
            v3rows(view()), v3rows(v1),
            "the rejected B3 turn must record nothing (atomic zero-write)",
        );
    } finally {
        await srv?.close();
        await upstream?.close();
        _resetStoreForTest();
    }
});

function v3rows(rows: EgressViewRow[]): Array<string> {
    return rows.map((r) => `${r.msgid}|${r.type}|${r.role}|${r.bytes ?? ""}`);
}

test("B3 × egress plane OFF (explicitly disabled — default flipped ON by #8452): the fast path is untouched, no op-log rows", async () => {
    // #8452 flipped egressPlane DEFAULT-ON, so "unset" no longer means off —
    // pin it off explicitly to keep testing the inert fast path.
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const dir = freshDir();
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                seen.push({ url: req.url ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    id: `resp-${seen.length}`, object: "response", status: "completed", model: MODEL,
                    output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
                    usage: { input_tokens: 10, output_tokens: 5 },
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
        const resp = await fetch(`${base}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "opencode", "x-acp-session": "b3-off" },
            body: JSON.stringify({ model: MODEL, stream: false, previous_response_id: "resp-9", input: "off-string" }),
            signal: AbortSignal.timeout(30_000),
        });
        assert.equal(resp.status, 200, `B3 turn (plane off) must succeed (got ${resp.status}: ${(await resp.text()).slice(0, 200)})`);
        const b3Upstream = seen.at(-1)!;
        assert.equal(b3Upstream.body.previous_response_id, "resp-9", "plane off: the fast path stays verbatim");
        assert.equal(b3Upstream.body.input, "off-string");
        const st = store.egressOpLogStore();
        const rows = st ? st.egressStateView("b3-off") : [];
        assert.equal(rows.length, 0, `plane off: no egress rows may be recorded (got ${rows.length})`);
    } finally {
        await srv?.close();
        await upstream?.close();
        _resetStoreForTest();
    }
});
