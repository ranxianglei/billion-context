/**
 * #9501 regression: the wire/loop compress path must BOOK the fold into the
 * egress ledger, retiring the folded rids (a D batch) — the same fold-delete
 * convention the plugin handler has always honored.
 *
 * The bug: egress fold booking (recordEgressFoldDelta) lived ONLY in the plugin
 * handler (src/plugin.ts). The wire/loop compress path — runCompressLoop →
 * executeProxyToolAsync → applyRanges — funnels through applyRanges (src/stream.ts)
 * and commits the fold to session.state, but never booked it. The per-turn
 * recording leg (recordEgressTurnSafely) only ever emits I/U, never D (#9232).
 * So on the codex/claude lanes a fold left the folded rids ALIVE in the ledger
 * while the outbound view shrank: ledger and outbound view diverged and session
 * content only ever grew (issue #9501 — rid 1–27 stayed live after a fold that
 * covered 99% of the prefix; restart replayed the originals alongside the summary).
 *
 * The fix moves booking into applyRanges — the single chokepoint EVERY compress
 * path funnels through (wire/loop, the JSON rewriters, and the plugin handler) —
 * via bookEgressCompressFold (src/egress-fold-booking.ts). This test drives the
 * REAL applyRanges path on an egress session and asserts the D batch lands.
 *
 * Harness mirrors tests/issue9414-fold-d-retire.test.ts (the #9414 positive
 * control), but routes the fold through applyRanges instead of calling
 * recordEgressFoldDelta directly — #9414 exercises the storage seam, this
 * exercises the wire-path wiring that #9501 broke.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = "/nonexistent-hermetic-9501.json";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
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
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { EgressConcurrentWriteError } from "../src/storage/egress-state.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { applyRanges } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

setRegistryForTest({});

const T_KERNEL = (i: number) => 1_700_000_000_000 + i * 1_000;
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
function hermeticConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}

/** Build an egress session whose rid flow (r1..r20) is booked in a fresh store. */
async function setupRidFlow(sid: string) {
    const dir = mkdtempSync(join(tmpdir(), "bili-9501-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "store ready");
    const kernel = createCore({ timestamps: true });
    const config = hermeticConfig();
    const ustore = () => store.egressOpLogStore()!;

    const msgs = Array.from({ length: 20 }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
    const session = makeSession(sid);
    session.state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const warm = kernel.processTurn({ messages: msgs, state: session.state, config, tokenCount: 800, tokenCountSource: "usage" });
    session.state = warm.state;
    recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: msgs, systemText: "sys", nowMs: 5_000_000 }));

    const foldSrc = egressOpLogSource(session as never);
    assert.ok(foldSrc && foldSrc.length > 0, "normed rid foldSrc is non-empty");
    return { dir, store, kernel, config, ustore, session, foldSrc };
}

test("#9501: applyRanges (the wire/loop compress path) books the fold — folded rids retired by a D batch, ledger stays in sync with the outbound view", async () => {
    const sid = "sess-9501-wire-path";
    const { dir, store, kernel, config, session, foldSrc } = await setupRidFlow(sid);
    try {
        // Fold m00001..m00015 (the first 15 of the 20-message rid flow) via the
        // REAL applyRanges path — exactly what runCompressLoop / the JSON
        // rewriters / the plugin handler funnel through. loopTracking:false keeps
        // this an internal-lane fold (no model nudge credit required); the
        // booking is independent of loop tracking.
        const parsed = parseCompressInput({
            content: [
                { startRef: "m00001", endRef: "m00005", summary: "S1 " + "S".repeat(100) },
                { startRef: "m00006", endRef: "m00010", summary: "S2 " + "S".repeat(100) },
                { startRef: "m00011", endRef: "m00015", summary: "S3 " + "S".repeat(100) },
            ],
        }, "call-9501", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");

        const blocksBefore = session.state.blocks.length;
        const ctx = {
            core: kernel,
            config,
            messages: foldSrc as never,
            compressMessages: foldSrc as never,
            session: session as never,
            log: () => {},
        };
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });

        assert.equal(result.outcome, "applied", `fold must apply on the wire path (got ${result.outcome}: ${result.text.slice(0, 240)})`);
        assert.ok((result.blocksCreated ?? 0) > 0, "fold created blocks");
        assert.ok(session.state.blocks.length > blocksBefore, "fold committed to session.state");

        // THE #9501 GUARD: the wire path must BOOK the fold — a D batch must
        // land. Before the fix applyRanges never booked, so this count was 0:
        // the ledger kept every folded rid alive while the outbound view shrank
        // (the #9501 divergence — session content only ever grew).
        const dbv = openSqliteDatabase(join(dir, "index.db")).db;
        const dCount = (dbv.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'D'").get(sid) as { c: number }).c;
        const carrierCount = (dbv.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND type = 'acp_summary'").get(sid) as { c: number }).c;
        const blocks = dbv.prepare("SELECT block_id FROM egress_block_state WHERE session_id = ?").all(sid);
        assert.ok(dCount > 0, "#9501: applyRanges must book a D batch retiring the folded rids (ledger must not diverge from the outbound view)");
        assert.ok(carrierCount > 0, "the fold's summary carriers were booked into the flow");
        assert.ok(blocks.length > 0, "the block plane was written for the wire-path fold");

        // The ledger's LIVE view must now match the shrunk outbound view: the
        // folded span is retired, the unfolded tail stays live. A D op retires a
        // RID RUN (buildFoldDeltaOps emits {type:"D",start,end}), so the flow row
        // carries rid=null — the retirement is read off the materialized state
        // view, not per-row rids. The kernel's render keeps the first message r1
        // as a direct row (a pre-existing kernel nuance, identical on the plugin
        // path), so the retirement run is asserted over the unambiguous folded
        // span r2..r15; r16..r20 were never folded and must stay live.
        const view = store.egressOpLogStore()!.egressStateView(sid);
        const liveRids = new Set(view.filter((v) => v.type !== "system" && typeof v.rid === "number" && v.rid >= 1).map((v) => v.rid as number));
        for (let rid = 2; rid <= 15; rid++) {
            assert.ok(!liveRids.has(rid), `folded rid ${rid} must be retired from the live ledger view (#9501)`);
        }
        for (let rid = 16; rid <= 20; rid++) {
            assert.ok(liveRids.has(rid), `unfolded rid ${rid} must stay live in the ledger view`);
        }
        // The summary blocks the outbound view now shows are live in the ledger.
        const liveSummaryMsgids = new Set(view.filter((v) => v.type === "acp_summary").map((v) => v.msgid));
        assert.ok(liveSummaryMsgids.has("acp_summary_b1"), "the fold's first summary block is live in the ledger view");
    } finally {
        await store.closeQuietly();
    }
});

test("#9501 rule 0: a fold-booking fault propagates loudly (the relay/plugin surface a 500) instead of being swallowed into an in-band refused receipt", async () => {
    const sid = "sess-9501-booking-fault";
    const { store, kernel, config, session, foldSrc } = await setupRidFlow(sid);
    try {
        const parsed = parseCompressInput({
            content: [
                { startRef: "m00001", endRef: "m00005", summary: "S1 " + "S".repeat(100) },
                { startRef: "m00006", endRef: "m00010", summary: "S2 " + "S".repeat(100) },
                { startRef: "m00011", endRef: "m00015", summary: "S3 " + "S".repeat(100) },
            ],
        }, "call-9501-fault", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");

        const ctx = {
            core: kernel,
            config,
            messages: foldSrc as never,
            compressMessages: foldSrc as never,
            session: session as never,
            log: () => {},
        };

        // Fail the fold's single-write path (appendEgressTurnBatch ->
        // egressAppendFold) — the seam a CAS rejection / a rejected block batch
        // faults at. The fix marks the fault and rethrows, so applyRanges must
        // THROW — never return a refused receipt (rule 0). #9725: the fold is
        // no longer committed to session.state before booking (the pre-booking
        // commit is gated off for egress folds), so the loud fault must ALSO
        // leave session.state PRE-fold — memory and ledger agreeing on "not
        // folded" — asserted below.
        // #9725: snapshot the PRE-fold state — the fault path must not move it.
        const preFoldState = structuredClone(session.state);
        const u = store.egressOpLogStore()!;
        type FoldStore = { egressAppendFold: unknown };
        const origAppendFold = (u as unknown as FoldStore).egressAppendFold;
        (u as unknown as FoldStore).egressAppendFold = function () {
            throw new Error("simulated egress fold-booking fault");
        };
        try {
            assert.throws(
                () => applyRanges(parsed, ctx as never, { loopTracking: false }),
                /simulated egress fold-booking fault/,
                "a booking fault must propagate (applyRanges throws) — not be swallowed into an in-band refused receipt (rule 0)",
            );
            // #9725: the loud throw must NOT have folded memory — session.state
            // stays PRE-fold, so a retry starts from a state consistent with
            // the (unbooked) ledger: no two-plane divergence.
            assert.deepStrictEqual(
                session.state,
                preFoldState,
                "#9725: a booking fault must leave session.state PRE-fold (memory folded / ledger not is the divergence this fix retires)",
            );
        } finally {
            (u as unknown as FoldStore).egressAppendFold = origAppendFold;
        }
    } finally {
        await store.closeQuietly();
    }
});

test("#9725: a CAS rejection during booking (the benign deferred-booking signal) ALSO leaves session.state PRE-fold — the fault window is error-class-agnostic", async () => {
    const sid = "sess-9725-cas-fault";
    const { store, kernel, config, session, foldSrc } = await setupRidFlow(sid);
    try {
        const parsed = parseCompressInput({
            content: [
                { startRef: "m00001", endRef: "m00005", summary: "S1 " + "S".repeat(100) },
                { startRef: "m00006", endRef: "m00010", summary: "S2 " + "S".repeat(100) },
                { startRef: "m00011", endRef: "m00015", summary: "S3 " + "S".repeat(100) },
            ],
        }, "call-9725-cas", { quiet: true });
        const ctx = {
            core: kernel,
            config,
            messages: foldSrc as never,
            compressMessages: foldSrc as never,
            session: session as never,
            log: () => {},
        };
        // #9725: snapshot the PRE-fold state — the fault path must not move it.
        const preFoldState = structuredClone(session.state);
        const u = store.egressOpLogStore()!;
        type FoldStore = { egressAppendFold: unknown };
        const origAppendFold = (u as unknown as FoldStore).egressAppendFold;
        // The CAS seam: recordEgressFoldDelta rethrows it VERBATIM (egress-record.ts
        // deliberately does not mark it — "the benign deferred-booking signal, not
        // a recording fault"). Same fault window as the generic test above,
        // different error class: the #9725 assertion is identical — memory stays
        // PRE-fold, both planes agree the fold did not happen.
        (u as unknown as FoldStore).egressAppendFold = function () {
            throw new EgressConcurrentWriteError(sid, 7, 9);
        };
        try {
            assert.throws(
                () => applyRanges(parsed, ctx as never, { loopTracking: false }),
                /egress op log moved during the turn/,
                "a CAS rejection must propagate (applyRanges throws) — not be swallowed into an in-band refused receipt (rule 0)",
            );
            assert.deepStrictEqual(
                session.state,
                preFoldState,
                "#9725: a CAS fault must leave session.state PRE-fold (memory folded / ledger not is the divergence this fix retires)",
            );
        } finally {
            (u as unknown as FoldStore).egressAppendFold = origAppendFold;
        }
    } finally {
        await store.closeQuietly();
    }
});
