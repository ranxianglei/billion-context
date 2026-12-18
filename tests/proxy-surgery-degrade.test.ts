// PR #8854 review P0-1 / P1-5: the anonymous (proxy/idless) lane's history
// surgery contract, end to end over real HTTP.
//
// The swap pairs a client row against the op-log row in the same structural
// slot. Before the log's bytes may win the slot, egressRowsEquivalent must
// see role + contentType + text all equal — a faithful echo (the append-only
// contract every proxy client runs) passes; a mid-history edit/insert/
// delete/replacement does not, and that turn is SURGERY:
//
//   1. the kernel runs on the CLIENT's bytes (never the log's stale bytes —
//      the pre-fix silent corruption: new rows discarded, deleted rows
//      replayed, assistant bytes landing in user slots), and
//   2. the record re-anchors the log to the client's view (idless rows carry
//      no rid declaration → diffEgressView forceRetire), so the next
//      faithful echo pairs cleanly and the swap resumes.
//
// Each test pins all three beats: surgery turn (client bytes ride, loud
// warn), convergence (faithful echo served from the log, no surgery), and
// the POSITIVE red line on turn 2: a faithful echo's outbound IS the log
// view + the fresh tail (the kernel never eats a raw resend).
//
// Harness mirrors proxy-egress-e2e / issue7398-egress-serve-e2e (in-process
// startServer over a fake upstream that records every outbound body).
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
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
async function closeServer(server: http.Server): Promise<void> {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3000);
        server.close(() => { clearTimeout(t); resolve(); });
    });
}
function flowRows(dbPath: string, sessionId: string): Array<Record<string, unknown>> {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        return db.prepare(
            "SELECT row_type, rid, msgid, part_num, type, direction FROM egress_flow WHERE session_id = ? ORDER BY op_seq",
        ).all(sessionId) as Array<Record<string, unknown>>;
    } finally { db.close(); }
}
function stateRows(dbPath: string, sessionId: string): Array<Record<string, unknown>> {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        return db.prepare(
            "SELECT rid, msgid, type, direction, bytes FROM egress_state WHERE session_id = ? ORDER BY rid",
        ).all(sessionId) as Array<Record<string, unknown>>;
    } finally { db.close(); }
}

interface Harness {
    post: (path: string, session: string, body: unknown) => Promise<{ status: number; text: string }>;
    seenBodies: Array<{ path: string; body: Record<string, unknown> }>;
    close: () => Promise<void>;
    dbPath: string;
    logs: string[];
}

async function makeHarness(): Promise<Harness> {
    const dir = mkdtempSync(join(tmpdir(), "bc8821-surgery-"));
    const dbPath = join(dir, "sessions", "index.db");
    const logs: string[] = [];
    const seenBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const XDG_KEYS = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;
    for (const key of XDG_KEYS) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    setLogCapture((_lvl, m) => { logs.push(m); });
    setRegistryForTest({});
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let body: Record<string, unknown> = {};
            try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* discovery */ }
            const pathname = new URL(req.url ?? "/", "http://x").pathname;
            seenBodies.push({ path: pathname, body });
            res.writeHead(200, { "content-type": "application/json" });
            if (pathname === "/v1/responses") {
                res.end(JSON.stringify({
                    id: "resp-test", object: "response", status: "completed", model: MODEL,
                    output: [{ type: "message", id: "msg_o", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
                    usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
                }));
                return;
            }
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
    const srv = await startServer(opts);
    await listen(srv);
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const post = (path: string, session: string, body: unknown) =>
        fetch(`${base}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer k", "x-acp-session": session },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        }).then(async (r) => ({ status: r.status, text: await r.text() }));
    const close = async () => {
        await closeServer(srv);
        await closeServer(upstream);
        store.closeQuietly();
        setLogCapture(null);
        rmSync(dir, { recursive: true, force: true });
    };
    return { post, seenBodies, close, dbPath, logs };
}

/** The conversation the upstream actually received: message contents in
 * order, system rows + the ACP tag explainer filtered out, and the per-row
 * `<acp …>mNNNNN</acp>` metadata prefix stripped (proxy tag injection is
 * orthogonal to what the seam served — the assertions pin CONTENT and order). */
const ACP_TAG_PREFIX = /^<acp [^>]*>m\d+<\/acp>\n?/;
function upstreamContents(h: Harness): string[] {
    const body = h.seenBodies[h.seenBodies.length - 1]!.body;
    const msgs = body["messages"];
    const input = body["input"];
    const rows: Array<Record<string, unknown>> = [];
    if (Array.isArray(msgs)) {
        for (const m of msgs) rows.push(m as Record<string, unknown>);
    } else if (Array.isArray(input)) {
        for (const m of input) rows.push(m as Record<string, unknown>);
    }
    const out: string[] = [];
    for (const m of rows) {
        if (m["role"] === "system") continue;
        const c = m["content"];
        if (typeof c === "string") out.push(c.replace(ACP_TAG_PREFIX, ""));
        else if (Array.isArray(c)) {
            for (const part of c) {
                const p = part as Record<string, unknown>;
                const t = p["text"] ?? p["content"];
                if (typeof t === "string") out.push(t.replace(ACP_TAG_PREFIX, ""));
            }
        }
    }
    return out.filter((c) => !c.startsWith("ACP TAGS"));
}
function surgeryWarns(h: Harness): number {
    return h.logs.filter((l) => l.includes("diverges from the served view")).length;
}
function serveLogs(h: Harness): number {
    return h.logs.filter((l) => l.includes("egress-serve: served")).length;
}

// ---------------------------------------------------------------------------
// The positive red line: a faithful echo's outbound IS the log view + the
// fresh tail — the kernel eats the table, never the raw resend.
// ---------------------------------------------------------------------------
test("faithful echo: the outbound rides the op-log view + the fresh tail (the red line)", async () => {
    const h = await makeHarness();
    const S = "surgery-faithful";
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "AAA-first" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        // t2: the client resends exactly what it was served (the upstream's
        // assistant reply "ok" included) + a fresh tail.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "CCC-third" },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        assert.deepEqual(upstreamContents(h), ["AAA-first", "ok", "CCC-third"], "the outbound is the log view + the fresh tail, in order");
        assert.equal(surgeryWarns(h), 0, "a faithful echo never trips surgery");
        assert.ok(serveLogs(h) >= 1, "the outbound was served from the op-log");
        // The ledger converged on the client's view: three conversation rows
        // (t1's user row + t2's fresh tail + the assistant replies).
        const rows = flowRows(h.dbPath, S);
        assert.ok(rows.length >= 3, `the flow recorded the turns (got ${rows.length}: ${JSON.stringify(rows)})`);
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// CASE1 (review P0-1): idless FULL REPLACEMENT — the /compact shape. The
// client replaces its whole history with one summary. Pre-fix: the swap's
// arrival-order pairing served the log's first row over the summary and the
// model saw only "AAA-first" forever (view collapse, 200, zero warnings).
// ---------------------------------------------------------------------------
test("idless replacement (compaction shape): surgery — the client's bytes ride, the log re-anchors, the next echo converges", async () => {
    const h = await makeHarness();
    const S = "surgery-replace";
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "AAA-first" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "CCC-third" },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: the client replaces everything with a summary (idless — no ids,
        // no envelope, no plugin header).
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "SUMMARY-of-everything" }] });
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 300)}`);
        assert.deepEqual(upstreamContents(h), ["SUMMARY-of-everything"], "the surgery turn runs on the client's bytes — the summary reaches the model, the stale first row is NOT replayed");
        assert.equal(surgeryWarns(h), 1, "the divergence is loud, never silent");
        // t4: the faithful echo of the re-anchored view — the swap resumes.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "SUMMARY-of-everything" }] });
        assert.equal(r.status, 200, `t4: ${r.status} ${r.text.slice(0, 300)}`);
        assert.deepEqual(upstreamContents(h), ["SUMMARY-of-everything"], "the re-anchored log view is served back");
        assert.equal(surgeryWarns(h), 1, "the faithful echo after re-anchor does NOT re-trip surgery — the log converged");
        assert.ok(serveLogs(h) >= 2, "t2 and t4 served from the op-log");
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// CASE2 (review P0-1): middle deletion + fresh tail with wire ids present —
// the deleted row must not be replayed and the new row must arrive. Pre-fix:
// arrival-order pairing served the deleted row's bytes over the fresh tail
// (the new message never reached the model; the deleted one came back).
// ---------------------------------------------------------------------------
test("responses middle deletion: surgery — the deleted row is not replayed, the fresh tail arrives", async () => {
    const h = await makeHarness();
    const S = "surgery-delete";
    const turn = (input: Array<Record<string, unknown>>) =>
        h.post("/v1/responses", S, { model: MODEL, max_output_tokens: 1024, input });
    try {
        let r = await turn([{ type: "message", role: "user", content: "AAA-first", id: "msg_adv_r1" }]);
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await turn([
            { type: "message", role: "user", content: "AAA-first", id: "msg_adv_r1" },
            { type: "message", role: "assistant", content: "ok", id: "msg_adv_a1" },
            { type: "message", role: "user", content: "BBB-second", id: "msg_adv_r2" },
        ]);
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: BBB-second deleted, CCC-third appended in its slot.
        r = await turn([
            { type: "message", role: "user", content: "AAA-first", id: "msg_adv_r1" },
            { type: "message", role: "assistant", content: "ok", id: "msg_adv_a1" },
            { type: "message", role: "user", content: "CCC-third", id: "msg_adv_r3" },
        ]);
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 300)}`);
        const got = upstreamContents(h);
        assert.ok(got.includes("CCC-third"), `the fresh tail reaches the model (got ${JSON.stringify(got)})`);
        assert.ok(!got.includes("BBB-second"), `the deleted row is NOT replayed (got ${JSON.stringify(got)})`);
        assert.equal(surgeryWarns(h), 1, "the divergence is loud");
        // t4: faithful echo of the re-anchored view.
        r = await turn([
            { type: "message", role: "user", content: "AAA-first", id: "msg_adv_r1" },
            { type: "message", role: "assistant", content: "ok", id: "msg_adv_a1" },
            { type: "message", role: "user", content: "CCC-third", id: "msg_adv_r3" },
        ]);
        assert.equal(r.status, 200, `t4: ${r.status} ${r.text.slice(0, 300)}`);
        const got4 = upstreamContents(h);
        assert.deepEqual(got4.filter((c) => c !== "ok"), ["AAA-first", "CCC-third"], "the re-anchored log view is served back");
        assert.equal(surgeryWarns(h), 1, "the faithful echo after re-anchor does NOT re-trip surgery");
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// CASE3 (review P0-1): mid-insertion — the structural key does not carry the
// role, so an inserted user row can pair onto an assistant slot. Pre-fix:
// assistant bytes landed in the user slot (role mismatch, adjacent replies
// merged). Post-fix: the equivalence check sees the role diverge → surgery.
// ---------------------------------------------------------------------------
test("idless mid-insertion: surgery — no role-mismatched slot swap", async () => {
    const h = await makeHarness();
    const S = "surgery-insert";
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "AAA-first" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "assistant", content: "ok" },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: insert a user row between the first user row and the reply.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "user", content: "XXX-inserted" },
            { role: "assistant", content: "ok" },
        ] });
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 300)}`);
        const got = upstreamContents(h);
        assert.deepEqual(got, ["AAA-first", "XXX-inserted", "ok"], "the inserted row arrives in its own slot — no assistant bytes land in a user slot");
        assert.equal(surgeryWarns(h), 1, "the role divergence is loud");
        // t4: faithful echo — converged.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "user", content: "XXX-inserted" },
            { role: "assistant", content: "ok" },
        ] });
        assert.equal(r.status, 200, `t4: ${r.status} ${r.text.slice(0, 300)}`);
        assert.deepEqual(upstreamContents(h), ["AAA-first", "XXX-inserted", "ok"], "the re-anchored log view is served back");
        assert.equal(surgeryWarns(h), 1, "the faithful echo after re-anchor does NOT re-trip surgery");
    } finally { await h.close(); }
});
// ---------------------------------------------------------------------------
// Review round 2 P1-1: client content that ITSELF starts with a well-formed
// acp tag (the model mimics the format, the client pastes tagged content).
// The kernel PREPENDS its own ref tag on top at record time — the logged row
// carries TWO leading tags while the client's echo carries only its own. A
// single strip per side would compare `<foreign>`+text vs text: permanently
// asymmetric, surgery every turn with no exit. stripLeadingRefTag loops (the
// full run of consecutive leading tags, both sides) — the comparison stays
// symmetric and the swap converges.
// ---------------------------------------------------------------------------
test("foreign leading acp tag in client content: the loop-strip keeps the comparison symmetric — no surgery loop (review P1-1)", async () => {
    const h = await makeHarness();
    const S = "surgery-foreign-tag";
    // m00999 is unreachable in a short session (retireAll mints only a few
    // rids per turn), so the kernel's own-tag peel never claims this tag.
    const TRICKY = '<acp tokens="3" type="text">m00999</acp>\nTRICKY';
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "A1" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "A1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: TRICKY },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: the echo pairs the double-tagged log row against the client's
        // single-tag row — the loop-strip makes them equal. Pre-fix: surgery
        // every turn with no exit (the re-anchor re-prepends a tag forever).
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "A1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: TRICKY },
            { role: "assistant", content: "ok" },
            { role: "user", content: "D1" },
        ] });
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 200)}`);
        assert.equal(surgeryWarns(h), 0, `surgery warns=${surgeryWarns(h)} — a foreign leading tag must not loop (pre-fix: +1 per turn, no exit)`);
        assert.ok(upstreamContents(h).some((c) => c.includes("TRICKY")), "the tagged content still reaches the model");
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "A1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: TRICKY },
            { role: "assistant", content: "ok" },
            { role: "user", content: "D1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "D2" },
        ] });
        assert.equal(r.status, 200, `t4: ${r.status} ${r.text.slice(0, 200)}`);
        assert.equal(surgeryWarns(h), 0, "t4 stays converged — the loop has no birth");
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// Review round 2 F4: an IN-PLACE text edit in a paired slot (one character
// changed, same shape) — the divergence is same-slot text → surgery, loud,
// the edited bytes ride, the log re-anchors, the echo converges.
// ---------------------------------------------------------------------------
test("in-place text edit in a paired slot: surgery — the client's edited bytes ride, loudly (review F4)", async () => {
    const h = await makeHarness();
    const S = "surgery-inplace";
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "AAA-first" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "assistant", content: "ok" },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: the client edits its FIRST row in place (one character).
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first-EDITED" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "CCC-third" },
        ] });
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 200)}`);
        assert.deepEqual(upstreamContents(h), ["AAA-first-EDITED", "ok", "CCC-third"], "the edited bytes ride — the log's stale first row is NOT replayed");
        assert.equal(surgeryWarns(h), 1, "the in-place edit is loud");
        // t4: the faithful echo of the edited view — converged.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first-EDITED" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "CCC-third" },
        ] });
        assert.equal(r.status, 200, `t4: ${r.status} ${r.text.slice(0, 200)}`);
        assert.deepEqual(upstreamContents(h), ["AAA-first-EDITED", "ok", "CCC-third"], "the re-anchored view is served back");
        assert.equal(surgeryWarns(h), 1, "the echo after re-anchor does NOT re-trip surgery");
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// Review round 2 P1-2: a sliding-context-window client — it drops the OLDEST
// rows and keeps every row from an offset on (+ appends). Pre-window-check:
// every slide was a surgery turn (arrival pairing diverges at slot 0), so a
// client that slides every turn degraded forever and the kernel ate its raw
// resend every turn — the red line, permanently broken for the busiest
// anonymous shape. The window check serves the ledger bytes for the retained
// window and re-anchors the log to it (the surgery record path — the diff's
// occurrence pairing cannot represent a dropped front for idless rows). The
// seam-level identity pin (the retained rows ARE the ledger's rows) lives in
// tests/egress-window-bytes.test.ts.
// ---------------------------------------------------------------------------
test("sliding context window: the ledger bytes ride, the log re-anchors — no permanent degradation (review P1-2)", async () => {
    const h = await makeHarness();
    const S = "surgery-window";
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "AAA-first" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "BBB-second" },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: the client slides — AAA-first dropped, the rest kept, CCC-third
        // appended. (The kept span may pair from a later offset when the
        // dropped front's rows repeat content — the served bytes are the
        // ledger's either way.)
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "assistant", content: "ok" },
            { role: "user", content: "BBB-second" },
            { role: "user", content: "CCC-third" },
        ] });
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 200)}`);
        assert.equal(surgeryWarns(h), 0, "a front-truncation window is NOT a divergent surgery — no warn; the ledger bytes ride and the log re-anchors");
        // #8856: the retained window serves from the LOG — and the log's bytes
        // carry the record-time citation tag (owner assertion #1), so the
        // served text is the tagged ledger bytes; the fresh tail is the
        // client's (untagged).
        assert.deepEqual(upstreamContents(h), [`<acp tokens="1" type="text">m00004</acp>\nok`, "BBB-second", "CCC-third"], "the retained window serves from the log + the fresh tail");
        // t4: a faithful echo of the slid view — the swap stays converged.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "assistant", content: "ok" },
            { role: "user", content: "BBB-second" },
            { role: "user", content: "CCC-third" },
        ] });
        assert.equal(r.status, 200, `t4: ${r.status} ${r.text.slice(0, 200)}`);
        assert.equal(surgeryWarns(h), 0, "the slid view stays converged");
        // The truncation is recorded: the dropped front retired (D), the
        // fresh tail inserted (I) — the flow tracks the window, no 500.
        const rows = flowRows(h.dbPath, S);
        assert.ok(rows.some((x) => x["row_type"] === "D"), `the retire run is recorded: ${JSON.stringify(rows.map((x) => x["row_type"]))}`);
        assert.ok(rows.some((x) => x["row_type"] === "I"), "the fresh tail is recorded");
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// Review round 3 B-P1-1: a surgery turn stamps its outbound ref tags with one
// rid generation and the record re-anchors with another UNLESS the stamp
// forwards retireAll — the wire would carry one generation's numbers over the
// other's rows (#8774-F2's failure class: the number minted must BE the
// number recorded). Pre-fix: the stamp's prospective diff ran without
// retireAll (it paired the pre-surgery view), the record force-retired it —
// every re-anchored row's tag pointed at a retired rid.
// ---------------------------------------------------------------------------
test("surgery turn: the recorded rows' ref tag IS their rid — one generation (review B-P1-1)", async () => {
    const h = await makeHarness();
    const S = "surgery-ridtag";
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "AAA-first" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first" },
            { role: "assistant", content: "ok" },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: in-place edit — a surgery turn. The re-anchored log rows must
        // carry tags whose numbers ARE their rids.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "AAA-first-EDITED" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "CCC-third" },
        ] });
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 200)}`);
        assert.equal(surgeryWarns(h), 1, "the edit is a surgery turn");
        const rows = stateRows(h.dbPath, S).filter((x) => Number(x["rid"]) !== 0);
        assert.ok(rows.length >= 3, `the re-anchored log has rows (got ${rows.length})`);
        for (const row of rows) {
            const bytes = JSON.parse(String(row["bytes"])) as { text?: string; id?: string };
            const m = /^<acp [^>]*>m(\d+)<\/acp>/.exec(bytes.text ?? "");
            // #8856 (owner assertion #1): EVERY addressable row now carries a
            // record-time tag — the old "model-output rows are recorded
            // WITHOUT a leading tag" skip is dead. The one-generation
            // invariant: the tag's number IS the row's rid.
            assert.ok(m, `row rid=${row["rid"]}: no leading citation tag — flow bytes must carry one (owner assertion #1)`);
            assert.equal(Number(m[1]), Number(row["rid"]), `row rid=${row["rid"]}: its recorded tag is m${m[1]} — the stamp minted a different generation (B-P1-1)`);
            // The wire id: echo rows ride the server-issued r<rid> (the
            // look-ahead stamp rewrote their h_ id before record); model-
            // output rows are created AFTER the look-ahead and keep their
            // content-addressed h_ id in bytes — the server row identity for
            // those lives in the rid column, not in bytes.id.
            if (typeof bytes.id === "string" && bytes.id.startsWith("r")) {
                assert.equal(bytes.id, `r${row["rid"]}`, `row rid=${row["rid"]}: the recorded wire id is ${bytes.id}`);
            } else {
                assert.match(bytes.id ?? "", /^h_[0-9a-f]{16}/, `row rid=${row["rid"]}: unexpected wire id shape ${bytes.id}`);
            }
        }
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// Review round 3 B-P2-1: the chain-anchor gate exempts reanchor turns — and
// since #8854 a SURGERY re-anchor is client-driven. Without that exemption a
// chain-declaring client that edits history would 400, the record would never
// land, the log would stay stale, and every resend would re-diverge: a 400
// loop with no exit. The exemption predates the surgery contract (it was the
// create bootstrap's); this pin keeps it for the second kind.
// ---------------------------------------------------------------------------
test("chain-declared client + divergent resend: the surgery re-anchor records — no chain fault (review B-P2-1)", async () => {
    const h = await makeHarness();
    const S = "surgery-chain";
    const turn = (input: Array<Record<string, unknown>>, previous?: string) =>
        h.post("/v1/responses", S, { model: MODEL, max_output_tokens: 1024, input, ...(previous === undefined ? {} : { previous_response_id: previous }) });
    const EDITED_INPUT = [
        { type: "message", role: "user", content: "AAA-first-EDITED", id: "msg_adv_r1" },
        { type: "message", role: "assistant", content: "ok", id: "msg_adv_a1" },
        { type: "message", role: "user", content: "CCC-third", id: "msg_adv_r2" },
    ];
    try {
        // t1: bootstrap — the ledger takes the turn (u1 recorded WITH the
        // kernel's leading ref tag).
        let r = await turn([{ type: "message", role: "user", content: "AAA-first", id: "msg_adv_r1" }]);
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        // t2: chain-declared AND divergent (in-place edit) — the surgery
        // re-anchor must record (reanchor exemption), not fault 400.
        r = await turn(EDITED_INPUT, "resp-1");
        assert.equal(r.status, 200, `t2 surgery recorded, not faulted: ${r.status} ${r.text.slice(0, 300)}`);
        assert.equal(surgeryWarns(h), 1, "the divergence is loud");
        assert.ok(!h.logs.some((l) => l.includes("chain declaration unverifiable")), "no chain-anchor fault fired");
        // t3: the faithful echo converges — the log re-anchored to the edit.
        // No chain declaration HERE on purpose: a chained client that re-sends
        // prior rows WITHOUT the kernel's leading tag collides with the
        // recorded tagged bytes (the record diff compares raw; the U ruling
        // drops the update, and the chain gate 400s a chain-declared turn —
        // the 2026-12-10 ruling working as intended for a rewriting client).
        // A production chained client echoes the served body verbatim, tags
        // included, and never trips that path.
        r = await turn(EDITED_INPUT);
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 300)}`);
        assert.equal(surgeryWarns(h), 1, "the echo after re-anchor does NOT re-trip surgery");
        assert.ok(upstreamContents(h).includes("AAA-first-EDITED"), "the re-anchored view is served back");
    } finally { await h.close(); }
});

// ---------------------------------------------------------------------------
// Review round 3 A-P2-4: TWO consecutive foreign leading tags — the loop
// strip must peel the FULL run (the kernel's tag + both foreign ones), not
// one. A single strip leaves the second foreign tag on the server side: the
// comparison is permanently asymmetric again — P1-1's surgery loop, one tag
// deeper.
// ---------------------------------------------------------------------------
test("double foreign leading tags: the loop strip peels the full run — no surgery loop (review A-P2-4)", async () => {
    const h = await makeHarness();
    const S = "surgery-double-tag";
    // Both numbers are unreachable in a short session, so the kernel's own
    // tag peel never claims them (same reasoning as the single-tag test).
    const TRICKY = '<acp tokens="3" type="text">m00998</acp>\n<acp tokens="3" type="text">m00999</acp>\nDOUBLE';
    try {
        let r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [{ role: "user", content: "A1" }] });
        assert.equal(r.status, 200, `t1: ${r.status} ${r.text.slice(0, 200)}`);
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "A1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: TRICKY },
        ] });
        assert.equal(r.status, 200, `t2: ${r.status} ${r.text.slice(0, 200)}`);
        // t3: the echo pairs the TRIPLE-tagged log row (kernel + both foreign)
        // against the client's double-tag row — the loop strip makes them
        // equal. Pre-fix (single strip): surgery every turn, no exit.
        r = await h.post("/v1/chat/completions", S, { model: MODEL, max_tokens: 1024, messages: [
            { role: "user", content: "A1" },
            { role: "assistant", content: "ok" },
            { role: "user", content: TRICKY },
            { role: "assistant", content: "ok" },
            { role: "user", content: "D1" },
        ] });
        assert.equal(r.status, 200, `t3: ${r.status} ${r.text.slice(0, 200)}`);
        assert.equal(surgeryWarns(h), 0, `surgery warns=${surgeryWarns(h)} — a double foreign tag must not loop (single strip: +1 per turn, no exit)`);
        assert.ok(upstreamContents(h).some((c) => c.includes("DOUBLE")), "the tagged content still reaches the model");
    } finally { await h.close(); }
});
