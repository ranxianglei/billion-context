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
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] }, "call-c6-egress-seq-authority");

function makeCtx(sessionId: string, messages: CoreMessage[] = MESSAGES): Ctx {
    const session = {
        id: sessionId,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0},
        metadata: {} as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,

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
const mkBlock = (blockId: string, start: number, end: number, eff: string[]): never =>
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
        coveredRanges: [{ start, end }],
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
        const stamped = stampFlowNumbers(rebuilt, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
        assert.equal(stamped[0]!.ledgerSeq, 1, "the r1 row carries structured rid 1 (the system row is sentinel 0)");
        assert.equal(stamped[9]!.ledgerSeq, 10, "the row for ref m00010 carries flow rid 10");
        assert.equal(stamped[39]!.ledgerSeq, 40);
        assert.equal(ctx.messages[0]!.ledgerSeq, undefined, "source cores are never stamped in place");
        const twice = stampFlowNumbers(stamped, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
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
        const blk = (ctx.session.state.blocks as { active?: boolean; coveredRanges?: Array<{ start: number; end: number }> }[]).filter((b) => b.active)[0];
        assert.ok(blk, "an active block exists after the fold");
        assert.deepEqual(blk.coveredRanges, [{ start: 10, end: 40 }], "the block's covered ranges = flow rids r10..r40 (m00010..m00040)");

        // --- (3) the flow bytes never carry a stamp
        // #9553: applyRanges (#9501 bookEgressCompressFold) is the fold booker —
        // the D-run retiring the 31 folded rows and the summary carrier I land in
        // the SAME ledger write. The former recordEgressTurn(fold:true) here
        // double-booked the fold off a stale prev and died on "delete start rid
        // 10 missing"; read the booked view instead (only the fold booker emits
        // D — the per-row upsert would leave the 31 folded rows live).
        const view = egressStateView(vd(), sid);
        // #9570: the fold now ALSO books the compress receipt as one extra live
        // row (the tool-result the model was waiting for) — system + 50 folded
        // (80 - 31 + 1 carrier) + 1 receipt = 52.
        assert.equal(view.length, 52, "system + 50 folded + 1 compress receipt");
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
