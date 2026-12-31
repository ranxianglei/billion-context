/**
 * #9800 / #9726 DB-level retention: re-submitting an already-covered range must
 * NOT retire or rewrite the compressed block.
 *
 * The kernel unit test (issue9726-covered-resubmit.test.ts) pins the in-memory
 * guarantee (idempotent no-op, block not rewritten). This test pins the DB-level
 * guarantee the user asked about: drive a REAL fold through the production seams
 * (applyRanges -> bookEgressCompressFold -> store.writeNow writes egress_block_state),
 * then re-submit the SAME already-covered range, and assert egress_block_state still
 * holds the block — active, summary unchanged, coverage unchanged, no second block,
 * no D batch retiring it.
 *
 * This is the e2e counterpart to the plan measure-4 guard (#9800): a range that
 * would consume an active block is refused at the plan, so the executor never
 * books a retirement, and the block survives in the DB.
 */

process.env.BILI_PERSIST_ZSTD = "0";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "bili-egress-resubmit-hermetic-"));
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
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };

const MESSAGES = Array.from({ length: 80 }, (_, i) => ({
    id: `raw${i}`,
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    text: "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
})) as unknown as CoreMessage[];

// fold m00010..m00040 (refs) = raw9..raw39 -> 31 messages collapse into the
// summary; raw0..raw8 + summary + raw40..raw79 remain (50 messages).
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] });

function makeCtx(sessionId: string): Ctx {
    const session = {
        id: sessionId,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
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

function persistable(session: Ctx["session"], messages: CoreMessage[]): never {
    return {
        ...session,
        lastMessages: messages as never,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
    } as never;
}

test("egress: re-submitting an already-covered range keeps the compressed block in egress_block_state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-egress-resubmit-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "unified store ready");
    const dbv = openSqliteDatabase(join(dir, "index.db")).db;
    try {
        const sid = "sess-egress-resubmit";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore();
        assert.ok(ustore(), "unified store reachable");

        // ---------------- turn 1: plain messages ---------------------------
        const row1 = recordEgressTurn(planEgressTurn({ store: ustore()!, sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 }));
        assert.equal(row1.length, 81, "system row + 80 messages");
        await store.writeNow(persistable(ctx.session, ctx.messages));

        // ---------------- turn 2: the REAL fold ----------------------------
        const res1 = applyRanges(SPEC(), ctx);
        assert.equal(res1.outcome, "applied", `fold expected, got: ${(res1.text ?? "").slice(0, 200)}`);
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

        // applyRanges (#9501 bookEgressCompressFold) already booked the fold;
        // SAVE writes the block I row into egress_block_state.
        await store.writeNow(persistable(ctx.session, folded));

        // ---- assert the block is in egress_block_state ----
        const bview1 = ustore()!.egressBlockView(sid);
        assert.equal(bview1.size, 1, "one block row in egress_block_state");
        const snap1 = bview1.get(blk.blockId);
        assert.ok(snap1, "the folded block is in egress_block_state");
        assert.equal(snap1.active, true, "the block is live");
        assert.equal(snap1.reaped, false, "the block is not reaped");
        assert.deepEqual(snap1.coveredRanges, coveredRangesOf(blk), "coverage recorded");
        const summaryBefore = snap1.summaryText;
        const coveredBefore = JSON.stringify(snap1.coveredRanges);
        assert.ok(typeof summaryBefore === "string" && summaryBefore.length > 0, "block carries a summary");

        // ---- the MESSAGE view (egress_state) is where over-deletion shows ----
        // ---- up (#9800's real risk): the fold must remove EXACTLY the covered ----
        // ---- messages (raw9..raw39) and nothing more. egress_block_state only ----
        // ---- holds block records; a deleted block record is recoverable, a ----
        // ---- deleted MESSAGE is the loss the user cares about. ----
        const msgidsAfterFold = new Set(ustore()!.egressStateView(sid).map((r) => r.msgid));
        for (let i = 9; i <= 39; i++) {
            assert.ok(!msgidsAfterFold.has(`raw${i}`), `covered raw${i} must be folded out of egress_state`);
        }
        for (const keep of [0, 1, 2, 3, 4, 5, 6, 7, 8, 40, 50, 60, 70, 79]) {
            assert.ok(msgidsAfterFold.has(`raw${keep}`), `uncovered raw${keep} must stay in egress_state`);
        }

        // ---------------- turn 3: RE-SUBMIT the SAME already-covered range ---
        // The plan's measure-4 guard (#9800) refuses a range that would consume
        // an active block, so the executor never books a retirement. (If the plan
        // ever let it through, the kernel's #9726 already-covered no-op would
        // still keep the block.) Either way the block must survive.
        const res2 = applyRanges(SPEC(), ctx);
        // the re-submit must be a no-op: the range is already folded/protected,
        // so nothing new folds (this is the kernel #9726 already-covered guard /
        // the plan measure-4 guard keeping the active block off the fold path).
        assert.equal((res2 as { blocksCreated?: number }).blocksCreated ?? 0, 0, "the re-submit must not create a new block");
        // materialize + SAVE whatever the re-submit produced (a no-op books
        // nothing, but flush so a stray booking could not hide).
        const folded2 = ctx.core.processTurn({
            messages: ctx.messages,
            state: ctx.session.state,
            config: ctx.config,
            tokenCount: 6000,
            tokenCountSource: "usage",
        }).messages;
        await store.writeNow(persistable(ctx.session, folded2));

        // ---- assert the block SURVIVED the re-submit ----
        const bview2 = ustore()!.egressBlockView(sid);
        assert.equal(bview2.size, 1, `the re-submit must not create a second block (got ${bview2.size})`);
        const snap2 = bview2.get(blk.blockId);
        assert.ok(snap2, "the compressed block must STILL be in egress_block_state after a re-submit");
        assert.equal(snap2.active, true, "the block must not be retired by a re-submit");
        assert.equal(snap2.reaped, false, "the block must not be reaped by a re-submit");
        assert.equal(snap2.summaryText, summaryBefore, "the block summary must be unchanged");
        assert.equal(JSON.stringify(snap2.coveredRanges), coveredBefore, "the block coverage must be unchanged");
        // the re-submit must not have created a new active block in the kernel state
        const activeAfter = ctx.session.state.blocks.filter((b) => b.active);
        assert.equal(activeAfter.length, 1, "no new active block in kernel state after the re-submit");

        // ---- the re-submit must NOT over-delete: the egress_state message set ----
        // ---- is identical to after the fold (a no-op books no D ops). This is the ----
        // ---- message-level guard the block-record table cannot express. ----
        const msgidsAfterResubmit = new Set(ustore()!.egressStateView(sid).map((r) => r.msgid));
        assert.deepEqual(
            [...msgidsAfterResubmit].sort(),
            [...msgidsAfterFold].sort(),
            "the re-submit must not change the egress_state message set (no over-deletion)",
        );
    } finally {
        await store.closeQuietly();
        dbv.close?.();
    }
});
