/**
 * #9963 (治本): a compress fold RETIRES the row the client's last anchor tag
 * names — the old assembler hard-failed on it forever and the session was
 * permanently wedged (the client re-sends the dead anchor every retry; the
 * server 500s every time; no reply ever carries a fresher anchor tag because
 * the fold turn's reply never reached the client).
 *
 * The fix under test: the retire D carries NO rid (it deletes a range), so a
 * retired row's OWN flow rows keep naming its rid forever. The append-only
 * egress_flow record is therefore asked one question — did this rid ever get
 * issued? — and when it did, the client's view is simply BEHIND the ledger's:
 *
 *   - the turn is served from the ledger's CURRENT view (the content
 *     authority, #9103), not replayed to the client's stale moment, and
 *   - the client's tail (the rows after its dead anchor) enters as NEW inbound
 *     messages at the end of it.
 *
 * The client adopts the served view this turn, so its next anchor comes from
 * live rows and the two views line up again: there is no second re-sync, no
 * stale rid survives, and no carrier is needed (a fold that booked no summary
 * carrier — the tool-side channel — is served exactly like a proxy-side one).
 * A rid the flow NEVER held was never booked: it keeps the loud fault.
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
import { ingressEgressRows, resolveEgressAuthority, egressSwapConsume } from "../src/server/egress-lane-io.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import {
    assembleIncrementalView,
    IncrementalResendError,
} from "../src/server/egress-incremental.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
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
        meta: {},
        createdAt: 1_000,
        lastSeen: 1_000,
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
    // the #8716 rid→msgid channel cannot resolve it — the flow's own rows
    // must answer whether the rid was ever issued.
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

const tailMsg = { id: "", role: "user", contentType: "text", text: "u-new-after-the-fold-marker", direction: "req" } as never;
const replyMsg = { id: "", role: "assistant", contentType: "text", text: "regenerated-after-fold", direction: "res" } as never;

/** The seed counts MESSAGE rows — rebuildCoreFromLog skips the system/tools head rows. */
const messageCountOf = (st: EgressOpLogStore, sid: string): number =>
    rebuildCoreFromLog(st.egressStateView(sid))!.length;

const liveRidsOf = (st: EgressOpLogStore, sid: string): number[] =>
    st.egressStateView(sid).map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);

test("#9963 flow record: a fold-retired rid is still ISSUED — the flow never forgets it; a rid never issued is not", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    assert.equal(st.egressFlowRidIssued?.(sid, 2), true, "the retired rid was issued (its own flow rows name it)");
    assert.equal(st.egressFlowRidIssued?.(sid, 6), true, "a live rid was issued too");
    assert.equal(st.egressFlowRidIssued?.(sid, 99999), false, "a rid the flow never held was never issued — the caller keeps its loud fault");
    assert.equal(st.egressFlowRidIssued?.(sid, 0), false, "the system sentinel is never a message anchor");
});

test("#9963 positive: the dead anchor is served from the ledger's CURRENT view — the state is the content authority, not the client's stale copy", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {}, lastAnchorRid: 10 });
    const live = st.egressStateView(sid);
    assert.equal(v.foldResynced, true, "the turn is the #9963 re-sync, not a hard fail");
    assert.equal(v.reconcile, false, "nothing is retired: the tail only appends");
    assert.equal(v.reconcileAnchorRid, undefined, "no scoped retire — no carrier is needed");
    assert.equal(v.seedCount, messageCountOf(st, sid), "the seed is the ledger's current view (message rows)");
    assert.ok(v.seed.some((m) => m.id === "acp_summary_b1"), "the fold summary IS served — the ledger's content wins");
    assert.ok(!v.seed.some((m) => m.id === "r2"), "the retired row is not served back");
    assert.equal(v.tailCount, 0, "empty tail (pure re-ask) assembles clean");
    // The alignment invariant: every row the client now holds is LIVE, so the
    // next anchor it names cannot be dead again.
    const liveRids = new Set(live.map((r) => r.rid));
    for (const m of v.seed) {
        if (/^r\d+$/.test(m.id)) assert.ok(liveRids.has(Number(m.id.slice(1))), `${m.id} in the served view is LIVE`);
    }
});

test("#9963 positive: the client's tail — never booked, unknown to the server — enters as NEW inbound rows after the served view", { timeout: 60_000 }, () => {
    const { st, sid, session } = setupFolded();
    const v = assembleIncrementalView({
        hit: deadAnchorTailHit(2, "u-new-after-the-fold-marker"),
        st,
        sessionId: sid,
        log: () => {},
        lastAnchorRid: 10,
    });
    assert.equal(v.foldResynced, true);
    assert.equal(v.tailCount, 1, "the client's unrecognised tail rides in");
    const last = v.core[v.core.length - 1];
    assert.ok(last !== undefined);
    assert.equal(last.role, "user", "the client's tail is the newest inbound message");
    assert.ok(JSON.stringify(last).includes("u-new-after-the-fold-marker"), "the tail's content is preserved verbatim");
    // The lane seam this core goes through next: the armed authority swap.
    // Every seed row is a live ledger row, so the pairing is clean (no #9607
    // misaligned reject) and the kernel eats exactly the tail.
    const auth = resolveEgressAuthority({ session, st, sessionId: sid, core: v.core, log: () => {}, armed: true });
    assert.ok(auth.swappedCore !== null, "the assembled core passes the authority probe — no misaligned reject");
    const swap = egressSwapConsume({ swappedCore: auth.swappedCore!, tailFrom: auth.tailFrom, incrActive: true, incrSeedCount: v.seedCount, msgs: v.core });
    assert.equal(swap.egTailFrom, v.seedCount, "the kernel pass starts exactly where the seed ends");
    assert.equal(v.core.length - swap.egTailFrom, 1, "one tail message rides to the kernel");
});

test("#9963 positive: fires regardless of the issued anchor — equal to the dead rid, and undefined (pre-fix session)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v1 = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {}, lastAnchorRid: 2 });
    assert.equal(v1.foldResynced, true);
    const v2 = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {} });
    assert.equal(v2.foldResynced, true);
    assert.equal(v2.seedCount, v1.seedCount, "the re-sync does not depend on the issued anchor");
});

test("#9963 positive: a fold that booked NO summary carrier (the tool-side channel) is served exactly the same way", { timeout: 60_000 }, () => {
    const { st, sid, session, config } = setupFolded();
    // The #9740 plugin-channel shape: D ops retired the rows, no carrier was
    // booked (the summary rides the tool result instead). The re-sync needs no
    // replacement identity, so the wedge heals here too.
    doFold(st, sid, session, config, [
        { startRef: "m00006", endRef: "m00007", summary: "tool-side fold with no carrier " + "W".repeat(120) },
    ], { skipCarrier: true });
    assert.ok(!liveRidsOf(st, sid).includes(6), "rid 6 was retired by the carrier-less fold");
    const v = assembleIncrementalView({ hit: deadAnchorHit(6), st, sessionId: sid, log: () => {}, lastAnchorRid: 10 });
    assert.equal(v.foldResynced, true, "no carrier is needed to re-sync");
    assert.equal(v.seedCount, messageCountOf(st, sid), "the current view is served");
    assert.ok(!v.seed.some((m) => m.id === "r6"), "the retired row stays retired");
});

test("#9963 positive: the record leg books ONLY the client's tail + reply — the served view is never re-booked (rids are one-shot)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const before = liveRidsOf(st, sid);
    const v = assembleIncrementalView({
        hit: deadAnchorTailHit(2, "u-new-after-the-fold-marker"),
        st, sessionId: sid, log: () => {}, lastAnchorRid: 10,
    });
    assert.equal(v.foldResynced, true);
    assert.equal(v.tailCount, 1);
    // Production shape (core-pipeline: the kernel output IS the recorded view,
    // the tail on the incremental pass): the lane records the tail + the reply.
    recordEgressTurn(planEgressTurn({
        store: st, sessionId: sid, prev: undefined,
        conversation: [tailMsg, replyMsg] as never,
        systemText: "SYS-9963", nowMs: 1_005_000,
    }));
    const view = st.egressStateView(sid);
    for (const rid of before) assert.ok(liveRidsOf(st, sid).includes(rid), `the state row r${rid} is untouched (nothing retired)`);
    assert.ok(view.some((r) => JSON.stringify(r.bytes).includes("regenerated-after-fold")), "the reply is booked");
    assert.ok(view.some((r) => JSON.stringify(r.bytes).includes("u-new-after-the-fold-marker")), "the client's tail is booked as a new inbound row");
});

test("#9963 positive: after ONE re-sync the client's anchor is live again — the next resend is a normal incremental view, not a second re-sync", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v1 = assembleIncrementalView({
        hit: deadAnchorTailHit(2, "u-new-after-the-fold-marker"),
        st, sessionId: sid, log: () => {}, lastAnchorRid: 10,
    });
    assert.equal(v1.foldResynced, true);
    recordEgressTurn(planEgressTurn({
        store: st, sessionId: sid, prev: undefined,
        conversation: [tailMsg, replyMsg] as never,
        systemText: "SYS-9963", nowMs: 1_005_000,
    }));
    // The client adopts the served view; its last anchor is the reply's res rid.
    const resRids = st.egressStateView(sid).filter((r) => r.direction === "res").map((r) => r.rid)
        .filter((rid): rid is number => typeof rid === "number" && rid >= 1);
    const anchor = Math.max(...resRids);
    const v2 = assembleIncrementalView({ hit: deadAnchorHit(anchor), st, sessionId: sid, log: () => {}, lastAnchorRid: anchor });
    assert.notEqual(v2.foldResynced, true, "a LIVE anchor is a normal assemble — no second re-sync");
    assert.equal(v2.seedCount, messageCountOf(st, sid), "the seed is the ledger prefix up to the (last) anchor");
    assert.ok(v2.seed.some((m) => JSON.stringify(m).includes("u-new-after-the-fold-marker")), "the tail booked by the re-sync turn is in the ledger and in the seed");
});

test("#9963 negative: an anchor rid the flow never issued still hard-fails — the loud fault keeps its identity (gate discipline, #3617)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    assert.throws(
        () => assembleIncrementalView({ hit: deadAnchorHit(99999), st, sessionId: sid, log: () => {}, lastAnchorRid: 10 }),
        (err: unknown) => err instanceof IncrementalResendError
            && /anchor rid 99999 is not a live ledger row in the egress ledger/.test((err as Error).message),
        "the unresolvable anchor keeps the original hard-fail message",
    );
});
