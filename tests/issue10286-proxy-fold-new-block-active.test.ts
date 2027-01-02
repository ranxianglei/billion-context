/**
 * #10286: proxy-channel t2 compression — a fold's NEW block must survive the
 * sync-blocks presence deactivation at birth.
 *
 * The incident: on the proxy openai channel the compress exchange is settled
 * in-place by the proxy — it is ephemeral by design and never enters the
 * egress op-log, so it is absent from the fold view. computeFoldDelta's
 * sync-blocks node deactivated every block whose three presence signals
 * (covered id / rendered carrier / ledgerSeq stamp) were all absent, with the
 * only exemption (freshFold) keyed on the compress exchange being VISIBLE in
 * the view — an exemption that could never fire on the proxy channel.
 *
 * A block-boundary distillation (bN..bM) births a new block whose presence
 * signals are ALL structurally absent at delta time: its direct ids are empty
 * (block-boundary fold), its effective ids are the consumed block's (already
 * retired by the earlier fold), and its carrier has never been rendered —
 * THIS pass's prune is what renders it. Pre-fix the new block was deactivated
 * at birth: collectSummaryAnchors walks ACTIVE blocks only, so the carrier was
 * never declared in delta.inserted, the booking never landed an I op, the flow
 * table never saw the summary — while the D-run retired the old carrier. The
 * model lost the context AND never saw the replacement.
 *
 * The fix: compressTurn snapshots the pre-fold block set; blocks outside it
 * were created by the compress call currently folding and are exempt from the
 * stillPresent deactivation (their absence is structural, not evidence).
 *
 * This test drives the REAL chain (ingressEgressRows → processTurn →
 * recordEgressTurn → egressOpLogSource → applyCompression → the REAL booking,
 * bookEgressCompressFold — the production chokepoint) across TWO folds:
 * a raw t1 fold, then the t2 distillation of it — the incident's exact shape.
 */

process.env.BILI_PERSIST_ZSTD = "0";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "bili-10286-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    createCore,
    defaultConfig,
    createInitialState,
    summaryMessageId,
} from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import type { Session } from "../src/session.ts";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: join(hermetic, "sessions-" + ++storeSeq), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    rmSync(hermetic, { recursive: true, force: true });
});

const kernel = createCore();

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

test("#10286: the proxy-channel distillation's NEW t2 block survives deactivation at birth — its carrier reaches the flow table", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-10286";
    const SYSTEM = "SYS-10286";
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
    const session = {
        id: sid,
        metadata: { egressAuthority: true },
        state: t1.state,
        stats: { lastInputTokensSource: "usage", lastInputTokens: 800 },
        blockContents: new Map(),
    } as unknown as Session;
    const foldSrc1 = egressOpLogSource(session);
    assert.ok(foldSrc1 && foldSrc1.length > 0, "foldSrc extracted through the real egressOpLogSource");

    // ── Fold 1: a raw t1 fold of the early exchange. On the proxy channel the
    // compress exchange itself is ephemeral — nothing is booked for it; the
    // carrier (the default, proxy-mode booking path) IS booked.
    // The range starts at m00002: the FIRST user message is pinned forever
    // (#2733), so a range that swallowed it would keep a live ledgerSeq inside
    // the block's coveredRanges — which would make the t2 block's seq-presence
    // signal fire and mask the #10286 deactivation this test reproduces.
    const res1 = kernel.applyCompression({
        messages: foldSrc1 as never,
        state: t1.state,
        config,
        ranges: [{ startRef: "m00002", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
        fold: { view: foldSrc1 as never, config },
    });
    assert.ok((res1.result.blocksCreated ?? 0) > 0, "fold 1 created a block");
    const b1 = res1.state.blocks.find((b) => b.tier === 1);
    assert.ok(b1, "fold 1 birthed a t1 block");
    session.state = res1.state;
    bookEgressCompressFold({
        session,
        foldSrc: foldSrc1 as never,
        fold: res1.fold,
        receiptText: "folded receipt 1",
    });

    // ── The ledger view after fold 1: the folded rows are retired, the t1
    // carrier is booked, and the compress exchange is ABSENT — the proxy
    // settles in place, so freshFold can never fire on this view.
    const foldSrc2 = egressOpLogSource(session);
    assert.ok(foldSrc2 && foldSrc2.length > 0, "foldSrc2 extracted after fold 1's booking");
    assert.ok(
        foldSrc2.some((m) => m.id === summaryMessageId(b1.blockId)),
        "fold 1's carrier row is in the ledger view",
    );
    assert.ok(
        !foldSrc2.some((m) => m.contentType === "tool-call" && m.toolName === "compress"),
        "the proxy channel books NO compress exchange — freshFold can never fire here",
    );

    // ── Fold 2: the t2 distillation (bN..bN) — the incident's exact shape.
    // All of the new block's presence signals are structurally absent from
    // foldSrc2: its direct ids are empty, its effective ids are b1's (retired
    // rows), and its carrier does not exist yet — THIS pass renders it.
    const res2 = kernel.applyCompression({
        messages: foldSrc2 as never,
        state: session.state,
        config,
        ranges: [{
            startRef: b1.blockId,
            endRef: b1.blockId,
            summary: "Distilled summary of the t1 fold: " + "T".repeat(120),
            compressCallId: "call_10286",
        }],
        fold: { view: foldSrc2 as never, config },
    });
    assert.equal(res2.result.blocksCreated, 1, "fold 2 created exactly one block");

    // The delta's state is what the booking consumes: the new block must be
    // ACTIVE there. Pre-fix: deactivated at birth — stillPresent false on all
    // three signals, freshFold false (no compress exchange in the view).
    const delta = res2.fold!;
    assert.ok(delta, "fold 2 declared its delta");
    const b2 = delta.state.blocks.find((b) => b.blockId !== b1.blockId);
    assert.ok(b2, "fold 2 birthed the t2 block");
    assert.equal(b2.tier, 2, "a block-boundary distillation outputs tier 2");
    assert.deepEqual(b2.directBlockIds, [b1.blockId], "the t2 block consumes the t1 block");
    assert.equal(
        b2.active,
        true,
        "#10286: the fold's NEW block must survive the sync-blocks presence deactivation — its absence is structural (its carrier is THIS pass's product), not evidence it no longer exists",
    );
    assert.equal(
        delta.state.blocks.find((b) => b.blockId === b1.blockId)?.active,
        false,
        "the consumed t1 block is retired by the distillation",
    );

    // The carrier must be in the DECLARED delta — on the proxy channel it is
    // the summary's only landing point, and the booking turns it into an I op.
    const carrierId = summaryMessageId(b2.blockId);
    assert.ok(
        delta.inserted.some((i) => i.message.id === carrierId),
        `#10286: the fold must declare the new carrier ${carrierId} in inserted (got: ${delta.inserted.map((i) => i.message.id).join(", ")} — pre-fix the deactivated block's carrier was never rendered)`,
    );
    assert.ok(
        delta.deletedIds.includes(summaryMessageId(b1.blockId)),
        "the superseded t1 carrier is retired by the distillation",
    );

    // ── The REAL booking: the carrier row must reach the flow table — the
    // model's only window into the summary. Pre-fix this row never existed.
    session.state = res2.state;
    bookEgressCompressFold({
        session,
        foldSrc: foldSrc2 as never,
        fold: delta,
        receiptText: "folded receipt 2",
    });
    const view2 = st.egressStateView(sid);
    assert.ok(
        view2.some((r) => r.msgid === carrierId),
        `#10286: the t2 carrier ${carrierId} must have a live flow-table row — without it the model never sees the summary and the context is simply gone`,
    );
    assert.ok(
        !view2.some((r) => r.msgid === summaryMessageId(b1.blockId)),
        "the superseded t1 carrier row is retired from the flow table",
    );
});
