import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultCountTokens, type CompressionBlock } from "acp-kernel";
import {
    buildSessionCacheReport,
    prefixTokensBeforeRef,
    recordCacheFoldsFromBlocks,
    recordCacheSample,
} from "../src/cache-ledger.ts";
import type { Session } from "../src/session.ts";

let seq = 0;
function makeSession(): Session {
    seq += 1;
    return {
        id: `prefix-active-${seq}`,
        metadata: {},
        stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
}

function seedRefs(session: Session, count: number, tokensPerRef: number, idPrefix = "raw"): void {
    const st = session.state as {
        messageRefs: { byRaw: Record<string, string>; byRef: Record<string, string> };
        tokenSnapshot: Record<string, number>;
    };
    for (let i = 1; i <= count; i++) {
        const ref = `m${String(i).padStart(5, "0")}`;
        const rawId = `${idPrefix}_${i}`;
        st.messageRefs.byRef[ref] = rawId;
        st.messageRefs.byRaw[rawId] = ref;
        st.tokenSnapshot[ref] = tokensPerRef;
    }
}

function makeBlock(partial: Partial<CompressionBlock> & { blockId: string }): CompressionBlock {
    return {
        runId: `run_${partial.blockId}`,
        tier: 1,
        summary: "Compact summary of earlier work.",
        directMessageIds: [],
        effectiveMessageIds: [],
        directBlockIds: [],
        compressedTokens: 0,
        createdAt: Date.now(),
        survivedCount: 0,
        generation: "young",
        active: true,
        ...partial,
    } as CompressionBlock;
}

test("prefixTokensBeforeRef sums active block summary tokens instead of folded raw snapshots", () => {
    const session = makeSession();
    seedRefs(session, 40, 10_000);
    const summary = "Short active summary for m00001..m00030.";
    session.state.blocks.push(
        makeBlock({
            blockId: "b1",
            startRef: "m00001",
            endRef: "m00030",
            summary,
            effectiveMessageIds: Array.from({ length: 30 }, (_, i) => `raw_${i + 1}`),
            compressedTokens: 300_000,
        }),
    );

    // At m00031, all 30 preceding refs are folded into b1: prefix is just b1's summary.
    assert.equal(prefixTokensBeforeRef(session, "m00031"), defaultCountTokens(summary));

    // At m00035, prefix is b1's summary + unfolded m00031..m00034 (4 * 10_000).
    assert.equal(prefixTokensBeforeRef(session, "m00035"), defaultCountTokens(summary) + 40_000);
});

test("prefixTokensBeforeRef handles sub-id projections via baseIdOf and missing startRef via byRaw", () => {
    const session = makeSession();
    const st = session.state as {
        messageRefs: { byRaw: Record<string, string>; byRef: Record<string, string> };
        tokenSnapshot: Record<string, number>;
    };
    // Sub-id projection in byRef ("raw_1#call_0") while block records base id ("raw_1").
    st.messageRefs.byRef["m00001"] = "raw_1#call_0";
    st.messageRefs.byRaw["raw_1"] = "m00001";
    st.tokenSnapshot["m00001"] = 12_000;
    st.messageRefs.byRef["m00002"] = "raw_2";
    st.messageRefs.byRaw["raw_2"] = "m00002";
    st.tokenSnapshot["m00002"] = 8_000;
    st.messageRefs.byRef["m00003"] = "raw_3";
    st.messageRefs.byRaw["raw_3"] = "m00003";
    st.tokenSnapshot["m00003"] = 5_000;

    const summary = "Egress-rebuilt block without startRef.";
    session.state.blocks.push(
        makeBlock({
            blockId: "b1",
            // startRef intentionally omitted (egress kstate overlay case)
            summary,
            effectiveMessageIds: ["raw_1", "raw_2"],
            compressedTokens: 20_000,
        }),
    );

    assert.equal(prefixTokensBeforeRef(session, "m00003"), defaultCountTokens(summary));
});

test("prefixTokensBeforeRef excludes retired active block summaries while keeping raw coverage hidden", () => {
    const session = makeSession();
    seedRefs(session, 10, 4_000);
    session.state.blocks.push(
        makeBlock({
            blockId: "b1",
            startRef: "m00001",
            endRef: "m00005",
            summary: "A long summary that is retired and no longer rendered on the wire.",
            effectiveMessageIds: ["raw_1", "raw_2", "raw_3", "raw_4", "raw_5"],
            retired: true,
        }),
    );

    // m00001..m00005 are hidden and b1 is retired (0 summary tokens); only m00006 counts.
    assert.equal(prefixTokensBeforeRef(session, "m00007"), 4_000);
});

test("prefixTokensBeforeRef distinguishes b-ref block starts from m00001 for T2 blocks", () => {
    const session = makeSession();
    seedRefs(session, 20, 1_000);
    const t2Summary = "Tier-2 distilled summary covering m00011..m00015.";
    session.state.blocks.push(
        makeBlock({
            blockId: "b2",
            tier: 2,
            startRef: "b1",
            endRef: "b1",
            summary: t2Summary,
            effectiveMessageIds: ["raw_11", "raw_12", "raw_13", "raw_14", "raw_15"],
        }),
    );

    // Target m00006 is BEFORE b2's earliest effective message (m00011): b2 must NOT be counted
    // even though refNum("b1") would have yielded 1 < 6.
    assert.equal(prefixTokensBeforeRef(session, "m00006"), 5_000);

    // Target b2 resolves to its earliest effective m-ref (m00011): m00001..m00010 = 10_000.
    assert.equal(prefixTokensBeforeRef(session, "b2"), 10_000);

    // Target m00018 is AFTER b2: m00001..m00010 (10_000) + b2 summary + m00016..m00017 (2_000).
    assert.equal(prefixTokensBeforeRef(session, "m00018"), 12_000 + defaultCountTokens(t2Summary));
});

test("multi-fold cache attribution credits compRepay instead of unattributed ttlRepay without wire LCP", () => {
    const T0 = Date.parse("2026-12-05T10:00:00Z");
    const session = makeSession();
    seedRefs(session, 50, 10_000);

    // Prior active block b1 folded m00001..m00030 (300K raw -> tiny summary).
    const b1 = makeBlock({
        blockId: "b1",
        startRef: "m00001",
        endRef: "m00030",
        summary: "Earlier context.",
        effectiveMessageIds: Array.from({ length: 30 }, (_, i) => `raw_${i + 1}`),
        compressedTokens: 300_000,
        createdAt: T0,
    });
    session.state.blocks.push(b1);

    // Steady-state warm turn after b1 (live view ~ 80K).
    recordCacheSample(session, { at: T0 + 1_000, input: 80_000, cached: 78_000 });

    // Second fold b2 folds m00032..m00040. Raw prefix before m00032 would have been
    // 310_000 (> billed input 50_000), zeroing compRepay; active-view prefix is ~10_004.
    const b2 = makeBlock({
        blockId: "b2",
        startRef: "m00032",
        endRef: "m00040",
        summary: "Second fold summary.",
        effectiveMessageIds: Array.from({ length: 9 }, (_, i) => `raw_${32 + i}`),
        compressedTokens: 30_000,
        createdAt: T0 + 2_000,
    });
    session.state.blocks.push(b2);
    recordCacheFoldsFromBlocks(session, [b2], { V: 80_000, Vp: 50_000 });

    // Post-b2 turn with no wire-LCP sentBody: 40K miss after ~10K surviving prefix.
    recordCacheSample(session, { at: T0 + 3_000, input: 50_000, cached: 10_000 });

    const report = buildSessionCacheReport(session);
    const postFold = report.lines[report.lines.length - 1]!;
    assert.ok(postFold.compRepay > 30_000, `expected fold compRepay > 30000, got ${postFold.compRepay} (ttlRepay=${postFold.ttlRepay})`);
    assert.ok(postFold.ttlRepay < 5_000, `expected minimal ttlRepay, got ${postFold.ttlRepay}`);
});
