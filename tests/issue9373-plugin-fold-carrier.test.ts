/**
 * #9556 (supersedes #9373): the fold booking must ALWAYS store the acp_summary
 * carrier row. #9373 dropped the carrier on the plugin channel on the theory
 * that the summary already rides the client's compress tool-call pair, so
 * booking it too was "duplicate storage". But a PRUNED client folds and never
 * echoes the pair back — for it the carrier is the summary's ONLY landing
 * point. Dropping it cost the block its sole visibility signal (the kernel's
 * stillPresent check looks for the carrier in the view), the block died, and
 * the summary vanished from the wire. The double-visibility concern (echoed
 * pair AND carrier) is handled at RENDER time, not booking time: prune's #4311
 * exemption suppresses the kernel anchor when the pair is visible, and
 * rebuildMessages drops the already-rendered copy — so the two never both reach
 * the wire. This pin drives the REAL fold machinery (ingressEgressRows →
 * processTurn → recordEgressTurn → egressOpLogSource → applyCompression →
 * computeFoldDelta — the same chain the fold booking runs) and asserts the
 * premise that makes the carrier necessary, plus a source-text tripwire that
 * the booking lands the carrier unconditionally and the #9373 channel filter /
 * stamp stay removed.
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
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressOpLogSource } from "../src/plugin.ts";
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

test("#9556 wiring tripwire: the fold booking lands the carrier unconditionally; the #9373 channel filter and stamp stay removed", () => {
    // Source-text pins force a refactor that resurrects the #9373 carrier drop
    // (or the channel stamp) to consciously update this tripwire instead of
    // silently re-breaking the pruned client's summary. The regexes tolerate
    // reformatting — they pin the MECHANISM, not the layout.
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    const booking = read("../src/egress-fold-booking.ts");
    const plugin = read("../src/plugin.ts");
    const handle = read("../src/server/handle.ts");

    // #9556: the booking lands the delta's inserts UNCONDITIONALLY — the carrier
    // is the pruned client's summary's only landing point, so it must never be
    // filtered out at booking time.
    assert.match(booking, /const foldInserted = foldDelta\.inserted/, "the fold booking must book foldDelta.inserted unconditionally (#9556: the carrier is the pruned client's summary's only landing point)");
    assert.match(booking, /inserted:\s*foldInserted/, "recordEgressFoldDelta must receive inserted: foldInserted");
    // The #9373 carrier-drop filter and its channel-stamp read must stay gone.
    assert.doesNotMatch(booking, /dropRedundantFoldCarriers/, "the #9373 carrier-drop filter must stay removed (#9556)");
    assert.doesNotMatch(booking, /compressChannel/, "the #9373 channel-stamp read must stay removed (#9556)");

    // #9501: the plugin handler must NOT book a fold inline — the applyRanges
    // chokepoint books for every lane; a second inline booking would double-book.
    assert.doesNotMatch(plugin, /recordEgressFoldDelta\(/, "plugin.ts must delegate fold booking to the applyRanges chokepoint (no inline recordEgressFoldDelta)");

    // The model lane must NOT stamp a compression channel anymore (#9373's mechanism).
    assert.doesNotMatch(handle, /compressChannel/, "handle.ts must not stamp compressChannel (#9373 mechanism removed by #9556)");
});
