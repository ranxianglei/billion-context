/**
 * #9603 case-2: the fold receipt must NOT re-mint an anchor the client still
 * holds on a LIVE row.
 *
 * The bug: save() anchors the reply that carries the compress tool call — and
 * that tool-call row is usually the LAST LIVE row of a fold that retires the
 * pre-turn prefix. bookEgressCompressFold then unconditionally minted an anchor
 * on the receipt's last live row — the SAME rid — putting it in the session
 * twice (reply anchor + receipt anchor). The next incremental probe found the
 * anchor rid "appears 2x (quoted copy or forge)" and refused (#9072-H1) → the
 * turn 500'd (gate cell dsh-IR-IR-S0-CB t2, the issue's case-2 reproduction).
 *
 * The fix: re-mint ONLY when the client's current anchor (session_ext
 * EGRESS_LAST_ANCHOR_KEY, written by save()) no longer points at a live row.
 * A LIVE anchor is already a valid incremental cut point — the receipt rides
 * WITHOUT a new anchor. A RETIRED (or never-issued) anchor falls through to
 * the #9076 mint.
 *
 * Ground truth: the REAL booking (bookEgressCompressFold — the one production
 * chokepoint, src/stream.ts applyRanges) over the issue9555 harness shape.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, defaultConfig, createInitialState } from "acp-kernel";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import { EGRESS_LAST_ANCHOR_KEY, readLastAnchorRid } from "../src/server/egress-incremental.ts";
import { scanAnchorTags } from "../src/server/egress-anchor.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9603-anchor-reanchor-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    // UNIQUE dir per store (the 9232/9555 harness note).
    const s = new SessionStore({ dir: path.join(dir, "sessions-" + ++storeSeq), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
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

/** Record the turn (r1..r10), fold the m00001..m00005 range through
 *  applyCompression, and hand back the session the REAL booking consumes.
 *  Post-fold live rows: r6..r10 + the carrier (rid 11). */
function setup(sid: string) {
    const st = openStore();
    const SYSTEM = "SYS-9603-anchor";
    const config = makeConfig();
    const msgs0 = buildMsgs();
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = kernel.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped as never,
        systemText: SYSTEM,
        nowMs: 1_000,
        armed: false,
    });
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
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    session.state = res.state;
    return { st, sid, config, session };
}

test("#9603-anchor-1: no prior anchor — the fold mints the FIRST anchor on the last live row (#9076 preserved)", () => {
    const { st, sid, config, session } = setup("s-9603-anchor-first");
    assert.equal(readLastAnchorRid(sid), undefined, "a pre-anchor session never wrote the key");
    const receipt = bookEgressCompressFold({ session, config, core: kernel, receiptText: "folded receipt " });
    const anchors = scanAnchorTags(receipt);
    assert.equal(anchors.length, 1, "the receipt carries exactly one anchor");
    const postView = st.egressStateView(sid);
    assert.ok(postView.some((r) => r.msgid === "acp_summary_b1"), "the carrier landed in the view");
    // #9076: the anchor sits on the view's LAST LIVE row. The view is ordered
    // by MATERIALIZED position (after-chain), NOT op_seq — the carrier (born
    // with after=null) sits right after the system row, so the last live row
    // is the last surviving conversation row (r10 here; in the gate cell it is
    // the compress tool-call row — the very row save() had anchored, which is
    // exactly the case-2 collision this fix closes).
    const lastLive = postView.filter((r) => typeof r.rid === "number" && (r.rid as number) >= 1);
    const expectRid = (lastLive[lastLive.length - 1]!.rid as number);
    assert.equal(anchors[0]!.rid, expectRid, "the anchor sits on the view's last live row");
    assert.equal(readLastAnchorRid(sid), expectRid, "the issued anchor is persisted");
});

test("#9603-anchor-2: LIVE prior anchor — the receipt rides WITHOUT a new anchor; the ext is NOT overwritten (the case-2 double-anchor 500 closed)", () => {
    const { st, sid, config, session } = setup("s-9603-anchor-live");
    // save() anchored the compress tool-call reply; the row survives this
    // fold (the fold retires m00001..m00005 = r1..r5, and r10 is live).
    // This is the production shape of the collision: the client's anchor
    // (rid 10) IS the view's last live row — in the gate cell the reply
    // anchor and the receipt anchor were the SAME rid (the tool-call row was
    // the last live row; the carrier is born after=null and sits right after
    // the system row, NOT last) → pre-fix the receipt minted a second copy of
    // the same rid → probe "anchor rid N appears 2x" → 500.
    getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 10);
    assert.equal(readLastAnchorRid(sid), 10);
    const receipt = bookEgressCompressFold({ session, config, core: kernel, receiptText: "folded receipt " });
    assert.equal(scanAnchorTags(receipt).length, 0, "the live anchor is a valid cut point — the receipt adds no anchor");
    assert.equal(readLastAnchorRid(sid), 10, "the issued anchor is NOT overwritten");
    // The booking itself still happened — the fold committed.
    const carrier = st.egressStateView(sid).find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier && typeof carrier.rid === "number", "the carrier landed (the fold booked normally)");
});

test("#9603-anchor-3: RETIRED prior anchor — the fold re-anchors on the last live row (#9076 preserved for the real retirement case)", () => {
    const { st, sid, config, session } = setup("s-9603-anchor-retired");
    // The client's anchor points at r3 — INSIDE the fold's retirement range
    // (m00001..m00005). The anchor is dead: the fold must re-mint (#9076).
    getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 3);
    const receipt = bookEgressCompressFold({ session, config, core: kernel, receiptText: "folded receipt " });
    const anchors = scanAnchorTags(receipt);
    assert.equal(anchors.length, 1, "the dead anchor is replaced by a fresh one");
    const postView = st.egressStateView(sid);
    assert.ok(postView.some((r) => r.msgid === "acp_summary_b1"), "the carrier landed in the view");
    const lastLive = postView.filter((r) => typeof r.rid === "number" && (r.rid as number) >= 1);
    const expectRid = (lastLive[lastLive.length - 1]!.rid as number);
    assert.equal(anchors[0]!.rid, expectRid, "the fresh anchor sits on the view's last live row");
    assert.equal(readLastAnchorRid(sid), expectRid, "the fresh anchor is persisted");
});
