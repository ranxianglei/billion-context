/**
 * #10013: the fold's coverage claim and its actual retirement must agree.
 *
 * Incident shape (session ses_d2ef0cce2ffeLR38AjURRFtGma, index.db): block
 * b1 recorded coveredRanges=[{start:1,end:255}] (255 ids claimed) but the
 * only D op retired {2,254} — r255 (this turn's fresh tool row, stamped in
 * the kernel yet still buffered in the lane's deferred batch) was
 * claimed-by-the-block yet invisible-to-the-fold (#9570: exclusion is NOT
 * retirement), and the #5765 livelock guard then refuses ANY re-fold of a
 * covered id — a permanent leak. (r1's survival is the first-user pin,
 * kernel/src/prune.ts rebuildMessages — by design, NOT part of this bug.)
 *
 * Mechanism (pre-fix): the block is built against `messages` (the served
 * view — it carries this turn's stamped rows), while the fold delta can only
 * retire ids present in `foldSrc = egressOpLogSource(session)` — captured
 * BEFORE the turn's deferred batch landed. #9756's pre-flush runs INSIDE
 * bookEgressCompressFold, i.e. AFTER the fold declaration was computed —
 * too late for the declaration.
 *
 * The fix: flush the deferred batch BEFORE the foldSrc capture (both
 * booking paths: runPassiveCompress + applyRanges) + a loud refusal
 * backstop (stampedIdsMissingFromFoldView) for the residual CAS-refused
 * edge — folding NOTHING rather than claiming coverage the fold cannot
 * retire (rule 0 / #9414 precedent: no silent degradation).
 *
 * Ground truth: the REAL runPassiveCompress orchestration over the REAL
 * kernel (createCore), the REAL egress op-log (sqlite egress_flow read
 * directly), the REAL pending registry — same harness shape as
 * tests/issue9756-rid-density.test.ts.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10013-fold-src-stamp-race-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { createCore, defaultConfig, createInitialState, indexToRef, type CompressibleRange } from "acp-kernel";
import { runPassiveCompress } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { appendEgressTurnBatch, recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { EgressConcurrentWriteError } from "../src/storage/egress-state.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { retiredRidsOfSession, stampedIdsMissingFromFoldView } from "../src/egress-fold-booking.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { registerEgressPending, takeEgressPending, type EgressPendingTurn } from "../src/server/egress-pending.ts";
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
const SYSTEM = "SYS-10013";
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
 *  before res-done. This is the #10013 incident shape. */
function setup() {
    const { st, dbPath } = openStore();
    const sid = "s-10013-" + ++storeSeq;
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
    const fresh = [
        { id: "", role: "user", contentType: "text", text: "u6 " + "L".repeat(400) },
        { id: "", role: "assistant", contentType: "text", text: "a6 " + "M".repeat(400) },
        { id: "", role: "user", contentType: "text", text: "u7 " + "N".repeat(400) },
    ];
    // The client echoes the tagged rows back (r<rid> ids bind to r1..r10);
    // the fresh rows mint r11..r13 above the store frontier. The production
    // echo is the ledger READ-BACK — bytes exactly as booked, _wn write-marker
    // included (tests/egress-write-nonce.test.ts) — so the re-rendered rows
    // carry the stamped nonce and bind cleanly (no spurious U on the echo).
    // Mirrors the #10280 harness; without this the deferred batch would carry
    // phantom U ops and the rebase would refuse for the wrong reason.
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
        const rid = typeof row.ledgerSeq === "number" ? row.ledgerSeq : Number(/^r(\d+)$/.exec(String(row.id))?.[1] ?? 0);
        const wn = bookedNonceByRid.get(rid);
        return wn === undefined ? { ...row } : { ...row, _wn: wn };
    });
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
    recordEgressTurn({ ...plan2, deferTo: (batch) => { pending = registerEgressPending(sid, batch, "turn:10013"); } });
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

test("#10013 positive: a fold over a range covering the in-flight rows retires them AND claims them coherently", { timeout: 60_000 }, async () => {
    const { st, dbPath, sid, config, session, pending, turn2 } = setup();
    assert.ok(pending, "the deferred batch registered a pending turn");
    // Precondition: r11..r13 are real kernel mints, UNRECORDED (the incident shape).
    assert.equal(session.state.messageRefs.byRaw["r11"], indexToRef(11));
    assert.equal(session.state.messageRefs.byRaw["r13"], indexToRef(13));
    assert.equal(st.egressStateMaxRid?.(sid), 10);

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
                topic: "10013",
                egressPendingHandle: pending,
                buildSideBody: (promptText, maxTokens) => ({ model: "m", max_tokens: maxTokens, messages: [{ role: "user", content: promptText }] }),
            });
            assert.equal(res.ok, true, JSON.stringify(res) + " logs=" + logs.join("\n"));
        },
    );

    // #10280: the early pre-flush LANDED the batch and flagged it flushed —
    // res-done books ONLY the res row on the current view, never re-appends the
    // in-flight ops (#9886). Pin the flag the rebase fix now guarantees.
    assert.equal(pending.reqFlushed, true, "the pre-flush flagged the deferred batch flushed (#9886)");

    // THE BUG PIN: the in-flight rows landed (early pre-flush) AND were
    // retired by the fold — claimed coverage == actual retirement.
    const view = st.egressStateView(sid);
    const viewRids = new Set(view.map((r) => r.rid));
    for (const rid of [11, 12, 13]) {
        assert.ok(!viewRids.has(rid), "r" + rid + " retired by the fold (pre-fix: claimed-but-never-retired leak)");
    }
    // r1 = the first-user pin (kernel/src/prune.ts rebuildMessages): the
    // opening user message survives prune even when covered — by design,
    // NOT part of #10013.
    assert.ok(viewRids.has(1), "r1 live — first-user pin (by design)");

    // The block claimed the in-flight rows too (they are in the range).
    const blocks = (session.state as { blocks: Array<{ blockId: string; directMessageIds?: string[]; effectiveMessageIds: string[]; active: boolean }> }).blocks;
    assert.equal(blocks.length, 1, "exactly one new block");
    const block = blocks[0]!;
    assert.ok(block.active, "the new block is active");
    for (const id of ["r11", "r12", "r13"]) {
        assert.ok(block.effectiveMessageIds.includes(id), "the block claims " + id + " (coverage)");
    }
    // Coverage == retirement for every stamped ledger row EXCEPT the pin:
    // every covered r<rid> is retired from the live view (no leak either way).
    for (const id of block.effectiveMessageIds) {
        const m = /^r(\d+)$/.exec(id);
        if (!m) continue;
        const rid = Number(m[1]);
        if (rid === 1) continue; // first-user pin, by design
        assert.ok(!viewRids.has(rid), "covered id " + id + " is retired (coverage==retirement)");
    }

    // Carrier row booked (the fold's summary anchor in the op-log).
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier, "the carrier row is booked into the op-log");

    // Flow ordering: the in-flight I ops (early pre-flush) LANDED BEFORE the
    // fold's D ops — pre-fix they landed after (or never), which is the leak.
    const rows = flowRows(dbPath, sid);
    const iSeqForInflight = rows.filter((r) => r.row_type === "I" && r.rid !== null && r.rid >= 11 && r.rid <= 13).map((r) => r.op_seq);
    assert.equal(iSeqForInflight.length, 3, "r11..r13 recorded as I rows");
    const dRows = rows.filter((r) => r.row_type === "D");
    assert.ok(dRows.length > 0, "the fold wrote D rows");
    const minDSeq = Math.min(...dRows.map((r) => r.op_seq));
    assert.ok(Math.max(...iSeqForInflight) < minDSeq,
        "the in-flight I ops (op_seq " + iSeqForInflight.join(",") + ") land BEFORE the fold's D ops (min op_seq " + minDSeq + ") — the early flush precedes the declaration");
    // The D runs retire exactly the fold's deletedIds: r2..r13 (r1 pinned).
    const retired = new Set<number>();
    for (const d of dRows) {
        const payload = JSON.parse(d.payload ?? "{}") as { start?: number; end?: number };
        if (typeof payload.start === "number" && typeof payload.end === "number") {
            for (let rid = payload.start; rid <= payload.end; rid++) retired.add(rid);
        }
    }
    for (let rid = 2; rid <= 13; rid++) {
        assert.ok(retired.has(rid), "D runs cover r" + rid);
    }
    assert.ok(!retired.has(1), "D runs do NOT retire r1 (first-user pin)");

    // The pending stays REGISTERED (the pre-flush flushes without taking);
    // the res-done flush is CAS-refused — the batch landed exactly once.
    const taken = takeEgressPending(pending);
    assert.ok(taken, "the pending stays registered for res-done");
    assert.throws(() => appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: taken.ops,
        baseSeq: taken.baseSeq,
        nowMs: taken.nowMs,
        prev: taken.prev,
        ledger: taken.ledger,
        nudgeJson: taken.nudgeJson,
    }), EgressConcurrentWriteError, "the res-done flush is CAS-refused — no double write");
});

test("#10013 backstop: a concurrent writer COLLIDED with an in-flight rid — the #10280 rebase REFUSES, foldSrc stays missing the un-landable rows, the fold REFUSES (nothing folded), loud warn", { timeout: 60_000 }, async () => {
    const { st, dbPath, sid, config, session, pending, turn2 } = setup();
    assert.ok(pending, "the deferred batch registered a pending turn");
    // #10280 reshaped the residual class. A plain seq-move NO LONGER leaves the
    // in-flight rows unrecorded: the early pre-flush REBASES the batch onto the
    // moved frontier and the rows land (the #10280 unit/E2E pin). The backstop
    // now fires only when the rebase ITSELF refuses — a concurrent writer took
    // the SAME rid (r11) with DIFFERENT bytes, so the rebase's upsert plans a
    // non-exempt U on r11 and the armed U-gate refuses (nothing written). The
    // writer's r11 is kernel-known (byRaw), so foldSrc carries r11 (the
    // WRITER's bytes) but is missing the in-flight r12/r13 → the #10013
    // backstop refuses the fold. (Pre-fix shape — a foreign writer on an
    // UNUSED rid — is now rebased through and the fold succeeds.)
    appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: [{ type: "I", msgid: "", rid: 11, after: 10, tokens: 1, typeTag: "text", bytes: JSON.stringify({ id: "r11", role: "user", contentType: "text", text: "concurrent-writer row", tokens: 1 }) }],
        baseSeq: st.egressStateMaxSeq(sid),
        nowMs: 3_000,
        prev: st.egressStateView(sid),
        ledger: undefined,
        nudgeJson: undefined,
    });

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
                topic: "10013",
                egressPendingHandle: pending,
                buildSideBody: (promptText, maxTokens) => ({ model: "m", max_tokens: maxTokens, messages: [{ role: "user", content: promptText }] }),
            });
            // The refusal: folding would claim coverage the fold cannot retire.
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
    // NOTHING folded: no new block, no carrier, no D rows; the concurrent
    // writer's r11 landed (its bytes), the in-flight r12/r13 stay unrecorded
    // (they land by the next turn — #9414 precedent).
    const blocks = (session.state as { blocks: unknown[] }).blocks;
    assert.equal(blocks.length, 0, "no block was created — the fold refused");
    const view = st.egressStateView(sid);
    assert.ok(!view.some((r) => r.msgid === "acp_summary_b1"), "no carrier row");
    const rows = flowRows(dbPath, sid);
    assert.equal(rows.filter((r) => r.row_type === "D").length, 0, "no D rows — the fold never ran");
    const writerRow = view.find((r) => r.rid === 11);
    assert.ok(writerRow, "the concurrent writer's r11 landed");
    assert.ok(writerRow!.bytes.includes("concurrent-writer row"), "the writer's bytes are intact — the rebase did NOT overwrite them");
    for (const rid of [12, 13]) {
        assert.ok(!view.some((r) => r.rid === rid), "r" + rid + " still unrecorded (lands by the next turn)");
    }
});

test("#10013 helper: stampedIdsMissingFromFoldView ignores head/separator ids and reports the missing stamped rows", () => {
    const missing = stampedIdsMissingFromFoldView({
        messages: [
            { id: "egress-system" },
            { id: "egress-tools" },
            { id: "r1" },
            { id: "r2" },
            { id: "acp_turn_sep_x" },
        ] as never,
        foldSrc: [{ id: "r1" }] as never,
    });
    assert.deepEqual(missing, ["r2"], "only stamped ledger rows are checked; head rows and separators are ignored");
});

test("#10013 helper: D-op-retired rows are the harmless absence class (probe-B nesting shape); never-landed rows still caught", () => {
    // The served view keeps carrying the raw PRE-fold conversation (the loop's
    // working copy — refreshFolded re-renders the upstream body, never rewrites
    // ctx.messages), while foldSrc = post-fold store replay legitimately lacks
    // the rows a prior fold retired. A fold's delta can retire rows BEYOND its
    // own block claim (prune's orphan/pair stripping — probe B of
    // tests/tight-fold-summaries.test.ts: fold A deleted tool rows its block
    // never claimed). An overlapping re-fold over that territory is kernel T2
    // nesting, NOT the #10013 leak — claiming an already-deleted row leaks
    // nothing. The backstop must not refuse it.
    const messages = [
        { id: "r1" }, { id: "r2" }, { id: "r3" }, { id: "r4" }, { id: "r5" },
    ] as { id: string }[];
    const foldSrc = [{ id: "r1" }, { id: "acp_summary_b1" }, { id: "r4" }] as { id: string }[];
    // No exclusion: r2/r3/r5 look missing (the pre-exclusion predicate would
    // refuse probe B).
    assert.deepEqual(stampedIdsMissingFromFoldView({ messages, foldSrc }), ["r2", "r3", "r5"]);
    // Retired by past D ops → excluded; r9 (never landed, no D op — the real
    // #10013 class: rids are never reused, so a fresh row can never carry a D op)
    // is still reported.
    const retired = new Set(["r2", "r3", "r5"]);
    assert.deepEqual(
        stampedIdsMissingFromFoldView({
            messages: [...messages, { id: "r9" }] as { id: string }[],
            foldSrc,
            retiredIds: retired,
        }),
        ["r9"],
        "D-retired rows excluded; never-landed rows still reported",
    );

    // The store-level scan that feeds the exclusion: land r1..r3, retire r2 via
    // a D op, and check retiredRidsOfSession reports exactly {r2} (the incident
    // shape's rows are idless — msgid "" — same as the probe's flow).
    const { st } = openStore();
    const sid = "s10013-retired-" + Date.now();
    appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: [
            { type: "I", msgid: "egress-system", rid: 0, after: null, tokens: 1, typeTag: "system", bytes: "system row" },
            { type: "I", msgid: "", rid: 1, after: 0, tokens: 1, typeTag: "text", bytes: "row one" },
            { type: "I", msgid: "", rid: 2, after: 1, tokens: 1, typeTag: "text", bytes: "row two" },
            { type: "I", msgid: "", rid: 3, after: 2, tokens: 1, typeTag: "text", bytes: "row three" },
        ],
        baseSeq: 0,
        nowMs: 1_000,
        prev: st.egressStateView(sid),
        ledger: undefined,
        nudgeJson: undefined,
    });
    appendEgressTurnBatch({
        store: st,
        sessionId: sid,
        ops: [{ type: "D", start: 2, end: 2 }],
        baseSeq: st.egressStateMaxSeq(sid),
        nowMs: 2_000,
        prev: st.egressStateView(sid),
        ledger: undefined,
        nudgeJson: undefined,
    });
    const sessionRetired = retiredRidsOfSession(sid);
    assert.ok(sessionRetired.has("r2"), "the D op marks r2 retired");
    assert.ok(!sessionRetired.has("r1") && !sessionRetired.has("r3") && !sessionRetired.has("r0"), "landed-live rows are NOT retired");
    assert.deepEqual(
        stampedIdsMissingFromFoldView({
            messages: [{ id: "r1" }, { id: "r2" }, { id: "r9" }] as { id: string }[],
            foldSrc: [{ id: "r1" }, { id: "r3" }] as { id: string }[],
            retiredIds: sessionRetired,
        }),
        ["r9"],
        "store-scan exclusion: D-retired r2 excluded, never-landed r9 caught",
    );
});
