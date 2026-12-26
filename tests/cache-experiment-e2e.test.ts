// #8966 cache-breakpoint experiment: does the incremental lane preserve PREFIX
// cache_control breakpoints, or does the egress plane (id-space rewrite) break
// the client-mark pin mechanism? Two arms, plane ON throughout:
//   Arm A (full-parse): turn-2 body < 1MiB -> incremental probe does NOT fire.
//   Arm B (incremental): turn-2 body >= 1MiB -> incremental lane fires.
// We inspect the UPSTREAM request body the proxy forwards to the model, and
// count message-level cache_control breakpoints + which message carries them.
import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

process.env.NODE_ENV = "test";

import { defaultConfig, acpTag, indexToRef } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";

const MODEL = "claude-test";
const EPHEMERAL = { type: "ephemeral", ttl: "1h" } as const;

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

type Block = { type?: string; text?: string; cache_control?: unknown };
type SentMsg = { role: string; content: string | Block[] };
type SentBody = { system?: unknown; messages: SentMsg[] };

// Summarize message-level cache_control placement in a forwarded upstream body.
function summarizeCache(raw: string): { total: number; where: string[] } {
    const sent = JSON.parse(raw) as SentBody;
    const where: string[] = [];
    let total = 0;
    const msgs = Array.isArray(sent.messages) ? sent.messages : [];
    msgs.forEach((m, i) => {
        const blocks = typeof m.content === "string" ? [{ text: m.content }] : (m.content as Block[]);
        for (const b of blocks) {
            if (b && b.cache_control !== undefined) {
                total += 1;
                const t = (b.text ?? "").slice(0, 24).replace(/\n/g, " ");
                where.push(`msg[${i}] ${m.role} "${t}"`);
            }
        }
    });
    return { total, where };
}

// Read one session's egress_flow rows (rid, direction-ish, bytes-id, bytes-text head).
function flowRows(dbPath: string, sessionId: string): Array<{ rid: number | null; bytesId: string; text: string }> {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        const rows = db.prepare(
            "SELECT rid, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq",
        ).all(sessionId) as Array<{ rid: number | null; bytes: string | null }>;
        return rows.map((r) => {
            let bytesId = "";
            let text = "";
            try {
                const o = JSON.parse(r.bytes ?? "{}") as { id?: string; text?: string };
                bytesId = o.id ?? "";
                text = (o.text ?? "").slice(0, 30).replace(/\n/g, " ");
            } catch { /* system row bytes are raw text */ }
            return { rid: r.rid, bytesId, text };
        });
    } finally {
        db.close();
    }
}

// Diagnostic collector (kept for failure debugging; not asserted on).
const DIAG: string[] = [];
function note(s: string): void { DIAG.push(s); }

test("#8966 cache experiment: prefix cache_control across full-parse vs incremental (plane ON)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cache-exp-"));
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
                if (pathname === "/v1/messages") {
                    res.end(JSON.stringify({
                        id: "msg_test", type: "message", role: "assistant", model: MODEL,
                        // Must equal the a1 fixture + echoed a1Tagged below: this is
                        // the assistant reply the ledger stores as the res row, which
                        // turn-2 matches the tagged echo against. A different string
                        // (e.g. "ok") silently stops the incremental lane from firing.
                        content: [{ type: "text", text: "A1 answer" }], stop_reason: "end_turn",
                        usage: { input_tokens: 10, output_tokens: 3 },
                    }));
                    return;
                }
                res.end(JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "ok" } }] }));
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
        const post = (path: string, session: string, body: unknown) =>
            fetch(`${base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer k", "x-acp-session": session },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            }).then(async (r) => ({ status: r.status, text: await r.text() }));

        const u1 = { role: "user", content: [{ type: "text", text: "U1 prefix question", cache_control: EPHEMERAL }] };
        const a1 = { role: "assistant", content: [{ type: "text", text: "A1 answer" }] };
        const u2mark = { role: "user", content: [{ type: "text", text: "U2 next question", cache_control: EPHEMERAL }] };
        // A >1MiB user message so turn-2 crosses the incremental floor.
        const pad = "x".repeat(1_100_000);
        const u2big = { role: "user", content: [{ type: "text", text: "U2 big " + pad, cache_control: EPHEMERAL }] };

        const runArm = async (label: string, session: string, turn2Msgs: SentMsg[], planeOn: boolean) => {
            process.env.BILI_ROLLOUT_EGRESS_PLANE = planeOn ? "1" : "0";
            seen.length = 0;
            let r = await post("/v1/messages", session, { model: MODEL, max_tokens: 1024, messages: [u1] });
            assert.equal(r.status, 200, `${label} turn1: ${r.status} ${r.text.slice(0, 200)}`);
            const rows = flowRows(dbPath, session);
            // a1's res rid = the assistant res row's rid — the last r<rid> row on-plane,
            // the last non-egress bytesId row off-plane (selected by bytesId shape, not
            // by inspecting the reply bytes).
            const resRow = planeOn
                ? [...rows].reverse().find((x) => x.bytesId.startsWith("r") && /^r\d+$/.test(x.bytesId))
                : [...rows].reverse().find((x) => x.bytesId !== "" && !x.bytesId.startsWith("egress"));
            const a1rid = resRow ? (/^r\d+$/.test(resRow.bytesId) ? Number(resRow.bytesId.slice(1)) : null) : null;
            note(`${label} ledger after turn1: ${JSON.stringify(rows)}`);
            // Plane OFF: the res row carries no r<rid> id (no server rid identity),
            // so we cannot echo a res tag — the incremental lane cannot fire anyway.
            // ArmC is the plane-OFF FULL-PARSE control: do we still see client marks?
            if (!planeOn) {
                r = await post("/v1/messages", session, { model: MODEL, max_tokens: 1024, messages: [u1, a1, ...turn2Msgs] });
                assert.equal(r.status, 200, `${label} turn2: ${r.status} ${r.text.slice(0, 200)}`);
                const up = seen.filter((s) => s.path === "/v1/messages").pop();
                const sum = summarizeCache(up!.body);
                note(`${label} turn2 upstream cache_control total=${sum.total} where=${JSON.stringify(sum.where)}`);
                return sum;
            }
            assert.ok(a1rid !== null, `${label}: could not find assistant res rid in ledger`);
            // Echo a1 with a value-start res tag exactly as the server stamps it.
            const tag = acpTag(indexToRef(a1rid!), 3, "text", undefined, "res");
            const a1Tagged = { role: "assistant", content: [{ type: "text", text: tag + "\n" + "A1 answer" }] };
            r = await post("/v1/messages", session, { model: MODEL, max_tokens: 1024, messages: [u1, a1Tagged, ...turn2Msgs] });
            assert.equal(r.status, 200, `${label} turn2: ${r.status} ${r.text.slice(0, 200)}`);
            const turn2Upstream = seen.filter((s) => s.path === "/v1/messages").pop();
            assert.ok(turn2Upstream, `${label}: no turn-2 upstream body captured`);
            const sum = summarizeCache(turn2Upstream!.body);
            const bodyBytes = Buffer.byteLength(JSON.stringify({ model: MODEL, max_tokens: 1024, messages: [u1, a1Tagged, ...turn2Msgs] }));
            note(`${label} turn2 upstream bytes=${bodyBytes} cache_control total=${sum.total} where=${JSON.stringify(sum.where)}`);
            return sum;
        };

        // Arm C: plane OFF, full-parse (control — are client marks kept at all?).
        const sessC = "cache-exp-C-" + randomUUID().slice(0, 8);
        const sumC = await runArm("ArmC-planeOFF", sessC, [u2mark], false);
        // Arm A: plane ON, full-parse (turn-2 body < 1MiB).
        const sessA = "cache-exp-A-" + randomUUID().slice(0, 8);
        const sumA = await runArm("ArmA-fullparse", sessA, [u2mark], true);
        // Arm B: plane ON, incremental (turn-2 body >= 1MiB).
        const sessB = "cache-exp-B-" + randomUUID().slice(0, 8);
        const sumB = await runArm("ArmB-incremental", sessB, [u2big], true);
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

        // Did the incremental lane actually fire in Arm B? Look for its log line.
        const incrLog = logs.filter((m) => /8966|incr|incremental|anchor/i.test(m)).slice(-8);
        note("recent egress/incr log lines: " + JSON.stringify(incrLog));

        note(`VERDICT ArmC(planeOFF,full-parse) any client mark kept? total=${sumC.total} ${JSON.stringify(sumC.where)}`);
        note(`VERDICT ArmA(planeON,full-parse) prefix u1 mark preserved? ${sumA.where.some((w) => w.includes("U1"))} total=${sumA.total}`);
        note(`VERDICT ArmB(planeON,incremental) prefix u1 mark preserved? ${sumB.where.some((w) => w.includes("U1"))} total=${sumB.total}`);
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
