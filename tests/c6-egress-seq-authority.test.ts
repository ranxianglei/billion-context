/** C6 (PR #7684): the egress flow is the SEQ authority for egress-on
 *  sessions — every message's ledgerSeq and every block's coordinate pair is
 *  the egress_flow.rid number, not a look-up into the frozen legacy
 *  `messages` table.
 *
 *  Pre-fix, an egress-on session's block coordinates resolved through
 *  `SELECT msg_id, seq FROM messages …` (store.ts boundsForCovered) — a
 *  projection FROZEN at the arm turn (#7474 P2, ruling 7439) — so blocks
 *  folded AFTER arming bound to the stale frozen-table space (or [-1,-1]
 *  no-claim when their ids never landed there), and seq-based coverage in
 *  the kernel (prune / sync / fold recording) silently did nothing for
 *  exactly the sessions the egress plane exists for.
 *
 *  Pinned here (harness pattern: tests/identity-consolidate-e2e.test.ts):
 *   A. live egress-on (plane ON): the kernel-input cores carry
 *      ledgerSeq = flow rid (the 2026-11-28 ruling citation space — the
 *      system row is sentinel 0, the first real message rid 1), so a REAL
 *      kernel fold ATTESTS its interval [10,40] in flow number space; the
 *      stamped cores are per-turn views only — the bytes recorded into the
 *      flow carry no ledgerSeq (the identity hash already stripped it).
 *   B. rollback re-ingest (plane OFF, arm marker still saved): a
 *      kernel-attested block binds from its own attestation (covered ids
 *      already gone from the live view - only the attestation knows the
 *      interval; pre-fix: [-1,-1]). A pre-arm block with no attestation
 *      keeps its frozen-table numbers: the flow-view bridge is retired
 *      (2026-12-21, owner ruling - egress-on does not support pre-arm or
 *      legacy sessions; off-to-on auto-migration is a separate future
 *      feature, not this bridge).
 *   C. buildEgressViewRows strips ledgerSeq (unit).
 *   D. the incremental tail pin maps at WIRE-ELEMENT granularity again:
 *      a split element (several cores, #pN siblings) counts as ONE
 *      element — the agentic shape that is normal traffic.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
// #7735: this file audits the legacy tables (rollback re-ingest) — force the full DDL so the
// legacy tables exist beside the egress tables (a plain fresh eg instance has 7 tables only).
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "c6-seq-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import type { BiliMessage } from "acp-kernel/wire";
import { recordEgressTurn, buildEgressViewRows } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { egressStateView } from "../src/storage/egress-state.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { stampFlowNumbers } from "../src/server/egress-lane-io.ts";
import { tryIncrementalPin } from "../src/snapshot/stage0.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };
type Db = ReturnType<typeof openSqliteDatabase>["db"];
type SessionStoreType = InstanceType<typeof SessionStore>;

// #9052: the conversation carries the flow's own ids — r<rid> (the record
// leg demotes the msgid to "" and binds the row by its declared rid, so
// r1..r80 enter the flow at rid 1..80; the system row is sentinel 0).
const MESSAGES = Array.from({ length: 80 }, (_, i) => ({
    id: `r${i + 1}`,
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    text: "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
})) as unknown as CoreMessage[];

// fold m00010..m00040 (refs) = r10..r40 → flow rids 10..40.
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] });

function makeCtx(sessionId: string, messages: CoreMessage[] = MESSAGES): Ctx {
    const session = {
        id: sessionId,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {} as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
    const ctx = {
        core: createCore(),
        config: defaultConfig(200000, { preserveRecentMessages: 5, preserveRecentTokens: 0 }),
        messages: [...messages],
        session,
        log: (_m: string) => undefined,
    } as Ctx;
    ctx.session.state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    return ctx;
}

function persistable(ctx: Ctx, messages: CoreMessage[]): never {
    return {
        ...ctx.session,
        lastMessages: messages as never,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
        contentStore: undefined,
    } as never;
}

function openStore(dir: string): SessionStoreType {
    const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(s);
    return s;
}

function closeStore(store: SessionStoreType, dir: string, db: Db | null): void {
    _resetStoreForTest();
    store.closeQuietly();
    db?.close();
    try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        // transient EBUSY on Windows — the dir is in the OS tmpdir.
    }
}

/** A kernel-shaped compression block (only the fields the save/ingest seam reads). */
const mkBlock = (blockId: string, startSeq: number, endSeq: number, eff: string[]): never =>
    ({
        blockId,
        runId: `run-${blockId}`,
        tier: 1,
        summary: `summary ${blockId}`,
        directMessageIds: eff,
        effectiveMessageIds: eff,
        directBlockIds: [],
        compressedTokens: 10,
        createdAt: 1_700_000_000,
        survivedCount: 0,
        generation: "young",
        active: true,
        startSeq,
        endSeq,
    }) as never;

const bm = (id: string, extra: Record<string, unknown> = {}): BiliMessage =>
    ({ id, role: "user", content: [{ type: "text", text: id }], ...extra }) as unknown as BiliMessage;

test("A: live egress-on — kernel input carries flow numbers and a REAL fold attests [10,40] in that space", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c6-seq-"));
    const store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "c6-live";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore();

        const row1 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 });
        assert.equal(row1.length, 81, "system + 80");
        await store.writeNow(persistable(ctx, ctx.messages));

        // --- (1) the stamp: ledgerSeq = the row's STRUCTURED rid (#9052),
        // baked at source exactly as egressOpLogSource does it: view → filter
        // (drop the system row + rows the kernel doesn't know by r<rid>) →
        // rebuild → stampFlowNumbers. The rid is read from the ROW, never
        // parsed out of an id string.
        const view0 = ustore()!.egressStateView(sid);
        const byRaw = ctx.session.state.messageRefs.byRaw;
        const conversation = view0.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary"));
        const rebuilt = rebuildCoreFromLog(conversation);
        assert.ok(rebuilt, "the recorded view rebuilds byte-exactly");
        const stamped = stampFlowNumbers(rebuilt, conversation) as BiliMessage[];
        assert.equal(stamped[0]!.ledgerSeq, 1, "the r1 row carries structured rid 1 (the system row is sentinel 0)");
        assert.equal(stamped[9]!.ledgerSeq, 10, "the row for ref m00010 carries flow rid 10");
        assert.equal(stamped[39]!.ledgerSeq, 40);
        assert.equal(ctx.messages[0]!.ledgerSeq, undefined, "source cores are never stamped in place");
        const twice = stampFlowNumbers(stamped, conversation) as BiliMessage[];
        assert.equal(twice, stamped, "a no-op re-stamp returns the same array (reference contract)");

        // --- (2) the REAL fold attests its interval in FLOW number space
        ctx.messages = stamped as unknown as CoreMessage[];
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", `real fold expected, got: ${(res.text ?? "").slice(0, 200)}`);
        const folded = ctx.core.processTurn({
            messages: ctx.messages,
            state: ctx.session.state,
            config: ctx.config,
            tokenCount: 6000,
            tokenCountSource: "usage",
        }).messages;
        assert.equal(folded.length, 50, "80 - 31 + 1 summary");
        const blk = (ctx.session.state.blocks as { active?: boolean; startSeq?: number; endSeq?: number }[]).filter((b) => b.active)[0];
        assert.ok(blk, "an active block exists after the fold");
        assert.equal(blk.startSeq, 10, "block startSeq = flow rid of r10 (m00010)");
        assert.equal(blk.endSeq, 40, "block endSeq = flow rid of r40 (m00040)");

        // --- (3) the flow bytes never carry a stamp
        // #8908: recording the FOLDED view is the compress-fold booking — the
        // ONE writer that retires rows — so it takes the diff path (fold:true);
        // the normal per-row upsert emits no D and would leave the 31 folded-away
        // rows live (82 rows instead of 51).
        const row2 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: row1, conversation: folded, systemText: "sys", nowMs: 1_005_000, fold: true });
        assert.equal(row2.length, 51, "system + 50 folded");
        const view = egressStateView(vd(), sid);
        const firstRow = view.find((r) => r.rid === 1);
        assert.ok(firstRow, "the r1 row exists in the flow view (msgid demoted to \"\" — the rid is the address)");
        assert.ok(((firstRow as { bytes?: string }).bytes ?? "").includes("\"r1\""), "the row's recorded bytes carry the r<rid> id");
        assert.doesNotMatch((firstRow as { bytes?: string }).bytes ?? "", /ledgerSeq/, "recorded row bytes contain no ledgerSeq");
    } finally {
        closeStore(store, dir, db);
    }
});

test("B: rollback re-ingest (plane OFF) - a kernel-attested block beats a vanished look-up; a pre-arm block keeps its frozen numbers (bridge retired)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c6-seq-"));
    const store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    const prevFlag = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0"; // rollback phase: unified ingest runs
    try {
        const sid = "c6-rollback";
        const cores = [bm("c6-b1"), bm("c6-b2"), bm("c6-b3"), bm("c6-b4")];
        const ctx = makeCtx(sid, cores as unknown as CoreMessage[]);
        const ustore = () => store.egressOpLogStore();

        // pre-arm: a plain legacy session with a folded block covering
        // b1..b2 — the table space is still the source (b1=seq 0, b2=seq 1).
        const rowPre = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: undefined, conversation: cores, systemText: "sys", nowMs: 1_000_000 });
        ctx.session.state.blocks = [mkBlock("b-pre", 0, 1, ["c6-b1", "c6-b2"])];
        await store.writeNow(persistable(ctx, ctx.messages));
        let pre = vd().prepare("SELECT start_seq, end_seq FROM blocks WHERE session_id = ? AND block_id = ?").get(sid, "b-pre") as { start_seq: number; end_seq: number } | undefined;
        if (!pre) throw new Error("b-pre not ingested");
        assert.deepEqual([pre.start_seq, pre.end_seq], [0, 1], "pre-arm: the frozen-table space (b1=seq 0, b2=seq 1)");

        // the plane arms (marker saved) + one more live turn (flow grows:
        // system=1, b1..b5 = 2..6) → rollback re-ingest binds from the FLOW
        ctx.session.metadata["egressAuthority"] = true;
        const c5 = bm("c6-b5");
        ctx.messages = [...ctx.messages, c5];
        recordEgressTurn({ store: ustore()!, sessionId: sid, prev: rowPre, conversation: ctx.messages, systemText: "sys", nowMs: 1_005_000 });
        await store.writeNow(persistable(ctx, ctx.messages));
        pre = vd().prepare("SELECT start_seq, end_seq FROM blocks WHERE session_id = ? AND block_id = ?").get(sid, "b-pre") as { start_seq: number; end_seq: number };
        assert.deepEqual([pre.start_seq, pre.end_seq], [0, 1], "arm marker present: the pre-arm block keeps its frozen-table numbers (b1=0, b2=1) - the flow-view bridge is retired (2026-12-21, owner ruling: egress-on does not support pre-arm/legacy sessions; off-to-on auto-migration is deferred)");

        // a kernel-attested block whose covered ids are GONE from the live
        // view and from the projection: only the attestation knows.
        const ctx2 = makeCtx(sid, [bm("c6-x1"), bm("c6-x2")] as unknown as CoreMessage[]);
        ctx2.session.metadata["egressAuthority"] = true;
        ctx2.session.state.blocks = [mkBlock("b-folded", 11, 41, ["gone-1", "gone-2"])];
        await store.writeNow(persistable(ctx2, ctx2.messages));
        const fRow = vd().prepare("SELECT start_seq, end_seq FROM blocks WHERE session_id = ? AND block_id = ?").get(sid, "b-folded") as { start_seq: number; end_seq: number } | undefined;
        if (!fRow) throw new Error("b-folded not ingested");
        assert.deepEqual([fRow.start_seq, fRow.end_seq], [11, 41], "the kernel attested interval (arbitrary synthetic numbers) wins over a vanished-id look-up (pre-fix: [-1,-1] no-claim)");
    } finally {
        process.env.BILI_ROLLOUT_EGRESS_PLANE = prevFlag ?? "1";
        closeStore(store, dir, db);
    }
});

test("C: buildEgressViewRows strips ledgerSeq — the stamp never lands in the flow", () => {
    const withStamp = [
        { ...bm("w1"), ledgerSeq: 42 },
        bm("w2"),
    ];
    const rows = buildEgressViewRows(withStamp, "c6-sys");
    const w1 = rows.find((r) => r.msgid === "w1")!;
    assert.doesNotMatch(w1.bytes, /ledgerSeq/, "the stamped core's recorded bytes carry no ledgerSeq");
    assert.ok(w1.bytes.includes("w1"));
});

test("D: the incremental tail pin maps at wire-element granularity (split cores count once)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c6-seq-"));
    const store = openStore(dir);
    const log: string[] = [];
    try {
        const sid = "c6-pins";
        const asst = (id: string, text: string, contentType: string, wireIndex: number, extra: Record<string, unknown> = {}): BiliMessage =>
            bm(id, { role: "assistant", originalRole: "assistant", contentType, wireIndex, ...extra });
        // steady-state flow: prefix u0 + a SPLIT element (assistant text +
        // tool call = 2 cores: a1, a1#p1)
        const prefix = [
            bm("u0", { wireIndex: 0 }),
            asst("a1", "t", "text", 1),
            asst("a1#p1", "", "tool-call", 1, { toolName: "t", toolArgs: "{}" }),
        ];
        recordEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid, prev: undefined, conversation: prefix, systemText: "sys", nowMs: 1_000_000 });
        const liveIds = store.snapPinLiveIds(sid);
        // Path A (coarsened op-log, #7855): a split element's part-rows share
        // ONE msgid (the element id) — the ledger is element-granular, not
        // core-granular (pre-#7855 stored a1 + a1#p1 as separate rows).
        assert.deepEqual(liveIds, ["u0", "a1", "a1#p1"], "flow per-core ids in order (system row filtered; #f7e2d1a25 egressRowPinId reads the per-core id from the row bytes, so a split element's part-rows are distinct cores)");

        const nextTurn = (): BiliMessage[] => [
            bm("u0", { wireIndex: 0 }),
            asst("a1", "t", "text", 1),
            asst("a1#p1", "", "tool-call", 1, { toolName: "t", toolArgs: "{}" }),
            bm("u2-0", { role: "tool", originalRole: "tool", wireIndex: 2, contentType: "tool-result", toolName: "t", toolResultText: "ok" }),
            bm("u2-1", { wireIndex: 2 }),
        ];
        // the host stamps per WIRE ELEMENT: anchor a1 + new element u2
        const pin = tryIncrementalPin(sid, "openai", nextTurn(), ["a1", "u2"], (m) => log.push(String(m)));
        assert.ok(pin, "the split steady-state pin succeeds (pre-fix: L < n+1 → degrade to full signal)");
        assert.deepEqual(
            (pin as BiliMessage[]).map((m) => m.id),
            ["u0", "a1", "a1#p1", "u2", "u2#p1"],
            "prefix raw (siblings included), new element leader u2 + derived sibling u2#p1",
        );
        // #B2: the egress pin NEVER degrades to null — an unknown anchor
        // triggers REANCHOR_NOW (the client's list is applied as the new
        // increment; the #7851 occurrence-aware diff rebuilds the ledger under
        // the host ids on the next record). It never returns null.
        const pinBad = tryIncrementalPin(sid, "openai", nextTurn(), ["WRONG", "u2"], (m) => log.push(String(m)));
        assert.ok(Array.isArray(pinBad) && pinBad.length === 5, "an unknown anchor never returns null (reanchor-now); it still pins the full view");
        // 1:1 sessions keep the legacy per-core mapping (fresh 1:1 ledger)
        const sid2 = "c6-pins-1to1";
        recordEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid2, prev: undefined, conversation: [bm("u0", { wireIndex: 0 }), asst("a1", "t", "text", 1)], systemText: "sys", nowMs: 1_000_000 });
        const p1 = tryIncrementalPin(sid2, "openai", [bm("u0", { wireIndex: 0 }), asst("a1", "t", "text", 1), bm("u2", { wireIndex: 2 })], ["a1", "u2"], (m) => log.push(String(m)));
        assert.ok(p1, "1:1 per-core pin still works");
        assert.deepEqual((p1 as BiliMessage[]).map((m) => m.id), ["u0", "a1", "u2"]);
        // the ledger grew with a 1:1 element z1 → the client's STALE anchor
        // (a1) no longer sits at the overlap position → degrade, never mis-map
        const rowD1 = recordEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid, prev: undefined, conversation: [
            bm("u0", { wireIndex: 0 }),
            asst("a1", "t", "text", 1),
            asst("a1#p1", "", "tool-call", 1, { toolName: "t", toolArgs: "{}" }),
            bm("z1", { wireIndex: 2 }),
        ], systemText: "sys", nowMs: 1_005_000 });
        void rowD1;
        const stale = tryIncrementalPin(sid, "openai", [
            bm("u0", { wireIndex: 0 }),
            asst("a1", "t", "text", 1),
            asst("a1#p1", "", "tool-call", 1, { toolName: "t", toolArgs: "{}" }),
            bm("z1", { wireIndex: 2 }),
            bm("u2-0", { role: "tool", originalRole: "tool", wireIndex: 3, contentType: "tool-result", toolName: "t", toolResultText: "ok" }),
            bm("u2-1", { wireIndex: 3 }),
        ], ["a1", "u2"], (m) => log.push(String(m)));
        // #B2: a stale anchor no longer degrades to null. The grown prefix
        // still maps via the ledger (server authority) and only the unlisted
        // new element is content-derived (self-heals next turn) — never a
        // permanent h_.
        assert.ok(Array.isArray(stale) && stale.length === 6, "a stale anchor never returns null (best-effort, self-healing)");
        assert.deepEqual(
            (stale as BiliMessage[]).map((m) => m.id).slice(0, 4),
            ["u0", "a1", "a1#p1", "z1"],
            "the grown prefix (incl. z1) still maps via the ledger despite the stale anchor",
        );
        // and the FRESH anchor for the same turn pins again
        const fresh = tryIncrementalPin(sid, "openai", [
            bm("u0", { wireIndex: 0 }),
            asst("a1", "t", "text", 1),
            asst("a1#p1", "", "tool-call", 1, { toolName: "t", toolArgs: "{}" }),
            bm("z1", { wireIndex: 2 }),
            bm("u2-0", { role: "tool", originalRole: "tool", wireIndex: 3, contentType: "tool-result", toolName: "t", toolResultText: "ok" }),
            bm("u2-1", { wireIndex: 3 }),
        ], ["z1", "u2"], (m) => log.push(String(m)));
        assert.ok(fresh, "the fresh anchor pins");
        assert.deepEqual(
            (fresh as BiliMessage[]).map((m) => m.id),
            ["u0", "a1", "a1#p1", "z1", "u2", "u2#p1"],
            "the grown prefix maps raw, the new split element leader + sibling",
        );
    } finally {
        closeStore(store, dir, null);
    }
});

test("E: post-fold full-list resend anchors (no permanent h_, no 'reanchor next turn')", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c6-seq-"));
    const store = openStore(dir);
    const log: string[] = [];
    try {
        const sid = "c6-postfold";
        const asst = (id: string, text: string, contentType: string, wireIndex: number, extra: Record<string, unknown> = {}): BiliMessage =>
            bm(id, { role: "assistant", originalRole: "assistant", contentType, wireIndex, ...extra });
        // the ledger is already FOLDED: u0, a0, <kernel summary>, a1. The
        // kernel fold-summary carries the reserved acp_summary_ prefix (the
        // client can never echo it — it's server-side).
        const folded = [
            bm("u0", { wireIndex: 0 }),
            asst("a0", "t0", "text", 1),
            { ...bm("acp_summary_mid", { wireIndex: 2 }), role: "user" as const, contentType: "text" as const },
            asst("a1", "t1", "text", 3),
        ];
        recordEgressTurn({ store: store.egressOpLogStore()!, sessionId: sid, prev: undefined, conversation: folded, systemText: "sys", nowMs: 1_000_000 });
        assert.deepEqual(
            store.snapPinLiveIds(sid),
            ["u0", "a0", "acp_summary_mid", "a1"],
            "folded ledger (system row filtered)",
        );
        // the client re-sends the full conversation (watermark miss → full
        // list) and ADOPTS the fold: its view has the summary element + a
        // fresh increment u2. It declares 6 ids but the parse yields 5 wire
        // elements (one surplus trailing id) — the exact L > T shape the
        // pre-fix positional tail-align rejected.
        const resend = [
            bm("cu0", { wireIndex: 0 }),
            asst("ca0", "t0", "text", 1),
            { ...bm("csum", { wireIndex: 2 }), role: "user" as const, contentType: "text" as const },
            asst("ca1", "t1", "text", 3),
            bm("u2", { wireIndex: 4 }),
        ];
        const pin = tryIncrementalPin(sid, "openai", resend, ["u0", "a0", "csum", "a1", "u2", "cextra"], (m) => log.push(String(m)));
        assert.ok(Array.isArray(pin), "the post-fold full-list resend ANCHORS (pre-fix: 'incremental list longer than the view' → null → h_ forever)");
        const ids = (pin as BiliMessage[]).map((m) => m.id);
        assert.equal(ids[0], "u0", "matched prefix keeps the ledger's host id (no h_)");
        assert.equal(ids[1], "a0", "matched prefix keeps the ledger's host id (no h_)");
        assert.ok(!ids[2]!.startsWith("h_"), "the fold-summary view element stays content-derived, never a host id");
        assert.equal(ids[3], "a1", "matched prefix ACROSS the fold keeps the ledger's host id (no h_)");
        assert.equal(ids[4], "u2", "the fresh increment takes the client's id (pre-fix: h_ + 'reanchor next turn' — the permanent-degradation loop)");
    } finally {
        closeStore(store, dir, null);
    }
});
// #9076 case-2: a fold must never D-retire the res row the client's incremental
// resend is anchored to (the session's lastAnchorRid). Pre-fix the fold retired
// it -> the client's anchor pointed at a vanished res row -> the next incremental
// resend hard-failed (anchor rid N is not a res row) with no client-side recovery.
test("F: #9076 case-2 - the fold preserves the anchored res row (lastAnchorRid)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c6-9076-"));
    const store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "c6-9076-case2";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore();
        const row1 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 });
        assert.equal(row1.length, 81, "system + 80");
        await store.writeNow(persistable(ctx, ctx.messages));
        const anchorRid = 30;
        store.setSessionExt(sid, "egress:lastAnchorRid", anchorRid);
        const view0 = ustore()!.egressStateView(sid);
        const conv0 = view0.filter((r) => r.type !== "system" && (ctx.session.state.messageRefs.byRaw["r" + r.rid] !== undefined || r.type === "acp_summary"));
        ctx.messages = stampFlowNumbers(rebuildCoreFromLog(conv0)!, conv0) as unknown as CoreMessage[];
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", "real fold expected: " + (res.text ?? "").slice(0, 200));
        const folded = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" }).messages;
        recordEgressTurn({ store: ustore()!, sessionId: sid, prev: row1, conversation: folded, systemText: "sys", nowMs: 1_005_000, fold: true, readAnchorRid: (s) => store.getSessionExt(s, "egress:lastAnchorRid") as number | undefined });
        const view = egressStateView(vd(), sid);
        const anchored = view.find((r) => r.rid === anchorRid);
        assert.ok(anchored, "anchored res row rid " + anchorRid + " SURVIVES the fold (pre-fix: D-retired -> permanent stale-anchor 500)");
        assert.equal(anchored!.rid, anchorRid, "the preserved row keeps its rid (the client's anchor resolves to a live row)");
        const dir2 = mkdtempSync(join(tmpdir(), "c6-9076-ctl-"));
        const store2 = openStore(dir2);
        let db2: Db | null = null;
        const vd2 = () => { if (db2 === null) db2 = openSqliteDatabase(join(dir2, "index.db")).db; return db2; };
        try {
            const sid2 = "c6-9076-ctl";
            const ctx2 = makeCtx(sid2);
            ctx2.session.metadata["egressAuthority"] = true;
            const u2 = () => store2.egressOpLogStore();
            const row1b = recordEgressTurn({ store: u2()!, sessionId: sid2, prev: undefined, conversation: ctx2.messages, systemText: "sys", nowMs: 1_000_000 });
            await store2.writeNow(persistable(ctx2, ctx2.messages));
            const view0b = u2()!.egressStateView(sid2);
            const conv0b = view0b.filter((r) => r.type !== "system" && (ctx2.session.state.messageRefs.byRaw["r" + r.rid] !== undefined || r.type === "acp_summary"));
            ctx2.messages = stampFlowNumbers(rebuildCoreFromLog(conv0b)!, conv0b) as unknown as CoreMessage[];
            applyRanges(SPEC(), ctx2);
            const folded2 = ctx2.core.processTurn({ messages: ctx2.messages, state: ctx2.session.state, config: ctx2.config, tokenCount: 6000, tokenCountSource: "usage" }).messages;
            recordEgressTurn({ store: u2()!, sessionId: sid2, prev: row1b, conversation: folded2, systemText: "sys", nowMs: 1_005_000, fold: true });
            const view2 = egressStateView(vd2(), sid2);
            assert.ok(!view2.find((r) => r.rid === anchorRid), "control: WITHOUT the resolver the fold retires rid 30 (old behavior)");
        } finally {
            closeStore(store2, dir2, db2);
        }
    } finally {
        closeStore(store, dir, db);
    }
});

test("F2: #9076 case-2 - PRODUCTION wiring: store.readAnchorRid (no override) preserves the anchored res row", async () => {
    // #9076 review NIT 4: test F injects readAnchorRid as a closure override, which
    // bypasses UnifiedStore.readAnchorRid and the exact detached-call shape that
    // BLOCKER 1 broke (`(a ?? b)?.(x)` lost `this`, the internal catch swallowed the
    // TypeError, anchorRid was always undefined in production). This arm sets the ext
    // key on the PRODUCTION store object and calls recordEgressTurn with NO override,
    // so the fix is resolved through store.readAnchorRid (member-expression call).
    const dir = mkdtempSync(join(tmpdir(), "c6-9076-prod-"));
    const store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "c6-9076-prod";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const u = store.egressOpLogStore()!;
        const row1 = recordEgressTurn({ store: u, sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 });
        await store.writeNow(persistable(ctx, ctx.messages));
        const anchorRid = 30;
        // Set the key the way save() does — on the production store object.
        u.setSessionExt(sid, "egress:lastAnchorRid", anchorRid);
        const view0 = u.egressStateView(sid);
        const conv0 = view0.filter((r) => r.type !== "system" && (ctx.session.state.messageRefs.byRaw["r" + r.rid] !== undefined || r.type === "acp_summary"));
        ctx.messages = stampFlowNumbers(rebuildCoreFromLog(conv0)!, conv0) as unknown as CoreMessage[];
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", "real fold expected: " + (res.text ?? "").slice(0, 200));
        const folded = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" }).messages;
        // NO readAnchorRid override — exercise the production resolver path end to end.
        recordEgressTurn({ store: u, sessionId: sid, prev: row1, conversation: folded, systemText: "sys", nowMs: 1_005_000, fold: true });
        const view = egressStateView(vd(), sid);
        const anchored = view.find((r) => r.rid === anchorRid);
        assert.ok(anchored, "PRODUCTION wiring: anchored res row rid " + anchorRid + " survives via store.readAnchorRid (BLOCKER 1 regression guard)");
        assert.equal(anchored!.rid, anchorRid, "the preserved row keeps its rid (the client's anchor resolves to a live row)");
    } finally {
        closeStore(store, dir, db);
    }
});
