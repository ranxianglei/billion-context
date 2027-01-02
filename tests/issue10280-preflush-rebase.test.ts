/**
 * #10280: the fold pre-flush must REBASE a CAS-refused deferred batch onto
 * the current view instead of dropping it.
 *
 * Incident shape (issue #10280, session ses_d2999ec49ffePOPizHo1aHOZKD):
 * the loop's same-turn re-request — round 1's compress folds (the seq
 * advances), round 2's deferred batch still carries the pre-fold baseSeq
 * snapshot → the pre-flush is CAS-refused → warn+continue drops the batch →
 * the fold's foldSrc is missing the stamped rows → the #10013 backstop
 * refuses the compress ("fold view race / r395" — the receipt told the model
 * to RE-SEND on a later turn). Pre-fix the refusal was terminal: the batch
 * only self-heals on a LATER turn's echo re-record, and the fold in between
 * is refused — the user-visible compress failure.
 *
 * The fix (direct support, not a retry): on CAS refusal the pre-flush
 * re-plans the batch against the CURRENT view (rebaseAppendEgressBatch — the
 * store is synchronous, so re-plan + append run in ONE uninterrupted step)
 * and lands it with the stamped rids the wire already cites (#9021: a
 * stamped rid stands while no live row carries it). A true concurrent-turn
 * collision (the same rid re-plans onto a concurrently-landed row with
 * different bytes) trips the armed U-gate and writes NOTHING — the designed
 * refuse-and-warn degrade (#9756/#9061), and the #10013 backstop stays loud
 * for that residual class.
 *
 * Ground truth: the REAL runPassiveCompress orchestration over the REAL
 * kernel, the REAL egress op-log (sqlite egress_flow read directly), the
 * REAL pending registry — same harness shape as
 * tests/issue10013-fold-src-stamp-race.test.ts.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10280-preflush-rebase-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { createCore, defaultConfig, createInitialState, indexToRef, type CompressibleRange } from "acp-kernel";
import { runPassiveCompress } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { appendEgressTurnBatch, recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { preFlushEgressPendingForFold } from "../src/egress-fold-booking.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { registerEgressPending, type EgressPendingTurn } from "../src/server/egress-pending.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): { st: EgressOpLogStore; dbPath: string } {
    // UNIQUE dir per store: SessionStore shares its index.db under dir — two
    // stores on one dir leak each other's flow rows (the 9232 harness note).
    const storeDir = path.join(dir, "sessions-" + ++storeSeq);
    const s = new SessionStore({ dir: storeDir, enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return { st, dbPath: path.join(storeDir, "index.db") };
}
test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

const kernel = createCore();
const SYSTEM = "SYS-10280";
const SUMMARY = "## Summary\nFolded the earlier work; key facts retained.";

function makeConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}

function buildMsgs(): Array<Record<string, unknown>> {
    const msgs: Array<Record<string, unknown>> = [];
    const push = (role: string, contentType: string, text: string) =>
        msgs.push({ id: "", role, contentType, text });
    push("user", "text", "u1 " + "A".repeat(400));
    push("assistant", "text", "a1 " + "B".repeat(400));
    push("user", "text", "u2 " + "D".repeat(400));
    push("assistant", "text", "a2 " + "E".repeat(400));
    push("user", "text", "u3 " + "F".repeat(400));
    push("assistant", "text", "a3 " + "G".repeat(400));
    push("user", "text", "u4 " + "H".repeat(400));
    push("assistant", "text", "a4 " + "I".repeat(400));
    push("user", "text", "u5 " + "J".repeat(400));
    push("assistant", "text", "a5 " + "K".repeat(400));
    return msgs;
}

/** Pre-fold state: r1..r10 recorded; r11..r13 stamped through the real
 *  ingress leg (kernel refs bound) but UNRECORDED; the turn's deferred batch
 *  registered through the REAL pending registry — the fold fires mid-turn,
 *  before res-done. Same incident shape as the #10013 harness; here the seq
 *  is then moved by a concurrent writer so the pre-flush CAS-refuses. */
function setup() {
    const { st, dbPath } = openStore();
    const sid = "s-10280-" + ++storeSeq;
    const config = makeConfig();
    const msgs0 = buildMsgs();
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = kernel.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped as never,
        systemText: SYSTEM,
        nowMs: 1_000,
        armed: false,
    }));
    // #10280 harness fidelity: a recorded row's production echo is the ledger
    // READ-BACK (#9647) — booked bytes re-sent byte-identically, write nonce
    // (_wn, #9612) included (tests/egress-write-nonce.test.ts: "a writer
    // echoing the served bytes re-sends them unchanged"). Carry each booked
    // row's nonce onto the echoed rows so they bind clean; without it the
    // re-render differs by _wn alone and upsertEgressRows mints a phantom U on
    // every bound row — which the rebase's armed U-gate then refuses.
    const bookedNonceByRid = new Map<number, number>();
    for (const vr of st.egressStateView(sid)) {
        if (typeof vr.rid === "number" && vr.rid >= 1) {
            try {
                const n = (JSON.parse(vr.bytes) as { _wn?: unknown })._wn;
                if (typeof n === "number") bookedNonceByRid.set(vr.rid, n);
            } catch { /* a non-JSON row carries no nonce */ }
        }
    }
    const echoed = (stamped as unknown as Array<Record<string, unknown>>).map((row) => {
        const seq = row.ledgerSeq;
        const rid = typeof seq === "number"
            ? seq
            : Number(/^r(\d+)/.exec(String(row.id ?? ""))?.[1] ?? Number.NaN);
        return bookedNonceByRid.has(rid) ? { ...row, _wn: bookedNonceByRid.get(rid) } : { ...row };
    });
    const fresh = [
        { id: "", role: "user", contentType: "text", text: "u6 " + "L".repeat(400) },
        { id: "", role: "assistant", contentType: "text", text: "a6 " + "M".repeat(400) },
        { id: "", role: "user", contentType: "text", text: "u7 " + "N".repeat(400) },
    ];
    // The client echoes the tagged rows back (r<rid> ids bind to r1..r10);
    // the fresh rows mint r11..r13 above the store frontier.
    const turn2 = ingressEgressRows(st as never, sid, [...echoed, ...fresh] as never, SYSTEM, {}) as never;
    const t2 = kernel.processTurn({ messages: turn2 as never, state: t1.state, config, tokenCount: 800 });
    let pending: EgressPendingTurn | undefined;
    const plan2 = planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: turn2 as never,
        systemText: SYSTEM,
        nowMs: 2_000,
        armed: false,
    });
    recordEgressTurn({ ...plan2, deferTo: (batch) => { pending = registerEgressPending(sid, batch, "turn:10280"); } });
    const session = {
        id: sid,
        metadata: { egressAuthority: true },
        state: t2.state,
        stats: { lastInputTokensSource: "usage", lastInputTokens: 800 },
        blockContents: new Map(),
    } as unknown as Session;
    return { st, dbPath, sid, config, session, pending, turn2 };
}

function flowRows(dbPath: string, sid: string) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        return db.prepare(
            "SELECT op_seq, row_type, rid, msgid, payload FROM egress_flow WHERE session_id = ? ORDER BY op_seq"
        ).all(sid) as Array<{ op_seq: number; row_type: string; rid: number | null; msgid: string | null; payload: string | null }>;
    } finally {
        db.close();
    }
}

// Force a direct (no-proxy) upstream so the summary call reaches the mock
// regardless of the host's proxy env (passive-compress.test.ts pattern).
function mkOpts(): ProxyOptions {
    return {
        port: 0, host: "127.0.0.1", upstream: "", routes: {},
        proxy: "", proxyFallback: { explicitDirect: true, defaultDirect: false },
    } as unknown as ProxyOptions;
}

function mkReq(upstream: string): http.IncomingMessage {
    return { url: `/bili/${upstream}`, headers: {}, socket: { remoteAddress: "127.0.0.1" } } as unknown as http.IncomingMessage;
}

async function withUpstream(
    handler: (body: Record<string, unknown>) => { status: number; body: string },
    run: (upstream: string) => Promise<void>,
): Promise<void> {
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            let body: Record<string, unknown> = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { body = {}; }
            const out = handler(body);
            res.writeHead(out.status, { "content-type": "application/json" });
            res.end(out.body);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const port = (upstream.address() as { port: number }).port;
    try { await run(`http://127.0.0.1:${port}`); }
    finally { upstream.close(); upstream.closeIdleConnections?.(); await once(upstream, "close"); }
}

function mkRange(startRef: string, endRef: string): CompressibleRange {
    return { startRef, endRef, count: 1, tokens: 100, toolPct: 0, textPct: 100 };
}

/** Move the seq with a foreign concurrent writer — the #10013 backstop
 *  test's shape: the pending's baseSeq goes stale, the original append
 *  CAS-refuses. (A re-record of the SAME echo would self-heal r11..r13 and
 *  defeat the premise — #9756 CAS-test note.) */
function concurrentWriterMovesSeq(st: EgressOpLogStore, sid: string, rid = 14, text = "concurrent-writer row") {
    // The anchor is the LAST LIVE row (the frontier) — a rid above a gap of
    // unrecorded stamped rids anchors below the gap exactly like the #10013
    // backstop test's writer row (rid 14, after 10). The bytes are a VALID
    // ledger row (JSON carrying id/role/contentType/text — what a real
    // concurrent turn records): a collision at a kernel-known rid keeps the
    // row in the fold source, and rebuildCoreFromLog parses that source row
    // by row, so a non-JSON row there would null the whole fold source and
    // dodge the #10013 backstop entirely (#9501 no-flow path instead).
    const liveRids = st.egressStateView(sid).map((r) => r.rid).filter((x): x is number => typeof x === "number" && x > 0);
    appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: [{ type: "I", msgid: "", rid, after: Math.max(...liveRids), tokens: 1, typeTag: "text", bytes: JSON.stringify({ id: `r${rid}`, role: "user", contentType: "text", text, tokens: 1 }) }],
        baseSeq: st.egressStateMaxSeq(sid),
        nowMs: 3_000,
        prev: st.egressStateView(sid),
        ledger: undefined,
        nudgeJson: undefined,
    });
}

test("#10280 unit: the CAS-refused pre-flush REBASES — the batch lands with its stamped rids, the concurrent writer's row is untouched, a second pre-flush does not double-land", () => {
    const { st, dbPath, sid, pending } = setup();
    assert.ok(pending, "the deferred batch registered a pending turn");
    // Precondition: r11..r13 are kernel mints, UNRECORDED (the incident shape).
    assert.equal(st.egressStateMaxRid?.(sid), 10);
    // The concurrent writer moves the seq (a DIFFERENT rid — no collision):
    // the pre-flush's original append CAS-refuses on the stale baseSeq.
    concurrentWriterMovesSeq(st, sid);
    assert.ok(
        pending.baseSeq! < st.egressStateMaxSeq(sid),
        "the writer moved the seq past the batch's baseSeq — the pre-flush's original append CAS-refuses (the rebase premise)",
    );

    // THE FIX: rebase instead of dropping.
    preFlushEgressPendingForFold({ sessionId: sid, handle: pending });
    assert.equal(pending.reqFlushed, true, "the rebased batch is flagged flushed — res-done books only the res row");
    assert.equal(pending.ops.length, 3, "the original ops stay on the pending (never drained, #9756)");

    // The rid-consistency pin: the rids the WIRE already cites (r11..r13,
    // stamped by the ingress leg) are the rids that land — no renumbering
    // above the moved frontier (#9021: a stamped rid stands).
    const view = st.egressStateView(sid);
    const viewRids = new Set(view.map((r) => r.rid));
    for (const rid of [11, 12, 13]) {
        assert.ok(viewRids.has(rid), "r" + rid + " landed via the rebase with its stamped rid");
    }
    // The concurrent writer's row is intact (the rebase neither overwrote
    // nor retired it).
    assert.ok(view.some((r) => r.rid === 14), "the concurrent writer's row survived the rebase");

    // Exactly one landing per row: a second pre-flush skips the flagged
    // pending (#9886) — the batch landed exactly once.
    preFlushEgressPendingForFold({ sessionId: sid, handle: pending });
    const rows = flowRows(dbPath, sid);
    for (const rid of [11, 12, 13, 14]) {
        const landed = rows.filter((r) => r.row_type === "I" && r.rid === rid);
        assert.equal(landed.length, 1, "rid " + rid + " booked exactly once (no double-land)");
    }
    // #7577 D3 pin: the rebased rows carry their birth clock — the rebase
    // backfills op.ts onto freshly re-planned rows, so a rebased row's flow
    // payload matches a normally-flushed row's (no silent ts-NULL asymmetry).
    for (const rid of [11, 12, 13]) {
        const row = rows.find((r) => r.row_type === "I" && r.rid === rid);
        const payload = row?.payload ? JSON.parse(row.payload) : null;
        assert.ok(payload && typeof payload.ts === "number", "rebased r" + rid + " carries a birth ts in its flow payload (#7577 D3)");
    }
});

test("#10280 E2E: round-1 fold moved the seq, round-2 deferred batch lands via the rebase — the compress is NOT refused (pre-fix: 'fold view race / r395')", { timeout: 60_000 }, async () => {
    const { st, dbPath, sid, config, session, pending, turn2 } = setup();
    assert.ok(pending, "the deferred batch registered a pending turn");
    // The round-1-fold shape: a concurrent writer moved the seq, so the
    // deferred batch's baseSeq is stale (the CAS-refusal trigger).
    concurrentWriterMovesSeq(st, sid);

    const logs: string[] = [];
    await withUpstream(
        () => ({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: SUMMARY }], stop_reason: "end_turn" }) }),
        async (upstream) => {
            const res = await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session,
                log: (level, msg) => { logs.push(level + ": " + msg); },
                core: kernel, config,
                messages: turn2 as never,
                candidates: [mkRange("m00001", "m00013")],
                candidateProtectedRefs: new Set<string>(),
                topic: "10280",
                egressPendingHandle: pending,
                buildSideBody: (promptText, maxTokens) => ({ model: "m", max_tokens: maxTokens, messages: [{ role: "user", content: promptText }] }),
            });
            // THE MONEY ASSERTION: the compress succeeds — the pre-flush's
            // rebase landed r11..r13 BEFORE the foldSrc capture, so the
            // #10013 backstop has nothing to refuse.
            assert.equal(res.ok, true, JSON.stringify(res) + " logs=" + logs.join("\n"));
        },
    );
    // No refusal, no rebase-refusal warn (the rebase succeeded).
    assert.ok(!logs.some((l) => l.includes("fold REFUSED")), "the fold was not refused: " + logs.join(" | "));
    assert.ok(!logs.some((l) => l.includes("rebase refused")), "the rebase was not refused: " + logs.join(" | "));

    // The in-flight rows landed via the rebase AND were retired by the fold
    // (coverage == retirement, #10013 whole): r11..r13 are gone from the
    // live view, retired by D ops.
    const view = st.egressStateView(sid);
    const viewRids = new Set(view.map((r) => r.rid));
    for (const rid of [11, 12, 13]) {
        assert.ok(!viewRids.has(rid), "r" + rid + " retired by the fold (rebase landed it, fold retired it)");
    }
    // The concurrent writer's row is NOT in the fold's claim (the served
    // conversation never carried it) — it stays live, untouched.
    assert.ok(viewRids.has(14), "the concurrent writer's row survived the fold");
    // Carrier row booked.
    assert.ok(view.some((r) => r.msgid === "acp_summary_b1"), "the carrier row is booked into the op-log");

    // Flow ordering: the rebased I ops landed AFTER the concurrent writer
    // (the seq moved) and BEFORE the fold's D ops — the batch is whole in
    // the history, exactly once, with its original rids.
    const rows = flowRows(dbPath, sid);
    const iSeqForInflight = rows.filter((r) => r.row_type === "I" && r.rid !== null && r.rid >= 11 && r.rid <= 13).map((r) => r.op_seq);
    assert.equal(iSeqForInflight.length, 3, "r11..r13 booked as I rows with their original rids");
    const writerSeq = rows.find((r) => r.row_type === "I" && r.rid === 14)?.op_seq;
    assert.ok(writerSeq !== undefined, "the concurrent writer's row is in the flow");
    for (const s of iSeqForInflight) {
        assert.ok(s > writerSeq, "the rebased rows land after the concurrent writer (seq " + s + " > " + writerSeq + ")");
    }
    const dRows = rows.filter((r) => r.row_type === "D");
    assert.ok(dRows.length > 0, "the fold wrote D rows");
    const minDSeq = Math.min(...dRows.map((r) => r.op_seq));
    assert.ok(Math.max(...iSeqForInflight) < minDSeq,
        "the rebased I ops (op_seq " + iSeqForInflight.join(",") + ") land BEFORE the fold's D ops (min op_seq " + minDSeq + ")");
});

test("#10280 collision: a concurrent writer took the SAME rid with different bytes — the rebase refuses (armed U-gate), NOTHING is written, the #10013 backstop stays loud", { timeout: 60_000 }, async () => {
    const { st, dbPath, sid, config, session, pending, turn2 } = setup();
    assert.ok(pending, "the deferred batch registered a pending turn");
    // True concurrent-turn collision: the writer landed r11 with ITS bytes.
    // The rebase re-plans r11 onto the live row → bytes differ → a non-exempt
    // non-system U → the armed U-gate refuses the rebase, nothing written.
    concurrentWriterMovesSeq(st, sid, 11, "concurrent-writer row");

    // The pre-flush neither throws nor writes: the batch stays registered.
    preFlushEgressPendingForFold({ sessionId: sid, handle: pending });
    assert.ok(!pending.reqFlushed, "a refused rebase leaves the pending unflagged — it self-heals via the echo re-record");
    const view = st.egressStateView(sid);
    const writerRow = view.find((r) => r.rid === 11);
    assert.ok(writerRow, "the concurrent writer's r11 is intact");
    assert.ok(writerRow.bytes.includes("concurrent-writer row"), "the rebase did NOT overwrite the concurrent writer's row");
    for (const rid of [12, 13]) {
        assert.ok(!view.some((r) => r.rid === rid), "r" + rid + " did NOT land (the refused rebase wrote nothing)");
    }

    // The fold: foldSrc carries r11 (the writer's row) but is missing
    // r12/r13 → the #10013 backstop refuses — the loud residual class.
    const logs: string[] = [];
    await withUpstream(
        () => ({ status: 200, body: JSON.stringify({ content: [{ type: "text", text: SUMMARY }], stop_reason: "end_turn" }) }),
        async (upstream) => {
            const res = await runPassiveCompress({
                req: mkReq(upstream), opts: mkOpts(), protocol: "anthropic", session,
                log: (level, msg) => { logs.push(level + ": " + msg); },
                core: kernel, config,
                messages: turn2 as never,
                candidates: [mkRange("m00001", "m00013")],
                candidateProtectedRefs: new Set<string>(),
                topic: "10280",
                egressPendingHandle: pending,
                buildSideBody: (promptText, maxTokens) => ({ model: "m", max_tokens: maxTokens, messages: [{ role: "user", content: promptText }] }),
            });
            assert.equal(res.ok, false);
            assert.equal((res as { detail?: string }).detail, "fold input view incomplete (#10013)");
        },
    );
    // Loud warn naming the still-missing rows (rule 0 — no silent degradation).
    const warn = logs.find((l) => l.startsWith("warn:") && l.includes("fold REFUSED"));
    assert.ok(warn, "a loud warn was logged: " + logs.join(" | "));
    for (const id of ["r12", "r13"]) {
        assert.ok(warn!.includes(id), "the warn names " + id + ": " + warn);
    }
    // NOTHING folded: no block, no carrier, no D rows.
    const blocks = (session.state as { blocks: unknown[] }).blocks;
    assert.equal(blocks.length, 0, "no block was created — the fold refused");
    const viewAfter = st.egressStateView(sid);
    assert.ok(!viewAfter.some((r) => r.msgid === "acp_summary_b1"), "no carrier row");
    const rows = flowRows(dbPath, sid);
    assert.equal(rows.filter((r) => r.row_type === "D").length, 0, "no D rows — the fold never ran");
    assert.equal(rows.filter((r) => r.row_type === "I" && r.rid === 11).length, 1, "the writer's r11 landed exactly once");
    for (const rid of [12, 13]) {
        assert.ok(!viewAfter.some((r) => r.rid === rid), "r" + rid + " still unrecorded (self-heals by the next turn)");
    }
});
