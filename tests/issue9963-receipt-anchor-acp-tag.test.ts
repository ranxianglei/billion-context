/**
 * #9963: after a compress fold the client's previous incremental anchor is a
 * RETIRED ledger row — the next incremental resend hard-500s ("anchor rid N is
 * not a live ledger row") and the session deadlocks. Fix (server side, this
 * issue's 治标): bookEgressCompressFold stamps the fold RECEIPT with a
 * <bili-anchor> whose rid IS the booked acp_summary carrier's ledger rid. The
 * receipt is an ordinary tool result (never booked itself, #9570), so the anchor
 * points at the carrier row, which IS booked and therefore a LIVE ledger row: the
 * client's incremental cut (envelope-client findLastAnchorIndex/pickCutIndex,
 * #9076) and the server probe (scanAnchorTags) both locate the receipt by the
 * anchor and cut at the carrier's live row instead of the pre-fold rid the fold
 * retired.
 *
 * NO acp tag is stamped: a receipt is a tool_result, and the only reader of a
 * dir="res" acp tag (extractResTagRid, via textCarrier) skips tool_result blocks,
 * so an acp tag here would never be read (owner decision — the anchor alone is the
 * mark the client consumes).
 *
 * These pins drive the REAL fold-booking chain (the same ingress → record →
 * egressOpLogSource → applyCompression → computeFoldDelta → bookEgressCompressFold
 * shape as issue9373) and assert:
 *  - the default (proxy/loop) path stamps the receipt with a <bili-anchor> whose
 *    rid resolves to the booked carrier's rid, and that rid is a live row;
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
import { createCore, defaultConfig, createInitialState, indexToRef } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import { probeIncrResend, assembleIncrementalView } from "../src/server/egress-incremental.ts";
import type { Session } from "../src/session.ts";
import { buildVisibilityMarker } from "../src/loop/core.ts";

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

function buildMsgs(count = 10): Array<Record<string, unknown>> {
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
    // Extra messages for the multi-fold (A#1 mixed-session) test — keep the
    // alternating user/assistant cadence and the 400-char body.
    const extraLetters = "LMNOPQRSTUVWXYZ";
    for (let i = 0; i < Math.max(0, count - 10); i++) {
        const role = (10 + i) % 2 === 0 ? "user" : "assistant";
        push(role, "text", `x${11 + i} ` + extraLetters[i % extraLetters.length].repeat(400));
    }
    return msgs;
}

/** The real fold-booking input chain (issue9373 pluginSetup shape): record the
 *  conversation, extract foldSrc through egressOpLogSource, fold through
 *  applyCompression, return everything the booking needs. */
function setup(sid: string, count = 10) {
    const st = openStore();
    const SYSTEM = "SYS-9963";
    const config = makeConfig();
    const msgs0 = buildMsgs(count);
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

// B#1: the stamp is APPENDED after the heading, so it sits at the END of the receipt.
// #9963 (owner): anchor-only stamp — NO acp tag (a receipt is a tool_result, which
// extractResTagRid/textCarrier skips, so an acp tag here would never be read).
const STAMP_RE = /\n<bili-anchor rid="(\d{1,15})"><\/bili-anchor>$/;

test("#9963: the default-path fold receipt is stamped (APPENDED after the heading) with a <bili-anchor> at the booked carrier's LIVE ledger rid", { timeout: 60_000 }, () => {
    const s = setup("s-9963-default");
    const receipt = bookEgressCompressFold({
        session: s.session,
        foldSrc: s.foldSrc,
        fold: s.fold,
        receiptText: "folded receipt 9963",
    });
    // B#1: the stamp is APPENDED — the heading stays the receipt's first line.
    assert.ok(receipt.startsWith("folded receipt 9963"), "the receipt's heading stays its first line (stamp appended, not prepended — B#1)");
    const m = STAMP_RE.exec(receipt);
    assert.ok(m, `the receipt must END with <bili-anchor> (got: ${JSON.stringify(receipt.slice(-160))})`);
    const anchorRid = Number(m[1]);
    assert.ok(anchorRid >= 1, `the anchor rid must be a ledger rid (got ${m[1]})`);

    const view = s.st.egressStateView(s.sid);
    const carrier = view.find((r) => (r.msgid ?? "").startsWith("acp_summary_"));
    assert.ok(carrier, "the default path books the acp_summary carrier (#9556)");
    assert.equal(carrier!.rid, anchorRid, "the anchor's rid IS the carrier's ledger rid (acp summary rid)");
    // The anchor rid must be a LIVE ledger row — this is exactly what the
    // dead-anchor 500 checks and failed for the pre-fold rid.
    const liveRow = view.find((r) => r.rid === anchorRid);
    assert.ok(liveRow, `the anchor rid ${anchorRid} is a live ledger row (anchoring here must not 500)`);
    // Sanity: the carrier ref is bound at record time (#9004/#9514).
    assert.equal(s.session.state.messageRefs.byRaw[carrier!.msgid!], indexToRef(anchorRid), "the carrier ref is bound to the rid at record time");
});

test("#9963 (owner 2027-01-02): the PLUGIN channel (skipCarrierBooking: false) books the carrier AND stamps the receipt anchor — every plugin host (opencode/dsh/omp/pi) re-anchors after a fold", { timeout: 60_000 }, () => {
    const s = setup("s-9963-plugin-anchor");
    // The shared plugin handler now passes skipCarrierBooking: false (plugin.ts),
    // reversing the #9740 exclusion: the carrier is booked so the receipt has a
    // live rid to anchor. Drive the booking with the plugin channel's flag value.
    const receipt = bookEgressCompressFold({
        session: s.session,
        foldSrc: s.foldSrc,
        fold: s.fold,
        receiptText: "folded receipt 9963 plugin",
        skipCarrierBooking: false,
    });
    assert.ok(receipt.startsWith("folded receipt 9963 plugin"), "the heading stays the receipt's first line (stamp appended)");
    const m = STAMP_RE.exec(receipt);
    assert.ok(m, `the plugin-channel receipt must END with <bili-anchor> (got: ${JSON.stringify(receipt.slice(-160))})`);
    const anchorRid = Number(m[1]);
    const view = s.st.egressStateView(s.sid);
    const carrier = view.find((r) => (r.msgid ?? "").startsWith("acp_summary_"));
    assert.ok(carrier, "the plugin channel books the acp_summary carrier (reverses #9740)");
    assert.equal(carrier!.rid, anchorRid, "the anchor's rid IS the booked carrier's ledger rid");
    assert.ok(view.find((r) => r.rid === anchorRid), `the anchor rid ${anchorRid} is a LIVE ledger row (no post-fold 500)`);
    assert.equal(s.session.state.messageRefs.byRaw[carrier!.msgid!], indexToRef(anchorRid), "the carrier ref is bound at record time");
});

test("#9963: the gated filter (explicit skipCarrierBooking: true) books no carrier and returns the receipt UNCHANGED — mechanism preserved for explicit callers", { timeout: 60_000 }, () => {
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

test("#9963 (B#1 reversed, owner 2027-01-02): the compress marker carries the VISIBLE receipt anchor — buildVisibilityMarker renders the 'Compressed …' heading AND the <bili-anchor> post-fold cut point", { timeout: 60_000 }, () => {
    const s = setup("s-9963-marker");
    const heading = "[Compressed m00001–m00005 → 1 block(s), ~69575 tokens saved.] folded at 2027-01-01 20:54:05";
    const receipt = bookEgressCompressFold({
        session: s.session,
        foldSrc: s.foldSrc,
        fold: s.fold,
        receiptText: heading,
    });
    // B#1: the heading stays the receipt's first line, so the 📦 [ACP] shell keeps it.
    assert.ok(receipt.startsWith(heading), "the heading stays the receipt's first line");
    const marker = buildVisibilityMarker("compress", receipt);
    assert.ok(marker.startsWith("\n📦 [ACP] "), "the marker keeps the 📦 [ACP] shell");
    assert.ok(marker.includes("Compressed m00001–m00005"), "the marker shows the 'Compressed …' heading (B#1)");
    // B#1 REVERSED (owner 2027-01-02, #10014/#9963): the compress receipt anchor
    // is the client's post-fold re-anchor cut point and MUST be visible on the 📦
    // marker — without it a fold + restart wedges at a retired anchor (500 loop).
    assert.ok(marker.includes("<bili-anchor"), "the marker carries the visible receipt anchor (B#1 reversed)");
    assert.match(marker, /<bili-anchor rid="\d{1,15}"><\/bili-anchor>/, "the visible anchor is a well-formed live-rid cut point");
});

test("#9963 (A#1): a later PLUGIN fold on a session that already holds a carrier is NOT stamped with that stale carrier — only THIS fold's booked carriers count", { timeout: 60_000 }, () => {
    const s = setup("s-9963-mixed", 20);
    // Fold 1 — default channel: books its carrier and stamps its receipt.
    const receipt1 = bookEgressCompressFold({
        session: s.session,
        foldSrc: s.foldSrc,
        fold: s.fold,
        receiptText: "receipt fold 1",
    });
    assert.ok(receipt1.includes("<bili-anchor"), "fold 1 (default channel) is stamped with its own carrier");
    const viewAfterFold1 = s.st.egressStateView(s.sid);
    const staleCarrier = viewAfterFold1.find((r) => (r.msgid ?? "").startsWith("acp_summary_"));
    assert.ok(staleCarrier, "fold 1 left a carrier row in the ledger");
    // Fold 2 — PLUGIN channel on the SAME session (the stale carrier is still live).
    const foldSrc2 = egressOpLogSource(s.session)!;
    const res2 = kernel.applyCompression({
        messages: foldSrc2 as never,
        state: s.session.state,
        config: s.config,
        ranges: [{ startRef: "m00006", endRef: "m00010", summary: "Second fold (plugin channel): " + "T".repeat(120) }],
        fold: { view: foldSrc2 as never, config: s.config },
    });
    const receipt2 = bookEgressCompressFold({
        session: s.session,
        foldSrc: foldSrc2,
        fold: res2.fold,
        receiptText: "receipt fold 2",
        skipCarrierBooking: true,
    });
    assert.equal(receipt2, "receipt fold 2", "the plugin fold returns UNCHANGED even though a stale carrier is live in the ledger (A#1)");
});
test("#9963 e2e: the stamped receipt anchor, carried by an INTERRUPTED-turn client, is SERVED at the gate (warn) — the pre-fix dead/500 anchor path is gone", { timeout: 60_000 }, () => {
    const s = setup("s-9963-e2e");
    // 1. Real fold through the real booking chain → the receipt stamped with the
    //    carrier anchor (<bili-anchor rid=N>).
    const receipt = bookEgressCompressFold({
        session: s.session,
        foldSrc: s.foldSrc,
        fold: s.fold,
        receiptText: "folded receipt 9963 e2e",
    });
    const m = STAMP_RE.exec(receipt);
    assert.ok(m, "the receipt must be stamped with the carrier anchor");
    const carrierRid = Number(m[1]);

    // 2. The carrier rid is a LIVE ledger row in the real store — this is exactly
    //    the property the pre-fold dead anchor lacked (and that hard-500'd).
    const view = s.st.egressStateView(s.sid);
    assert.ok(view.some((r) => r.rid === carrierRid), "the carrier rid is a live ledger row");

    // 3. INTERRUPTED turn: the last anchor the server ISSUED (ext = EGRESS_LAST_ANCHOR_KEY,
    //    written only by save() on the last booked reply) sits BELOW the carrier — the
    //    fold's turn was interrupted before save() could issue a reply anchor above it.
    //    So the client's receipt anchor (carrierRid) is AHEAD of ext. Pre-fix this AHEAD
    //    arm hard-500'd ("stale anchor"); now it must serve. (This harness records every
    //    row dir=req, so the highest ledger row below the carrier stands in for that
    //    issued anchor — the gate only compares rid magnitudes.)
    const ridsBelow = view
        .filter((r) => typeof r.rid === "number" && r.rid < carrierRid)
        .map((r) => r.rid as number);
    assert.ok(ridsBelow.length > 0, "there is a ledger row below the carrier to act as the issued anchor");
    const ext = Math.max(...ridsBelow);
    assert.ok(ext < carrierRid, "the issued anchor sits below the carrier (the interrupted-turn precondition)");

    // 4. The client body: the stamped receipt (carrying the anchor) is the LAST element —
    //    the turn was interrupted right after the compress receipt. openai wire; the probe
    //    accepts a receipt anchor on a role:"tool" message (#9076).
    const body = JSON.stringify({
        model: "test-model",
        messages: [
            { role: "system", content: "SYS-9963" },
            { role: "user", content: "u1 " + "A".repeat(50) },
            { role: "tool", tool_call_id: "call_compress", content: receipt },
        ],
    });

    // 5. The REAL probe locates the anchor on the receipt.
    const probe = probeIncrResend({ gate: { protocol: "openai", pfOwned: false, responsesCompact: false }, bodyText: body, gateOn: true });
    assert.ok(probe !== null, "the probe accepts the receipt anchor");
    assert.equal(probe.hit.anchorRid, carrierRid, "the probe locates the receipt's carrier anchor");

    // 6. assembleIncrementalView against the REAL store with ext below the carrier.
    //    Pre-fix: the AHEAD arm threw IncrementalResendError (500) → deadlock. Now: warn + serve.
    const logs: string[] = [];
    const v = assembleIncrementalView({
        hit: probe.hit,
        st: s.st,
        sessionId: s.sid,
        log: (_lvl, msg) => { logs.push(msg); },
        lastAnchorRid: ext,
    });
    assert.ok(v !== null, "the ahead-but-live receipt anchor is SERVED (warn), NOT a hard 500 (#9963)");
    assert.equal(v.reconcile, false, "ahead does not reconcile (reconcile stays behind-only)");
    assert.ok(logs.some((msg) => msg.includes("AHEAD") && msg.includes("warn")), "the ahead arm logs loudly (rule 0 observability)");
    //    The seed (what the model is re-fed) is rebuilt from the ledger up to the carrier,
    //    so it carries the folded summary — the model is not blind to its own fold.
    assert.ok(v.seedCount >= 1, "the seed is non-empty");
    const seedText = v.seed.map((msg) => (typeof (msg as { text?: unknown }).text === "string" ? (msg as { text: string }).text : "")).join("\n");
    assert.ok(seedText.includes("Folded summary"), "the seed carries the folded summary (the carrier)");
});
