/**
 * #9332: a cold restart must not brick compress. The load restores the runtime
 * state DIRECTLY from the frozen tables (egress_state rows, egress_block_state
 * snapshots, session_ext constants) — and must NOT re-derive the kernel's stamp
 * map (tsStamps) from the ledger clock. row.ts is the append's nowMs (#7577
 * D3), not the kernel's render clock frozen into the row's bytes; a derived map
 * disagrees with the bytes, so the kernel's stamp node re-stamped every live
 * row above the persisted high-water mark — a byte-changing U on rows the gate
 * freezes — and the first compress after a restart died with
 * "unauthorized update on ledger row".
 *
 * Pinned contract:
 *   1. the two clocks really differ on disk (row.ts ≠ bytes.ts — the
 *      production shape that used to brick);
 *   2. after a full restart the persisted constants (incl. the high-water mark)
 *      are applied, and the cold first compress — the exact call that used to
 *      brick — books WITHOUT faulting (the kernel re-fills every stamp from the
 *      message's own frozen bytes.ts: carried branch, byte-identical);
 *   3. the load derives no tsStamps, the cold delta state carries the refilled
 *      stamps (bytes.ts values), and the stored view stays byte-equal across
 *      the whole cycle (no live row was re-stamped).
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = process.env.BILI_CONFIG_FILE ?? "/nonexistent-hermetic-9332.json";
process.env.BILI_STORAGE_UNIFIED = "full";
// The rollout gate stays OFF here: this test drives the storage layer
// directly (not the plugin session lifecycle), and with the gate ON the
// synthetic session's restart load does not go through the production
// envelope/skeleton write path. Consequence: the save-time shadow verifier
// runs on this egress-on session and logs one harmless DIGEST DRIFT error
// line per save — pre-existing on the base branch, identical there. It does
// not affect any assertion below. (Production egress-on sessions run with
// the gate ON, where the verifier skips them — #7439 R-C.)
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressFoldDelta } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { syncCarrierRidsFromLedger } from "../src/session.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { egressStateView } from "../src/storage/egress-state.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { KSTATE_CONSTANTS_KEY, parseKstateConstants } from "../src/storage/egress-block.ts";
import { egressTruncationRids, reasoningBlankRidsFromRefs } from "../src/server/egress-lane-io.ts";

setRegistryForTest({});

/** The kernel's render clock, frozen into bytes.ts at message birth. */
const T_KERNEL = (i: number) => 1_700_000_000_000 + i * 1_000;
/** The ledger clock (the booking nowMs) — deliberately far from T_KERNEL. */
const T_BOOK1 = 5_000_000;
const T_BOOK2 = 6_000_000;
const T_BOOK3 = 7_000_000;

function msg(i: number, role: "user" | "assistant"): CoreMessage {
    return { id: `r${i}`, role, text: `message ${i} ` + "A".repeat(400), ts: T_KERNEL(i) } as unknown as CoreMessage;
}

function makeSession(sid: string) {
    return {
        id: sid,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
        metadata: { egressAuthority: true } as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
}

/** The session record shape SessionStore.writeNow ingests (same adaptation the
 *  #7577 block-flow e2e uses; lastMessages = the message log). */
function persistable(session: ReturnType<typeof makeSession>, messages: CoreMessage[]): never {
    return { ...session, lastMessages: messages as never, lastMessagesFolded: false, pluginSnapshot: undefined } as never;
}

const VIEW_KEY = (rows: { msgid: string; bytes: unknown }[]) => rows.map((r) => [r.msgid, r.bytes]);

test("#9332: cold restart — the first compress re-fills stamps from the frozen bytes, never from the ledger clock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-9332-cold-restart-"));
    let store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "unified store ready");
    const dbv = openSqliteDatabase(join(dir, "index.db")).db;
    try {
        const sid = "sess-9332-cold-restart";
        const kernel = createCore({ timestamps: true });
        const config = defaultConfig(128000, {
            preserveRecentMessages: 5,
            preserveRecentTokens: 50,
            compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
        } as Parameters<typeof defaultConfig>[1]);
        (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
        const ustore = () => store.egressOpLogStore()!;

        // ---------------- turn 1: 10 messages, kernel-clock ts on bytes ----
        const msgs1 = Array.from({ length: 10 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
        const session = makeSession(sid);
        session.state.messageRefs = assignRefs(msgs1, { existing: emptyRefMap(), nextIndex: 0 }).map;
        // Production hosts adopt the post-turn pipeline state, and the
        // high-water mark is set by the ref pipeline (kernel/src/refs.ts),
        // NOT by the fold loop — warm the state the way a live session is
        // before its first fold.
        const warm = kernel.processTurn({ messages: msgs1, state: session.state, config, tokenCount: 800, tokenCountSource: "usage" });
        session.state = warm.state;
        const row1 = recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: msgs1, systemText: "sys", nowMs: T_BOOK1 }));
        assert.equal(row1.length, 11, "system row + 10 messages");
        // 1. the production shape: every live row carries TWO clocks that disagree
        for (const row of row1) {
            if (row.rid === undefined || row.rid < 1) continue;
            assert.equal(row.msgid, "", "egress-plane rows carry no client id");
            assert.equal(JSON.parse(row.bytes).id, `r${row.rid}`, "bytes.id stays the canonical r<rid>");
            assert.notEqual(row.ts, JSON.parse(row.bytes).ts, "row.ts (ledger) ≠ bytes.ts (kernel render clock)");
        }
        await store.writeNow(persistable(session, msgs1));

        // ---------------- the fold: applyCompression on the read-back -------
        const foldSrc1 = egressOpLogSource({ id: sid, metadata: { egressAuthority: true }, state: session.state } as never);
        assert.ok(foldSrc1 && foldSrc1.length === 10, "read-back before the fold");
        const res = kernel.applyCompression({
            messages: foldSrc1 as never,
            state: session.state,
            config,
            ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
        });
        assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
        const foldState = res.state;
        const hwm = (foldState as { timestampsHighWaterRefSeq?: number }).timestampsHighWaterRefSeq;
        assert.equal(typeof hwm, "number", "the fold pass persisted a high-water mark");
        assert.ok(hwm! < 12, "the high-water covers the folded conversation only (turn-2 rows sit above it)");

        // materialize the folded conversation exactly like production does
        const folded = kernel.processTurn({
            messages: msgs1,
            state: foldState,
            config,
            tokenCount: 800,
            tokenCountSource: "usage",
        }).messages;
        // the fold's covered window absorbed r2..r5; r1 (the opener) and the
        // recent-5 (r6..r10) survive, plus one summary carrier
        assert.equal(folded.length, 7, "6 survivors (r1 + r6..r10) + 1 summary carrier");
        const survivorNums = folded.filter((m) => /^r\d+$/.test(m.id)).map((m) => Number(m.id.slice(1))).sort((a, b) => a - b);
        assert.deepEqual(survivorNums, [1, 6, 7, 8, 9, 10], "the survivor set is r1 + r6..r10");

        // book the fold WITH the block ledger — the real fold transaction writes
        // the block snapshot AND the constants (session_ext) in ONE transaction
        // #8908 pt 3: the fold is the ONE writer that retires rows — fold:true
        // keeps diffEgressView's full diff (the D-run for r2..r5 + the fresh
        // summary carrier I); a normal turn's per-row upsert would not retire.
        const row2 = recordEgressTurn(planEgressTurn({
            store: ustore(), sessionId: sid, prev: row1,
            conversation: folded, systemText: "sys", nowMs: T_BOOK2,
            fold: true,
            blockLedger: { state: foldState, blockContents: session.blockContents },
        }));
        assert.equal(row2.length, 8, "system row + 6 survivors + carrier");
        const constants = parseKstateConstants(ustore().getSessionExt(sid, KSTATE_CONSTANTS_KEY));
        assert.equal(constants.timestampsHighWaterRefSeq, hwm, "the fold persisted the high-water mark to session_ext");
        // #9004: the host writes the booked carrier rid back onto the block
        // (syncCarrierRidsFromLedger), and the kernel stamps it onto the
        // re-rendered carrier as ledgerSeq (prune.ts) — the record leg then
        // binds the carrier BY RID ALONE. Mirror exactly that: without the
        // backfill the next turn's carrier would enter as a fresh row.
        session.state = foldState;
        syncCarrierRidsFromLedger(session as Parameters<typeof syncCarrierRidsFromLedger>[0], row2);
        const carrierMsg = folded.find((m) => m.id.startsWith("acp_summary"));
        const carrierBlock = foldState.blocks.find((b) => b.blockId === "b1");
        assert.ok(carrierMsg !== undefined && carrierBlock !== undefined && carrierBlock.carrierRid !== undefined, "the fold booked a carrier rid");
        (carrierMsg as { ledgerSeq?: number }).ledgerSeq = carrierBlock.carrierRid;
        await store.writeNow(persistable({ ...session, state: foldState }, folded));

        // ---------------- turn 2: 5 rows ABOVE the high-water mark ---------
        // (ids r12..r16 = the rids the diff allocates: the carrier takes 11)
        const msgs2 = Array.from({ length: 5 }, (_, i) => msg(12 + i, i % 2 ? "assistant" : "user"));
        const conversation2 = [...folded, ...msgs2];
        const row3 = recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: row2, conversation: conversation2, systemText: "sys", nowMs: T_BOOK3 }));
        assert.equal(row3.length, 13, "system row + 7 + 5");
        const turn2Rows = row3.filter((r) => r.rid !== undefined && r.rid >= 12);
        assert.equal(turn2Rows.length, 5, "the five new rows");
        for (const row of turn2Rows) {
            assert.equal(JSON.parse(row.bytes).id, `r${row.rid}`, "bytes.id stays the canonical r<rid>");
            assert.notEqual(row.ts, JSON.parse(row.bytes).ts, "the two clocks disagree on the new rows too");
        }
        await store.writeNow(persistable({ ...session, state: foldState }, conversation2));

        const viewBefore = egressStateView(dbv, sid);

        // ---------------- restart: a new store over the same DB ------------
        await store.closeQuietly();
        store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
        _setStoreForTest(store);
        assert.ok(await store.waitForReplicas(5000), "unified store ready after restart");
        const loaded = await store.loadAsync(sid);
        assert.ok(loaded, "session loads after restart");
        // 2a. the persisted constants ARE applied at load
        assert.equal((loaded.state as { timestampsHighWaterRefSeq?: number }).timestampsHighWaterRefSeq, hwm,
            "the persisted high-water mark is applied at load");

        // 2b. the cold first compress — the exact call that used to brick
        const foldSrc2 = egressOpLogSource(loaded);
        assert.ok(foldSrc2 && foldSrc2.length === 12, "cold read-back: 7 + 5 messages");
        const delta2 = kernel.computeFoldDelta({
            messages: foldSrc2 as never,
            state: loaded.state,
            config,
            tokenCount: 800,
            renderTags: "none",
        });
        // master bricks HERE: restamped rows → byte-drifted U → the gate throws
        // "unauthorized update on ledger row". The fix books cleanly.
        recordEgressFoldDelta({
            store: store.egressOpLogStore()!,
            sessionId: sid,
            foldSrc: foldSrc2 as never,
            deletedIds: delta2.deletedIds,
            inserted: delta2.inserted,
            updated: delta2.updated,
            systemText: "sys",
            nowMs: T_BOOK3 + 1000,
            truncatedRids: egressTruncationRids(loaded.state as never),
            reasoningBlankRids: reasoningBlankRidsFromRefs(delta2.reasoningBlankRefs ?? []),
        });

        // 3a. the load derived no stamp map; the KERNEL re-filled it from bytes
        assert.equal((loaded.state as { tsStamps?: unknown }).tsStamps, undefined,
            "the load re-derives no tsStamps from the ledger clock (#9332)");
        const coldStamps = delta2.state.tsStamps ?? {};
        assert.equal(coldStamps["r6"], T_KERNEL(6), "a survivor's stamp is its frozen bytes.ts");
        for (let i = 12; i <= 16; i++) {
            assert.equal(coldStamps[`r${i}`], T_KERNEL(i), `row r${i}'s stamp is its frozen bytes.ts`);
        }

        // 3b. the stored view is byte-equal across the whole cycle
        const viewAfter = egressStateView(dbv, sid);
        assert.deepEqual(
            VIEW_KEY(viewAfter.filter((r) => r.rid !== 0)),
            VIEW_KEY(viewBefore.filter((r) => r.rid !== 0)),
            "every live row keeps its exact frozen bytes (nothing was re-stamped)",
        );
    } finally {
        await store.closeQuietly();
    }
});
