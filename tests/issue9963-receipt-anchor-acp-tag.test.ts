/**
 * #9963: after a compress fold the client's previous incremental anchor is a
 * RETIRED ledger row — the next incremental resend hard-500s ("anchor rid N is
 * not a live ledger row") and the session deadlocks. Fix (server side, this
 * issue's 治标): bookEgressCompressFold stamps the fold RECEIPT with a
 * <bili-anchor> whose rid IS the booked acp_summary carrier's ledger rid ("acp
 * summary rid"), followed by the acp tag carrying the SAME rid. The receipt is
 * an ordinary tool result (never booked itself, #9570), so both point at the
 * carrier row, which IS booked and therefore a LIVE ledger row: the client's
 * incremental probe (scanAnchorTags) locates the receipt by the anchor and cuts
 * at the carrier's live row instead of the pre-fold rid the fold retired.
 *
 * These pins drive the REAL fold-booking chain (the same ingress → record →
 * egressOpLogSource → applyCompression → computeFoldDelta → bookEgressCompressFold
 * shape as issue9373) and assert:
 *  - the default (proxy/loop) path stamps the receipt with an <acp dir="res"> tag
 *    whose ref resolves to the booked carrier's rid, and that rid is a live row;
 *  - the plugin channel (skipCarrierBooking) books no carrier and returns the
 *    receipt UNCHANGED — its #9740 contract stays intact.
 */
process.env.BILI_PERSIST_ZSTD = "0";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const hermetic = mkdtempSync(join(tmpdir(), "bili-9963-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig, createInitialState, indexToRef, refToIndex } from "acp-kernel";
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
    const push = (role: string, contentType: string, text: string) => msgs.push({ id: "", role, contentType, text });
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

/** The real fold-booking input chain (issue9373 pluginSetup shape): record the
 *  conversation, extract foldSrc through egressOpLogSource, fold through
 *  applyCompression, return everything the booking needs. */
function setup(sid: string) {
    const st = openStore();
    const SYSTEM = "SYS-9963";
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
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = kernel.applyCompression({
        messages: foldSrc as never,
        state: t1.state,
        config,
        ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
        fold: { view: foldSrc as never, config },
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    session.state = res.state;
    return { st, sid, config, session, foldSrc, fold: res.fold };
}

const STAMP_RE = /^<bili-anchor rid="(\d{1,15})"><\/bili-anchor>\n<acp dir="res" tokens="\d+" type="acp_summary">(m\d{5})<\/acp>\n/;

test("#9963: the default-path fold receipt is stamped with a <bili-anchor> + acp tag sharing the booked carrier's LIVE ledger rid", { timeout: 60_000 }, () => {
    const s = setup("s-9963-default");
    const receipt = bookEgressCompressFold({
        session: s.session,
        foldSrc: s.foldSrc,
        fold: s.fold,
        receiptText: "folded receipt 9963",
    });
    const m = STAMP_RE.exec(receipt);
    assert.ok(m, `the receipt must START with <bili-anchor> + acp tag (got: ${JSON.stringify(receipt.slice(0, 160))})`);
    assert.ok(receipt.endsWith("folded receipt 9963"), "the original receipt text follows the stamp unchanged");
    const anchorRid = Number(m[1]);
    const tagRid = refToIndex(m[2]!);
    assert.ok(tagRid !== null, `the acp tag ref ${m[2]} must parse to a ledger rid`);
    assert.ok(anchorRid >= 1, `the anchor rid must be a ledger rid (got ${m[1]})`);
    assert.equal(anchorRid, tagRid, "the anchor's rid IS the acp tag's rid (锚点内容就是acp标签自己 → shared rid)");

    const view = s.st.egressStateView(s.sid);
    const carrier = view.find((r) => (r.msgid ?? "").startsWith("acp_summary_"));
    assert.ok(carrier, "the default path books the acp_summary carrier (#9556)");
    assert.equal(carrier!.rid, tagRid, "the tag's rid IS the carrier's ledger rid (acp summary rid)");
    // The tagged rid must be a LIVE ledger row — this is exactly what the
    // dead-anchor 500 checks and failed for the pre-fold rid.
    const liveRow = view.find((r) => r.rid === tagRid);
    assert.ok(liveRow, `the tagged rid ${tagRid} is a live ledger row (anchoring here must not 500)`);
    // Sanity: the carrier ref is bound at record time (#9004/#9514).
    assert.equal(s.session.state.messageRefs.byRaw[carrier!.msgid!], indexToRef(tagRid), "the carrier ref is bound to the rid at record time");
});

test("#9963: the plugin channel (skipCarrierBooking) books no carrier and returns the receipt UNCHANGED — #9740 contract intact", { timeout: 60_000 }, () => {
    const s = setup("s-9963-plugin");
    const receipt = bookEgressCompressFold({
        session: s.session,
        foldSrc: s.foldSrc,
        fold: s.fold,
        receiptText: "folded receipt 9963 plugin",
        skipCarrierBooking: true,
    });
    assert.equal(receipt, "folded receipt 9963 plugin", "no carrier booked → no anchor stamp; the receipt returns unchanged (#9740)");
    const view = s.st.egressStateView(s.sid);
    const carriers = view.filter((r) => (r.msgid ?? "").startsWith("acp_summary_"));
    assert.equal(carriers.length, 0, "the plugin channel lands no carrier row");
});
