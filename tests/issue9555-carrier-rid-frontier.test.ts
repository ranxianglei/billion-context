/**
 * #9555: the fold carrier's rid must land ABOVE every rid the ingress leg
 * minted this turn — not above the (stale) store frontier alone.
 *
 * Mechanism: this turn's fresh rows are stamped by ingressEgressRows
 * (ledgerSeq + r<rid> id; the kernel's byRaw carries their m<rid> refs) but
 * are only RECORDED at res-done — and a fold turn's deferred req batch is
 * CAS-dropped anyway (#9501). bookEgressCompressFold therefore sees a store
 * frontier that is missing the in-flight mints. Booking the carrier off the
 * bare frontier re-issues a number the ingress leg already minted → the
 * kernel ref allocator trips the #9029 rid-channel identity violation
 * (HTTP 502) — the issue's reproduction in
 * tests/host-usage-postfold.test.ts and tests/responses-refold-cache-seam.test.ts.
 *
 * The fix: the kernel's ref map is the record of every rid the ingress leg
 * issued so far (on-plane every byRaw value IS a ledgerSeq stamp —
 * client-id-keyed rows included), so highestUsedIndex(messageRefs) is the
 * true minted frontier; the carrier lands above it (conservative — rids are
 * never reused, a skipped number costs nothing).
 *
 * Ground truth: drive the REAL booking (bookEgressCompressFold — the one
 * production chokepoint, src/stream.ts applyRanges) over the same harness
 * shape as egress-fold-delta-9232 / issue9373-plugin-fold-carrier:
 * ingressEgressRows → processTurn → recordEgressTurn → egressOpLogSource →
 * applyCompression → bookEgressCompressFold.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, defaultConfig, createInitialState, indexToRef } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9555-carrier-frontier-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    // UNIQUE dir per store: SessionStore shares its index.db under dir — two
    // stores on one dir leak each other's flow rows (the 9232 harness note).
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

/** The recorded conversation (r1..r10) + the session the fold books against.
 *  withInflight stamps three MORE rows through the real ingress leg (r11..
 *  r13 — the mints this turn's kernel pass already issued into the ref map)
 *  but does NOT record them: that is exactly the mid-turn shape — fresh rows
 *  stamped, deferred req batch about to be CAS-dropped, fold fires now. */
function setup(withInflight: boolean) {
    const st = openStore();
    const sid = "s-9555-" + (withInflight ? "inflight" : "clean");
    const SYSTEM = "SYS-9555";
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
    let turnState = t1.state;
    if (withInflight) {
        const fresh = [
            { id: "", role: "user", contentType: "text", text: "u6 " + "L".repeat(400) },
            { id: "", role: "assistant", contentType: "text", text: "a6 " + "M".repeat(400) },
            { id: "", role: "user", contentType: "text", text: "u7 " + "N".repeat(400) },
        ];
        // The client echoes the tagged rows back (r<rid> ids bind to r1..r10);
        // the fresh rows mint r11..r13 above the store frontier.
        const turn2 = ingressEgressRows(st as never, sid, [...stamped, ...fresh] as never, SYSTEM, {});
        const t2 = kernel.processTurn({ messages: turn2 as never, state: t1.state, config, tokenCount: 800 });
        turnState = t2.state;
        // NOT recorded — the fold fires mid-turn, before res-done.
    }
    const session = {
        id: sid,
        metadata: { egressAuthority: true },
        state: turnState,
        stats: { lastInputTokensSource: "usage", lastInputTokens: 800 },
        blockContents: new Map(),
    } as unknown as Session;
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = kernel.applyCompression({
        messages: foldSrc as never,
        state: turnState,
        config,
        ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
        // #9635: hand the ledger view to applyCompression as the declaration
        // view; the fold delta is produced here and consumed by the booking.
        fold: { view: foldSrc as never, config },
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    session.state = res.state;
    return { st, sid, config, session, foldSrc, fold: res.fold };
}

test("#9555 positive: in-flight ingress mints push the carrier rid above them — no rid-channel violation (the issue's 502 reproduction)", { timeout: 60_000 }, () => {
    const { st, sid, config, session, foldSrc, fold } = setup(true);
    // The in-flight mints are real: the kernel ref map carries r11..r13.
    assert.equal(session.state.messageRefs.byRaw["r11"], indexToRef(11));
    assert.equal(session.state.messageRefs.byRaw["r13"], indexToRef(13));
    // The store frontier is STALE mid-turn (r11..r13 unrecorded).
    assert.equal(st.egressStateMaxRid?.(sid), 10);

    // Pre-fix this throws: the carrier re-issues rid 11, byRef[m00011] is
    // occupied, the #9029 tripwire fires (HTTP 502). Post-fix the carrier
    // lands above the in-flight frontier.
    const receipt = bookEgressCompressFold({
        session,
        foldSrc,
        fold,
        receiptText: "folded receipt ",
    });
    assert.ok(typeof receipt === "string" && receipt.length > 0, "the receipt comes back");

    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier, "the carrier row is booked into the op-log");
    assert.ok(typeof carrier.rid === "number" && carrier.rid > 13,
        `carrier rid ${carrier.rid} must sit ABOVE every in-flight mint (r11..r13)`);
    // Exactly-above: the frontier is the in-flight mint, not some far number.
    assert.equal(carrier.rid, 14, "the carrier lands directly above the in-flight frontier");

    // #9004/#9514: the record-time binding — byRaw[handle] === m<rid>.
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], indexToRef(14));
    assert.equal(session.state.messageRefs.byRef[indexToRef(14)], "acp_summary_b1");
    // The in-flight rows' own refs are untouched (no collateral retirement).
    assert.equal(session.state.messageRefs.byRaw["r11"], indexToRef(11));
    assert.equal(session.state.messageRefs.byRef[indexToRef(11)], "r11");
});

test("#9555 negative: with no in-flight mints the carrier lands at store frontier + 1 — the floor skips nothing (gate discipline, #3617)", { timeout: 60_000 }, () => {
    const { st, sid, config, session, foldSrc, fold } = setup(false);
    assert.equal(st.egressStateMaxRid?.(sid), 10);
    assert.equal(session.state.messageRefs.byRaw["r10"], indexToRef(10));

    bookEgressCompressFold({
        session,
        foldSrc,
        fold,
        receiptText: "folded receipt ",
    });

    const view = st.egressStateView(sid);
    const carrier = view.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier, "the carrier row is booked into the op-log");
    assert.equal(carrier.rid, 11, "no in-flight mints → the carrier takes frontier + 1 (no skipped numbers)");
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], indexToRef(11));
});

test("#9555 double-booking: two folds on one session — carrier2 lands ABOVE carrier1 (multi-fold monotonicity, #2733 re-fold shape)", { timeout: 60_000 }, () => {
    const { st, sid, config, session, foldSrc, fold } = setup(true);

    // Fold 1: carrier b1 over the in-flight mints.
    bookEgressCompressFold({ session, foldSrc, fold, receiptText: "folded receipt 1 " });
    const view1 = st.egressStateView(sid);
    const carrier1 = view1.find((r) => r.msgid === "acp_summary_b1");
    assert.ok(carrier1 && typeof carrier1.rid === "number", "carrier b1 booked");
    assert.equal(carrier1.rid, 14);

    // Fold 2 (the #2733 re-fold shape): the next compression decision folds
    // the NEXT range against the post-fold-1 state. Production shape:
    // applyRanges runs applyCompression first, then books the delta.
    // preserveRecentMessages drops to 2 for fold 2 — with 5 the mid rows
    // still sit inside the protected zone after fold 1 shrank the view
    // (the kernel says so: "lies entirely inside the protected zone ...
    // target older ranges only").
    const config2 = makeConfig();
    (config2 as { preserveRecentMessages?: number }).preserveRecentMessages = 2;
    const foldSrc2 = egressOpLogSource(session);
    assert.ok(foldSrc2 && foldSrc2.length > 0, "foldSrc2 replayed from the op-log");
    // Unconditional pin (review B2): b1 must be part of fold-2's replay input
    // — the kernel's delta declarations live in that id space, and a carrier
    // missing from it would desync the delta from the fold's input. (#9570
    // note: the original B2 rationale — membership keeps the D-run from
    // retiring b1 by absence — no longer applies; absence no longer retires.)
    assert.ok(foldSrc2.some((m) => m.id === "acp_summary_b1"),
        "fold-2's replay input carries carrier b1");
    const res2 = kernel.applyCompression({
        messages: foldSrc2 as never,
        state: session.state,
        config: config2,
        ranges: [{ startRef: "m00006", endRef: "m00008", summary: "Folded summary of the middle exchange: " + "T".repeat(120) }],
        // #9635: the declaration view for fold 2.
        fold: { view: foldSrc2 as never, config: config2 },
    });
    assert.ok((res2.result.blocksCreated ?? 0) > 0, "the second fold created a block");
    session.state = res2.state;

    bookEgressCompressFold({ session, foldSrc: foldSrc2, fold: res2.fold, receiptText: "folded receipt 2 " });

    const view2 = st.egressStateView(sid);
    const carrier2 = view2.find((r) => r.msgid === "acp_summary_b2");
    assert.ok(carrier2 && typeof carrier2.rid === "number", "carrier b2 booked");
    // Exact pin (review B2): both frontiers read 14 at booking 2 (the store
    // caught up when fold 1's carrier was recorded), so the deterministic
    // value is carrier1 + 1 — matching tests 1/2's exactly-above discipline
    // and catching a future off-by-one that skips numbers while staying monotone.
    assert.equal(carrier2.rid, (carrier1.rid as number) + 1,
        `carrier2 must land exactly above carrier1 (store + byRaw frontiers both at ${carrier1.rid} at booking 2)`);
    // Both bindings intact (#9004 record-time binding).
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], indexToRef(carrier1.rid as number));
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b2"], indexToRef(carrier2.rid as number));
    // Fold 1's carrier row survived the second delta (the kernel's declarations spare it; #9570: absence would not retire it either).
    assert.ok(view2.some((r) => r.msgid === "acp_summary_b1"), "carrier b1 still live after fold 2");
});
