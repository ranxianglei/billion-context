/**
 * #9516 regression: the compress fold's receipt IS booked into the egress
 * ledger (directive 3), the compress tool-call row itself SURVIVES the fold
 * (directive 1 — absence-D retired), and the compress call is FLAGGED on the
 * egress plane with a status code + summary (directive 2).
 *
 * The bug: at fold time absence-D silently deleted the in-flight compress
 * tool-call row (r8 in the e2e) from the ledger, and the receipt (the tool
 * result) was never booked — the #9076 anchor then cut the client's resend at
 * the receipt, the model saw its own tool-call with no result, and re-issued
 * compress forever (the WS leg's 45s loop; the native leg's missing tool pair).
 *
 * These tests drive the REAL applyRanges path (the single chokepoint every
 * compress funnel goes through) on an egress session whose conversation ends
 * with an in-flight compress tool-call row — the exact shape the e2e reproduces
 * — and assert:
 *   1. the tool-call row stays live after the fold (directive 1);
 *   2. the receipt is booked right after it, paired by toolCallId (directive 3);
 *   3. a multi-tool response pairs the receipt with the COMPRESS row, not a
 *      later different tool's row (review C1);
 *   4. the egress_tool_call flag row carries status 0 + the fold's summary
 *      fields, and a parse-dropped entry yields status 1 / "partial"
 *      (directive 2);
 *   5. a flag-write failure never rewrites the committed fold (review W2);
 *   6. a pinned single-message fold (empty deletedIds) books with NO D run —
 *      the #9414 relaxation (coverage still live).
 *
 * Harness mirrors tests/issue9501-fold-d-retire-wire-path.test.ts. The
 * tool-call rows deliberately carry NO ref (assignRefs covers only the text
 * messages) — the same shape the real flow produces for an un-echoed capture
 * (no messageRefs entry → egressOpLogSource excludes it from foldSrc → the
 * kernel never re-renders it → it survives untouched).
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = "/nonexistent-hermetic-9516.json";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { applyRanges } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { setLogCapture } from "../src/logger.ts";

setRegistryForTest({});

const T_KERNEL = (i: number) => 1_700_000_000_000 + i * 1_000;
function msg(i: number, role: "user" | "assistant"): CoreMessage {
    return { id: `r${i}`, role, text: `message ${i} ` + "A".repeat(400), ts: T_KERNEL(i) } as unknown as CoreMessage;
}
function toolCallMsg(i: number, toolName: string, toolCallId: string): CoreMessage {
    return {
        id: `r${i}`,
        role: "assistant",
        contentType: "tool-call",
        toolName,
        toolCallId,
        text: JSON.stringify({ content: "fold the first message" }),
        ts: T_KERNEL(i),
    } as unknown as CoreMessage;
}
function makeSession(sid: string) {
    return {
        id: sid,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
        metadata: { egressAuthority: true } as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
}
function hermeticConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}

/**
 * Build an egress session: `textCount` text messages (r1..rN, ref-assigned),
 * then the given tool-call rows (rN+1.., NOT ref-assigned — un-echoed-capture
 * shape). All booked in a fresh store.
 */
async function setupFlow(sid: string, textCount: number, toolRows: Array<{ toolName: string; toolCallId: string }>) {
    const dir = mkdtempSync(join(tmpdir(), "bili-9516-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "store ready");
    const kernel = createCore({ timestamps: true });
    const config = hermeticConfig();
    const ustore = () => store.egressOpLogStore()!;

    const textMsgs = Array.from({ length: textCount }, (_, i) => msg(i + 1, i % 2 ? "assistant" : "user"));
    const allMsgs = [
        ...textMsgs,
        ...toolRows.map((t, j) => toolCallMsg(textCount + 1 + j, t.toolName, t.toolCallId)),
    ];
    const session = makeSession(sid);
    // refs cover the TEXT messages only — the tool-call rows are un-echoed
    // captures (no ref → excluded from foldSrc → the kernel never re-renders
    // them, exactly like the real flow's in-flight compress call).
    session.state.messageRefs = assignRefs(textMsgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const warm = kernel.processTurn({ messages: textMsgs, state: session.state, config, tokenCount: 800, tokenCountSource: "usage" });
    session.state = warm.state;
    recordEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: allMsgs, systemText: "sys", nowMs: 5_000_000 });

    const foldSrc = egressOpLogSource(session as never);
    assert.ok(foldSrc && foldSrc.length === textCount, `foldSrc covers exactly the ${textCount} ref-assigned text rows`);
    return { dir, store, kernel, config, ustore, session, foldSrc };
}

function liveRidsOf(store: SessionStore, sid: string): Set<number> {
    const view = store.egressOpLogStore()!.egressStateView(sid);
    return new Set(view.filter((v) => v.type !== "system" && typeof v.rid === "number" && v.rid >= 1).map((v) => v.rid as number));
}
function flowRows(store: SessionStore, dir: string, sid: string) {
    const dbv = openSqliteDatabase(join(dir, "index.db")).db;
    return dbv.prepare("SELECT op_seq, row_type, rid, msgid, type, direction FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ op_seq: number; row_type: string; rid: number | null; msgid: string | null; type: string | null; direction: string | null }>;
}

test("#9516 directive 1+3: the fold leaves the in-flight compress tool-call row LIVE and books its receipt right after it, paired by toolCallId", async () => {
    const sid = "sess-9516-receipt";
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 19, [{ toolName: "compress", toolCallId: "call_w1" }]);
    try {
        // Fold m00001..m00014 — the preserveRecentMessages(5) window of the
        // 19-row fold input is m15..m19, so the range stays clear of it and
        // every folded rid (r2..r14) must retire.
        const parsed = parseCompressInput({
            content: [
                { startRef: "m00001", endRef: "m00005", summary: "S1 " + "S".repeat(100) },
                { startRef: "m00006", endRef: "m00010", summary: "S2 " + "S".repeat(100) },
                { startRef: "m00011", endRef: "m00014", summary: "S3 " + "S".repeat(100) },
            ],
        }, "call_w1", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");

        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });
        assert.equal(result.outcome, "applied", `fold applies (got ${result.outcome}: ${result.text.slice(0, 240)})`);
        assert.ok((result.blocksCreated ?? 0) > 0, "fold created blocks");

        // Directive 1: the in-flight compress tool-call row (rid 20) must STAY
        // live — absence-D used to retire it at fold time, stranding the pair.
        const live = liveRidsOf(store, sid);
        assert.ok(live.has(20), "the compress tool-call row (rid 20) must stay live after the fold (#9516 directive 1)");
        for (let rid = 2; rid <= 14; rid++) assert.ok(!live.has(rid), `folded rid ${rid} retired (control)`);
        for (let rid = 15; rid <= 19; rid++) assert.ok(live.has(rid), `unfolded rid ${rid} stays live (control)`);

        // Directive 3: the receipt is booked, paired with the tool-call row.
        const view = store.egressOpLogStore()!.egressStateView(sid);
        const receipt = view.find((v) => v.msgid === "bili_receipt_call_w1");
        assert.ok(receipt !== undefined, "the receipt row bili_receipt_call_w1 must be booked into the ledger (#9516 directive 3)");
        assert.ok(typeof receipt!.rid === "number" && receipt!.rid > 20, "the receipt rides above the tool-call row");
        const rb = JSON.parse(receipt!.bytes) as { role?: string; contentType?: string; toolCallId?: string; text?: string };
        assert.equal(rb.role, "tool", "the receipt row is a tool result");
        assert.equal(rb.contentType, "tool-result", "contentType tool-result");
        assert.equal(rb.toolCallId, "call_w1", "the receipt pairs with the compress call's toolCallId");
        assert.ok(typeof rb.text === "string" && rb.text.length > 0, "the receipt carries the receipt text");
        // The model-facing receipt carries the #9076 anchor riding ON the
        // booked receipt row (the ledger copy additionally carries the server
        // render tag — they differ by exactly those wrapper layers).
        assert.ok((rb.text as string).includes("[Compressed"), "the booked text carries the receipt body");
        const anchorMatch = /<bili-anchor rid="(\d+)"><\/bili-anchor>/.exec(result.text);
        assert.ok(anchorMatch !== null, "the model-facing receipt carries the #9076 anchor");
        assert.equal(Number(anchorMatch![1]), receipt!.rid, "the anchor rides on the BOOKED receipt row's rid");

        // The flow carries the receipt's I op.
        const rows = flowRows(store, dir, sid);
        assert.ok(rows.some((r) => r.row_type === "I" && r.msgid === "bili_receipt_call_w1"), "the flow booked the receipt");
        // Directive 1 control: NO D op may retire rid 20 (the tool-call row).
        for (const r of rows) {
            if (r.row_type === "D" && r.rid !== null) assert.notEqual(r.rid, 20, "no D op may retire the tool-call row");
        }
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 review C1: with [compress, bash] in flight, the receipt pairs with the COMPRESS row — not the later bash row", async () => {
    const sid = "sess-9516-multitool";
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 18, [
        { toolName: "compress", toolCallId: "call_multi_compress" },
        { toolName: "bash", toolCallId: "call_multi_bash" },
    ]);
    try {
        const parsed = parseCompressInput({
            content: [{ startRef: "m00001", endRef: "m00015", summary: "S1 " + "S".repeat(100) }],
        }, "call_multi_compress", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");

        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });
        assert.equal(result.outcome, "applied", "fold applies");

        const view = store.egressOpLogStore()!.egressStateView(sid);
        const receipt = view.find((v) => v.msgid === "bili_receipt_call_multi_compress");
        assert.ok(receipt !== undefined, "the receipt paired with the COMPRESS row (msgid bili_receipt_call_multi_compress)");
        assert.ok(!view.some((v) => v.msgid === "bili_receipt_call_multi_bash"), "the receipt did NOT pair with the bash row");
        const rb = JSON.parse(receipt!.bytes) as { toolCallId?: string };
        assert.equal(rb.toolCallId, "call_multi_compress", "toolCallId is the compress call's");

        const live = liveRidsOf(store, sid);
        assert.ok(live.has(19) && live.has(20), "both tool-call rows stay live (r19 compress, r20 bash)");
        void dir;
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 directive 2: the compress flag lands in egress_tool_call with status_code 0 and the fold's summary fields", async () => {
    const sid = "sess-9516-flag";
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 19, [{ toolName: "compress", toolCallId: "call_flag" }]);
    try {
        const parsed = parseCompressInput({
            content: [{ startRef: "m00001", endRef: "m00010", summary: "S1 " + "S".repeat(100) }],
        }, "call_flag", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");

        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });
        assert.equal(result.outcome, "applied", "fold applies");

        const dbv = openSqliteDatabase(join(dir, "index.db")).db;
        const rows = dbv.prepare("SELECT tool_name, status_code, summary FROM egress_tool_call WHERE session_id = ?").all(sid) as Array<{ tool_name: string; status_code: number; summary: string }>;
        assert.equal(rows.length, 1, "exactly one compress flag row");
        assert.equal(rows[0]!.tool_name, "compress", "flag names the compress tool");
        assert.equal(rows[0]!.status_code, 0, "clean applied fold → status_code 0");
        const summary = JSON.parse(rows[0]!.summary) as { outcome?: string; blocksCreated?: number; tokensCompressed?: number; errors?: number; dropped?: boolean };
        assert.equal(summary.outcome, "applied", "summary outcome applied");
        assert.ok((summary.blocksCreated ?? 0) > 0, "summary carries blocksCreated");
        assert.equal(typeof summary.tokensCompressed, "number", "summary carries tokensCompressed");
        assert.equal(summary.errors, 0, "no apply errors");
        assert.equal(summary.dropped, false, "nothing parse-dropped");
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 directive 2 (partial): a parse-dropped entry yields status_code 1 with outcome 'partial'", async () => {
    const sid = "sess-9516-flag-partial";
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 19, [{ toolName: "compress", toolCallId: "call_flag2" }]);
    try {
        const parsed = parseCompressInput({
            content: [
                { startRef: "m00001", endRef: "m00008", summary: "S1 " + "S".repeat(100) },
                { startRef: "not-a-ref", endRef: "m00010", summary: "S2 " + "S".repeat(100) },
            ],
        }, "call_flag2", { quiet: true });
        // The valid range must survive (partial drop), the bogus entry dropped.
        assert.ok(parsed.ranges.length >= 1, "the valid range survived the parse");

        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });
        assert.equal(result.outcome, "partial", `a dropped entry makes the fold partial (got ${result.outcome})`);

        const dbv = openSqliteDatabase(join(dir, "index.db")).db;
        const rows = dbv.prepare("SELECT status_code, summary FROM egress_tool_call WHERE session_id = ?").all(sid) as Array<{ status_code: number; summary: string }>;
        assert.equal(rows.length, 1, "exactly one flag row");
        assert.equal(rows[0]!.status_code, 1, "partial fold → status_code 1");
        const summary = JSON.parse(rows[0]!.summary) as { outcome?: string; dropped?: boolean; errors?: number };
        assert.equal(summary.outcome, "partial", "summary outcome partial");
        // The bogus entry is rejected at APPLY time (kernel r.errors) rather
        // than parse time — either route makes the fold partial; the flag must
        // reflect it (status 1 / outcome "partial").
        assert.ok((summary.errors ?? 0) > 0 || summary.dropped === true, "the summary names WHY it is partial (apply errors or parse drops)");
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 review W2: a flag-write failure never rewrites the committed fold — applied receipt, fold booked, failure logged loudly", async () => {
    const sid = "sess-9516-flagfault";
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 19, [{ toolName: "compress", toolCallId: "call_fault" }]);
    try {
        const parsed = parseCompressInput({
            content: [{ startRef: "m00001", endRef: "m00010", summary: "S1 " + "S".repeat(100) }],
        }, "call_fault", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");

        const logs: string[] = [];
        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: (s: string) => logs.push(s) };

        // Fail the flag append — the fold is ALREADY committed and booked at
        // this point. The failure must NOT turn into an in-band "[Compression
        // FAILED]" receipt or arm the compress breaker (that would lie to the
        // model about a fold that committed). Best-effort + loud log.
        const u = store.egressOpLogStore()!;
        type FlagStore = { egressToolCallAppend: unknown };
        const origAppend = (u as unknown as FlagStore).egressToolCallAppend;
        (u as unknown as FlagStore).egressToolCallAppend = function () {
            throw new Error("simulated compress-flag write fault");
        };
        let result: ReturnType<typeof applyRanges> | undefined;
        try {
            result = applyRanges(parsed, ctx as never, { loopTracking: false });
        } finally {
            (u as unknown as FlagStore).egressToolCallAppend = origAppend;
        }
        assert.ok(result !== undefined, "applyRanges must NOT throw on a flag-write failure");
        assert.equal(result!.outcome, "applied", "the committed fold still reports applied");
        assert.ok(!result!.text.includes("[Compression FAILED"), "no in-band compress-failure receipt");
        assert.ok(logs.some((l) => /compress-flag write FAILED/.test(l)), "the flag failure is logged loudly (rule 0: never silent)");

        // The fold itself stayed booked: receipt + D batch present.
        const view = store.egressOpLogStore()!.egressStateView(sid);
        assert.ok(view.some((v) => v.msgid === "bili_receipt_call_fault"), "the receipt booking survived the flag fault");
        const rows = flowRows(store, dir, sid);
        assert.ok(rows.some((r) => r.row_type === "D"), "the fold's D batch landed");
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 #9414 relaxation: a pinned single-message fold (empty deletedIds) books with NO D run when the coverage is still live", async () => {
    const sid = "sess-9516-pin9414";
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 19, [{ toolName: "compress", toolCallId: "call_pin" }]);
    try {
        // Fold m00001 ONLY — the first-user pin keeps it live, so the kernel's
        // deletedIds is EMPTY and no D run can exist. The old #9414 guard threw
        // here ("fold birthed blocks but retired no ledger rows"); the relaxed
        // guard passes when the birthed blocks' covered ranges are still live.
        const parsed = parseCompressInput({
            content: [{ startRef: "m00001", endRef: "m00001", summary: "S1 " + "S".repeat(100) }],
        }, "call_pin", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");

        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });
        assert.equal(result.outcome, "applied", `the pinned fold books instead of tripping #9414 (got ${result.outcome}: ${result.text.slice(0, 240)})`);
        assert.ok((result.blocksCreated ?? 0) > 0, "the fold created a block");

        const rows = flowRows(store, dir, sid);
        assert.ok(!rows.some((r) => r.row_type === "D"), "a pinned fold emits NO D run (coverage still live)");
        const view = store.egressOpLogStore()!.egressStateView(sid);
        const live = liveRidsOf(store, sid);
        assert.ok(live.has(1), "the pinned first message stays live");
        assert.ok(view.some((v) => v.type === "acp_summary"), "the summary carrier was booked");
        assert.ok(view.some((v) => v.msgid === "bili_receipt_call_pin"), "the receipt was booked");
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 review W1: two compress calls in one response — each fold's receipt pairs with ITS OWN tool-call row, not the newest", async () => {
    const sid = "sess-9516-w1-double";
    // 20 text rows (refs m00001..m00020) + TWO compress tool-call rows r21/r22.
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 20, [
        { toolName: "compress", toolCallId: "call_a" },
        { toolName: "compress", toolCallId: "call_b" },
    ]);
    try {
        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        // Fold #1, triggered by call_a: range m00002..m00009 (clear of the
        // preserveRecentMessages(5) window m00016..m00020).
        const parsedA = parseCompressInput({
            content: [{ startRef: "m00002", endRef: "m00009", summary: "SA " + "A".repeat(100) }],
        }, "call_a", { quiet: true });
        assert.equal((parsedA.diagnostics as { ok?: boolean }).ok, true, "fold #1 ranges parse cleanly");
        assert.equal(parsedA.callId, "call_a", "parseCompressInput carries the trigger callId through (#9516 review W1)");
        const resA = applyRanges(parsedA, ctx as never, { loopTracking: false });
        assert.equal(resA.outcome, "applied", "fold #1 applies");

        // Fold #2, triggered by call_b: the DISJOINT range m00010..m00014.
        const parsedB = parseCompressInput({
            content: [{ startRef: "m00010", endRef: "m00014", summary: "SB " + "B".repeat(100) }],
        }, "call_b", { quiet: true });
        assert.equal((parsedB.diagnostics as { ok?: boolean }).ok, true, "fold #2 ranges parse cleanly");
        const resB = applyRanges(parsedB, ctx as never, { loopTracking: false });
        assert.equal(resB.outcome, "applied", "fold #2 applies");

        const view = store.egressOpLogStore()!.egressStateView(sid);
        const ridIndexOf = (rid: number) => view.findIndex((v) => v.rid === rid && v.type !== "system");
        const receiptA = view.find((v) => v.msgid === "bili_receipt_call_a");
        const receiptB = view.find((v) => v.msgid === "bili_receipt_call_b");
        assert.ok(receiptA !== undefined, "receipt for call_a is booked");
        assert.ok(receiptB !== undefined, "receipt for call_b is booked");
        const ba = JSON.parse(receiptA!.bytes) as { toolCallId?: string };
        const bb = JSON.parse(receiptB!.bytes) as { toolCallId?: string };
        assert.equal(ba.toolCallId, "call_a", "receipt A pairs with call_a");
        assert.equal(bb.toolCallId, "call_b", "receipt B pairs with call_b");
        // POSITIONAL pairing: A rides directly above r21 (call_a's row), B
        // directly above r22 (call_b's row). The newest-row scan alone would
        // have paired BOTH folds with r22 — this is the W1 regression pin.
        assert.equal(ridIndexOf(receiptA!.rid as number), ridIndexOf(21) + 1, "receipt A sits directly above its own tool-call row r21");
        assert.equal(ridIndexOf(receiptB!.rid as number), ridIndexOf(22) + 1, "receipt B sits directly above its own tool-call row r22");
        // Directive 1 control: both in-flight compress rows stay live.
        const live = liveRidsOf(store, sid);
        assert.ok(live.has(21) && live.has(22), "both compress tool-call rows stay live");
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 review gap#1: a refused/no-op fold (blocksCreated 0) writes NO receipt row and NO compress flag", async () => {
    const sid = "sess-9516-noop";
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 19, [{ toolName: "compress", toolCallId: "call_noop" }]);
    try {
        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        // Empty content array => zero ranges => nothing folds (blocksCreated 0).
        const parsed = parseCompressInput({ content: [] }, "call_noop", { quiet: true });
        assert.equal(parsed.ranges.length, 0, "no ranges to apply");
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });
        assert.ok(!(result.blocksCreated ?? 0) , "no blocks created (refused/no-op)");

        // No receipt row in the ledger ...
        const view = store.egressOpLogStore()!.egressStateView(sid);
        assert.ok(!view.some((v) => typeof v.msgid === "string" && v.msgid.startsWith("bili_receipt_")), "no receipt row booked for a no-op fold");
        // ... and no compress flag in egress_tool_call (the stream.ts gate is
        // blocksCreated > 0 — directive 2's "every compress call" means every
        // call that COMMITTED a fold; a refused attempt has nothing to flag).
        const dbv = openSqliteDatabase(join(dir, "index.db")).db;
        const flags = dbv.prepare("SELECT tool_name FROM egress_tool_call WHERE session_id = ?").all(sid) as Array<{ tool_name: string }>;
        assert.equal(flags.length, 0, "no compress flag written for a no-op fold");
    } finally {
        await store.closeQuietly();
    }
});

test("#9516 review W1 (skip branch): a fold whose trigger id matches NO ledger row books no receipt — loud skip, no scan fallback", async () => {
    const sid = "sess-9516-w1-skip";
    // Text-only flow (no tool rows) — the #9501 battery shape. The fold's
    // trigger id matches nothing in the ledger: the production shape of a
    // text-trigger / ephemeral-proxy compress.
    const { dir, store, kernel, config, session, foldSrc } = await setupFlow(sid, 19, []);
    const logs: string[] = [];
    setLogCapture((level, msg) => logs.push(`${level}:${msg}`));
    try {
        const parsed = parseCompressInput({
            content: [{ startRef: "m00002", endRef: "m00014", summary: "SX " + "X".repeat(100) }],
        }, "call_missing", { quiet: true });
        assert.equal((parsed.diagnostics as { ok?: boolean }).ok, true, "ranges parse cleanly");
        assert.equal(parsed.callId, "call_missing", "the trigger id rides the parsed input");
        const ctx = { core: kernel, config, messages: foldSrc as never, compressMessages: foldSrc as never, session: session as never, log: () => {} };
        const result = applyRanges(parsed, ctx as never, { loopTracking: false });
        assert.equal(result.outcome, "applied", "the fold itself still applies");
        assert.ok((result.blocksCreated ?? 0) > 0, "the fold created blocks");

        const view = store.egressOpLogStore()!.egressStateView(sid);
        // (a) NO receipt row — and crucially no scan fallback pairing the
        // receipt with some other call's row (there is none here, but the
        // invariant is: unmatched trigger => nothing booked).
        assert.ok(!view.some((v) => typeof v.msgid === "string" && v.msgid.startsWith("bili_receipt_")), "no receipt row for an unmatched trigger id");
        // (b) the fold's OWN bookings still land (D-run + carrier).
        const rows = flowRows(store, dir, sid);
        assert.ok(rows.some((r) => r.row_type === "D"), "the fold's D run still books");
        assert.ok(view.some((v) => v.type === "acp_summary"), "the summary carrier still books");
        // (c) the skip is logged loudly, naming the trigger id (rule 0).
        assert.ok(logs.some((l) => l.includes("NO ledger row carries trigger toolCallId call_missing")), "the skip is logged loudly with the trigger id");
    } finally {
        setLogCapture(null);
        await store.closeQuietly();
    }
});
