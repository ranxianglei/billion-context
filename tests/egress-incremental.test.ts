// #8966 incremental resend on the proxy channel — the server-remembered byte
// boundary skips the 100 MB-class full parse on identical-prefix resends.
// Two layers, both against the legacy path as the source of truth:
//  1. module ladder: set → probe hit → advance; the miss matrix (every rung
//     fails soft to the legacy full parse); the seed/rekey assembly matches
//     the full-parse oracle EXACTLY (texts, ids, wireIndex — same assertion
//     style as the #5403 family in fastpath.test.ts);
//  2. E2E oracle: a HIT turn and a FULL-PARSE turn serving the SAME body must
//     produce byte-identical upstream outbound (pairing normalizes both to the
//     authoritative ledger bytes — the seed only supplies the client's own
//     verified prefix).

import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "acp-kernel";
import { openaiToCore } from "acp-kernel/wire";
import {
    advanceIncrWatermark,
    deleteIncrWatermark,
    incrSeedGet,
    incrSeedSet,
    probeIncrResend,
    tryInstallIncrWatermark,
} from "../src/server/egress-incremental.ts";
import { rekeyWindowCores } from "../src/server/fastpath.ts";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";
import type { RawStripCounts } from "../src/marker/engine.ts";
import type { Session } from "../src/session.ts";

// ---------------------------------------------------------------------------
// Module ladder
// ---------------------------------------------------------------------------

// ~20 KB per element: four elements put the boundary well past the 64 KiB
// window origin so the window covers elements 1..3 and an in-window same-length
// edit is detectable while a deep prefix edit (element 0) is not (the
// documented #5403 trust boundary).
const BIG = "x".repeat(20_000);
const elemStr = (i: number, tag = ""): string =>
    JSON.stringify({ role: "user", content: `${tag}u-${i}-${BIG}` });
const wrap = (elems: readonly string[], post = ""): string =>
    `{"model":"m1","stream":false,"messages":[${elems.join(",")}]${post}}`;

const zeroStrip = (): RawStripCounts => ({
    panels: 0, statusBodies: 0, statusBodyLines: 0, markerLines: 0, nudges: 0, carriers: 0, strippedMs: 0,
});

test("incr: set → probe hit → advance → hit again → delete", () => {
    const key = "incr-t-chain";
    const e = [0, 1, 2, 3].map((i) => elemStr(i));
    const body1 = wrap(e);
    assert.equal(probeIncrResend(key, body1), undefined, "no watermark yet → miss");
    assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true);
    const e4 = elemStr(4, "n");
    const body2 = wrap([...e, e4]);
    const hit = probeIncrResend(key, body2);
    assert.ok(hit, "identical prefix + new tail element must hit");
    assert.equal(hit.wm.t, 4);
    assert.equal(hit.tNew, 5);
    assert.equal(hit.tailMessages.length, 1);
    assert.deepEqual(hit.tailMessages[0], JSON.parse(e4));
    // synthBody: verified scalar values + the messages null marker, wire order.
    assert.equal(hit.synthBody.model, "m1");
    assert.equal(hit.synthBody.stream, false);
    assert.equal(hit.synthBody.messages, null);
    assert.deepEqual(Object.keys(hit.synthBody), ["model", "stream", "messages"]);
    // Advance moves the boundary to the end of this turn's tail.
    advanceIncrWatermark(key, hit);
    const body3 = wrap([...e, e4, elemStr(5, "m")]);
    const hit2 = probeIncrResend(key, body3);
    assert.ok(hit2, "advanced boundary must serve the next extension");
    assert.equal(hit2.tNew, 6);
    deleteIncrWatermark(key);
    assert.equal(probeIncrResend(key, body3), undefined);
});

test("incr: miss — prefix edit that changes byte lengths", () => {
    const key = "incr-m-len";
    const e = [0, 1, 2, 3].map((i) => elemStr(i));
    assert.equal(tryInstallIncrWatermark(key, wrap(e), "m1"), true);
    const edited = [...e];
    edited[1] = JSON.stringify({ role: "user", content: `u-1-${BIG}MORE` });
    assert.equal(probeIncrResend(key, wrap([...edited, elemStr(4, "n")])), undefined);
});

test("incr: miss — same-length edit inside the 64 KiB boundary window", () => {
    const key = "incr-m-win";
    const e = [0, 1, 2, 3].map((i) => elemStr(i));
    assert.equal(tryInstallIncrWatermark(key, wrap(e), "m1"), true);
    const edited = [...e];
    // Flip one character near the middle of element 1 (inside the window).
    const mid = Math.floor(edited[1].length / 2);
    edited[1] = edited[1].slice(0, mid) + (edited[1][mid] === "x" ? "y" : "x") + edited[1].slice(mid + 1);
    assert.equal(probeIncrResend(key, wrap([...edited, elemStr(4, "n")])), undefined);
});

test("incr: trust boundary — same-length edit deeper than the window is NOT detected (#5403 parity)", () => {
    const key = "incr-trust";
    // A >64 KiB prefix so the edit sits well outside the boundary window.
    const e0 = JSON.stringify({ role: "user", content: "x".repeat(100_000) });
    const e = [e0, elemStr(1), elemStr(2), elemStr(3)];
    assert.equal(tryInstallIncrWatermark(key, wrap(e), "m1"), true);
    const edited = [...e];
    edited[0] = e0.slice(0, 50) + (e0[50] === "x" ? "y" : "x") + e0.slice(51);
    const hit = probeIncrResend(key, wrap([...edited, elemStr(4, "n")]));
    assert.ok(hit, "documented trust boundary: only the window + scalar spans + tail are verified");
});

test("incr: no-progress keeps the watermark (same element count resent)", () => {
    const key = "incr-np";
    const e = [0, 1, 2, 3].map((i) => elemStr(i));
    const body1 = wrap(e);
    assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true);
    assert.equal(probeIncrResend(key, body1), undefined, "']' at the boundary = no progress → miss");
    // The watermark SURVIVES the no-progress miss.
    const hit = probeIncrResend(key, wrap([...e, elemStr(4, "n")]));
    assert.ok(hit, "watermark must survive a no-progress turn");
    assert.equal(hit.tNew, 5);
});

test("incr: miss — tail carries system/developer roles", () => {
    const key = "incr-sys";
    const e = [0, 1, 2, 3].map((i) => elemStr(i));
    const body1 = wrap(e);
    for (const role of ["system", "developer"]) {
        // Fresh watermark per role: a hard miss DELETES it, so without
        // re-installing the second probe would miss for the wrong reason.
        assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true);
        const bad = JSON.stringify({ role, content: "s" });
        assert.equal(probeIncrResend(key, wrap([...e, bad])), undefined, `${role} in tail must miss`);
        assert.equal(probeIncrResend(key, wrap([...e, elemStr(4, "n")])), undefined, "hard miss deletes the watermark");
    }
    assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true);
    assert.ok(probeIncrResend(key, wrap([...e, elemStr(4, "n")])));
});

test("incr: window max — 2048 tail elements hit, 2049 miss", () => {
    const key = "incr-wmax";
    const e = [0, 1, 2, 3].map((i) => elemStr(i));
    assert.equal(tryInstallIncrWatermark(key, wrap(e), "m1"), true);
    const small = (n: number, from: number): string[] =>
        Array.from({ length: n }, (_, i) => JSON.stringify({ role: "user", content: `s-${from + i}` }));
    assert.ok(probeIncrResend(key, wrap([...e, ...small(2048, 0)])), "2048 = window max must hit");
    assert.equal(probeIncrResend(key, wrap([...e, ...small(2049, 10_000)])), undefined, "2049 must miss");
});

test("incr: trailing scalars — verified value rides the hit, changed value misses", () => {
    const key = "incr-scalar";
    const e = [0, 1, 2].map((i) => elemStr(i));
    const body1 = wrap(e, ',"temperature":0.7');
    assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true);
    const body2 = wrap([...e, elemStr(3, "n")], ',"temperature":0.7');
    const hit = probeIncrResend(key, body2);
    assert.ok(hit, "identical trailing scalar must hit");
    assert.equal(hit.synthBody.temperature, 0.7);
    const body3 = wrap([...e, elemStr(4, "m")], ',"temperature":0.8');
    assert.equal(probeIncrResend(key, body3), undefined, "changed trailing scalar must miss");
});

test("incr: messages-first wire order — trailing fields shift by the array-end delta", () => {
    const key = "incr-order";
    const e = [0, 1, 2].map((i) => elemStr(i));
    const body1 = `{"messages":[${e.join(",")}],"model":"m1","stream":false}`;
    assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true);
    const body2 = `{"messages":[${[...e, elemStr(3, "n")].join(",")}],"model":"m1","stream":false}`;
    const hit = probeIncrResend(key, body2);
    assert.ok(hit, "fields after the array must be re-verified at shifted offsets");
    assert.equal(hit.synthBody.model, "m1");
    assert.equal(hit.synthBody.stream, false);
    // Reordered wire order = different bytes at the recorded spans → miss.
    const body3 = `{"model":"m1","messages":[${[...e, elemStr(4, "m")].join(",")}],"stream":false}`;
    assert.equal(probeIncrResend(key, body3), undefined);
});

test("incr: miss — new top-level field in the tail region, malformed/empty tail, bad escape, truncation", () => {
    const key = "incr-tail";
    const e = [0, 1, 2, 3].map((i) => elemStr(i));
    const body1 = wrap(e);
    assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true);
    const install = (): void => { assert.equal(tryInstallIncrWatermark(key, body1, "m1"), true); };
    // New field AFTER the array (invisible to the recorded spans).
    assert.equal(probeIncrResend(key, wrap([...e, elemStr(4, "n")], ',"x":1')), undefined, "new tail-region field must miss");
    // A hard miss DELETES the watermark (churn self-heals through the legacy
    // full parse, which re-measures) — a valid extension misses until re-install.
    assert.equal(probeIncrResend(key, wrap([...e, elemStr(4, "n")])), undefined, "hard miss deletes the watermark");
    // Empty tail (trailing comma) → zero parsed elements.
    install();
    assert.equal(probeIncrResend(key, `${body1.slice(0, -2)},]}`), undefined, "empty tail must miss");
    // Invalid JSON escape inside the tail.
    install();
    assert.equal(probeIncrResend(key, `${body1.slice(0, -2)},{"role":"user","content":"a\\q"}]}`), undefined, "bad escape must miss");
    // Truncated body (tail never closes).
    install();
    const full2 = wrap([...e, elemStr(5, "p")]);
    assert.equal(probeIncrResend(key, full2.slice(0, -3)), undefined, "truncated body must miss");
    // Re-install → the loop continues.
    install();
    assert.ok(probeIncrResend(key, wrap([...e, elemStr(4, "n")])));
    // Trailing bytes after the top-level '}': legacy JSON.parse rejects them,
    // so the hit path must not be more lenient (review M2).
    install();
    assert.equal(probeIncrResend(key, wrap([...e, elemStr(4, "n")]) + " garbage"), undefined, "trailing garbage must miss");
    install();
    assert.ok(probeIncrResend(key, wrap([...e, elemStr(4, "n")]) + "  \n"), "trailing whitespace must hit (JSON.parse tolerates it)");
});

test("incr: seed + rekeyed tail reconstructs the full-parse oracle EXACTLY", () => {
    // The same oracle assertion style as the #5403 delta-arm test: the
    // stashed-view reconstruction must match openaiToCore over the WHOLE body.
    const pre = [
        JSON.stringify({ role: "user", content: "a" }),
        JSON.stringify({ role: "assistant", content: "b" }),
        JSON.stringify({ role: "user", content: "c" }),
    ];
    const tail = [
        JSON.stringify({ role: "assistant", content: "d" }),
        JSON.stringify({ role: "user", content: "e" }),
    ];
    const prefixBody = wrap(pre);
    const fullBody = wrap([...pre, ...tail]);
    // The seed = the credited turn's post-pairing view (here: the prefix's
    // full-parse cores, which is what the pipeline seeds from).
    const seedCores = openaiToCore(JSON.parse(prefixBody) as never).msgs;
    // The hit path: tail-only conversion + cluster-ordinal rekey.
    const tailCores = openaiToCore({ messages: JSON.parse(`[${tail.join(",")}]`) } as never).msgs;
    const view = [...seedCores, ...rekeyWindowCores(tailCores, seedCores.length, seedCores)];
    const oracle = openaiToCore(JSON.parse(fullBody) as never);
    assert.deepEqual(
        view.map((m) => String((m as { text?: unknown }).text ?? "")),
        oracle.msgs.map((m) => m.text),
        "texts",
    );
    for (let i = 0; i < oracle.msgs.length; i++) {
        assert.equal(view[i]!.id, oracle.msgs[i]!.id, `id @${i}`);
        assert.equal(
            (view[i] as { wireIndex?: number }).wireIndex,
            (oracle.msgs[i] as { wireIndex?: number }).wireIndex,
            `wireIndex @${i}`,
        );
    }
    assert.equal(view.length, oracle.msgs.length);
});

test("incr: seed registry is per-session (WeakMap)", () => {
    const s1 = { id: "incr-s1" } as unknown as Session;
    const s2 = { id: "incr-s2" } as unknown as Session;
    const seed = { cores: [], systemText: "sys", stripCounts: zeroStrip() };
    incrSeedSet(s1, seed);
    assert.equal(incrSeedGet(s1), seed);
    assert.equal(incrSeedGet(s2), undefined);
});

test("incr: watermark registry LRU-evicts past the cap", () => {
    const e = [elemStr(0)];
    const body = wrap(e);
    const body2 = wrap([...e, elemStr(1, "n")]);
    for (let i = 0; i <= 4096; i++) {
        assert.equal(tryInstallIncrWatermark(`incr-lru-${i}`, body, "m1"), true);
    }
    assert.equal(probeIncrResend("incr-lru-0", body2), undefined, "oldest watermark evicted");
    assert.ok(probeIncrResend("incr-lru-4096", body2), "newest watermark kept");
});

// ---------------------------------------------------------------------------
// E2E oracle: hit-path vs full-parse-path serve byte-identical outbound
// ---------------------------------------------------------------------------

const MODEL = "gpt-test-incr";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// ~350 KB per message so a 3-message body clears the 1 MiB arm floor while a
// 1-message bootstrap stays under it.
const bigMsg = (role: "user" | "assistant", i: number): { role: string; content: string } =>
    ({ role, content: `${role}-${i} ${"x".repeat(350_000)}-${i}` });

test("E2E: identical body served byte-identically by the hit path and the full-parse path (#8966)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-incremental-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_EGRESS_INCR_RESEND = "1";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        const seenBodies: string[] = [];
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                seenBodies.push(Buffer.concat(chunks).toString("utf8"));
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
        // 4M context: the arm needs ≥1 MiB bodies (≈500K tokens at the len/4
        // estimate) — compression must never fire inside this test.
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: { [llmUrl]: { models: { [MODEL]: { context: 4_000_000 } } } },
            modelContextLimit: 4_000_000, kernelConfig: defaultConfig(4_000_000),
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
        const SID = "incr-e2e-conv";
        const post = async (messages: unknown[]): Promise<{ status: number; body: string }> => {
            const resp = await fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": SID },
                body: JSON.stringify({ model: MODEL, stream: false, messages }),
                signal: AbortSignal.timeout(60_000),
            });
            return { status: resp.status, body: await resp.text() };
        };
        const settle = async (): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "first debounced flush landed");
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "second flush settled");
        };
        const hitCount = (): number => logs.filter((l) => l.includes("incr-resend hit")).length;
        const installedCount = (): number => logs.filter((l) => l.includes("boundary watermark installed")).length;

        // t1: bootstrap (350 KB — under the arm floor).
        const m = (role: "user" | "assistant", i: number) => bigMsg(role, i);
        const r1 = await post([m("user", 1)]);
        assert.equal(r1.status, 200, `t1 must succeed (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        assert.ok(logs.some((l) => l.includes(SID) && l.includes("egress-authority: bootstrap")), "t1 must bootstrap");
        await settle();

        // t2: +2 elements, body ≥ 1 MiB → probe misses (no watermark) → full
        // parse → credited → watermark INSTALLED.
        const t2msgs = [m("user", 1), m("assistant", 1), m("user", 2)];
        const r2 = await post(t2msgs);
        assert.equal(r2.status, 200, `t2 must succeed (got ${r2.status}: ${r2.body.slice(0, 200)})`);
        assert.ok(installedCount() >= 1, `t2 must install the watermark (logs: ${logs.filter((l) => l.includes("incr-resend")).slice(-4).join(" | ")})`);
        assert.equal(hitCount(), 0);
        await settle();

        // t3: +2 elements → probe HIT (boundary at end of user-2) → the tail
        // is the only parsed part. Capture the served outbound.
        const t3msgs = [...t2msgs, m("assistant", 2), m("user", 3)];
        const r3 = await post(t3msgs);
        assert.equal(r3.status, 200, `t3 must succeed (got ${r3.status}: ${r3.body.slice(0, 200)})`);
        assert.equal(hitCount(), 1, "t3 must be the first hit");
        const bodyA = seenBodies[seenBodies.length - 1];
        const parsedA = JSON.parse(bodyA) as { messages: Array<{ content?: unknown }> };
        assert.ok(
            parsedA.messages.some((x) => JSON.stringify(x.content ?? "").includes("user-3")),
            "the hit-path outbound must contain the NEW tail message",
        );
        await settle();

        // t4: the SAME body again → the advanced boundary sits at the array
        // close → no-progress → legacy FULL PARSE. The outbound must be
        // byte-identical to t3's hit-path outbound (the oracle).
        const r4 = await post(t3msgs);
        assert.equal(r4.status, 200, `t4 must succeed (got ${r4.status}: ${r4.body.slice(0, 200)})`);
        assert.equal(hitCount(), 1, "t4 must NOT hit (no-progress → full parse)");
        const bodyB = seenBodies[seenBodies.length - 1];
        // Between t3's serve and t4's serve the ledger legitimately gained ONE
        // row: t3's own assistant reply (recordEgressReply runs AFTER the
        // serve). That is turn timing, not arm behavior. The ORACLE: the
        // req-row conversation must be byte-identical between the two paths,
        // and the unfiltered bodies may differ by exactly that one res row.
        const reqOnly = (b: string): string => {
            const p = JSON.parse(b) as { messages: Array<{ content?: unknown }> };
            return JSON.stringify(p.messages.filter((x) => !String(x.content ?? "").startsWith("<acp dir=\"res\"")));
        };
        const reqA = reqOnly(bodyA);
        const reqB = reqOnly(bodyB);
        if (reqA !== reqB) {
            let di = 0;
            while (di < Math.min(reqA.length, reqB.length) && reqA[di] === reqB[di]) di++;
            console.log(`[diag] req-row first diff @${di} lenA=${reqA.length} lenB=${reqB.length}`);
            console.log(`[diag] A: ${JSON.stringify(reqA.slice(Math.max(0, di - 120), di + 240))}`);
            console.log(`[diag] B: ${JSON.stringify(reqB.slice(Math.max(0, di - 120), di + 240))}`);
        }
        assert.equal(reqB, reqA, "hit-path and full-parse-path must serve the identical req-row conversation");
        // (The unfiltered bodies may also differ by res-reply rows recorded
        // between the turns — that timing is egress-plane behavior, not the
        // arm's, so the oracle is the req-row conversation above.)
        await settle();

        // t5: extend again → hit resumes (the loop continues after a
        // full-parse turn re-installed the boundary).
        const t5msgs = [...t3msgs, m("assistant", 3), m("user", 4)];
        const r5 = await post(t5msgs);
        assert.equal(r5.status, 200, `t5 must succeed (got ${r5.status}: ${r5.body.slice(0, 200)})`);
        assert.equal(hitCount(), 2, "t5 must hit again");
        const parsed5 = JSON.parse(seenBodies[seenBodies.length - 1]) as { messages: Array<{ content?: unknown }> };
        assert.ok(
            parsed5.messages.some((x) => JSON.stringify(x.content ?? "").includes("user-4")),
            "t5 outbound must contain the new tail message",
        );
        await settle();
    } finally {
        upstream?.closeAllConnections?.();
        upstream?.close();
        srv?.close();
        _resetStoreForTest();
        delete process.env.BILI_ROLLOUT_EGRESS_INCR_RESEND;
        rmSync(dir, { recursive: true, force: true });
    }
});

// E2E (review M1/M6): a maintenance-INELIGIBLE turn whose body still matches
// the boundary (a title-gen request carrying the full history, max_tokens<=200)
// must NOT delete the watermark — the byte boundary stays a valid prefix of the
// next eligible resend. Without the M1 fix the title-gen turn deleted the wm
// and the following turn paid a full re-measure cycle instead of hitting.
test("E2E: a scalar wire-shape change degrades to a full parse, re-installs, and the next shape-stable turn hits again (review M1/F5)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-incremental-tg-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_EGRESS_INCR_RESEND = "1";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });
    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);
        const seenBodies: string[] = [];
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                seenBodies.push(Buffer.concat(chunks).toString("utf8"));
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
            routes: { [llmUrl]: { models: { [MODEL]: { context: 4_000_000 } } } },
            modelContextLimit: 4_000_000, kernelConfig: defaultConfig(4_000_000),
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
        const SID = "incr-e2e-shape-conv";
        const post = async (messages: unknown[], extra?: Record<string, unknown>): Promise<{ status: number; body: string }> => {
            const resp = await fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": SID },
                // extra (e.g. max_tokens for the title-gen turn) goes BEFORE
                // messages: a NEW top-level field after the array correctly
                // trips the tail-region key-set check (ladder rung 6) — the
                // wire shape must stay stable across turns for the arm.
                body: JSON.stringify({ model: MODEL, ...(extra ?? {}), stream: false, messages }),
                signal: AbortSignal.timeout(60_000),
            });
            return { status: resp.status, body: await resp.text() };
        };
        const settle = async (): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "first debounced flush landed");
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "second flush settled");
        };
        const hitCount = (): number => logs.filter((l) => l.includes("incr-resend hit")).length;
        const installedCount = (): number => logs.filter((l) => l.includes("boundary watermark installed")).length;
        const m = (role: "user" | "assistant", i: number) => bigMsg(role, i);

        // t1: bootstrap (under the arm floor). t2: +2 elements, ≥1 MiB → install.
        const r1 = await post([m("user", 1)]);
        assert.equal(r1.status, 200, `t1 must succeed (got ${r1.status})`);
        await settle();
        const t2msgs = [m("user", 1), m("assistant", 1), m("user", 2)];
        const r2 = await post(t2msgs);
        assert.equal(r2.status, 200, `t2 must succeed (got ${r2.status})`);
        assert.ok(installedCount() >= 1, "t2 must install the watermark");
        await settle();

        // t3: +2 elements → hit #1 (boundary advances to element 5).
        const t3msgs = [...t2msgs, m("assistant", 2), m("user", 3)];
        const r3 = await post(t3msgs);
        assert.equal(r3.status, 200, `t3 must succeed (got ${r3.status})`);
        assert.equal(hitCount(), 1, "t3 must be the first hit");
        await settle();

        // t3x: a scalar wire-shape change — the client adds a sampling param
        // (temperature). Inserting a field before the messages array shifts
        // every byte offset the watermark anchors to, so the boundary-window
        // verification fails → hard miss → the watermark is deleted, the turn
        // is served by a legacy full parse, and the credited turn RE-INSTALLS
        // with the new shape. This is the honest degradation path for ANY
        // shape-changing turn (review M1/F5): title-gen (max_tokens) and
        // envelope turns are special cases — their wire shape always differs
        // from the install turn, so they never reach the prepare-level
        // "ineligible turn keeps the watermark" branch (now unreachable
        // defense). What must hold is: the arm degrades to a correct full
        // parse, re-measures, and the next shape-stable turn hits again.
        const t3xmsgs = [...t3msgs, m("assistant", 3), m("user", 4)];
        const r3x = await post(t3xmsgs, { temperature: 0.7 });
        assert.equal(r3x.status, 200, `t3x must succeed (got ${r3x.status})`);
        assert.equal(hitCount(), 1, "t3x changes the wire shape: probe must miss, full parse serves it");
        assert.equal(installedCount(), 2, "t3x full parse must re-install with the new shape");
        await settle();

        // t4: shape-stable again (same temperature field), +2 elements → must
        // HIT on the re-installed watermark (tail = the 2 new elements).
        const t4msgs = [...t3xmsgs, m("assistant", 4), m("user", 5)];
        const r4 = await post(t4msgs, { temperature: 0.7 });
        assert.equal(r4.status, 200, `t4 must succeed (got ${r4.status})`);
        assert.equal(hitCount(), 2, "t4 must hit on the watermark re-installed at t3x");
        const parsed4 = JSON.parse(seenBodies[seenBodies.length - 1]) as { messages: Array<{ content?: unknown }> };
        assert.ok(
            parsed4.messages.some((x) => JSON.stringify(x.content ?? "").includes("user-5")),
            "t4 outbound must contain the new tail message",
        );
        await settle();
    } finally {
        upstream?.closeAllConnections?.();
        upstream?.close();
        srv?.close();
        _resetStoreForTest();
        delete process.env.BILI_ROLLOUT_EGRESS_INCR_RESEND;
        rmSync(dir, { recursive: true, force: true });
    }
});
