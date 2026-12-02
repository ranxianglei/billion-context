// Plugin envelope (discussions/7978) — end-to-end: a real proxy (egress
// plane + pluginEnvelope on), a fake upstream, and a scripted "pi-shaped"
// client that speaks create → append (anchorId + new entries only) →
// stale-anchor 400 → replay 400 → create recovery.
// DB asserts: the client ids are what lands in the egress ledger (no h_
// rows for a stamped session), and the ack is the client's branch offset.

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
import { wireElementIds } from "../src/msgid-pin.ts";

const MODEL = "gpt-test";
process.env.BILI_TEST_FORCE_FULL_DDL = "1"; // mixed egress/legacy control DB

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

// Minimal body (owner ruling 2026-11-30, discussions/7978): envelope
// sessions ship ONLY the envelope + model — no vendor `messages`.
const mbody = (env: Record<string, unknown>) => ({ model: MODEL, stream: false, x_bili_env: env });
const entry = (id: string, role: "user" | "assistant", text: string) => ({ id, msg: { role, content: text } });

test("envelope e2e: create → append → replay 400 → create recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envelope-e2e-"));
    test.after(() => {
        _resetStoreForTest(); // close the index.db handle BEFORE rmSync — Windows cannot unlink an open sqlite file (EBUSY)
        rmSync(dir, { recursive: true, force: true });
        for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) delete process.env[key];
    });
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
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
        const SID = "conv-envelope-e2e";
        const post = async (body: Record<string, unknown>): Promise<{ status: number; header: (n: string) => string | null; body: string }> => {
            const resp = await fetch(`${base}/v1/chat/completions`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": SID },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(30_000),
            });
            const text = await resp.text();
            const h = new Map([...resp.headers].map(([k, v]) => [k.toLowerCase(), v]));
            return { status: resp.status, header: (n) => h.get(n) ?? null, body: text };
        };
        const settle = async (): Promise<void> => {
            const race = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "first flush landed");
            assert.equal(await race(store!.afterNextFlush(SID), 10_000), true, "second flush settled");
        };
        const dbPath = join(dir, "sessions", "index.db");
        const stateMsgids = (): string[] => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return (db.prepare("SELECT msgid FROM egress_state WHERE session_id = ? ORDER BY rid").all(SID) as { msgid: string }[]).map((r) => r.msgid);
            } finally {
                db.close();
            }
        };
        // v5 element-granular view — the same collapse buildAck uses: Path A
        // part rows share the element msgid across consecutive rows.
        const stateElements = (): string[] => wireElementIds(stateMsgids().filter((m) => m !== "egress-system"));
        const maxFlowSeq = (): number => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const r = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_flow WHERE session_id = ?").get(SID) as { m: number };
                return r.m;
            } finally {
                db.close();
            }
        };
        const flowOpsSince = (seq: number): string[] => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return (db.prepare("SELECT row_type FROM egress_flow WHERE session_id = ? AND op_seq > ? ORDER BY op_seq").all(SID, seq) as { row_type: string }[]).map((r) => r.row_type);
            } finally {
                db.close();
            }
        };
        const stateParts = (msgid: string): (string | null)[] => {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                return (db.prepare("SELECT part_id FROM egress_state WHERE session_id = ? AND msgid = ? ORDER BY rid").all(SID, msgid) as { part_id: string | null }[]).map((r) => r.part_id);
            } finally {
                db.close();
            }
        };

        // 1. CREATE — first turn of a stamped session.
        const r1 = await post(mbody({ v: 1, cmd: "create", entries: [entry("u1", "user", "hello")] }));
        assert.equal(r1.status, 200, `create turn must succeed (got ${r1.status}: ${r1.body.slice(0, 200)})`);
        const ack1 = r1.header("x-bili-ack");
        assert.match(ack1 ?? "", /^\d+,1$/, `create acks the branch count (got ${String(ack1)})`);
        assert.equal(r1.header("x-bili-env-fault"), null);
        await settle();
        assert.ok(stateMsgids().includes("u1"), `client id must land in the ledger (got ${JSON.stringify(stateMsgids())})`);
        assert.ok(!stateMsgids().some((m) => m.startsWith("h_")), `a stamped session has no hash ids (got ${JSON.stringify(stateMsgids())})`);
        assert.ok(logs.some((l) => l.includes(SID) && l.includes("envelope: create")), "the lane logged the envelope turn");

        // 2. APPEND — model response + new input. The anchor is an ID (the
        //    last-acked entry stays in the server's ledger — never re-sent,
        //    owner ruling 2026-11-30); entries = only the new tail.
        const r2 = await post(
            mbody({ v: 1, cmd: "append", anchorId: "u1", entries: [entry("a1", "assistant", "hi there"), entry("u2", "user", "again")] }),
        );
        assert.equal(r2.status, 200, `append turn must succeed (got ${r2.status}: ${r2.body.slice(0, 200)})`);
        await settle();
        const ack2 = r2.header("x-bili-ack");
        assert.match(ack2 ?? "", /^\d+,3$/, `append acks the grown branch (got ${String(ack2)})`);
        await settle();
        const ids2 = stateMsgids();
        for (const id of ["u1", "a1", "u2"]) assert.ok(ids2.includes(id), `ledger holds ${id} (got ${JSON.stringify(ids2)})`);
        assert.ok(!ids2.some((m) => m.startsWith("h_")), `still no hash ids (got ${JSON.stringify(ids2)})`);

        // 3. STALE ANCHOR — the anchor id is not in the live ledger (a
        //    compaction/fork retired it, or the session half-reset): a hard
        //    400 re-anchor, no half-positioned tail.
        const r3 = await post(
            mbody({ v: 1, cmd: "append", anchorId: "u9", entries: [entry("u4", "user", "x")] }),
        );
        assert.equal(r3.status, 400, `a stale-anchor append must fail (got ${r3.status}: ${r3.body.slice(0, 200)})`);
        assert.equal(r3.header("x-bili-env-fault"), "envelope_reanchor");

        // 4. REPLAY — the same append twice (lost ack / retry) is a hard 400
        //    with the machine-readable fault; the ledger must not double-apply.
        const r3b = await post(
            mbody({ v: 1, cmd: "append", anchorId: "u1", entries: [entry("a1", "assistant", "hi there"), entry("u2", "user", "again")] }),
        );
        assert.equal(r3b.status, 400, `a replayed append must fail (got ${r3b.status}: ${r3b.body.slice(0, 200)})`);
        assert.equal(r3b.header("x-bili-env-fault"), "envelope_reanchor");
        await settle();
        assert.ok(stateMsgids().filter((m) => m === "a1").length === 1, "the replay must not double-record");

        // 5. RECOVERY — the client re-creates with the full branch and a new
        //    entry; the ledger converges in one turn.
        const r4 = await post(
            mbody({ v: 1, cmd: "create", entries: [entry("u1", "user", "hello"), entry("a1", "assistant", "hi there"), entry("u2", "user", "again"), entry("u3", "user", "third")] }),
        );
        assert.equal(r4.status, 200, `recovery create must succeed (got ${r4.status}: ${r4.body.slice(0, 200)})`);
        assert.match(r4.header("x-bili-ack") ?? "", /^\d+,4$/);
        await settle();
        const ids4 = stateMsgids();
        for (const id of ["u1", "a1", "u2", "u3"]) assert.ok(ids4.includes(id), `ledger holds ${id} after recovery (got ${JSON.stringify(ids4)})`);
        assert.ok(!ids4.some((m) => m.startsWith("h_")), `recovery leaves no hash ids (got ${JSON.stringify(ids4)})`);

        // 5b. WIRE EVIDENCE — egress_debug's ids plane tracked the envelope channel
        //     (discussions/7978): identity only (cmd + anchorId + entry count),
        //     never folded into the header JSON, plus the matching x-bili-ack.
        {
            const db = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const rows = (db.prepare("SELECT ids FROM egress_debug WHERE session_id = ? ORDER BY id").all(SID) as { ids: string }[]).map((r) => JSON.parse(r.ids) as Record<string, unknown>);
                assert.ok(rows.length >= 3, `egress_debug recorded the forwarded envelope turns (got ${rows.length} rows)`); // the two 400 faults never forward, so no rows
                const creates = rows.filter((r) => (r["body.x_bili_env"] as Record<string, unknown> | undefined)?.["cmd"] === "create");
                const appends = rows.filter((r) => (r["body.x_bili_env"] as Record<string, unknown> | undefined)?.["cmd"] === "append");
                assert.ok(creates.length >= 2, `ids plane saw the create envelopes (got ${creates.length})`);
                assert.ok(appends.length >= 1, `ids plane saw the append envelopes (got ${appends.length})`);
                const firstCreate = creates[0]!["body.x_bili_env"] as Record<string, unknown>;
                assert.equal(firstCreate["entries"], 1, "create identity records the entry count");
                assert.ok(appends.every((r) => typeof (r["body.x_bili_env"] as Record<string, unknown>)["anchorId"] === "string"), "append identity records the anchorId");
                assert.ok(rows.some((r) => typeof r["resp.x-bili-ack"] === "string"), "the matching x-bili-ack fence is recorded");
            } finally {
                db.close();
            }
        }

        // 6. AGENTIC TURN (v5) — one assistant element carrying reasoning +
        //    text + tool_calls splits into THREE core rows under one ELEMENT
        //    id (siblings #pN, the same scheme the pinned lanes use). The
        //    per-request asserts (owner 2026-11-30): the ledger's element
        //    list must equal the client's branch ids EXACTLY, one-not-more
        //    one-not-less, right after THIS request — not just at the end.
        //    (ids are session-unique, never re-issued — the branch only grows)
        const seqBefore = maxFlowSeq();
        const r6 = await post(
            mbody({
                v: 1,
                cmd: "append",
                anchorId: "u3",
                entries: [
                    {
                        id: "a4",
                        msg: {
                            role: "assistant",
                            content: "I'll read it.",
                            reasoning_content: "thinking...",
                            tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"x\"}" } }],
                        },
                    },
                    { id: "t1", msg: { role: "tool", tool_call_id: "call_1", content: "file body" } },
                    { id: "u4", msg: { role: "user", content: "again" } },
                    { id: "a5", msg: { role: "assistant", content: "done" } },
                ],
            }),
        );
        assert.equal(r6.status, 200, `the agentic append must succeed (got ${r6.status}: ${r6.body.slice(0, 200)})`);
        assert.match(r6.header("x-bili-ack") ?? "", /^\d+,8$/, "the ack counts ELEMENTS (8), not cores (10)");
        await settle();
        assert.deepEqual(
            stateElements(),
            ["u1", "a1", "u2", "u3", "a4", "t1", "u4", "a5"],
            `per-request exact alignment: ledger elements === client branch ids (got ${JSON.stringify(stateElements())})`,
        );
        assert.equal(stateParts("a4").length, 3, `the split element has three core rows (got ${JSON.stringify(stateParts("a4"))})`);
        assert.ok(
            stateParts("a4").filter((p) => p !== null && p !== "a4").sort().join(",") === "a4#p1,a4#p2",
            `sibling cores carry the derived #pN ids (got ${JSON.stringify(stateParts("a4"))})`,
        );
        const ops6 = flowOpsSince(seqBefore);
        assert.ok(ops6.length > 0, "the append recorded ops");
        assert.ok(ops6.every((op) => op === "I"), `an append only INSERTS — zero U ops (got ${JSON.stringify(ops6)})`);
        const db6 = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const all = db6.prepare("SELECT msgid, part_id FROM egress_state WHERE session_id = ?").all(SID) as { msgid: string; part_id: string | null }[];
            assert.ok(!all.some((r) => r.msgid.startsWith("h_") || (r.part_id !== null && r.part_id.startsWith("h_"))), `no hash ids in msgid or part_id (got ${JSON.stringify(all)})`);
        } finally {
            db6.close();
        }

        // 6b. PER-REQUEST ALIGNMENT ON A FOLLOW-UP APPEND — the contract is
        //     "after every request", not only at the end.
        const seqBefore2 = maxFlowSeq();
        const r6b = await post(
            mbody({ v: 1, cmd: "append", anchorId: "a5", entries: [{ id: "u6", msg: { role: "user", content: "and again" } }] }),
        );
        assert.equal(r6b.status, 200, `the follow-up append must succeed (got ${r6b.status}: ${r6b.body.slice(0, 200)})`);
        await settle();
        assert.deepEqual(stateElements(), ["u1", "a1", "u2", "u3", "a4", "t1", "u4", "a5", "u6"], `alignment holds after every request (got ${JSON.stringify(stateElements())})`);
        assert.ok(flowOpsSince(seqBefore2).every((op) => op === "I"), "still zero U ops on append");

        // 6c. CONSECUTIVE-ASSISTANT RUN IN THE LEDGER — a plain assistant
        //     reply immediately followed by the agentic tool-call assistant
        //     (the real toolExchange shape: the model answers, then the
        //     host records the tool turn). coreToOpenai merges the run into
        //     ONE wire message when it rebuilds the ledger prefix, so the
        //     next append's strict tail check must count the WIRE prefix,
        //     not the ledger-core groups (regression: the 7983 gate's E1
        //     turned 400-create from this exact shape onward).
        const seqBefore3 = maxFlowSeq();
        const r6c = await post(
            mbody({
                v: 1,
                cmd: "append",
                anchorId: "u6",
                entries: [
                    { id: "a7", msg: { role: "assistant", content: "logged" } },
                    {
                        id: "a8",
                        msg: {
                            role: "assistant",
                            content: "Chunk 3 logged.",
                            reasoning_content: "indexing",
                            tool_calls: [{ id: "call_2", type: "function", function: { name: "log_chunk", arguments: "{\"n\":3}" } }],
                        },
                    },
                    { id: "t2", msg: { role: "tool", tool_call_id: "call_2", content: "chunk 3 indexed" } },
                    { id: "u7", msg: { role: "user", content: "next chunk" } },
                ],
            }),
        );
        assert.equal(r6c.status, 200, `the run-building append must succeed (got ${r6c.status}: ${r6c.body.slice(0, 200)})`);
        assert.match(r6c.header("x-bili-ack") ?? "", /^\d+,13$/, "13 ELEMENTS (the run is two elements in the ledger)");
        await settle();
        assert.deepEqual(
            stateElements(),
            ["u1", "a1", "u2", "u3", "a4", "t1", "u4", "a5", "u6", "a7", "a8", "t2", "u7"],
            `alignment holds across the consecutive-assistant run (got ${JSON.stringify(stateElements())})`,
        );
        assert.equal(stateParts("a8").length, 3, `the split element kept its three core rows (got ${JSON.stringify(stateParts("a8"))})`);

        // 6d. THE REGRESSION ITSELF — append with a ledger prefix that
        //     contains the a7+a8 assistant run: the spliced prefix is one
        //     wire message shorter than its element count, so the tail
        //     check must not reject it. Pre-fix this was a 400
        //     envelope_malformed ("1 entr(y/ies) != 0 tail element(s)")
        //     and every later turn degraded to a full re-create.
        const seqBefore4 = maxFlowSeq();
        const r6d = await post(
            mbody({ v: 1, cmd: "append", anchorId: "u7", entries: [{ id: "u8", msg: { role: "user", content: "and one more" } }] }),
        );
        assert.equal(r6d.status, 200, `append across a merged assistant run must NOT 400 (got ${r6d.status}: ${r6d.body.slice(0, 200)})`);
        assert.match(r6d.header("x-bili-ack") ?? "", /^\d+,14$/);
        await settle();
        assert.deepEqual(
            stateElements(),
            ["u1", "a1", "u2", "u3", "a4", "t1", "u4", "a5", "u6", "a7", "a8", "t2", "u7", "u8"],
            `alignment holds after the merged-run append (got ${JSON.stringify(stateElements())})`,
        );
        const ops6d = flowOpsSince(seqBefore4);
        assert.ok(ops6d.every((op) => op === "I"), `no in-place drift across the merged run (got ${JSON.stringify(ops6d)})`);
        const db6d = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const all = db6d.prepare("SELECT msgid, part_id FROM egress_state WHERE session_id = ?").all(SID) as { msgid: string; part_id: string | null }[];
            assert.ok(!all.some((r) => r.msgid.startsWith("h_") || (r.part_id !== null && r.part_id.startsWith("h_"))), `no hash ids minted by the convergence (got ${JSON.stringify(all)})`);
        } finally {
            db6d.close();
        }

        // 7. LANE GUARD — x_bili_env on a non-openai lane is stripped and a
        //    hard 400 (the gate-e1416 field mode: a message-less minimal
        //    body relayed verbatim upstream is an undiagnosable 400 from the
        //    model, never from the proxy).
        for (const path of ["/v1/messages", "/v1/responses"]) {
            const resp = await fetch(`${base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": SID },
                body: JSON.stringify(mbody({ v: 1, cmd: "append", anchorId: "u4", entries: [{ id: "z1", msg: { role: "user", content: "x" } }] })),
                signal: AbortSignal.timeout(30_000),
            });
            const text = await resp.text();
            assert.equal(resp.status, 400, `x_bili_env on ${path} must 400 (got ${resp.status}: ${text.slice(0, 200)})`);
            assert.equal(resp.headers.get("x-bili-env-fault"), "envelope_malformed");
            assert.ok(text.includes("OpenAI lane"), `the fault names the openai-only scope (got ${text.slice(0, 200)})`);
        }

        // 8. MALFORMED — P1: a bad envelope is a 400 fault, never a degrade.
        const r5 = await post(mbody({ v: 1, cmd: "create", entries: [{ msg: { role: "user", content: "x" } }] }));
        assert.equal(r5.status, 400);
        assert.equal(r5.header("x-bili-env-fault"), "envelope_malformed");

        // 9. VERSION SKEW — a v4 core-shaped entry ({text}, no `content`) is
        //    a 400 malformed: the client's state machine disables the session
        //    and the legacy full-resend lane takes over (self-healing skew,
        //    the livelock escape).
        const r9 = await post(mbody({ v: 1, cmd: "create", entries: [{ id: "s1", msg: { role: "user", text: "hi", contentType: "text" } }] }));
        assert.equal(r9.status, 400, `a core-shaped entry must 400 (got ${r9.status}: ${r9.body.slice(0, 200)})`);
        assert.equal(r9.header("x-bili-env-fault"), "envelope_malformed");

        // 10. STAMPED-SESSION INVARIANTS (issue #8098 items 3-4) — the
        //     disconnect kill chain: a request that arrives UN-stamped into a
        //     stamped session canonicalizes to kernel h_ ids. Rule H refuses
        //     the diff batch AT WRITE TIME (nothing lands) and the stamped
        //     history survives; the turn fails loudly instead of rewriting
        //     the session in h_ (the "next turn looks fine, the session was
        //     destroyed forever" field failure).
        const seqBefore10 = maxFlowSeq();
        const r10 = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": SID },
            // A FULL legacy body (no x_bili_env): the exact shape of a
            // disconnected in-flight turn's un-stamped resend — the server
            // derives h_ ids for every element it sees.
            body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "un-stamped resend into a stamped session" }] }),
            signal: AbortSignal.timeout(30_000),
        });
        const t10 = await r10.text();
        assert.equal(r10.status, 502, `the h_ batch into a stamped session must fail loudly (got ${r10.status}: ${t10.slice(0, 200)})`);
        assert.ok(t10.includes("EGRESS-INVARIANT H"), `the refusal names the H rule (got ${t10.slice(0, 200)})`);
        await settle();
        {
            const db10 = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const all = db10.prepare("SELECT msgid, part_id FROM egress_state WHERE session_id = ?").all(SID) as { msgid: string; part_id: string | null }[];
                assert.ok(!all.some((r) => r.msgid.startsWith("h_") || (r.part_id !== null && r.part_id.startsWith("h_"))), `the stamped history survived the refused batch (got ${JSON.stringify(all.map((r) => r.msgid))})`);
                const nops = db10.prepare("SELECT count(*) n FROM egress_flow WHERE session_id = ? AND op_seq > ?").get(SID, seqBefore10) as { n: number };
                assert.equal(nops.n, 0, `the refused batch wrote NOTHING to the op log (got ${nops.n} ops)`);
            } finally {
                db10.close();
            }
        }
        // The session SURVIVES: the next envelope request converges from the
        // untouched ledger.
        const r10b = await post(mbody({ v: 1, cmd: "append", anchorId: "u8", entries: [{ id: "u9", msg: { role: "user", content: "still alive" } }] }));
        assert.equal(r10b.status, 200, `the stamped session survives the refused batch (got ${r10b.status}: ${r10b.body.slice(0, 200)})`);
        assert.match(r10b.header("x-bili-ack") ?? "", /^\d+,15$/);
        await settle();

        // 11. SYSTEM-ROW U EXEMPTION (RULE UD false-positive) — a stamped
        //     session that changes its system prompt emits a U op on the
        //     system row (egress-system). RULE UD must NOT count the system
        //     row: it's not a client-owned id, and a system-prompt change is
        //     a legitimate U, not a drift. Without the exemption, a
        //     never-compacted stamped session bricks on the first
        //     system-prompt change (lastD=null, lastU=null → 0>0 false → 502).
        const r11 = await post({ model: MODEL, stream: false, x_bili_env: { v: 1, cmd: "append", anchorId: "u9", entries: [entry("u10", "user", "sys v1 turn")] }, x_bili_system: "system v1" });
        assert.equal(r11.status, 200, `a system-prompt-introducing append must succeed (got ${r11.status}: ${r11.body.slice(0, 200)})`);
        assert.match(r11.header("x-bili-ack") ?? "", /^\d+,16$/);
        assert.ok(stateMsgids().includes("egress-system"), `the system row is in the egress state (got ${JSON.stringify(stateMsgids())})`);
        await settle();

        // 12. SYSTEM-PROMPT CHANGE (U op on the system row) — must NOT
        //     trigger RULE UD. The system row is exempt from the "has U"
        //     check and from the lastU query.
        const r12 = await post({ model: MODEL, stream: false, x_bili_env: { v: 1, cmd: "append", anchorId: "u10", entries: [entry("u11", "user", "sys v2 turn")] }, x_bili_system: "system v2" });
        assert.equal(r12.status, 200, `a system-prompt CHANGE must NOT trigger RULE UD (got ${r12.status}: ${r12.body.slice(0, 200)})`);
        assert.match(r12.header("x-bili-ack") ?? "", /^\d+,17$/);
        {
            const db12 = new DatabaseSync(dbPath, { readOnly: true });
            try {
                const sysRow = db12.prepare("SELECT bytes FROM egress_state WHERE session_id = ? AND msgid = 'egress-system'").get(SID) as { bytes: string } | undefined;
                assert.ok(sysRow && sysRow.bytes.startsWith("system v2"), `the system row reflects the new prompt (got ${sysRow?.bytes?.slice(0, 40) ?? "MISSING"})`);
                const hRows = db12.prepare("SELECT count(*) n FROM egress_state WHERE session_id = ? AND msgid LIKE 'h_%'").get(SID) as { n: number };
                assert.equal(hRows.n, 0, `no h_ rows after the system-prompt change (got ${hRows.n})`);
            } finally {
                db12.close();
            }
        }
    } finally {
        const closeQuiet = async (s: http.Server): Promise<void> => {
            s.closeAllConnections?.();
            await Promise.race([s.close(() => undefined), new Promise((r) => setTimeout(r, 2_000))]);
        };
        if (srv) await closeQuiet(srv);
        if (upstream) await closeQuiet(upstream);
    }
});
