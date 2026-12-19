// Plugin envelope (#8915) — end-to-end: the issue's exact failure mode against
// a REAL server. A host compaction restructures the client's branch (the acked
// entry is folded away); the pre-#8915 client answered with a `base` handshake,
// whose prefix scan cannot match a restructured branch and 400s
// `envelope_base_mismatch` on EVERY turn — the session was spent. The #8915
// client ships the branch's LAST entry as an ordinary append: the server (zero
// changes) accepts it, the ledger stays append-only, and the session lives.
// Driven through the real EnvelopeClientState — this pins what
// envelope-client.ts actually ships, shape by shape.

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
import { EnvelopeClientState, type EnvEntry } from "../src/agent/envelope-client.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1"; // mixed egress/legacy control DB

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// Minimal body (owner ruling 2026-11-30, discussions/7978): envelope
// sessions ship ONLY the envelope + model — no vendor `messages`.
const mbody = (env: Record<string, unknown>) => ({ model: MODEL, stream: false, x_bili_env: env });
const entry = (id: string, role: "user" | "assistant", text: string): EnvEntry => ({ id, msg: { role, content: text } });
// A response the server recorded and the host replayed carries its acp tag
// (#8923 / #8856): the tag's rid IS the server's message number for it. The
// client reads the tag to LOCATE the tail boundary (the last tagged message
// is the cut); the rid VALUE only has to be present — the anchor the client
// ships is the server-acked base, not the tag — so the value here is a
// stand-in. content is a string (openai wire) with the tag prepended, exactly
// as acp-tag-wire.ts prepends it on the response path.
const resEntry = (id: string, rid: number): EnvEntry => ({ id, msg: { role: "assistant", content: `\x3cacp tokens="1" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n${id}-text` } });

test("envelope e2e: host compaction restructures the branch — #8915 keeps the session alive through the real server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-compaction-e2e-"));
    test.after(() => {
        _resetStoreForTest(); // close the index.db handle BEFORE rmSync — Windows cannot unlink an open sqlite file (EBUSY)
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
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
                    choices: [{ index: 0, message: { role: "assistant", content: "hi there" }, finish_reason: "stop" }],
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

        const SID = "conv-envelope-compaction-e2e";
        const post = async (sid: string, env: Record<string, unknown>): Promise<{ status: number; ack: string | null; fault: string | null; body: string }> => {
            const resp = await fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
                body: JSON.stringify(mbody(env)),
                signal: AbortSignal.timeout(30_000),
            });
            const text = await resp.text();
            return { status: resp.status, ack: resp.headers.get("x-bili-ack"), fault: resp.headers.get("x-bili-env-fault"), body: text };
        };
        const settle = async (sid: string): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(sid), 10_000), true, "flush landed");
            assert.equal(await race(store!.afterNextFlush(sid), 10_000), true, "second flush settled");
        };
        const dbPath = join(dir, "sessions", "index.db");
        // v5 (#8804): row identity is the SERVER RID — entry ids are metadata
        // and the ledger records every row with msgid="". Pin ledger growth by
        // rid (direction='req', system rows out), never by entry id.
        const reqRids = (sid: string): number[] => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return (db.prepare("SELECT rid, msgid FROM egress_state WHERE session_id = ? AND direction = 'req' ORDER BY rid").all(sid) as { rid: number; msgid: string }[])
                    .filter((r) => r.msgid !== "egress-system").map((r) => r.rid);
            } finally { db.close(); }
        };

        const client = new EnvelopeClientState();
        // EVERY request is shaped by the client's own state machine — the e2e
        // pins what envelope-client.ts actually ships on the wire.
        const send = async (entries: EnvEntry[]): Promise<{ status: number; ack: string | null; fault: string | null; body: string }> => {
            const env = client.shape(SID, entries);
            assert.ok(env, "the client shapes an envelope for every turn");
            const r = await post(SID, env as unknown as Record<string, unknown>);
            client.noteResponse(SID, r.status, r.status === 200 && r.ack ? { "x-bili-ack": r.ack } : undefined);
            return r;
        };

        // 1. BOOTSTRAP — a fresh session's first turn is the base handshake;
        //    the empty ledger resolves it into the session's create. The server
        //    records u1 and mints the first response; the host stores it.
        let r = await send([entry("u1", "user", "hello")]);
        assert.equal(r.status, 200, `the bootstrap handshake must 200 (got ${r.status}: ${String(r.fault)})`);
        assert.match(r.ack ?? "", /^\d+$/, "the resolved create acks");
        // The `resEntry` helper below SIMULATES a tagged reply (the host
        // replaying a recorded response with its record-time acp tag,
        // #8856/#8923) so THIS e2e pins the #8915 CLIENT tail-boundary logic
        // against a real server. NOTE: the plugin lane's res wire does NOT carry
        // that tag yet — the server-side stamping fix is tracked separately in
        // #8932. Until then a real host has no tag to read, so the client's
        // role-based fallback carries the turn: it cuts after the last
        // assistant/model response, which lands on the SAME boundary because a
        // recorded response IS an assistant message (tag and role converge).
        await settle(SID);

        // 2. NORMAL PROGRESS — the host replays the recorded response (now
        //    carrying its acp tag, #8923) plus the new user turn. The client
        //    reads the tag off the branch, cuts AFTER the last tagged response,
        //    and ships only the new user entry.
        r = await send([entry("u1", "user", "hello"), resEntry("res1", 1), entry("u2", "user", "again")]);
        assert.equal(r.status, 200, `the append must 200 (got ${r.status}: ${String(r.fault)})`);
        const ack2 = Number(r.ack);
        assert.ok(ack2 > 0, "the append acks");
        await settle(SID);

        // 3. HOST COMPACTION — the branch is restructured around a fresh
        //    summary entry; the recorded response (and its tag) is GONE. With
        //    NO tagged message left the #8915 client ships the branch's LAST
        //    entry (the summary) as an ordinary append. This is the issue's
        //    promise — the server accepts it with ZERO changes.
        const ridsBefore3 = reqRids(SID);
        r = await send([entry("sum", "user", "compacted summary of the conversation so far")]);
        assert.equal(r.status, 200,
            `the compacted-branch last-entry append must 200 — the pre-#8915 base handshake 400ed base_mismatch here and spent the session (got ${r.status}: ${String(r.fault)} body=${r.body.slice(0, 300)})`);
        const ack3 = Number(r.ack);
        assert.ok(ack3 > ack2, "the new entry re-acks a later boundary");
        await settle(SID);
        const ridsAfter3 = reqRids(SID);
        assert.equal(ridsAfter3.length, ridsBefore3.length + 1,
            `the summary rides into the ledger as exactly one new req row (got ${JSON.stringify(ridsAfter3)} after ${JSON.stringify(ridsBefore3)})`);
        for (const rid of ridsBefore3) {
            assert.ok(ridsAfter3.includes(rid), `append-only: rid ${rid} still in the ledger (got ${JSON.stringify(ridsAfter3)})`);
        }
        assert.ok(Math.max(...ridsAfter3) > Math.max(...ridsBefore3), "the new row carries a later rid");

        // 4. CONTINUATION — the host stored the response to the summary turn
        //    (tagged again), so the boundary is back on the branch and normal
        //    appends resume. Multi-entry tail ON PURPOSE: the correct client
        //    cuts at the tagged response and ships BOTH new entries; a
        //    degenerate "always ship the branch's last entry" impl ships only
        //    the last one. The +2 line assertion is what lets this e2e catch
        //    that impl on its own (Review round-2; the unit suite catches it too).
        const ridsBefore4 = reqRids(SID);
        r = await send([entry("sum", "user", "compacted summary of the conversation so far"), resEntry("resSum", 2), entry("u5", "user", "next question"), entry("u6", "user", "follow-up")]);
        assert.equal(r.status, 200, `the post-compaction turn must 200 (got ${r.status}: ${String(r.fault)})`);
        const ack4 = Number(r.ack);
        await settle(SID);
        const ridsAfter4 = reqRids(SID);
        assert.equal(ridsAfter4.length, ridsBefore4.length + 2,
            `the session lives — BOTH post-compaction entries land as new req rows (got ${JSON.stringify(ridsAfter4)} after ${JSON.stringify(ridsBefore4)})`);

        // 5. THE OLD ANSWER, A/B — a pre-#8915 client (or a restarted process
        //    with no ack) facing the same restructured branch sends the WHOLE
        //    branch as `base`: the prefix scan cannot match it, 400s
        //    `envelope_base_mismatch`, ledger untouched — every turn, spending
        //    the session. Pinned on a second sid so step 3's session stays clean.
        const SID2 = "conv-envelope-compaction-e2e-oldanswer";
        let r2 = await post(SID2, { v: 1, cmd: "base", entries: [entry("r1", "user", "hello")] });
        assert.equal(r2.status, 200, `SID2 bootstrap (got ${r2.status}: ${String(r2.fault)})`);
        r2 = await post(SID2, { v: 1, cmd: "append", anchorRid: Number(r2.ack), base: Number(r2.ack), entries: [entry("a1", "assistant", "hi there")] });
        assert.equal(r2.status, 200, `SID2 append (got ${r2.status}: ${String(r2.fault)})`);
        const ridsBeforeOld = reqRids(SID2);
        const old = await post(SID2, { v: 1, cmd: "base", entries: [entry("sum", "user", "compacted summary")] });
        assert.equal(old.status, 400, `the old-style base handshake on a restructured branch must 400 (got ${old.status})`);
        assert.equal(old.fault, "envelope_base_mismatch", "the pre-#8915 failure signature");
        await settle(SID2);
        assert.deepEqual(reqRids(SID2), ridsBeforeOld, "the 400 left the ledger untouched");

        // 6. RESIDUAL (spec §3 invariant 2) — a pure idless `""` tail the
        //    ledger already holds cannot be told from a replay (`""` is a
        //    class, not an identity): the fence answers 400 envelope_reanchor
        //    — visible through the fault header, self-healing on the next
        //    never-recorded entry. The capture-at-generation `""` residue
        //    guarantees the fence has a `""` row to count.
        const ridsBefore6 = reqRids(SID);
        const resid = await post(SID, { v: 1, cmd: "append", anchorRid: ack4, base: ack4, entries: [{ id: "", msg: { role: "user", content: "tool result" } }] });
        assert.equal(resid.status, 400, `a pure "" tail the ledger already holds must be fenced (got ${resid.status}: ${String(resid.fault)})`);
        assert.equal(resid.fault, "envelope_reanchor", "the replay fence's fault code");
        await settle(SID);
        assert.deepEqual(reqRids(SID), ridsBefore6, "the fenced append recorded nothing");
    } finally {
        const closeQuiet = async (s: http.Server): Promise<void> => {
            s.closeAllConnections?.();
            await Promise.race([s.close(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
        };
        if (srv) await closeQuiet(srv);
        if (upstream) await closeQuiet(upstream);
    }
});