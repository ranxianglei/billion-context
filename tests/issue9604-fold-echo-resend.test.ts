// #9604: a stateless client's full-history resend that contains FOLD ECHOES
// (pre-fold originals the ledger already retired into a summary) must NOT
// silently degrade into a full write that re-records the folded content.
//
// The mechanism (observed, diag 2026-12-28): turn 1 records [F1..A6] as
// rids 1..12 plus the response (rid 13). A fold over refs m00001..m00009
// retires rid 2..9 into the block's summary — rid 1 (F1, the conversation
// head) STAYS LIVE (the kernel protects it), so the live/retired split is
// DERIVED from the view below, never hardcoded. The stateless client then
// resends its whole history [F1..A6]. The swap base lost the retired rows,
// so arrival-order pairing over the LIVE-only groups MIS-PAIRS the echoes
// across the fold gap (A1 consumes A5's slot, F2 consumes F6's slot, ...),
// the echoes fall to the tail, and the record leg BIRTHS them under NEW
// rids — the frozen dup-write assertion only catches rewrites of EXISTING
// rids, a birth takes a new one. Observed pre-fix: rids 14..21 re-record
// F3,A3,F4,A4,F5,A5,F6,A6 — the folded content written twice, silently.
//
// #9604 wants the echo RECOGNISED (no-op / incremental) — never the silent
// full write. The fix (PR #9644: a bootstrap-continuation matcher in
// assembleBootstrapContinuation that matches the re-send against the FULL
// skip-D flow, so fold-retired rows are recognized instead of re-booked) makes
// the resend a no-op: covered content never re-appears, survivors stay
// exactly-once, and a genuine fresh tail still records exactly once. These
// tests pin that state-level outcome.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";

const MODEL = "gpt-test";
const MAIN_SYSTEM = "You are the test harness main agent.";

function filler(tag: string): string {
    return `${tag}-` + "z".repeat(900);
}

type Rig = { proxyPort: number; upstreamPort: number; proxy: http.Server; upstream: http.Server; bodies: string[]; store: SessionStore };

async function startRig(tag: string): Promise<Rig> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bili-9604-${tag}-`));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
    setLogCapture(() => {});

    setRegistryForTest({});
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present (the seam must be armed)");

    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        let b = "";
        req.on("data", (c: Buffer) => (b += c.toString("utf8")));
        req.on("end", () => {
            bodies.push(b);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _resetPluginStateForTest();
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: {} },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000, {
            preserveRecentMessages: 3,
            preserveRecentTokens: 0,
            compress: { minCompressRange: 500, maxSummaryLength: 20_000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: false },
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
    } as ProxyOptions);
    await once(proxy, "listening");
    return { proxyPort: (proxy.address() as { port: number }).port, upstreamPort, proxy, upstream, bodies, store };
}

async function closeRig(rig: Rig): Promise<void> {
    rig.store.closeQuietly();
    rig.proxy.close();
    rig.proxy.closeIdleConnections?.();
    await once(rig.proxy, "close");
    rig.upstream.close();
    rig.upstream.closeIdleConnections?.();
    await once(rig.upstream, "close");
    setLogCapture(null);
}

function parseRefIds(body: string): string[] {
    let messages: Array<{ role?: string; content?: unknown }> = [];
    try {
        messages = (JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
    } catch {
        return [];
    }
    const text = messages
        .filter((m) => m.role !== "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
    const ids: string[] = [];
    const re = /\x3c(?:acp|dcp-message-id)[^\x3e]*>\s*(m\d+)\s*<\/(?:acp|dcp-message-id)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) ids.push(m[1]!);
    return ids;
}

// The stateless client's whole history: six user/assistant pairs, ~900 chars
// each so the fold range clears minCompressRange.
const HISTORY_MARKERS = ["F1-", "A1-", "F2-", "A2-", "F3-", "A3-", "F4-", "A4-", "F5-", "F6-", "A5-", "A6-"];
function history12(): Array<{ role: string; content: string }> {
    return [
        { role: "user", content: filler("F1") }, { role: "assistant", content: filler("A1") },
        { role: "user", content: filler("F2") }, { role: "assistant", content: filler("A2") },
        { role: "user", content: filler("F3") }, { role: "assistant", content: filler("A3") },
        { role: "user", content: filler("F4") }, { role: "assistant", content: filler("A4") },
        { role: "user", content: filler("F5") }, { role: "assistant", content: filler("A5") },
        { role: "user", content: filler("F6") }, { role: "assistant", content: filler("A6") },
    ];
}

type ViewRow = { bytes?: unknown; direction?: unknown };
function liveHits(view: ViewRow[], marker: string): number {
    return view.filter((r) => typeof r.bytes === "string" && r.bytes.includes(marker)).length;
}
function reqRows(view: ViewRow[]): number {
    return view.filter((r) => r.direction === "req").length;
}
// The fold's summary carrier (#9556, supersedes #9010): booked ONCE at fold
// time — it is the pruned client summary's only landing point — as a
// direction="req" row. A pure echo must book NO ADDITIONAL carrier (the count
// is unchanged from the fold); an echo-with-fresh-tail books only the tail.
function carrierCount(view: ViewRow[]): number {
    return view.filter((r) => typeof r.bytes === "string" && r.bytes.includes("acp_summary")).length;
}

// The fold retires SOME of the covered rows and protects others (the kernel
// kept the conversation head in the observed run). Derive the split from the
// live view — never hardcode which markers survived.
function deriveFoldSplit(viewFold: ViewRow[]): { retired: string[]; survivors: string[] } {
    const retired: string[] = [];
    const survivors: string[] = [];
    for (const m of HISTORY_MARKERS) {
        const hits = liveHits(viewFold, m);
        assert.ok(hits === 0 || hits === 1, `premise: ${m} must be live exactly once or retired, got ${hits}`);
        (hits === 0 ? retired : survivors).push(m);
    }
    assert.ok(retired.length >= 4, `premise: the fold must retire covered rows (got ${retired.length})`);
    assert.ok(survivors.length >= 3, `premise: the fold must leave recent rows live (got ${survivors.length})`);
    return { retired, survivors };
}

// rid-only ruling 2026-12-18: the leading acp tag carries the rid and is what
// BINDS a resend to its ledger row (same shape as the 8921/9232 files).
const TAG = (rid: number, tok = 177) =>
    `\x3cacp tokens="${tok}" type="text">m${String(rid).padStart(5, "0")}<\/acp>\n`;

async function foldRefs(rig: Rig, conv: string, refIds: string[], toIndex: number, summary: string): Promise<void> {
    const toolRes = await fetch(`http://127.0.0.1:${rig.proxyPort}/__bili/plugin/tool`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            conversationId: conv,
            tool: "compress",
            args: {
                topic: "9604 fold",
                content: [{ startId: refIds[0]!, endId: refIds[toIndex]!, topic: "9604 fold", summary }],
            },
        }),
        signal: AbortSignal.timeout(60_000),
    });
    const toolJson = (await toolRes.json()) as Record<string, unknown>;
    assert.ok(toolRes.status === 200 && toolJson.ok === true, `compress must succeed: HTTP ${toolRes.status} ${JSON.stringify(toolJson).slice(0, 400)}`);
}

function makePost(rig: Rig, conv: string) {
    const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
    const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
    return (messages: Array<{ role: string; content: string }>) =>
        fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }), signal: AbortSignal.timeout(60_000) });
}

// ---------------------------------------------------------------------------
// #9604-1: idless stateless full resend after a fold. The echoed pre-fold
// originals must not be re-recorded; survivors stay exactly-once; the resend
// records NO new request rows (it is a no-op, not a silent full write).
// ---------------------------------------------------------------------------
test("#9604-1: idless full resend after fold does not re-record covered content (no silent full write)", { timeout: 120_000 }, async () => {
    const rig = await startRig("echo-idless");
    try {
        const conv = "i9604-idless";
        const post = makePost(rig, conv);
        const st = rig.store.egressOpLogStore()!;

        const r1 = await post(history12());
        assert.equal(r1.status, 200, `cold-start turn -> ${r1.status}: ${(await r1.text()).slice(0, 300)}`);
        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.equal(refIds.length, 12, `expected 12 tagged refs on the wire, got ${refIds.length}`);

        // Fold covers refs[0..8] (F1..F5). Which rows actually retire is the
        // kernel's call (it protects the conversation head) — derive it.
        await foldRefs(rig, conv, refIds, 8, "9604 fold summary: the first nine turns were consumed by compression; the remaining recent turns stay verbatim.");

        const viewFold = st.egressStateView(conv) as ViewRow[];
        const { retired, survivors } = deriveFoldSplit(viewFold);
        const reqAfterFold = reqRows(viewFold);

        // Turn 2: the SAME whole history resent (the stateless protocol).
        // A PURE echo — zero fresh rows. #9604 identifies the fold echoes and
        // drops them at the swap; #9606 (merged) then makes the zero-fresh
        // outcome a clean 200 no-op at the record leg (the two -1s split:
        // pure-resend vs misalignment). Before this fix the same resend
        // silently full-wrote the folded rows (200 + duplicates). Now the fold
        // echo is NEVER re-recorded (the rule-0 invariant #9604 pins) AND the
        // turn succeeds cleanly — no silent write, no loud fault.
        const r2 = await post(history12());
        assert.equal(r2.status, 200, `pure echo resend must be a clean no-op (200), not a silent full write nor a loud fault -> ${r2.status}: ${(await r2.text()).slice(0, 300)}`);

        const viewT2 = st.egressStateView(conv) as ViewRow[];
        for (const m of retired) {
            assert.equal(liveHits(viewT2, m), 0, `retired content ${m} must NOT be re-recorded by the echo resend (got ${liveHits(viewT2, m)} live row(s)) — the fold echo silently full-wrote`);
        }
        for (const m of survivors) {
            assert.equal(liveHits(viewT2, m), 1, `survivor ${m} must appear exactly once after the echo resend (got ${liveHits(viewT2, m)})`);
        }
        assert.equal(reqRows(viewT2), reqAfterFold, `the echo resend must record NO new request rows (got ${reqRows(viewT2) - reqAfterFold})`);
        assert.equal(carrierCount(viewT2), carrierCount(viewFold), `a pure echo must book NO ADDITIONAL fold carrier — the carrier is booked once, at fold time (#9556); got ${carrierCount(viewT2)} vs fold ${carrierCount(viewFold)}`);
    } finally {
        await closeRig(rig);
    }
});

// ---------------------------------------------------------------------------
// #9604-2: tagged echo — the client echoes the server's wire verbatim, so
// every row carries its rid tag. Same rid-aligned shape as #9604-1 (the tag
// is the identity channel for rows that REACH the record leg; the swap's
// retired-slot pairing drops the echoes before they get there).
// ---------------------------------------------------------------------------
test("#9604-2: tagged echo of the folded history records nothing new", { timeout: 120_000 }, async () => {
    const rig = await startRig("echo-tagged");
    try {
        const conv = "i9604-tagged";
        const post = makePost(rig, conv);
        const st = rig.store.egressOpLogStore()!;

        const r1 = await post(history12());
        assert.equal(r1.status, 200, `cold-start turn -> ${r1.status}`);
        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.equal(refIds.length, 12);
        await foldRefs(rig, conv, refIds, 8, "9604 fold summary: the first nine turns were consumed by compression; the remaining recent turns stay verbatim.");

        const viewFold = st.egressStateView(conv) as ViewRow[];
        const { retired, survivors } = deriveFoldSplit(viewFold);
        const reqAfterFold = reqRows(viewFold);

        // Turn 2: the same history, but each row keeps the rid tag the server
        // stamped on the wire (verbatim echo — the real-client shape).
        const rids = refIds.map((r) => parseInt(r.slice(1), 10));
        const tagged = history12().map((m, i) => ({ role: m.role, content: TAG(rids[i]!) + m.content }));
        // Pure echo (zero fresh rows) — same shape as #9604-1: the continuation
        // matcher recognizes every fold echo against the full flow; #9606
        // (merged) makes the zero-fresh outcome a clean 200 no-op. The tagged
        // echo records nothing new and the turn succeeds (no silent write, no
        // loud fault).
        const r2 = await post(tagged);
        assert.equal(r2.status, 200, `tagged echo resend must be a clean no-op (200) -> ${r2.status}: ${(await r2.text()).slice(0, 300)}`);

        const viewT2 = st.egressStateView(conv) as ViewRow[];
        for (const m of retired) {
            assert.equal(liveHits(viewT2, m), 0, `covered content ${m} must NOT be re-recorded by the tagged echo (got ${liveHits(viewT2, m)})`);
        }
        for (const m of survivors) {
            assert.equal(liveHits(viewT2, m), 1, `survivor ${m} exactly once after the tagged echo (got ${liveHits(viewT2, m)})`);
        }
        assert.equal(reqRows(viewT2), reqAfterFold, `the tagged echo must record NO new request rows (got ${reqRows(viewT2) - reqAfterFold})`);
        assert.equal(carrierCount(viewT2), carrierCount(viewFold), `a pure echo must book NO ADDITIONAL fold carrier — the carrier is booked once, at fold time (#9556); got ${carrierCount(viewT2)} vs fold ${carrierCount(viewFold)}`);
    } finally {
        await closeRig(rig);
    }
});

// ---------------------------------------------------------------------------
// #9604-3: the gate must NOT over-trigger — a fold followed by a resend that
// carries a genuine fresh tail records the new rows exactly once and drops the
// fold echoes (the incremental path still works after a fold). The previous
// response row sits past the swap-base cap (egress_base_rid, #8841/#9302), so
// it is never a pairing slot; the fresh assistant tail pairs against nothing
// and falls to the tail on its own — no response echo is needed to protect it.
// ---------------------------------------------------------------------------
test("#9604-3: resend carrying a genuine fresh tail after fold records only the tail — fold echoes dropped", { timeout: 120_000 }, async () => {
    const rig = await startRig("echo-freshtail");
    try {
        const conv = "i9604-freshtail";
        const post = makePost(rig, conv);
        const st = rig.store.egressOpLogStore()!;

        const r1 = await post(history12());
        assert.equal(r1.status, 200, `cold-start turn -> ${r1.status}`);
        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.equal(refIds.length, 12);
        await foldRefs(rig, conv, refIds, 8, "9604 fold summary: the first nine turns were consumed by compression; the remaining recent turns stay verbatim.");

        const viewFold = st.egressStateView(conv) as ViewRow[];
        const { retired, survivors } = deriveFoldSplit(viewFold);
        const reqAfterFold = reqRows(viewFold);

        // Turn 2: whole history (fold echoes) + a genuine fresh pair.
        const r2 = await post([...history12(), { role: "user", content: filler("F7") }, { role: "assistant", content: filler("A7") }]);
        assert.equal(r2.status, 200, `fresh-tail resend -> ${r2.status}: ${(await r2.text()).slice(0, 300)}`);

        const viewT2 = st.egressStateView(conv) as ViewRow[];
        for (const m of ["F7-", "A7-"]) {
            assert.equal(liveHits(viewT2, m), 1, `genuine fresh row ${m} must be recorded exactly once (got ${liveHits(viewT2, m)})`);
        }
        for (const m of retired) {
            assert.equal(liveHits(viewT2, m), 0, `covered content ${m} must NOT be re-recorded (got ${liveHits(viewT2, m)})`);
        }
        for (const m of survivors) {
            assert.equal(liveHits(viewT2, m), 1, `survivor ${m} exactly once (got ${liveHits(viewT2, m)})`);
        }
        // Exactly the two fresh tail rows (F7, A7) — no fold echo, no carrier,
        // no response duplicate may slip into the ledger on this turn.
        assert.equal(reqRows(viewT2), reqAfterFold + 2, `exactly the two fresh tail rows (F7, A7) may be recorded (got ${reqRows(viewT2) - reqAfterFold})`);
    } finally {
        await closeRig(rig);
    }
});
