/**
 * #9963 (治本): a compress fold RETIRES the row the client's last anchor tag
 * names — the old assembler hard-failed on it forever and the session was
 * permanently wedged (the client re-sends the dead anchor every retry; the
 * server 500s every time; no reply ever carries a fresher anchor tag because
 * the fold turn's reply never reached the client).
 *
 * The fix under test: the dead rid is reconciled against the APPEND-ONLY
 * egress_flow record (birth I row → the fold's retirement D op → the fold's
 * carrier I row), never against the live state view, which by design no longer
 * holds the folded row. The view is cut at the fold's LIVE carrier and
 * reconciled like #9301: live rows booked after the carrier are undelivered,
 * and the client's tail — the elements the server does not recognise because
 * they were never booked — enters as NEW inbound rows.
 *
 * Ground truth: drive the REAL fold (bookEgressCompressFold — the production
 * booking chokepoint) over the 9555 harness shape, then assemble through the
 * REAL assembler (assembleIncrementalView) with the dead rid the issue's
 * wedge session re-sent (its rid 254 shape: a retired res row whose flow
 * msgid column is EMPTY — so a msgid-based channel cannot resolve it).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, defaultConfig, createInitialState } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import {
    assembleIncrementalView,
    IncrementalResendError,
} from "../src/server/egress-incremental.ts";
import { EGRESS_SYSTEM_MSGID } from "../src/storage/egress-state.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9963-dead-anchor-flow-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    // UNIQUE dir per store: SessionStore shares its index.db under dir.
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
    const push = (role: string, text: string) =>
        msgs.push({ id: "", role, contentType: "text", text });
    push("user", "u1 " + "A".repeat(400));
    push("assistant", "a1 " + "B".repeat(400));
    push("user", "u2 " + "D".repeat(400));
    push("assistant", "a2 " + "E".repeat(400));
    push("user", "u3 " + "F".repeat(400));
    push("assistant", "a3 " + "G".repeat(400));
    push("user", "u4 " + "H".repeat(400));
    push("assistant", "a4 " + "I".repeat(400));
    push("user", "u5 " + "J".repeat(400));
    push("assistant", "a5 " + "K".repeat(400));
    return msgs;
}

/** Book rids 1..10 (turn 1), then fold m00001..m00005 through the REAL kernel
 *  fold + booking — the fold retires rid1..rid5 (including rid 2, a res row
 *  whose flow msgid column is empty: the issue's rid-254 shape) and books the
 *  live carrier acp_summary_b1. */
function doFold(
    st: EgressOpLogStore,
    sid: string,
    session: Session,
    config: unknown,
    ranges: Array<{ startRef: string; endRef: string; summary: string }>,
    opts: { skipCarrier?: boolean } = {},
): void {
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = kernel.applyCompression({
        messages: foldSrc as never,
        state: session.state,
        config: config as never,
        ranges: ranges as never,
        fold: { view: foldSrc as never, config: config as never },
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    session.state = res.state;
    bookEgressCompressFold({
        session, foldSrc, fold: res.fold, receiptText: "folded receipt ",
        ...(opts.skipCarrier === true ? { skipCarrierBooking: true } : {}),
    });
}

function setupFolded(): { st: EgressOpLogStore; sid: string; session: Session; config: unknown } {
    const st = openStore();
    const sid = "s-9963-flow-" + ++storeSeq;
    const SYSTEM = "SYS-9963";
    const config = makeConfig();
    const msgs0 = buildMsgs();
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = kernel.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    const turnState = t1.state;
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
        state: turnState,
        stats: { lastInputTokensSource: "usage", lastInputTokens: 800 },
        blockContents: new Map(),
    } as unknown as Session;
    doFold(st, sid, session, config, [
        { startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) },
    ]);

    // The wedge precondition: rid 2 (a res row the client last received) is
    // RETIRED, the carrier acp_summary_b1 is LIVE.
    const view = st.egressStateView(sid);
    const liveRids = view.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);
    assert.ok(!liveRids.includes(2), "rid 2 (the client's anchor) was retired by the fold");
    assert.ok(view.some((r) => r.msgid === "acp_summary_b1"), "the carrier row is live");
    // The issue's rid-254 shape: the retired res row's flow msgid is EMPTY, so
    // the #8716 rid→msgid channel cannot resolve it — the flow's own I/D rows
    // must carry the resolution.
    assert.equal(st.egressFlowMsgidByRid?.(sid, 2) ?? null, null, "the retired res row carries no usable msgid (the #8716 channel is blind here)");
    return { st, sid, session, config };
}

/** The probe hit shape of tests/egress-9301-reconcile.test.ts: the client
 *  re-sends the body whose LAST anchor tag names the (now dead) rid 2. */
function deadAnchorHit(anchorRid: number) {
    return {
        anchorRid, anchorIndex: 0, total: 1, arrayKey: "messages",
        elementSpans: [], body: {} as never, imageProbeHit: true,
        protocol: "openai", bodySystemText: "",
    } as never;
}

/** #9963: the client's body carries the dead anchor element AND its tail —
 *  the messages it appended after that reply, which the server never booked. */
function deadAnchorTailHit(anchorRid: number, tailText: string) {
    const anchorEl = JSON.stringify({ role: "assistant", content: "a2 " + "E".repeat(400) });
    const tailEl = JSON.stringify({ role: "user", content: tailText });
    const bodyText = `{"messages":[${anchorEl},${tailEl}]}`;
    // Offsets derived from the string itself (never arithmetic on lengths: a
    // comma/whitespace slip would slice mid-token and the tail would fail to
    // parse — the exact assertion this test makes).
    const tailAt = bodyText.indexOf(tailEl);
    assert.ok(tailAt > 0, "the tail element is present verbatim in the body");
    const spans = [
        { start: 0, end: anchorEl.length },
        { start: tailAt, end: tailAt + tailEl.length },
    ];
    const body = {
        totalBytes: Buffer.byteLength(bodyText, "utf8"),
        sliceText: (start: number, end: number) => bodyText.slice(start, end),
        fullText: async () => bodyText,
        materialize: async () => Buffer.from(bodyText, "utf8"),
        imageReserveText: async () => bodyText,
    };
    return {
        anchorRid, anchorIndex: 0, total: 2, arrayKey: "messages",
        elementSpans: spans, body, imageProbeHit: true,
        protocol: "openai", bodySystemText: "",
    } as never;
}

const refOf = (rid: number): string => "m" + String(rid).padStart(5, "0");

test("#9963 multi-block fold: a later block's carrier is never mis-paired with an earlier retirement", { timeout: 60_000 }, () => {
    const { st, sid, session, config } = setupFolded();
    const b1 = st.egressStateView(sid).find((r) => r.msgid === "acp_summary_b1");
    assert.ok(b1 && typeof b1.rid === "number");
    // A second, TWO-range fold (one turn, two carriers) after the first one.
    const live = st.egressStateView(sid).map((r) => r.rid).filter((rid): rid is number => typeof rid === "number");
    const r6 = live.includes(6) ? 6 : live[0]!;
    const r7 = r6 + 1;
    const r8 = r6 + 2;
    const r9 = r6 + 3;
    doFold(st, sid, session, config, [
        { startRef: refOf(r6), endRef: refOf(r7), summary: "second fold left " + "T".repeat(120) },
        { startRef: refOf(r8), endRef: refOf(r9), summary: "second fold right " + "U".repeat(120) },
    ]);
    // rid 2 was retired by the FIRST fold: its carrier is b1, not one of the
    // second fold's two carriers (the "first carrier after the D op" bug).
    assert.equal(st.egressFoldCarrierByRetiredRid?.(sid, 2), b1.rid, "the first fold's carrier still owns rid 2");
    // The second fold's own rid resolves to one of its carriers.
    for (const rid of [r6, r7, r8, r9]) {
        assert.notEqual(st.egressFoldCarrierByRetiredRid?.(sid, rid), null, "second-fold rid " + rid + " resolves");
    }
});

test("#9963 re-fold: a second fold over the carrier walks the chain to the NEXT carrier (flow order is the binding)", { timeout: 60_000 }, () => {
    const { st, sid, session, config } = setupFolded();
    const b1 = st.egressStateView(sid).find((r) => r.msgid === "acp_summary_b1");
    assert.ok(b1 && typeof b1.rid === "number");
    const b1Rid = b1.rid as number;
    const resolve = (rid: number): number | null => st.egressFoldCarrierByRetiredRid?.(sid, rid) ?? null;
    const live = st.egressStateView(sid).map((r) => r.rid).filter((rid): rid is number => typeof rid === "number");
    const prev = live.filter((rid) => rid < b1Rid).sort((a, b) => a - b).at(-1);
    assert.ok(typeof prev === "number", "there is a live row before the carrier");
    // Fold the carrier itself (with the message just before it) into a second block.
    doFold(st, sid, session, config, [
        { startRef: refOf(prev), endRef: refOf(b1Rid), summary: "third fold over the carrier " + "V".repeat(120) },
    ]);
    const view = st.egressStateView(sid);
    assert.ok(!view.some((r) => r.rid === b1Rid), "the first carrier was retired by the third fold");
    const b2 = view.find((r) => r.msgid === "acp_summary_b2");
    assert.ok(b2 && typeof b2.rid === "number", "the third fold booked its carrier");
    // The third fold booked its carrier in the SAME booking that retired the
    // old one, so the flow order gives the successor: rid 2 -> b1 -> b2.
    assert.equal(resolve(2), b2.rid, "the chain walks the re-fold to the next carrier");
    assert.equal(resolve(b1Rid), b2.rid, "the carrier's own rid resolves the same way");
    // End to end: the anchor still names rid 2 and the view is cut at b2.
    const v = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {} });
    assert.equal(v.reconcile, true, "the chain resolution also reconciles");
    assert.equal(v.reconcileAnchorRid, b2.rid, "the cut is scoped to the newest carrier");
    assert.ok(v.seed.some((m) => m.id === "acp_summary_b2"), "the seed carries the surviving summary");
    assert.ok(!v.seed.some((m) => m.id === "acp_summary_b1"), "the retired carrier is not re-entered");
});

test("#9963 tool-side fold books no carrier: the retirement stays unresolved and the loud fault stands", { timeout: 60_000 }, () => {
    const { st, sid, session, config } = setupFolded();
    // The #9740 plugin-channel shape: D ops retired the rows, no carrier was
    // booked (the summary rides the tool result instead). There is no
    // successor identity in the flow to serve — resolving must return null and
    // the caller keep its hard fault (rule 0: never a silent re-anchor).
    doFold(st, sid, session, config, [
        { startRef: "m00006", endRef: "m00007", summary: "tool-side fold with no carrier " + "W".repeat(120) },
    ], { skipCarrier: true });
    assert.ok(!st.egressStateView(sid).some((r) => r.rid === 6), "rid 6 was retired by the carrier-less fold");
    assert.equal(st.egressFoldCarrierByRetiredRid?.(sid, 6), null, "no replacement booked -> no resolution");
    assert.throws(
        () => assembleIncrementalView({ hit: deadAnchorHit(6), st, sessionId: sid, log: () => {} }),
        /not a live ledger row/,
        "the wedge stays a loud fault rather than a silently wrong tail",
    );
});

test("#9963 flow witness: the retired rid resolves to the live carrier through egress_flow; live/unissued rids do not", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier && typeof carrier.rid === "number");
    assert.equal(st.egressFoldCarrierByRetiredRid?.(sid, 2), carrier.rid, "the retired rid resolves to the fold carrier's rid");
    assert.equal(st.egressFoldCarrierByRetiredRid?.(sid, 6), null, "a LIVE rid is not a fold casualty (no resolution)");
    assert.equal(st.egressFoldCarrierByRetiredRid?.(sid, 99999), null, "a rid never issued resolves to nothing");
});

test("#9963 positive: the dead anchor resolves to the carrier and reconciles — the wedge no longer 500s", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier && typeof carrier.rid === "number");

    // The wedge shape: the server issued anchors up to rid 10 before the fold
    // (lastAnchorRid persisted), the fold turn's reply never reached the
    // client, so the client's body STILL tags the dead rid 2.
    const v = assembleIncrementalView({
        hit: deadAnchorHit(2),
        st,
        sessionId: sid,
        log: () => {},
        lastAnchorRid: 10,
    });
    assert.equal(v.reconcile, true, "the dead anchor cuts at the carrier and reconciles (#9301 shape)");
    assert.equal(v.reconcileAnchorRid, carrier.rid, "the cut is scoped to the fold carrier's rid");
    assert.ok(v.seed.some((m) => m.id === "acp_summary_b1"), "the seed carries the fold summary");
    assert.ok(!v.seed.some((m) => m.id === "r2"), "the retired rid-2 content is NOT re-entered from the ledger");
    assert.equal(v.tailCount, 0, "empty tail (pure re-ask) assembles clean");
});

test("#9963 positive: the client's tail — never booked, unknown to the server — enters as NEW inbound rows after the fold summary", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v = assembleIncrementalView({
        hit: deadAnchorTailHit(2, "u-new-after-the-fold-marker"),
        st,
        sessionId: sid,
        log: () => {},
        lastAnchorRid: 10,
    });
    assert.equal(v.reconcile, true);
    assert.equal(v.tailCount, 1, "the client's unrecognised tail rides in");
    assert.ok(v.seed.some((m) => m.id === "acp_summary_b1"), "the fold summary is the seed's tail");
    const last = v.core[v.core.length - 1];
    assert.ok(last !== undefined);
    assert.equal(last.role, "user", "the client's tail is the newest inbound message");
    assert.ok(JSON.stringify(last).includes("u-new-after-the-fold-marker"), "the tail's content is preserved verbatim");
});

test("#9963 positive: fires regardless of the issued anchor — equal to the dead rid, and undefined (pre-fix session)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v1 = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {}, lastAnchorRid: 2 });
    assert.equal(v1.reconcile, true);
    const v2 = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {} });
    assert.equal(v2.reconcile, true);
    assert.equal(v2.reconcileAnchorRid, v1.reconcileAnchorRid, "the cut is the carrier, not the issued anchor");
});

test("#9963 positive: the record leg retires the undelivered band after the carrier and regenerates (the #9301 machinery, scoped to the cut)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const view1 = st.egressStateView(sid);
    const carrier = view1.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier && typeof carrier.rid === "number");

    // The fold turn's reply rows were booked but NEVER delivered (the wedge):
    // book a post-fold turn's rows through the real record leg.
    const postFoldConv = [
        { id: "post-u1", role: "user", text: "u6 " + "L".repeat(50) },
        { id: "post-a1", role: "assistant", text: "a6 " + "M".repeat(50), direction: "res" },
    ] as never;
    recordEgressTurn(planEgressTurn({
        store: st, sessionId: sid, prev: undefined, conversation: postFoldConv,
        systemText: "SYS-9963", nowMs: 1_002_000, armed: false,
    }));
    const view2 = st.egressStateView(sid);
    const order2 = view2.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);
    const carrierIdx = order2.indexOf(carrier.rid!);
    assert.ok(carrierIdx >= 1, "the carrier sits after the pre-cut rows");
    const survivors = order2.slice(carrierIdx + 1);
    assert.ok(survivors.length >= 7, "rid6..rid10 + the post-fold rows sit after the carrier");
    const preCut = order2.slice(0, carrierIdx);
    assert.ok(preCut.length >= 1, "delivered pre-fold rows stay before the cut");

    // Assemble: the dead anchor resolves through the flow, the cut is the carrier.
    const v = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {}, lastAnchorRid: carrier.rid });
    assert.equal(v.reconcile, true);
    assert.equal(v.reconcileAnchorRid, carrier.rid);

    // Record the reconciled turn — PRODUCTION SHAPE (tail-only: the seed rides
    // the ledger, the recorded conversation is the regenerated tail + reply).
    const tailOnlyConv = [
        { id: "u6-retry", role: "user", text: "u6 retry " + "N".repeat(50) },
        { id: "a7-regen", role: "assistant", text: "regenerated-after-fold", direction: "res" },
    ] as never;
    recordEgressTurn(planEgressTurn({
        store: st, sessionId: sid, prev: undefined, conversation: tailOnlyConv,
        systemText: "SYS-9963", nowMs: 1_005_000, reanchor: true, incrementalResend: true, reconcileAnchorRid: carrier.rid,
    }));

    const view3 = st.egressStateView(sid);
    const live = view3.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);
    assert.ok(!live.includes(2), "the dead anchor stays retired");
    assert.ok(live.includes(carrier.rid!), "the carrier survives the scoped retire");
    for (const rid of survivors) assert.ok(!live.includes(rid), `undelivered row rid ${rid} (after the cut) retired`);
    for (const rid of preCut) assert.ok(live.includes(rid), `pre-cut row rid ${rid} preserved`);
    assert.ok(live.some((rid) => rid > carrier.rid!), "the regenerated reply entered fresh");
    assert.ok(view3.some((r) => r.msgid === EGRESS_SYSTEM_MSGID), "the system row survives the scoped retire");
});

test("#9963 negative: an anchor rid the flow never issued still hard-fails — the loud fault keeps its identity (gate discipline, #3617)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    // rid 99999 was never issued — no birth row, no resolution: the original
    // hard fail must fire unchanged (no silent full parse, rule 0).
    assert.throws(
        () => assembleIncrementalView({ hit: deadAnchorHit(99999), st, sessionId: sid, log: () => {}, lastAnchorRid: 10 }),
        (err: unknown) => err instanceof IncrementalResendError
            && /anchor rid 99999 is not a live ledger row in the egress ledger/.test((err as Error).message),
        "the unresolvable anchor keeps the original hard-fail message",
    );
});
