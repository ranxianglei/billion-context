/**
 * #9373: the plugin-mode fold booking must NOT store a second copy of the
 * summary. In plugin mode the summary already rides the wire on the client's
 * compress tool-call pair (reconcilePluginFoldCallIds binds the block's
 * compressCallId to the client's toolCallId, and prune's #4311 exemption keeps
 * the kernel anchor out of every render), so booking an `acp_summary` carrier
 * row into the flow as well is duplicate storage. The model lane stamps the
 * decided channel into `sessions.metadata.compressChannel`; ONLY an explicit
 * "plugin" decision drops the carrier — proxy (and any session that predates
 * the stamp) keeps it, because in proxy mode the carrier is the summary's only
 * landing point.
 *
 * This pin drives the REAL fold machinery (ingressEgressRows → processTurn →
 * recordEgressTurn → egressOpLogSource → applyCompression → computeFoldDelta —
 * the same chain the fold booking runs) and asserts:
 *   1. the real fold DOES produce `acp_summary` carrier row(s) in
 *      `delta.inserted` (the premise — there is something to drop);
 *   2. dropRedundantFoldCarriers(inserted, "plugin") removes every carrier and
 *      keeps every non-carrier insert;
 *   3. "proxy" / undefined / any other channel keep the carriers untouched.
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
import { createCore, defaultConfig, createInitialState } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { egressOpLogSource, dropRedundantFoldCarriers } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";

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

test("#9373 premise: the REAL fold produces acp_summary carrier row(s) in inserted", { timeout: 60_000 }, () => {
    const delta = realFoldDelta();
    const carriers = delta.inserted.filter(isCarrier);
    assert.ok(carriers.length > 0, `the fold's inserted set carries at least one acp_summary row (got ids: ${delta.inserted.map((i) => i.message.id).join(", ")}`);
    for (const c of carriers) {
        assert.match(c.message.id, /^acp_summary_b\d+$/, `carrier id is the kernel's summaryMessageId shape: ${c.message.id}`);
    }
});

test("#9373: an explicit plugin channel drops EVERY carrier and keeps every other insert", { timeout: 60_000 }, () => {
    const delta = realFoldDelta();
    const kept = dropRedundantFoldCarriers(delta.inserted, "plugin");
    assert.ok(!kept.some(isCarrier), "no acp_summary carrier survives the plugin channel");
    const nonCarriers = delta.inserted.filter((ins) => !isCarrier(ins));
    assert.equal(kept.length, nonCarriers.length, "every non-carrier insert survives untouched");
    assert.deepEqual(kept.map((i) => i.message.id), nonCarriers.map((i) => i.message.id), "survivors are exactly the non-carrier inserts, in order");
});

test("#9373: proxy / undecided channels keep the carriers (the summary's only landing point)", { timeout: 60_000 }, () => {
    const delta = realFoldDelta();
    const carrierCount = delta.inserted.filter(isCarrier).length;
    assert.ok(carrierCount > 0, "precondition: carriers exist to keep");
    for (const channel of ["proxy", undefined, null, "PLUGIN", "plugin-mode", ""]) {
        const kept = dropRedundantFoldCarriers(delta.inserted, channel);
        assert.equal(kept.filter(isCarrier).length, carrierCount, `channel ${JSON.stringify(channel)} keeps all ${carrierCount} carrier(s)`);
        assert.equal(kept.length, delta.inserted.length, `channel ${JSON.stringify(channel)} keeps the full inserted set`);
    }
});

test("#9373 helper unit: structural filter pins (mixed array, order, non-string-id safety)", () => {
    const ins = (id: string) => ({ afterId: null, message: { id, role: "system", contentType: "text", text: "s" } });
    const arr = [ins("acp_summary_b1"), ins("raw9"), ins("acp_summary_b2"), ins("raw10")];
    assert.deepEqual(dropRedundantFoldCarriers(arr, "plugin").map((x) => x.message.id), ["raw9", "raw10"]);
    assert.equal(dropRedundantFoldCarriers(arr, "proxy").length, 4);
    assert.equal(dropRedundantFoldCarriers(arr, undefined).length, 4);
    assert.deepEqual(dropRedundantFoldCarriers([], "plugin"), []);
    // from a mixed set, plugin drops exactly the carriers (4 → 2)
    assert.equal(dropRedundantFoldCarriers(arr, "plugin").length, 2);
});

test("#9373 wiring tripwire: the fold booking filters through the channel stamp, and the model lane writes it", () => {
    // The behavior tests above call dropRedundantFoldCarriers directly. This pin
    // closes the silent-regression gap a reviewer flagged: a refactor that drops
    // the one-line wiring (or the stamp) would keep every behavior test green
    // while silently resurrecting #9373. Source-text pins force such a refactor
    // to consciously update this tripwire. The regexes tolerate reformatting
    // (\s* absorbs the multi-line call) — they pin the MECHANISM, not the layout.
    //
    // #9501: the fold booking now lives in the applyRanges chokepoint
    // (src/egress-fold-booking.ts), shared by EVERY compress lane — the plugin
    // handler delegates here instead of booking inline. The pin follows the
    // mechanism to its new home; a second pin guards against re-adding an inline
    // booking in plugin.ts (which would double-book against the chokepoint).
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    const booking = read("../src/egress-fold-booking.ts");
    const plugin = read("../src/plugin.ts");
    const handle = read("../src/server/handle.ts");

    // the fold booking filters the delta's inserts through the channel helper ...
    assert.match(
        booking,
        /dropRedundantFoldCarriers\(\s*foldDelta\.inserted,\s*session\.metadata\.compressChannel/,
        "the fold booking (egress-fold-booking.ts) must call dropRedundantFoldCarriers(foldDelta.inserted, session.metadata.compressChannel)",
    );
    // ... and books the FILTERED set, never the raw delta (the raw set resurrects the duplicate carrier).
    // #9516: the booked set is now `receiptInserted` — the filtered `foldInserted`
    // plus the compress tool-result (receipt) row, booked so the fold's tool-call
    // pairs with its result on the egress plane. The mechanism is unchanged: the
    // receipt EXTENDS the filtered set (`[...foldInserted]`), never the raw delta.
    assert.match(booking, /inserted:\s*receiptInserted/, "recordEgressFoldDelta must receive inserted: receiptInserted (the filtered foldInserted + the booked compress receipt, #9516)");
    assert.match(booking, /=\s*\[\s*\.\.\.foldInserted\s*\]/, "receiptInserted must be seeded from the FILTERED foldInserted, never the raw delta (#9516)");
    assert.doesNotMatch(booking, /inserted:\s*foldDelta\.inserted/, "the raw foldDelta.inserted must not be booked directly");

    // #9501: the plugin handler must NOT book a fold inline anymore — the
    // applyRanges chokepoint books for every lane; a second inline booking in
    // plugin.ts would double-book (double D-run / double carrier) against it.
    assert.doesNotMatch(plugin, /recordEgressFoldDelta\(/, "plugin.ts must delegate fold booking to the applyRanges chokepoint (no inline recordEgressFoldDelta)");

    // the model lane derives the channel from pluginMode and persists it onto the session
    assert.match(
        handle,
        /compressChannel:\s*"plugin"\s*\|\s*"proxy"\s*=\s*pluginMode\s*\?\s*"plugin"\s*:\s*"proxy"/,
        "handle.ts must derive compressChannel from the pluginMode predicate",
    );
    assert.match(handle, /session\.metadata\.compressChannel\s*=\s*compressChannel/, "handle.ts must persist the stamp onto session.metadata");
});
