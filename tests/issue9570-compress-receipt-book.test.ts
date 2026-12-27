/**
 * #9570 — the compress RECEIPT must be booked into the egress op-log so the
 * next turn's incremental seed carries the [tool_call, tool_result] pair.
 *
 * Mechanism (the issue's reproduction, against the live ses_d4db22914ffeGpFKC7cZDY31lf DB):
 *   1. The model emits a compress tool-call. The server records it at
 *      GENERATION as an empty-msgid res orphan (rid 48 in the live DB) — the
 *      client has not echoed it yet, so the kernel ref map carries no byRaw
 *      ref for it.
 *   2. The plugin executes the fold. bookEgressCompressFold's foldSrc
 *      (egressOpLogSource) EXCLUDES that un-echoed capture (no r<rid> / msgid
 *      ref), so the OLD buildFoldDeltaOps absence-D retired the tool-call row
 *      wholesale ("a prev row with no foldSrc counterpart retires by absence").
 *      The receipt text was handed back to the host but NEVER booked; the #9076
 *      anchor named the last OTHER live row.
 *   3. Next turn the client cuts the resend AT the receipt element (it carries
 *      the fresh anchor). The incremental tail starts AFTER the anchor element,
 *      and the seed (ledger up to anchorRid) held NEITHER the tool-call row
 *      (absence-D killed it) NOR the receipt (never booked) — so the pair never
 *      reached upstream and the model re-sent compress forever.
 *
 * The fix (two parts, both pinned here):
 *   A. absence-D is GONE — buildFoldDeltaOps only retires kernel-declared rows
 *      (deletedIds). The un-echoed compress tool-call row SURVIVES the fold.
 *   B. bookEgressCompressFold BOOKS the receipt as a res capture (role tool,
 *      direction res, toolCallId) appended LAST in the inserted batch, so it
 *      takes the TOP of the rid frontier. The existing #9076 anchor block then
 *      names the RECEIPT's own rid, and the seed serves call + receipt together.
 *
 * Ground truth: drive the REAL booking (bookEgressCompressFold — the one
 * production chokepoint, src/stream.ts applyRanges) over the same harness shape
 * as issue9555-carrier-rid-frontier / egress-fold-delta-9232, with a REAL
 * un-echoed compress tool-call capture recorded via recordEgressGenerationOrphanEx
 * (the generation-time res-capture path the production rid-48 row used).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, defaultConfig, createInitialState, indexToRef } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    recordEgressGenerationOrphanEx,
    type EgressOpLogStore,
} from "../src/storage/egress-record.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import { readLastAnchorRid, EGRESS_LAST_ANCHOR_KEY } from "../src/server/egress-incremental.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9570-receipt-book-"));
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

/** Recorded conversation (r1..r10) + the session the fold books against. The
 *  early exchange is folded into a block first (applyCompression) so the fold
 *  has a real block to birth and a non-empty deletedIds — the production
 *  applyRanges shape (applyCompression, then book the delta). */
function setup() {
    const st = openStore();
    const sid = "s-9570-receipt";
    const SYSTEM = "SYS-9570";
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

/** Record a compress tool-call the way the generation-time res-capture path did
 *  in production (the live DB's rid-48 row): an empty-msgid res ORPHAN carrying
 *  the tool-call body + toolCallId. Returns the rid it minted. The kernel ref map
 *  is NOT touched — exactly the un-echoed state that made egressOpLogSource drop
 *  it and the old absence-D retire it. */
function recordCompressToolCall(st: EgressOpLogStore, sid: string, callId: string): number {
    const recorded = recordEgressGenerationOrphanEx({
        store: st,
        sessionId: sid,
        message: {
            id: callId,
            role: "assistant",
            contentType: "tool-call",
            toolName: "compress",
            toolCallId: callId,
            text: JSON.stringify({ content: "m00002\u2013m00046 PR #9460 review exploration \u2014 compress this range" }),
            direction: "res",
        },
        nowMs: 2_000,
    });
    assert.ok(recorded !== null, "the compress tool-call capture was recorded");
    return recorded.rid;
}

test("#9570 end-to-end: the un-echoed compress tool-call SURVIVES the fold and the RECEIPT is booked at the anchor rid", { timeout: 60_000 }, () => {
    const { st, sid, config, session } = setup();
    const callId = "call_f71ab46fb20546cda541567e";
    const toolCallRid = recordCompressToolCall(st, sid, callId);

    // The capture is in the flow but NOT in foldSrc (un-echoed: no byRaw ref) —
    // the exact condition the old absence-D turned into a retirement.
    const preFoldSrc = egressOpLogSource(session);
    assert.ok(preFoldSrc !== null && !preFoldSrc.some((m) => m.id === callId),
        "the tool-call capture is absent from foldSrc (un-echoed) — the absence-D trigger");
    const preView = st.egressStateView(sid);
    assert.ok(preView.some((r) => r.rid === toolCallRid), "the tool-call capture is live pre-fold");

    const receipt = bookEgressCompressFold({
        session,
        config,
        core: kernel,
        receiptText: "[Compressed m00001\u2013m00005 \u2192 1 block(s), ~1234 tokens saved.]",
        toolCallId: callId,
    });

    const view = st.egressStateView(sid);

    // (A) absence-D is gone: the tool-call row SURVIVES the fold.
    const toolCallRow = view.find((r) => r.rid === toolCallRid);
    assert.ok(toolCallRow !== undefined,
        "the compress tool-call row SURVIVES the fold (absence-D retired it pre-fix)");
    const toolCallBytes = JSON.parse(toolCallRow!.bytes) as { toolCallId?: string; contentType?: string };
    assert.equal(toolCallBytes.toolCallId, callId, "the surviving row is the compress tool-call");
    assert.equal(toolCallBytes.contentType, "tool-call", "the surviving row carries the tool-call body");

    // (B) the receipt is booked: role tool, direction res, toolCallId, clean text.
    const receiptMsgid = `bili_compress_receipt_${callId}`;
    const receiptRow = view.find((r) => r.msgid === receiptMsgid);
    assert.ok(receiptRow !== undefined, "the compress RECEIPT is booked into the op-log");
    assert.equal(receiptRow!.role, "tool", "the receipt rides as a tool-result row");
    assert.equal(receiptRow!.direction, "res", "the receipt is a server capture (res)");
    const receiptBytes = JSON.parse(receiptRow!.bytes) as {
        toolCallId?: string; toolName?: string; contentType?: string; text?: string;
    };
    assert.equal(receiptBytes.toolCallId, callId, "the receipt carries the toolCallId the model's call used");
    assert.equal(receiptBytes.toolName, "compress", "the receipt names the compress tool");
    assert.equal(receiptBytes.contentType, "tool-result", "the receipt is a tool-result");
    assert.ok(typeof receiptBytes.text === "string" && receiptBytes.text.includes("[Compressed"),
        "the receipt text is the compress receipt");
    // CLEAN text booked — the anchor tag is appended only to the RETURNED text,
    // never to the ledger bytes (the model must never see the tag).
    assert.ok(!receiptBytes.text!.includes("<bili-anchor"),
        "the booked receipt text is CLEAN (no anchor tag in the ledger)");

    // (C) the receipt takes the TOP of the rid frontier, above the tool-call row.
    assert.ok(typeof receiptRow!.rid === "number" && (receiptRow!.rid as number) > toolCallRid,
        `receipt rid ${receiptRow!.rid} sits above the tool-call rid ${toolCallRid}`);

    // (D) the #9076 anchor names the RECEIPT's own rid (not some other live row),
    //     so the next turn's incremental seed (ledger up to anchorRid) carries
    //     the tool-call + receipt pair together.
    const anchorRid = readLastAnchorRid(sid);
    assert.equal(anchorRid, receiptRow!.rid,
        "the persisted anchor names the RECEIPT's rid — the seed will carry the pair");
    assert.ok(typeof receipt === "string" && receipt.includes(`<bili-anchor rid="${receiptRow!.rid}">`),
        "the returned receipt text carries the anchor tag naming the receipt rid");

    // (E) the pair is co-present in the post-fold view (what the seed reconstructs).
    assert.ok(view.some((r) => r.rid === toolCallRid) && view.some((r) => r.msgid === receiptMsgid),
        "tool-call + receipt are both live post-fold — the seed carries the pair");
});

test("#9570 no-toolCallId: booking THROWS loudly instead of fabricating an identity (rule 0)", { timeout: 60_000 }, () => {
    const { st, sid, config, session } = setup();

    // NIT4: the receipt's identity IS its toolCallId — the deterministic msgid
    // `bili_compress_receipt_<toolCallId>` that the full-parse echo-dedup binds
    // the host's echo back to. A missing toolCallId (an unwired lane) must NOT
    // fall back to a fabricated random id: that would book a receipt echo-dedup
    // can never match, silently birthing a DUPLICATE tool_result on the next
    // full-parse turn. Every production compress lane threads the wire call id
    // (parseCompressInput's callId -> ranges[].compressCallId -> applyRanges), so
    // this loud throw is the rule-0 guard against a future unwired lane.
    assert.throws(
        () => bookEgressCompressFold({
            session,
            config,
            core: kernel,
            receiptText: "[Compressed m00001\u2013m00005 \u2192 1 block(s), ~567 tokens saved.]",
            // no toolCallId
        }),
        (err: unknown) => err instanceof Error
            && /#9570/.test(err.message)
            && /toolCallId/.test(err.message),
        "missing toolCallId throws (#9570) instead of fabricating a receipt identity",
    );

    // The failed booking is atomic — it threw before any ledger write, so no
    // receipt row was minted.
    const view = st.egressStateView(sid);
    const receiptRows = view.filter((r) => typeof r.msgid === "string" && r.msgid.startsWith("bili_compress_receipt_"));
    assert.equal(receiptRows.length, 0, "a failed booking leaves no receipt row behind");
});

test("#9570 full-parse echo: the echoed compress receipt is absorbed BY TOOLCALLID, not birthed as a duplicate tool_result", { timeout: 60_000 }, () => {
    const { st, sid, config, session } = setup();
    const callId = "call_echo_dedup_1";
    recordCompressToolCall(st, sid, callId);
    bookEgressCompressFold({
        session,
        config,
        core: kernel,
        receiptText: "[Compressed m00001\u2013m00005 \u2192 1 block(s), ~1234 tokens saved.]",
        toolCallId: callId,
    });

    const receiptMsgid = `bili_compress_receipt_${callId}`;
    const preView = st.egressStateView(sid);
    const bookedReceipt = preView.find((r) => r.msgid === receiptMsgid);
    assert.ok(bookedReceipt !== undefined, "the receipt is booked pre-echo");
    const bookedRid = bookedReceipt!.rid;

    // A full-parse turn (body < 1MiB, e.g. a short follow-up) echoes the receipt
    // back with the HOST's OWN part id — a client id, no r<rid>, no leading acp
    // tag — carrying the same toolCallId. The normal record path (upsertEgressRows)
    // emits NO D, so the booked receipt stays live; WITHOUT the toolCallId dedup
    // the identity-less echo would BIRTH a SECOND tool_result for the one compress
    // call (ledger bloat + a duplicate tool_result that 400s the threads seed).
    // The echo text is deliberately NOT byte-identical to the booked text (a
    // trailing newline) so the test proves absorption is IDENTITY-based (the
    // toolCallId), not content-based — #8953's identity-only rule stands.
    const echo = [{
        id: "host_part_echo_1",
        role: "tool",
        contentType: "tool-result",
        toolName: "compress",
        toolCallId: callId,
        text: "[Compressed m00001\u2013m00005 \u2192 1 block(s), ~1234 tokens saved.]\n",
    }];
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: echo as never,
        systemText: "SYS-9570",
        nowMs: 3_000,
        armed: false,
    });

    const view = st.egressStateView(sid);
    const toolResults = view.filter((r) => {
        if (r.role !== "tool") return false;
        try { return (JSON.parse(r.bytes) as { toolCallId?: string }).toolCallId === callId; } catch { return false; }
    });
    assert.equal(toolResults.length, 1,
        "the echoed receipt is absorbed by toolCallId — exactly ONE tool_result for the compress call (no duplicate birth)");
    assert.equal(toolResults[0]!.rid, bookedRid,
        "the surviving tool_result is the BOOKED receipt — the echo adopted its identity, no new row was minted");
    assert.ok(!view.some((r) => r.msgid === "host_part_echo_1"),
        "the echo's client id did NOT survive as its own row (it was absorbed, not birthed)");
});
