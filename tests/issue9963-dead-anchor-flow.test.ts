/**
 * #9963 (治本): a compress fold RETIRES the row the client's last anchor tag
 * names — the old assembler hard-failed on it forever and the session was
 * permanently wedged (the client re-sends the dead anchor every retry; the
 * server 500s every time; no reply ever carries a fresher anchor tag because
 * the fold turn's reply never reached the client).
 *
 * The fix under test: the anchor rid is placed against the APPEND-ONLY
 * egress_flow record (its last op — any row type, D/U included), and the
 * conversation is REPLAYED to exactly that position. The seed becomes what the
 * client actually holds (every row before the fold, including the ones the fold
 * retired), never a fold replacement row: a turnaround consumes no identity
 * from the live state, so a fold that booked no summary carrier at all (the
 * tool-side channel) is served exactly like a proxy-side one.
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

test("#9963 flow position: a retired rid resolves to its LAST egress_flow op; unknown rids do not", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const at = st.egressFlowLastOpSeqByRid?.(sid, 2) ?? null;
    assert.ok(typeof at === "number" && at > 0, "the retired rid's last flow position is found");
    assert.ok((st.egressFlowLastOpSeqByRid?.(sid, 6) ?? null) !== null, "a live rid has a flow position too (any row type counts)");
    assert.equal(st.egressFlowLastOpSeqByRid?.(sid, 99999) ?? null, null, "a rid never issued has no position");
    assert.equal(st.egressFlowLastOpSeqByRid?.(sid, 0) ?? null, null, "the system sentinel is never a message anchor");
    // The replay at that position is the conversation as the client held it:
    // rid 2 present, the fold's summary carrier absent.
    const replayed = st.egressConversationAtOpSeq?.(sid, at!) ?? [];
    assert.ok(replayed.some((r) => r.rid === 2), "the replayed conversation still holds the client's anchor row");
    assert.ok(!replayed.some((r) => r.msgid === "acp_summary_b1"), "the fold's replacement is NOT part of that moment");
});

test("#9963 positive: the dead anchor is replayed — the seed is the conversation the client holds, not the fold's replacement", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {}, lastAnchorRid: 10 });
    assert.equal(v.flowReplay, true, "the seed came from the egress_flow replay");
    assert.equal(v.reconcile, false, "the state is not rewritten: the tail is booked, the fold stays");
    assert.equal(v.reconcileAnchorRid, undefined, "no carrier: the record leg re-establishes, it does not scope-retire");
    assert.ok(v.seed.some((m) => m.id === "r2"), "the retired row the client holds is back in the seed");
    assert.ok(String(v.seed[1]?.text).includes("B".repeat(400)), "its content is the client's copy, verbatim");
    assert.ok(!v.seed.some((m) => m.id === "acp_summary_b1"), "the fold summary the client never saw is NOT served");
    assert.equal(v.tailCount, 0, "empty tail (pure re-ask) assembles clean");
    assert.equal(v.seedCount, 2, "the conversation up to the client's anchor: r1 + r2, the fold's replacement nowhere");
});

test("#9963 positive: the client's tail — never booked, unknown to the server — enters as NEW inbound rows after the replayed anchor", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v = assembleIncrementalView({
        hit: deadAnchorTailHit(2, "u-new-after-the-fold-marker"),
        st,
        sessionId: sid,
        log: () => {},
        lastAnchorRid: 10,
    });
    assert.equal(v.flowReplay, true);
    assert.equal(v.tailCount, 1, "the client's unrecognised tail rides in");
    const last = v.core[v.core.length - 1];
    assert.ok(last !== undefined);
    assert.equal(last.role, "user", "the client's tail is the newest inbound message");
    assert.ok(JSON.stringify(last).includes("u-new-after-the-fold-marker"), "the tail's content is preserved verbatim");
});

test("#9963 positive: fires regardless of the issued anchor — equal to the dead rid, and undefined (pre-fix session)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const v1 = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {}, lastAnchorRid: 2 });
    assert.equal(v1.flowReplay, true);
    const v2 = assembleIncrementalView({ hit: deadAnchorHit(2), st, sessionId: sid, log: () => {} });
    assert.equal(v2.flowReplay, true);
    assert.equal(v2.seedCount, v1.seedCount, "the replay does not depend on the issued anchor");
});

test("#9963 positive: a fold that booked NO summary carrier (the tool-side channel) is served exactly the same way", { timeout: 60_000 }, () => {
    const { st, sid, session, config } = setupFolded();
    // The #9740 plugin-channel shape: D ops retired the rows, no carrier was
    // booked (the summary rides the tool result instead). The replay needs no
    // replacement identity, so the wedge heals here too.
    doFold(st, sid, session, config, [
        { startRef: "m00006", endRef: "m00007", summary: "tool-side fold with no carrier " + "W".repeat(120) },
    ], { skipCarrier: true });
    assert.ok(!st.egressStateView(sid).some((r) => r.rid === 6), "rid 6 was retired by the carrier-less fold");
    const v = assembleIncrementalView({ hit: deadAnchorHit(6), st, sessionId: sid, log: () => {}, lastAnchorRid: 10 });
    assert.equal(v.flowReplay, true, "no carrier is needed to place the row");
    assert.ok(v.seed.some((m) => m.id === "r6"), "the retired row is back in the seed");
});

test("#9963 positive: the record leg books ONLY the client's tail — the replayed seed is never re-booked (rids are one-shot)", { timeout: 60_000 }, () => {
    const { st, sid } = setupFolded();
    const carrierRid = st.egressStateView(sid).find((r) => r.msgid === "acp_summary_b1")?.rid;
    assert.ok(typeof carrierRid === "number");
    const before = st.egressStateView(sid).map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);

    const v = assembleIncrementalView({
        hit: deadAnchorTailHit(2, "u-new-after-the-fold-marker"),
        st, sessionId: sid, log: () => {}, lastAnchorRid: carrierRid,
    });
    assert.equal(v.flowReplay, true);
    assert.equal(v.tailCount, 1);
    // The lane records the served conversation minus the replayed seed (the
    // client's tail + the regenerated reply). Production shape.
    const conv = [...v.core, { id: "", role: "assistant", text: "regenerated-after-fold", direction: "res" }] as never;
    recordEgressTurn(planEgressTurn({
        store: st, sessionId: sid, prev: undefined, conversation: (conv as unknown as unknown[]).slice(v.seedCount) as never,
        systemText: "SYS-9963", nowMs: 1_005_000,
    }));
    const view = st.egressStateView(sid);
    const live = view.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);
    for (const rid of before) assert.ok(live.includes(rid), `the state row r${rid} is untouched (nothing retired)`);
    assert.ok(view.some((r) => JSON.stringify(r.bytes).includes("regenerated-after-fold")), "the regenerated reply is booked");
    assert.ok(view.some((r) => JSON.stringify(r.bytes).includes("u-new-after-the-fold-marker")), "the client's tail is booked as a new inbound row");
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
