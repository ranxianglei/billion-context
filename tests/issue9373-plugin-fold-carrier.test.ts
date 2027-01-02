/**
 * Carrier-row booking policy, re-pinned by #9740 (owner ruling 2026-12-30).
 *
 * #9556 (supersedes #9373): the fold booking must ALWAYS store the acp_summary
 * carrier row — a PRUNED client folds and never echoes the compress tool-call
 * pair back, and for it the carrier is the summary's ONLY landing point.
 * Dropping it cost the block its sole visibility signal (the kernel's
 * stillPresent check looks for the carrier in the view), the block died, and
 * the summary vanished from the wire.
 *
 * #9740 narrows that to the PROXY channel: a PLUGIN-channel fold (opencode/
 * dsh/pi/omp native compress) always has its call+result pair riding the
 * client's resent history, and the call arguments carry the summary (prune's
 * #4311 exemption keys off exactly that) — so a booked carrier row is a second
 * record of the same summary in the egress flow. The booking's carrier filter
 * is therefore GATED on the caller's plugin-channel flag
 * (bookEgressCompressFold.skipCarrierBooking, set by handlePluginTool and
 * passed through applyRanges); the default path (#9556 protection) books
 * carriers unconditionally. A later fold retires the compress call rows
 * themselves (t2's D-run / hide-consumed #8312) — never a carrier. The
 * external-summary entry (externalSummary config) is the flag's only sanctioned
 * exception: there the args carry a placeholder and the real summary lands only
 * on the block, so the carrier is booked there even on the plugin channel
 * (#9740 / review 3A MINOR-1).
 *
 * These pins drive the REAL fold machinery (ingressEgressRows →
 * processTurn → recordEgressTurn → egressOpLogSource → applyCompression — the
 * same chain the fold booking runs): the kernel premise, a source-text
 * tripwire on the gated mechanism, and the end-to-end booking behavior
 * (plugin channel lands NO carrier row while the D-run, block ledger, and
 * state commit are unchanged; the default still books the carrier).
 */

process.env.BILI_PERSIST_ZSTD = "0";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const hermetic = mkdtempSync(join(tmpdir(), "bili-9373-hermetic-"));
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

const isCarrier = (ins: { message: { id: string } }) => ins.message.id.startsWith("acp_summary_");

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

/** The real fold-booking input chain, identical in shape to the production
 *  fold booking (see egress-fold-delta-9232's setup): record the conversation,
 *  extract foldSrc through egressOpLogSource, fold through applyCompression,
 *  then compute the delta the booking would land. */
function realFoldDelta() {
    const st = openStore();
    const sid = "s-9373-carrier";
    const SYSTEM = "SYS-9373";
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
    const session = { id: sid, metadata: { egressAuthority: true }, state: t1.state } as never;
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = kernel.applyCompression({
        messages: foldSrc as never,
        state: t1.state,
        config,
        ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    const delta = kernel.computeFoldDelta({
        messages: structuredClone(foldSrc) as never,
        state: structuredClone(res.state) as never,
        config,
        tokenCount: 800,
        renderTags: "none",
    });
    return delta;
}

test("#9556 premise: the REAL fold produces acp_summary carrier row(s) in inserted", { timeout: 60_000 }, () => {
    const delta = realFoldDelta();
    const carriers = delta.inserted.filter(isCarrier);
    assert.ok(carriers.length > 0, `the fold's inserted set carries at least one acp_summary row (got ids: ${delta.inserted.map((i) => i.message.id).join(", ")}`);
    for (const c of carriers) {
        assert.match(c.message.id, /^acp_summary_b\d+$/, `carrier id is the kernel's summaryMessageId shape: ${c.message.id}`);
    }
});

test("#9740 wiring tripwire: the carrier filter is GATED on the plugin-channel flag — the default path (#9556) and the dead #9373 mechanisms stay as they are", () => {
    // Source-text pins force a refactor that resurrects the #9373 unconditional
    // drop (or the channel stamp) to consciously update this tripwire instead
    // of silently re-breaking a channel's summary story. The regexes tolerate
    // reformatting — they pin the MECHANISM, not the layout.
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    const booking = read("../src/egress-fold-booking.ts");
    const plugin = read("../src/plugin.ts");
    const handle = read("../src/server/handle.ts");
    const stream = read("../src/stream.ts");

    // #9556 (default path): without the flag the delta's inserts land
    // UNCONDITIONALLY — the carrier is the pruned client's summary's only
    // landing point on the proxy channel.
    assert.match(booking, /inserted:\s*foldInserted/, "recordEgressFoldDelta must receive inserted: foldInserted");
    // #9740: the carrier filter is GATED on the caller's plugin-channel flag —
    // keyed by the derived carrier id (isFoldCarrierId), never by a channel
    // stamp or content hash.
    assert.match(booking, /args\.skipCarrierBooking === true/, "the carrier filter must be gated on args.skipCarrierBooking (#9740)");
    assert.match(booking, /foldDelta\.inserted\.filter\(\(ins\) => !isFoldCarrierId\(ins\.message\.id\)\)/, "the gated filter must drop carrier rows by id (#9740)");
    // The #9373 unconditional carrier-drop filter and its channel-stamp read
    // must stay dead — the drop is now opt-in per channel, never global.
    assert.doesNotMatch(booking, /dropRedundantFoldCarriers/, "the #9373 carrier-drop filter must stay removed (#9556/#9740)");
    assert.doesNotMatch(booking, /compressChannel/, "the #9373 channel-stamp read must stay removed (#9556)");

    // #9963 (owner 2027-01-02, reverses the #9740 plugin exclusion): the plugin
    // handler now BOOKS carriers (skipCarrierBooking: false) so the fold receipt
    // can carry the re-anchor at a live carrier rid; the applyRanges chokepoint
    // still passes the flag through (the gated filter mechanism is preserved for
    // explicit callers).
    assert.match(plugin, /skipCarrierBooking: false/, "the plugin tool handler must book carriers (skipCarrierBooking: false) so the fold receipt can anchor (#9963, reverses #9740)");
    assert.match(stream, /skipCarrierBooking: ctx\.skipCarrierBooking/, "applyRanges must pass the flag through to bookEgressCompressFold (#9740)");

    // #9501: the plugin handler must NOT book a fold inline — the applyRanges
    // chokepoint books for every lane; a second inline booking would double-book.
    assert.doesNotMatch(plugin, /recordEgressFoldDelta\(/, "plugin.ts must delegate fold booking to the applyRanges chokepoint (no inline recordEgressFoldDelta)");

    // #9740 (review 3A MINOR-1): the external-summary entry is the flag's only
    // sanctioned exception — its args carry the "External summary requested."
    // placeholder and the real summary lands only on the block (synthetic call
    // id, #4311 can never exempt), so the carrier there is the summary's ONLY
    // wire record, not a double-record. The no-plan entry keeps the flag (there
    // the model's own summary is in the args and a carrier WOULD double-record).
    const external = read("../src/external-summary-compress.ts");
    assert.match(external, /ranges: successful \}, \{ \.\.\.ctx, skipCarrierBooking: undefined \}/, "the external-summary fold entry must clear skipCarrierBooking (#9740/3A)");
    assert.match(external, /if \(!plan\) return applyRanges\(parseCompressInput\(input, callId\), ctx\)/, "the no-plan entry must keep the plugin-channel flag (#9740/3A)");

    // The model lane must NOT stamp a compression channel anymore (#9373's mechanism).
    assert.doesNotMatch(handle, /compressChannel/, "handle.ts must not stamp compressChannel (#9373 mechanism removed by #9556)");
});

/** The issue9555 harness shape: real ingress → real record → real foldSrc →
 *  real applyCompression declaration → the REAL booking (bookEgressCompressFold,
 *  the production chokepoint). */
function pluginSetup(sid: string) {
    const st = openStore();
    const SYSTEM = "SYS-9740";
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
        // #9635: hand the ledger view to applyCompression as the declaration
        // view; the fold delta is produced here and consumed by the booking.
        fold: { view: foldSrc as never, config },
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    session.state = res.state;
    return { st, sid, config, session, foldSrc, fold: res.fold };
}

test("#9740 behavior: the plugin-channel booking lands NO carrier row — D-run retirement, block ledger, and state commit unchanged; the default path still books the carrier (#9556)", { timeout: 60_000 }, () => {
    // ── Plugin channel (skipCarrierBooking: true) ──
    const a = pluginSetup("s-9740-plugin");
    const beforeContent = a.st.egressStateView(a.sid).filter((r) => r.type !== "system").length;
    assert.equal(beforeContent, 10, "ten content rows recorded before the fold");
    // Non-vacuity (review B-4): the fold under test must actually produce a
    // carrier — otherwise "no carrier row booked" would prove nothing.
    assert.ok(a.fold!.inserted.some((i) => i.message.id.startsWith("acp_summary_")), "the fold under test must produce a carrier for the filter to be meaningful");
    const receiptA = bookEgressCompressFold({
        session: a.session,
        foldSrc: a.foldSrc,
        fold: a.fold,
        receiptText: "folded receipt A",
        skipCarrierBooking: true,
    });
    assert.equal(receiptA, "folded receipt A", "the receipt comes back unchanged");
    const viewA = a.st.egressStateView(a.sid);
    const carriersA = viewA.filter((r) => (r.msgid ?? "").startsWith("acp_summary_"));
    assert.equal(carriersA.length, 0, `the plugin-channel booking must land NO carrier row (got: ${carriersA.map((r) => r.msgid).join(", ")})`);
    // The fold's D-run still retires the folded rids: the kernel keeps the
    // first user message pinned (#2733), so the range m00001..m00005 folds
    // m00002..m00005 (r2..r5) — 4 ledger rows retired; the pin and the tail
    // survive. Retirement keeps landing on the ledger rows themselves — with
    // no carrier in the flow, a later fold retires the compress CALL rows,
    // never a carrier.
    assert.deepEqual([...a.fold!.deletedIds].sort(), ["r2", "r3", "r4", "r5"], "the fold retired r2..r5 (r1 = first user pin, #2733)");
    assert.equal(viewA.filter((r) => r.type !== "system").length, 6, "the D-run retired the folded rows — the pin and the tail survive");
    // The fold is committed: the block exists in state, and NO carrier ref was
    // minted (syncCarrierRidsFromLedger no-ops without a carrier row — legal:
    // carrierRid undefined = "not yet booked", and there is nothing to book).
    assert.ok(a.session.state.blocks.length > 0, "the fold committed its block into session state");
    assert.equal(a.session.state.messageRefs.byRaw["acp_summary_b1"], undefined, "no carrier row → no carrier ref minted");

    // ── Default path (proxy-mode folds: no flag) — #9556 protection intact ──
    const b = pluginSetup("s-9740-default");
    bookEgressCompressFold({
        session: b.session,
        foldSrc: b.foldSrc,
        fold: b.fold,
        receiptText: "folded receipt B",
    });
    const viewB = b.st.egressStateView(b.sid);
    // Prefix-match, not the hardcoded "acp_summary_b1": if the kernel ever
    // ships multi-block folds, this must not silently assert against the
    // wrong block (review 2A-3).
    const carrierB = viewB.find((r) => (r.msgid ?? "").startsWith("acp_summary_"));
    assert.ok(carrierB, "the default path still books the carrier (#9556: the pruned client's only summary landing point)");
    assert.equal(b.session.state.messageRefs.byRaw[carrierB!.msgid!], indexToRef(carrierB!.rid!), "the carrier ref is bound at record time (#9004/#9514)");
});
