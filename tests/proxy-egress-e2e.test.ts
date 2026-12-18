// Proxy-mode egress-plane e2e: the HTTP-level contract for clients that ride
// the bili proxy WITHOUT the plugin (no x-bili-plugin header) under
// egressPlane ON — the posture every launcher/MITM client (codex via
// cert-MITM, claude-code via ANTHROPIC_BASE_URL, WorkBuddy, generic base-URL
// clients) runs in. The unit level is pinned by envelope-required
// (pluginMode exemption) and identity-codex-wire-ids / identity-harvest; this
// file pins the END-TO-END record outcome a proxy client actually gets:
//
//   A. idless generic proxy — every turn 200 (envelope_required is a
//      plugin-mode gate, #8552; protocol-guard never arms without the header),
//      the ledger records under the server-issued rid identity (msgid "",
//      #8514 degradation), never a fault, never an envelope in the upstream body.
//   B. codex wire-native lift (/v1/responses with input[] element ids) — the
//      lift RUNS and the turn records, but post-#8804 the msgid column is
//      rid-identity ONLY: client wire ids never ride the ledger (#8804 left
//      msgid to fall empty naturally; h_/r<rid> rows demote to "").
//   C. claude harvest (/v1/messages + x-claude-code-session-id + transcript) —
//      the harvest path runs (a pinned transcript id is logged) and the turn
//      records without fault. NOTE: the harvested uuid does NOT ride into the
//      ledger today — the anthropic msgid pin (prepare-anthropic.ts, #4491) is
//      `pluginMode &&` gated, so pure-proxy harvest hits never reach a ledger
//      row. Whether they SHOULD (and how to avoid the harvest-miss→re-base-guard
//      400 that a proven session would then hit) is an open design question —
//      see also #8797 (proposal to make the server-issued rid the unified row
//      identity across modes, replacing both h_ content hashes and client msgids,
//      which may subsume this gap); this test pins the certain contract (works,
//      no fault) and leaves the id question unpinned rather than enshrining a
//      possibly-unintended one.
//   D. claude degrade — header matches but no transcript on disk: harvest
//      misses, the turn falls back to the idless path and STILL records (200).
//
// Harness mirrors issue7398-egress-serve-e2e (in-process startServer over a
// fake upstream). Unlike that file this one reads the ledger: the egress record
// commits synchronously during each awaited request, and the server and store
// are fully closed in `finally` BEFORE index.db is opened read-only — so there
// is no live-reader/writer contention. (closeQuietly cancels — never flushes —
// pending debounced writes; the read-only open sees only already-committed rows.)

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/** Close a server best-effort: force-drop keep-alives, then wait for the
 *  close callback with a safety timer so a stuck drain can never hang the
 *  test process (the whole point of this file's finally discipline). */
async function closeServer(server: http.Server): Promise<void> {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 3000);
        server.close(() => { clearTimeout(t); resolve(); });
    });
}

/** Read one session's flow msgid multiset from index.db ("" = the rid-identity
 *  sentinel, "egress-system" = the bootstrap row; anything else is a host id).
 *  Call only after the store is closed (see file header). */
function flowMsgids(dbPath: string, sessionId: string): string[] {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        const rows = db.prepare(
            "SELECT msgid FROM egress_flow WHERE session_id = ? ORDER BY op_seq",
        ).all(sessionId) as Array<{ msgid: string | null }>;
        return rows.map((r) => r.msgid ?? "");
    } finally {
        db.close();
    }
}

test("proxy clients under egress plane ON: idless degrades to rid-identity, codex lift runs but its wire ids do not ride, claude harvest runs without fault (proxy egress record verdicts)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "proxy-egress-e2e-"));
    const dbPath = join(dir, "sessions", "index.db");
    const logs: string[] = [];
    const seenBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const A = "proxy-idless";
    const B = "proxy-codex";
    const C = randomUUID();
    const D = randomUUID();
    const claudeCfg = join(dir, "claude-cfg");
    const CU1 = randomUUID();

    const XDG_KEYS = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;
    const savedXdg = XDG_KEYS.map((k) => process.env[k]);
    for (const key of XDG_KEYS) process.env[key] = dir;
    const savedUnified = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "full";
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const savedClaudeCfg = process.env.CLAUDE_CONFIG_DIR;
    // Egress plane ON for the whole run — this file IS the egress-on contract;
    // the control arm (plane off) is issue7398's job.
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    setLogCapture((_lvl, m) => { logs.push(m); });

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
                let body: Record<string, unknown> = {};
                try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* non-JSON (discovery) */ }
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
                if (pathname === "/v1/messages") {
                    res.end(JSON.stringify({
                        id: "msg_test", type: "message", role: "assistant", model: MODEL,
                        content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
                        usage: { input_tokens: 10, output_tokens: 3 },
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
        srv = await startServer(opts);
        await listen(srv);
        const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        // NO x-bili-plugin anywhere below — that is the whole point: these are
        // proxy-mode turns (the posture the codex/claude launchers and every
        // base-URL desktop client run in).
        const post = (path: string, session: string, body: unknown, extraHeaders: Record<string, string> = {}) =>
            fetch(`${base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer k", "x-acp-session": session, ...extraHeaders },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            }).then(async (r) => ({ status: r.status, text: await r.text() }));

        // ---- A. idless generic proxy: two turns, full-history resend ----------
        let r = await post("/v1/chat/completions", A, {
            model: MODEL, max_tokens: 1024,
            messages: [{ role: "user", content: "first turn" }],
        });
        assert.equal(r.status, 200, `A turn1: ${r.status} ${r.text.slice(0, 300)}`);
        r = await post("/v1/chat/completions", A, {
            model: MODEL, max_tokens: 1024,
            messages: [
                { role: "user", content: "first turn" },
                { role: "assistant", content: "ok" },
                { role: "user", content: "second turn" },
            ],
        });
        assert.equal(r.status, 200, `A turn2: ${r.status} ${r.text.slice(0, 300)}`);

        // ---- B. codex wire-native lift: input[] element ids -> ledger ---------
        // The ids avoid the reserved spaces (no "acp_summary_" prefix, no
        // SIBMARK "x" first char, no whitespace, unique) exactly as real codex
        // msg_ ids do.
        r = await post("/v1/responses", B, {
            model: MODEL, max_output_tokens: 1024,
            input: [{ type: "message", role: "user", content: "lift me", id: "msg_proxyLift01" }],
        });
        assert.equal(r.status, 200, `B: ${r.status} ${r.text.slice(0, 300)}`);

        // ---- C. claude harvest: the harvest path runs, the turn records -------
        const transcriptDir = join(claudeCfg, "projects", "proj-c");
        mkdirSync(transcriptDir, { recursive: true });
        writeFileSync(join(transcriptDir, `${C}.jsonl`),
            JSON.stringify({ uuid: CU1, type: "user", message: { role: "user", content: "harvest me" } }) + "\n");
        process.env.CLAUDE_CONFIG_DIR = claudeCfg;
        r = await post("/v1/messages", C, {
            model: MODEL, max_tokens: 1024,
            messages: [{ role: "user", content: "harvest me" }],
        }, { "x-claude-code-session-id": C });
        assert.equal(r.status, 200, `C: ${r.status} ${r.text.slice(0, 300)}`);

        // ---- D. claude degrade: header matches, no transcript on disk ---------
        r = await post("/v1/messages", D, {
            model: MODEL, max_tokens: 1024,
            messages: [{ role: "user", content: "orphan header" }],
        }, { "x-claude-code-session-id": D });
        assert.equal(r.status, 200, `D: ${r.status} ${r.text.slice(0, 300)}`);
    } finally {
        // Close order matters: the server first (drain = every request's async
        // record work has landed in the store), then the store (flush + close
        // = index.db quiescent), and only then may the DB be read.
        if (srv) await closeServer(srv);
        if (upstream) await closeServer(upstream);
        store?.closeQuietly();
        XDG_KEYS.forEach((k, i) => {
            const v = savedXdg[i];
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        });
        if (savedUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = savedUnified;
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
        if (savedClaudeCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = savedClaudeCfg;
        setLogCapture(null);
    }

    // ---- Ledger assertions (store closed, index.db quiescent) ----------------
    // Wrapped so the temp dir is removed even when an assertion throws (the
    // cleanup must run AFTER the last DB read, hence here rather than in the
    // close/store finally above).
    try {
        const HOSTY = (m: string) => m !== "" && m !== "egress-system";
        const aIds = flowMsgids(dbPath, A);
        assert.ok(aIds.length >= 2, `A: expected flow rows, got ${aIds.length}`);
        assert.ok(!aIds.some(HOSTY), `A: idless proxy must record under rid-identity only, leaked host ids: ${aIds.filter(HOSTY).join(",")}`);

        // #8804 retired the pin mechanism: with the plane on, row identity is
        // the server-issued rid and the msgid column falls empty (h_/r<rid>
        // demote). B's teeth: the wire-native lift RUNS (its log line is the
        // hit), the turn records under rid identity, and no lifted wire id
        // rides the msgid column.
        const bIds = flowMsgids(dbPath, B);
        assert.ok(bIds.length >= 1, `B: the lifted turn must record, got ${bIds.length} flow row(s)`);
        assert.ok(!bIds.includes("msg_proxyLift01"),
            `B: post-#8804 the msgid column is rid-identity only — a lifted wire id must not ride, got: ${bIds.join(",")}`);
        assert.ok(logs.some((l) => l.includes("responses wire-native") && l.includes(B)),
            "B: the wire-native lift must run (the lift log line is B's hit)");

        // C: the harvest path must RUN (a transcript id gets pinned/logged — C is
        // the only session with a transcript, so a pinned log line is C's hit) and
        // the session must record without fault. We deliberately do NOT assert the
        // harvested uuid rides the ledger: the anthropic pin is pluginMode-gated
        // (#4491) so proxy harvest hits currently record idless. That id question is
        // an open design gap (see header + the report), not this test's contract —
        // asserting either state would enshrine a possibly-unintended one.
        const cIds = flowMsgids(dbPath, C);
        assert.ok(cIds.length >= 1, `C: the harvested turn must record, got ${cIds.length} flow row(s)`);
        assert.ok(logs.some((l) => l.includes("identity-harvest") && l.includes("pinned")),
            "C: the harvest path must run (a pinned transcript id is logged)");

        const dIds = flowMsgids(dbPath, D);
        // Non-vacuous: the degraded turn must record rid-identity rows BEYOND the
        // bootstrap row — an empty or bootstrap-only ledger would trivially satisfy
        // `!some(HOSTY)`. Arm D carries no log assertion, so this is its only teeth.
        assert.ok(dIds.filter((m) => m !== "egress-system").length >= 1,
            `D: the degraded turn must still record (rid-identity rows beyond the bootstrap), got: ${dIds.join(",")}`);
        assert.ok(!dIds.some(HOSTY), `D: a missed harvest must degrade to rid-identity, leaked: ${dIds.filter(HOSTY).join(",")}`);

        // ---- Negative assertions: the proxy posture never trips the plugin gates
        // and never carries an envelope to the upstream.
        for (const needle of ["envelope_required", "envelope_create_not_first", "envelope_base_mismatch", "EgressIdentityFault", "protocol-guard"]) {
            assert.ok(!logs.some((l) => l.includes(needle)), `logs must not contain ${needle}`);
        }
        assert.ok(!seenBodies.some((b) => b.body["x_bili_env"] !== undefined),
            "proxy turns must never arm the envelope (no x_bili_env upstream)");
        const doors = new Set(seenBodies.map((b) => b.path));
        for (const door of ["/v1/chat/completions", "/v1/responses", "/v1/messages"]) {
            assert.ok(doors.has(door), `the fake upstream must have seen the ${door} door`);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});