// item-3 (rule 0 / #9061, owner ruling "eg mode: failure is failure"): an eg-mode
// egress RECORDING fault must surface LOUDLY at the dispatch funnel and never be
// misattributed. This pins the funnel's egress-recording branch
// (src/server.ts isEgressRecordingFault branch) end-to-end through a real request.
//
// What is reachable and what is not (verified by instrumented run, 2026-12-22):
//   * The fault IS marked at its throw site (save()'s eg-mode catch logs "reply
//     capture FAILED ... surfacing, NOT degrading" + markEgressRecordingFault +
//     rethrow) and DOES reach the dispatch funnel, which takes the
//     isEgressRecordingFault branch and logs "[egress] reply recording fault: ...".
//   * The 500 + x-bili-egress:recording SUB-branch requires !res.headersSent. On the
//     captured-response path the reply headers are already committed by the time the
//     recording fault surfaces, so the funnel takes its res.end() bare-cut arm (the
//     response is closed empty). This is the SAME physical constraint as the
//     streaming bare-cut the owner accepted for item-2 (#9061) — once bytes are on
//     the wire a recording fault cannot retroactively become a 500. The 500 arm is
//     the pre-header safety net for a fault that escapes before any byte is sent.
//
// So this test pins the stable, reachable contract (all three would fail if the
// eg-mode rethrow / funnel branch were reverted — the NEG3 coverage gap):
//   1. the funnel TAKES the egress-recording branch (loud "[egress] reply recording
//      fault" log — deleting the src/server.ts branch deletes this log);
//   2. save()'s eg-mode reversal fired ("reply capture FAILED ... surfacing, NOT
//      degrading" — non-eg would instead warn "reply capture degraded" and continue);
//   3. the fault is NOT misattributed (no "upstream read failed" / "emitUpstream"
//      streaming misattribution, no generic "acp-proxy failure" 502).
// The marker mechanism itself (mark/isEgressRecordingFault round-trip + the eg-mode
// save() throw) is unit-pinned in tests/egress-recording-fault-loud.test.ts.
//
// Injection: after bootstrapping a healthy session on the REAL store, swap
// store.egressOpLogStore() for a Proxy that delegates every READ to the real
// UnifiedStore (so the authority probe still passes and the turn is processed) but
// THROWS a generic (non-CAS, non-invariant) Error on the three WRITE methods. The
// next turn's save() recording write throws → eg-mode catch marks + rethrows → the
// funnel takes the egress-recording branch.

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
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

const MODEL = "gpt-test";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// The three op-log WRITE methods; everything else is delegated to the real store.
const WRITE_METHODS = new Set(["egressAppendTurn", "egressAppendFold", "egressBlockAppendOps"]);

test("rule 0 / item-3: eg-mode recording fault reaches the dispatch funnel's egress-recording branch — loud, attributed, never misattributed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-recording-funnel-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    const savedGate = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });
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
                    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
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
        const sid = "rec-funnel";
        // #9675/#9633: the full-history path is retired. A resend carries the last
        // server-stamped reply as the fork point (echo) so the gate treats it as an
        // anchored incremental instead of re-bootstrapping a non-empty ledger.
        const stampedReply = new Map<string, { content: string; sentLen: number }>();
        const call = async (text: string): Promise<{ status: number; text: string }> => {
            const messages = [
                { role: "user", content: "q" },
                { role: "assistant", content: "a" },
                { role: "user", content: text },
            ];
            const echo = stampedReply.get(sid);
            const sendMessages = echo && messages.length >= echo.sentLen ? [{ role: "assistant", content: echo.content }, ...messages.slice(echo.sentLen)] : messages;
            const resp = await fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": sid },
                body: JSON.stringify({
                    model: MODEL, stream: false,
                    messages: sendMessages,
                    biliMsgIds: sendMessages.map((_, i) => `host-${i}`),
                }),
                signal: AbortSignal.timeout(30_000),
            });
            const respText = await resp.text();
            try { const j = JSON.parse(respText) as { choices?: { message?: { content?: string } }[] }; const reply = j.choices?.[0]?.message?.content; if (typeof reply === "string" && reply.includes('dir="res"')) stampedReply.set(sid, { content: reply, sentLen: messages.length }); } catch { /* best-effort capture */ }
            return { status: resp.status, text: respText };
        };
        const settle = async (): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(sid), 10_000), true, "first debounced flush landed");
            assert.equal(await race(store!.afterNextFlush(sid), 10_000), true, "second flush settled");
        };

        // 1. bootstrap a healthy session on the real store -> 200, settle the flush.
        const boot = await call("next");
        assert.equal(boot.status, 200, `bootstrap turn (got ${boot.status}: ${boot.text.slice(0, 200)})`);
        await settle();

        // 2. swap the op-log store for a read-delegating / write-throwing Proxy.
        const realOpLog = store.egressOpLogStore();
        assert.ok(realOpLog, "real op-log store available after bootstrap");
        const faultProxy = new Proxy(realOpLog, {
            get(target, prop, receiver) {
                if (typeof prop === "string" && WRITE_METHODS.has(prop)) {
                    return () => { throw new Error("injected egress recording fault (item-3 test)"); };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === "function" ? (v as Function).bind(target) : v;
            },
        }) as unknown as typeof realOpLog;
        (store as unknown as { egressOpLogStore: () => typeof realOpLog }).egressOpLogStore = () => faultProxy;

        // 3. next turn: the authority probe still passes (reads delegated), but the
        //    recording write throws -> eg-mode catch marks + rethrows -> the funnel
        //    takes the egress-recording branch.
        logs.length = 0;
        const t2 = await call("next-followup");

        // (1) the funnel TAKES the egress-recording branch — this log is emitted ONLY
        //     inside the src/server.ts isEgressRecordingFault branch, so deleting that
        //     branch deletes this line and fails this assertion (closes the NEG3 gap).
        assert.ok(
            logs.some((l) => l.includes("[egress] reply recording fault") && l.includes("injected egress recording fault")),
            `the dispatch funnel took the egress-recording branch (sid logs: ${logs.filter((l) => l.includes(sid) || l.includes("egress")).slice(-6).join(" | ").slice(0, 800)})`,
        );
        // (2) save()'s eg-mode reversal fired (non-eg would warn "degraded" + continue).
        assert.ok(
            logs.some((l) => l.includes("reply capture FAILED") && l.includes("surfacing, NOT degrading")),
            `save()'s eg-mode catch surfaced the fault instead of degrading (sid logs: ${logs.filter((l) => l.includes(sid)).slice(-6).join(" | ").slice(0, 800)})`,
        );
        // (3) NOT misattributed: no streaming "upstream read failed" path, no generic
        //     502 "acp-proxy failure" — the fault stays egress-attributed.
        assert.ok(
            !logs.some((l) => /upstream read failed|emitUpstream/i.test(l)),
            "the fault is not misattributed to the upstream-read/streaming path",
        );
        assert.ok(
            !logs.some((l) => l.includes("acp-proxy failure")),
            "the fault is not misattributed to the generic acp-proxy failure (502) path",
        );
        // The response itself: on the captured path the reply headers are already
        // committed, so the funnel closes the response (bare-cut) rather than 500 —
        // documented here, asserted loosely so the test pins the FUNNEL CONTRACT
        // (loud + attributed) and not the exact transport outcome.
        assert.ok(t2.status === 200 || t2.status === 500, `unexpected status ${t2.status}`);
    } finally {
        setLogCapture(null);
        if (savedGate === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedGate;
        store?.closeQuietly();
        srv?.closeAllConnections?.();
        await new Promise<void>((r) => { if (srv) srv.close(() => r()); else r(); });
        await new Promise<void>((r) => { if (upstream) upstream.close(() => r()); else r(); });
    }
});
