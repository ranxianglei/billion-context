/**
 * #7577 dual-clock E2E: a REAL fold (production applyRanges machinery, on an
 * isolated DB) driven through the production seams — recordEgressTurn at
 * prepare, store.writeNow (the block recorder lives inside ingestSession) at
 * save — then a restart and point forks. This is the sequence the unit tests
 * never reproduced, and the one the shared-clock design broke:
 *
 *   turn 1  message ops            (I×n)
 *   turn 2  fold: applyRanges books D×n + I summary + the block I row; SAVE
 *           writes the one-time carrierRid U (#9004/#9514)
 *   turn 3  message ops again
 *
 * Under the old shared op_seq pool the turn-3 append started two op_seqs
 * past the last flow row; every egress read afterwards threw
 * "op_seq jumps from X to Y" and walk-back recovery truncated each turn's
 * own row. Pinned here:
 *   1. the flow stays DENSE (op_seq strictly +1) across the interleaving —
 *      applied on the raw rows, not just "the view did not throw";
 *   2. egressStateView never throws after the fold — at the original freeze
 *      point (turn 3) and after a full RESTART;
 *   3. the block row carries the flow_op_seq pointer (== the fold's own
 *      compaction-base point) and its snapshot is self-contained: one/full
 *      keep the covered ORIGINALS while the SUMMARY text lives in the flow
 *      (the designed split); the fold's OWN block carries the kernel's
 *      multi-interval coverage proof (coveredRanges, recorded at fold time —
 *      #9120), so the D-retirement of its covered rows in the same turn
 *      changes nothing about its coverage;
 *   4. after restart: the view is byte-equal, no tsStamps derived (#9332 —
 *      the kernel re-fills them from the frozen bytes on the first pass), and
 *      the MATERIALIZED block table reads to the live block set (#9143);
 *   5. fork-to-now copies all four tables (row counts + byte-equal views);
 *      the flow is append-only (7773: no compaction base rows — the fold's
 *      D batch is the only record of the fold), so a point fork BELOW the
 *      fold's flow watermark reconstructs the EXACT pre-fold view from the
 *      retained rows (pinned), while a point fork AT the block's pointer
 *      yields the folded view plus the block, and the fork-to-now child has
 *      one more row — the point is real.
 */

process.env.BILI_PERSIST_ZSTD = "0";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "bili-egress-block-e2e-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap, coveredRangesOf } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { createSession } from "../src/session.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { egressStateView, EGRESS_SYSTEM_MSGID } from "../src/storage/egress-state.ts";
import { egressBlockView } from "../src/storage/egress-block.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };

const MESSAGES = Array.from({ length: 80 }, (_, i) => ({
    id: `raw${i}`,
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    text: "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
})) as unknown as CoreMessage[];

// fold m00010..m00040 (refs) = raw9..raw39 → 31 messages collapse into the
// summary; raw0..raw8 + summary + raw40..raw79 remain (50 messages).
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] }, "call-issue7577-block-flow-e2e");

function makeCtx(sessionId: string): Ctx {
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
        messages: [...MESSAGES],
        session,
        log: (_m: string) => undefined,
    } as Ctx;
    ctx.session.state.messageRefs = assignRefs(MESSAGES, { existing: emptyRefMap(), nextIndex: 0 }).map;
    return ctx;
}

/** The session record shape SessionStore.writeNow ingests (same adaptation
 *  the #3982 compress-from-store tests use; lastMessages = the message log).
 */
function persistable(session: Ctx["session"], messages: CoreMessage[]): never {
    return {
        ...session,
        lastMessages: messages as never,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,

    } as never;
}

const VIEW_KEY = (rows: { msgid: string; bytes: unknown }[]) => rows.map((r) => [r.msgid, r.bytes]);

test("dual-clock e2e: real fold on an isolated DB survives save, restart, and point forks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-egress-block-e2e-"));
    let store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "unified store ready");
    /** the read-only verification handle; index.db exists once the unified
     *  store is open (opened straight-line so the finally-close typechecks). */
    const dbv = openSqliteDatabase(join(dir, "index.db")).db;
    try {
        const sid = "sess-dualclock-e2e";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore();
        assert.ok(ustore(), "unified store reachable");

        // ---------------- turn 1: plain messages ---------------------------
        const row1 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 });
        assert.equal(row1.length, 81, "system row + 80 messages");
        await store.writeNow(persistable(ctx.session, ctx.messages));
        const wm1 = ustore()!.egressStateMaxSeq(sid);
        assert.equal(wm1, 81);

        // ---------------- turn 2: the REAL fold ----------------------------
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", `real fold expected, got: ${(res.text ?? "").slice(0, 200)}`);
        // materialize the folded conversation exactly like production does:
        // applyRanges only commits state — the NEXT prepare's core.processTurn
        // folds the state into the outbound view (prepare-openai.ts:516).
        const folded = ctx.core.processTurn({
            messages: ctx.messages,
            state: ctx.session.state,
            config: ctx.config,
            tokenCount: 6000,
            tokenCountSource: "usage",
        }).messages;
        assert.equal(folded.length, 50, "80 - 31 + 1 summary");
        const activeBlocks = ctx.session.state.blocks.filter((b) => b.active);
        assert.equal(activeBlocks.length, 1, "one block landed");
        const blk = activeBlocks[0]!;

        // #9553: applyRanges (#9501 bookEgressCompressFold) already booked the
        // fold — the D-run retiring the 31 folded originals + the fresh summary
        // carrier I are in the ledger (same write). The former
        // recordEgressTurn(fold:true) double-booked it off a stale prev →
        // "delete start rid N missing"; read the booked view instead (same shape
        // recordEgressTurn returned, so the summary re-stamp, turn-3 prev and
        // the density/view asserts below all hold unchanged).
        const row2 = ustore()!.egressStateView(sid);
        // #9570: the fold also books the compress RECEIPT (a res row) so the next
        // turn's incremental seed carries the tool-call + result pair — one extra
        // live row over the pre-#9570 "system + 50 folded".
        assert.equal(row2.length, 52, "system row + 50 folded messages + the #9570 booked receipt");
        // Re-stamp the persisted summary's rid onto the kernel summary, mirroring
        // the production stamping path (the ingress leg stamps the booked rid onto
        // the carrier). Without it the upsert's rid-only bind (egress-state.ts:800,
        // #9013) cannot bind the summary and re-mints it EVERY turn — a duplicate.
        const summaryRow = row2.find((r) => r.msgid === "acp_summary_b1");
        const foldedStamped = folded.map((m) =>
            m.id.startsWith("acp_summary") && summaryRow !== undefined ? { ...m, ledgerSeq: summaryRow.rid } : m,
        );
        // SAVE after the fold — the production interleaving: the block I row
        // lands in egress_block_flow AFTER this turn's message ops.
        await store.writeNow(persistable(ctx.session, folded));

        // the block row exists with the REAL kernel snapshot
        const bview = ustore()!.egressBlockView(sid);
        assert.equal(bview.size, 1, "the recorder recorded the fold's block");
        const bsnap = bview.get(blk.blockId)!;
        assert.ok(bsnap, "block keyed by its id");
        assert.equal(bsnap.active, true);
        assert.equal(bsnap.reaped, false);
        // Coverage semantics (#9120), pinned to the REAL production behavior:
        // the block carries the kernel's OWN multi-interval proof
        // (coveredRanges) — recorded at fold time from the ledger stamps, so
        // the fold's OWN block keeps its exact ranges even though its covered
        // rows D-retire in the SAME turn (no view lookup, nothing to collapse).
        // The msgid coordinate lane is retired; the self-contained content
        // guarantee (#7439-2) remains the one/full payload.
        assert.deepEqual(bsnap.coveredRanges, coveredRangesOf(blk), "the fold's own block carries the kernel-proven ranges");
        // one/full carry the covered ORIGINALS (collectBlockContent, cached at
        // applyRanges) — the SUMMARY text itself lives in the FLOW as the
        // summary message. Both sides of that split, asserted on the raw data:
        assert.ok((bsnap.full ?? "").includes("lorem ipsum"), "block table keeps the covered originals");
        assert.equal(bsnap.summaryText, blk.summary, "ingest carries the kernel summary for refold diffs");
        assert.equal(bsnap.runId, blk.runId, "ingest carries the kernel run id for refold diffs");
        assert.equal(JSON.stringify(bsnap.block), JSON.stringify(blk), "ingest carries the verbatim kernel block for load rebuild");
        assert.ok(row2.some((r) => String(r.bytes).includes("refactor the cache layer")), "flow keeps the summary message");

        // ---------------- turn 3: the message ops AFTER the fold -----------
        // (under the old shared clock, THIS append started two op_seqs past
        // the last flow row and every read from here on threw.)
        const mNext: CoreMessage = { id: "raw80", role: "user", text: "and one more turn" } as CoreMessage;
        ctx.messages = [...foldedStamped, mNext];
        const row3 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: row2, conversation: ctx.messages, systemText: "sys", nowMs: 1_010_000 });
        // #9570: the booked receipt persists through the turn (recordEgressTurn
        // upserts, never D-retires) — the post-fold view is 52 + mNext = 53.
        assert.equal(row3.length, 53);
        await store.writeNow(persistable(ctx.session, ctx.messages));

        // 1. flow density on the RAW rows — strictly +1, no gaps
        const seqs = (dbv.prepare(`SELECT op_seq FROM egress_flow WHERE session_id = ? ORDER BY op_seq`).all(sid) as { op_seq: number }[]).map((r) => r.op_seq);
        assert.ok(seqs.length > 0, "flow rows exist");
        for (let i = 1; i < seqs.length; i++) {
            assert.equal(seqs[i], seqs[i - 1]! + 1, `flow stays dense at op ${seqs[i]} (was: jump from ${seqs[i - 1]})`);
        }
        // 2. readability at the original freeze point
        const view3 = egressStateView(dbv, sid);
        assert.equal(view3.length, 53, "the post-fold view is readable (the original bug froze here) — 52 + the #9570 receipt's mNext turn");
        assert.deepEqual(VIEW_KEY(view3), VIEW_KEY(row3), "view equals the recorded turn-3 rows");

        // 3. the block row's dual-clock fields, on the raw rows.
        // #9553: the fold books the block's I row (op_seq=1). bookEgressCompressFold
        // then stamps block.carrierRid (syncCarrierRidsFromLedger, #9004/#9514), so
        // the next save's ingest leg sees a changed `block` and records that
        // write-back as a one-time U (op_seq=2). The state replica is written in the
        // SAME transaction as the latest flow row, so its clock must match the
        // LATEST block_flow row — not the fold's first row.
        const blockFlowRows = dbv.prepare(
            `SELECT op_seq, flow_op_seq, row_type FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq`,
        ).all(sid) as { op_seq: number; flow_op_seq: number; row_type: string }[];
        const ptrRow = blockFlowRows[0]!;
        const latestBlockRow = blockFlowRows[blockFlowRows.length - 1]!;
        // pin the exact shape so the "latest row" compare below can't pass on a
        // spurious extra row: the fold's I, then the one-time carrierRid write-back U.
        assert.equal(blockFlowRows.length, 2, "the fold's I plus the one-time carrierRid write-back U (#9004/#9514)");
        assert.deepEqual(blockFlowRows.map((r) => r.row_type), ["I", "U"], "I books the block, U records the carrierRid write-back");
        assert.equal(ptrRow.op_seq, 1, "the block table numbers itself from op 1");
        assert.ok(ptrRow.flow_op_seq <= ustore()!.egressStateMaxSeq(sid), "pointer within the flow's span");
        const statePtr = dbv.prepare(`SELECT op_seq, flow_op_seq FROM egress_block_state WHERE session_id = ?`).get(sid) as { op_seq: number; flow_op_seq: number };
        assert.deepEqual([statePtr.op_seq, statePtr.flow_op_seq], [latestBlockRow.op_seq, latestBlockRow.flow_op_seq], "state replica row carries the same clock fields as the latest block flow row");

        // ---------------- restart: new store over the same DB --------------
        await store.closeQuietly();
        store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
        _setStoreForTest(store);
        assert.ok(await store.waitForReplicas(5000), "unified store ready after restart");
        const db2 = store.egressOpLogStore()!;
        const reloaded = await store.loadAsync(sid);
        assert.ok(reloaded, "session loads after restart");
        const view4 = egressStateView(dbv, sid);
        assert.deepEqual(VIEW_KEY(view4), VIEW_KEY(row3), "post-restart view is byte-equal (replay works over the interleaved log)");
        // #9332: the load derives NO tsStamps from the ledger clock — the
        // kernel re-fills them from each message's frozen bytes.ts on the
        // first compress pass (issue9332-cold-restart-compress.test.ts).
        assert.equal(reloaded.state.tsStamps, undefined, "the load derives no tsStamps (#9332)");
        // #9143: the live set is a DIRECT read of the materialized table.
        const live = egressBlockView(dbv, sid);
        assert.equal(live.size, 1, "the materialized table reads to the live set");
        assert.equal(live.get(blk.blockId)?.active, true);

        // ---------------- fork-to-now: all four tables ---------------------
        const parentMax = db2.egressStateMaxSeq(sid);
        const { childId, opSeq } = await store.forkEgressSnapshot(sid);
        assert.equal(opSeq, parentMax);
        const child = await store.loadAsync(childId);
        assert.ok(child, "fork-to-now child loads");
        const childView = egressStateView(dbv, childId);
        assert.deepEqual(VIEW_KEY(childView), VIEW_KEY(row3), "child flow is byte-equal to the parent's");
        assert.equal(db2.egressBlockView(childId).get(blk.blockId)?.active, true, "child inherited the block");
        for (const t of ["egress_flow", "egress_block_flow", "egress_state", "egress_block_state"]) {
            const n = (s: string) => (dbv.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE session_id = ?`).get(s) as { n: number }).n;
            assert.equal(n(childId), n(sid), `${t} row count carried over`);
        }

        // ---------------- point fork: BELOW the fold watermark ------------
        // The flow keeps every row it ever wrote (append-only, 7773), so ANY
        // point below the high water is reconstructable: the fork copies the
        // retained rows and rebuilds the state view by replay.
        // (The admin endpoint still refuses these points with 400 — a
        // conservative gate on the public surface, not a data constraint.)
        assert.ok(ptrRow.flow_op_seq > wm1, "the block row's pointer is past turn 1 (save ran after the fold's own flow ops — 7773 has no compaction base; the pointer is the flow watermark at save time)");
        // #9355: a point fork cuts at an op_seq watermark — the flow rows with
        // op_seq <= W are copied and the state is rebuilt by replay. Fork BELOW the
        // fold's D-ops -> the PRE-FOLD view: W = the 40th conversation I-op's op_seq,
        // so the fold's retirement D-ops (written later in the flow) are not copied
        // and the child reconstructs the first 40 messages exactly as they were written.
        const flowConvI = dbv.prepare(
            `SELECT op_seq, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'I' AND msgid IS NOT NULL AND msgid <> ? ORDER BY op_seq`,
        ).all(sid, EGRESS_SYSTEM_MSGID) as { op_seq: number; msgid: string }[];
        const prefixLen = 40;
        const prefixW = flowConvI[prefixLen - 1]!.op_seq;
        const floorId = "child-prefix";
        const floorSession = createSession(floorId);
        floorSession.metadata["egressAuthority"] = true;
        assert.ok(store.flushSync(floorSession), "prefix child session row persisted");
        assert.ok(db2.egressForkAtOpSeqSession(sid, floorId, prefixW), "op_seq point fork of the first 40-message prefix");
        const floorView = egressStateView(dbv, floorId);
        assert.equal(floorView[0]!.msgid, EGRESS_SYSTEM_MSGID, "the op_seq child carries the system sentinel");
        assert.deepEqual(
            floorView.filter((r) => r.msgid !== EGRESS_SYSTEM_MSGID).map((r) => r.msgid),
            flowConvI.slice(0, prefixLen).map((r) => r.msgid),
            "the op_seq child rebuilt the exact 40-message pre-fold prefix by replay",
        );

        // ---------------- point fork: AT the base watermark ----------------
        const foldId = "child-fold";
        const foldSession = createSession(foldId);
        foldSession.metadata["egressAuthority"] = true;
        assert.ok(store.flushSync(foldSession), "fold child session row persisted");
        // #9355: fork at the high-water op_seq (W = parentMax) — the FULL flow
        // replays to the CURRENT (folded) view: the fold's D-ops retire the 31 folded
        // originals in the child too, so the child reproduces the live view exactly.
        // This is the op_seq fork-to-now (replay path; the verbatim path above is the
        // fast special case — both must agree).
        assert.ok(db2.egressForkAtOpSeqSession(sid, foldId, parentMax), "point fork at the high-water op_seq (folded view)");
        const foldChildView = egressStateView(dbv, foldId);
        assert.deepEqual(
            foldChildView.map((r) => r.msgid),
            egressStateView(dbv, sid).map((r) => r.msgid),
            "fold child has the FOLDED view (summary in, 31 retired originals out) — the op_seq replay reproduces the live view exactly",
        );
        const foldBlocks = db2.egressBlockView(foldId);
        assert.equal(foldBlocks.size, 1, "the fold's block IS in scope at its own pointer");
        assert.equal(foldBlocks.get(blk.blockId)?.active, true);
        assert.ok((foldBlocks.get(blk.blockId)?.full ?? "").includes("lorem ipsum"), "forked block keeps its self-contained coverage");

        // the parent is untouched by the forks (#9570: 52 folded rows incl. the
        // booked receipt, + mNext from turn 3 = 53)
        assert.equal(egressStateView(dbv, sid).length, 53);
    } finally {
        await store.closeQuietly();
        dbv.close();
    }
});
