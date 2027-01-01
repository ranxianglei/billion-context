// E2E (in-process proxy + mock upstream): proves the full chain — a model
// request binds its session id into the logger (AsyncLocalStorage), the tag
// lands in the log FILE with the stable `[sess=<id>]` grammar, and the web
// endpoint /__bili/logs exposes the discrete / context / time-window views
// plus the unfiltered full-log download over that file.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { log, closeLogger } from "../src/logger.ts";

const SID = "127.0.0.1_weblogsview_testsid";
const NOISE = "synthetic-untagged-noise-between-turns";
const E2E_ERR = "synthetic-e2e-error-row";
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface LogViewResp {
    path?: string; total?: number; shown?: number; omitted?: number;
    lines?: string[]; isMatch?: boolean[]; errFlags?: boolean[];
}

function okJson(): string {
    return JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    });
}

test("e2e: session requests are log-tagged; /__bili/logs serves ctx + win views", async () => {
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(okJson());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-weblogs-"));
    const logFile = path.join(dir, "bili.log");

    _setStoreForTest(new SessionStore({ enabled: true }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: `http://127.0.0.1:${upstreamPort}`,
        routes: {},
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true, modelContextLimit: 200_000 },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        chainContentDetection: false,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: true,
        releaseNotesCheck: true,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
        logFile,
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
        const headers = { "content-type": "application/json", "x-acp-session": SID };
        for (const turn of ["first-turn", "second-turn"]) {
            const body = JSON.stringify({
                model: "deepseek-v4-flash", max_tokens: 16,
                messages: [{ role: "user", content: `hello ${turn}` }],
            });
            const r = await fetch(url, { method: "POST", headers, body });
            assert.equal(r.status, 200);
            await r.text();
        }
        // Untagged process-level noise BETWEEN the two turns — exactly the
        // kind of line the old substring filter would have dropped forever.
        log("warn", NOISE);
        // One error row so the level filter has something to keep.
        log("error", E2E_ERR);

        // Poll until both requests (and the noise line) are durable on disk.
        let txt = "";
        let deadline = Date.now() + 5000;
        for (;;) {
            txt = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
            if (txt.includes(NOISE) && txt.includes(`[sess=${SID}]`) && txt.includes(E2E_ERR)) break;
            if (Date.now() > deadline) throw new Error("timeout waiting for tagged log lines:\n" + txt.slice(-1200));
            await sleep(50);
        }

        const base = `http://127.0.0.1:${proxyPort}/__bili/logs`;
        const qenc = encodeURIComponent(SID);

        // (a) discrete filter: isMatch ⇔ line contains the query.
        const d1 = (await (await fetch(`${base}?q=${qenc}&lines=200`)).json()) as LogViewResp;
        assert.ok(d1.total && d1.total >= 1, "expected at least one tagged line");
        assert.ok(typeof d1.shown === "number" && typeof d1.omitted === "number");
        assert.equal(d1.omitted, 0);
        assert.ok(Array.isArray(d1.isMatch) && d1.isMatch!.length === d1.lines!.length);
        for (let i = 0; i < d1.lines!.length; i++) {
            assert.equal(
                d1.isMatch![i],
                d1.lines![i].toLowerCase().includes(SID.toLowerCase()),
                `isMatch invariant broken at row ${i}: ${d1.lines![i]}`,
            );
        }
        const hits = new Set(d1.lines!.filter((l) => l.toLowerCase().includes(SID.toLowerCase())));

        // (b) ctx expansion: superset of the hits, same invariant.
        const d2 = (await (await fetch(`${base}?q=${qenc}&ctx=2&lines=2000`)).json()) as LogViewResp;
        assert.ok(d2.lines!.length >= d1.lines!.length, "ctx view must be at least as wide as discrete");
        for (const h of hits) assert.ok(d2.lines!.includes(h), `hit lost by ctx view: ${h}`);
        for (let i = 0; i < d2.lines!.length; i++) {
            assert.equal(d2.isMatch![i], d2.lines![i].toLowerCase().includes(SID.toLowerCase()));
        }

        // (c) time window: spans first..last hit → must surface the untagged
        //     noise line; total is query-defined so identical across modes.
        const dW = (await (await fetch(`${base}?q=${qenc}&win=3600&lines=2000`)).json()) as LogViewResp;
        assert.equal(dW.total, d1.total, "total must be mode-independent");
        const noiseRow = dW.lines!.find((l) => l.includes(NOISE) && !l.includes("[sess="));
        assert.ok(noiseRow, `window view lost the interleaved untagged line:\n${dW.lines!.join("\n").slice(-800)}`);
        for (let i = 0; i < dW.lines!.length; i++) {
            assert.equal(dW.isMatch![i], dW.lines![i].toLowerCase().includes(SID.toLowerCase()));
        }

        // (e) level filter: only [error] rows, errFlags aligned; an unknown
        //     level is ignored (raw tail); the filtered download matches the view.
        const de = (await (await fetch(`${base}?level=error&lines=200`)).json()) as LogViewResp;
        assert.ok(de.lines!.length >= 1, "expected the synthetic error row");
        assert.ok(de.lines!.every((l) => l.includes("[error]")), "level=error leaked a non-error row");
        assert.deepEqual(de.errFlags, de.lines!.map(() => true));
        assert.equal(de.total, de.lines!.length);
        const dbogus = (await (await fetch(`${base}?level=bogus&lines=200`)).json()) as LogViewResp;
        assert.equal(dbogus.isMatch, undefined, "unknown level must be ignored (raw tail)");
        const draw = await fetch(`${base}?raw=1&q=${encodeURIComponent(E2E_ERR)}&level=error&lines=200`);
        assert.equal(draw.status, 200);
        const drawTxt = await draw.text();
        assert.ok(drawTxt.includes(E2E_ERR));
        assert.ok(!drawTxt.includes(NOISE), "filtered download must not carry unfiltered rows");

        // (d) raw full download (all=1 bypasses the 2000 cap, ignores q-less filter only).
        const raw = await fetch(`${base}?raw=1&all=1`);
        assert.equal(raw.status, 200);
        assert.match(raw.headers.get("content-type") ?? "", /text\/plain/);
        const rawTxt = await raw.text();
        assert.ok(rawTxt.includes(`[sess=${SID}]`));
        assert.ok(rawTxt.includes(NOISE));

        // Full means every retained row, not an undocumented 100,000-row tail.
        const rowCount = 100_002;
        const exportRows = Array.from({ length: rowCount }, (_, i) => `export-boundary-${i}`);
        fs.appendFileSync(logFile, "\n" + exportRows.join("\n") + "\n");
        const complete = await fetch(`${base}?raw=1&all=1`);
        assert.equal(complete.status, 200);
        const exported = (await complete.text()).split("\n").filter((line) => line.startsWith("export-boundary-"));
        assert.equal(exported[0], exportRows[0], "full export lost its oldest retained fixture row");
        assert.equal(exported.length, rowCount, "full export must conserve every retained fixture row");
        assert.equal(exported.at(-1), exportRows.at(-1));
    } finally {
        await closeLogger();
        proxy.closeAllConnections?.();
        upstream.closeAllConnections?.();
        const closedP = new Promise<void>((res) => proxy.once("close", () => res()));
        const closedU = new Promise<void>((res) => upstream.once("close", () => res()));
        proxy.close();
        upstream.close();
        await Promise.race([Promise.all([closedP, closedU]), sleep(2000)]);
    }
});
