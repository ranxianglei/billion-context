/**
 * #9570 — the compress RECEIPT carries its OWN rid: the fold books it as a
 * ledger row and the #9076 anchor names THAT row, so the next turn's
 * incremental cut sends the receipt back instead of dropping it.
 *
 * Mechanism (the issue's reproduction, against the live ses_d4db22914ffeGpFKC7cZDY31lf DB):
 *   1. The model emits a compress tool-call. The server records it at
 *      GENERATION as an empty-msgid res orphan — the client has not echoed
 *      it yet, so the kernel ref map carries no byRaw ref for it.
 *   2. The plugin executes the fold. bookEgressCompressFold's foldSrc
 *      (egressOpLogSource) EXCLUDES that un-echoed capture; pre-#9583,
 *      buildFoldDeltaOps absence-D retired it wholesale (that retire-by-
 *      absence is GONE now — #9583 merged). The receipt text was handed back
 *      to the host but NEVER booked; the #9076 anchor named the last OTHER
 *      live row.
 *   3. Next turn the client cuts the resend AT the receipt element (it
 *      carries the fresh anchor). The incremental tail starts AFTER the
 *      anchor element, and the seed (ledger up to anchorRid) held NEITHER the
 *      tool-call row (absence-D killed it) NOR the receipt (never booked) —
 *      so the pair never reached upstream and the model re-sent compress
 *      forever ("echoed, never booked").
 *
 * The fix pinned here (the receipt-self-rid point, issue #9570 direction 2):
 *   bookEgressCompressFold BOOKS the receipt as a res capture (role "tool",
 *   contentType "tool-result", toolCallId, msgid
 *   `bili_compress_receipt_<toolCallId>`) landed AFTER the last live pre-fold
 *   row, so it takes the TOP of the rid frontier AND the last view position —
 *   the existing #9076 anchor block then names the RECEIPT's own rid, and the
 *   seed serves the receipt (and, once the retirement rule narrows per #9583,
 *   the tool-call too).
 *
 * Split of labour (issue #9570 has three fix directions):
 *   - direction 1 (absence-D retirement) landed via #9583 (MERGED): only
 *     kernel-declared rows retire, so the un-echoed tool-call now SURVIVES
 *     the fold. This branch was written against the pre-#9583 master, where
 *     booking the receipt behind a row the fold retires would replay-fault
 *     ("insert anchor rid N missing" → 500 on every compress); the booking
 *     therefore carries a dry-run guard that replays the fold's OWN op
 *     mapper (buildFoldDeltaOps, D-runs only) and skips the receipt when the
 *     anchor row WOULD be retired. The mapper IS the retirement rule (single
 *     source) — with #9583 merged the guard is defense-in-depth (it skips
 *     only when the anchor row is kernel-declared retired), and booking is
 *     ACTIVE with zero follow-up edits. The end-to-end test below pins the
 *     activated behavior.
 *   - direction 3 (reliable success/failure signal) landed via #9585
 *     (MERGED): the fold's machine-readable outcome rides the block rows
 *     (compressResult.code) + session_ext records every attempt.
 *
 * Ground truth: drive the REAL booking (bookEgressCompressFold — the one
 * production chokepoint, src/stream.ts applyRanges) over the same harness
 * shape as issue9555-carrier-rid-frontier / egress-fold-delta-9232, with a
 * REAL un-echoed compress tool-call capture recorded via
 * recordEgressGenerationOrphanEx (the generation-time res-capture path the
 * production rid-48 row used).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, defaultConfig, createInitialState } from "acp-kernel";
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
import { readLastAnchorRid } from "../src/server/egress-incremental.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9570-receipt-self-rid-"));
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
const RECEIPT = "[Compressed m00001\u2013m00005 \u2192 1 block(s), ~1234 tokens saved.]";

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
    push("user", "text", "D".repeat(400));
    push("assistant", "text", "E".repeat(400));
    push("user", "text", "F".repeat(400));
    push("assistant", "text", "G".repeat(400));
    push("user", "text", "H".repeat(400));
    push("assistant", "text", "I".repeat(400));
    push("user", "text", "J".repeat(400));
    push("assistant", "text", "K".repeat(400));
    return msgs;
}

/** Recorded conversation (r1..r10) + the session the fold books against. The
 *  early exchange is folded into a block first (applyCompression) so the fold
 *  has a real block to birth and a non-empty deletedIds — the production
 *  applyRanges shape (applyCompression, then book the delta). */
function setup() {
    const st = openStore();
    const sid = "s-9570-receipt-self-rid";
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
 *  it and the absence-D retire it. */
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
            text: JSON.stringify({ content: "compress this range" }),
            direction: "res",
        },
        nowMs: 2_000,
    });
    assert.ok(recorded !== null, "the compress tool-call capture was recorded");
    return recorded.rid;
}

test("#9570: the compress receipt is booked at the fold and the anchor names its OWN rid", { timeout: 60_000 }, () => {
    // Shape: no un-echoed tool-call capture recorded, so the last live
    // pre-fold row (r10) survives the fold's retirement — the guard's dry-run
    // keeps the receipt and it books. (The un-echoed-capture production shape
    // — the end-to-end #9570 fix — is the test below.)
    const { st, sid, config, session } = setup();
    const callId = "call_f71ab46fb20546cda541567e";
    const preView = st.egressStateView(sid);
    const lastPreRid = Math.max(...preView.map((r) => r.rid ?? 0));

    const receiptText = bookEgressCompressFold({
        session,
        config,
        core: kernel,
        receiptText: RECEIPT,
        toolCallId: callId,
    });

    const view = st.egressStateView(sid);
    const receiptRow = view.find((r) => r.msgid === `bili_compress_receipt_${callId}`);
    assert.ok(receiptRow, "the receipt is booked as its own ledger row");
    assert.equal(receiptRow.role, "tool");
    assert.equal(receiptRow.direction, "res");
    assert.ok(typeof receiptRow.rid === "number" && receiptRow.rid! > lastPreRid,
        `the receipt takes the TOP of the rid frontier (got ${receiptRow.rid} > ${lastPreRid})`);
    const bytes = JSON.parse(receiptRow.bytes!) as Record<string, unknown>;
    assert.equal(bytes.toolCallId, callId);
    assert.equal(bytes.toolName, "compress");
    assert.equal(bytes.contentType, "tool-result");
    assert.ok(typeof bytes.text === "string" && bytes.text.includes("[Compressed"), "booked text is the receipt");
    assert.ok(typeof bytes.text === "string" && !bytes.text.includes("<bili-anchor"),
        "the BOOKED receipt is clean — the anchor tag rides only the returned text");

    // The #9076 anchor block names the receipt's OWN rid (the receipt is the
    // last live row after the fold) — "the receipt carries its own rid".
    assert.equal(readLastAnchorRid(sid), receiptRow.rid, "the anchor names the receipt itself");
    assert.ok(receiptText.includes(`<bili-anchor rid="${receiptRow.rid}"></bili-anchor>`),
        "the returned receipt carries the anchor tag naming its own rid");
});

test("#9570 end-to-end (#9583 merged): the un-echoed tool-call SURVIVES the fold and the receipt books behind it at its own rid — the anchor names the receipt ITSELF", { timeout: 60_000 }, () => {
    // The issue #9570 production shape, now that #9583 narrowed retirement to
    // kernel-declared rows: the un-echoed tool-call capture is the last live
    // row, it SURVIVES the fold (absence no longer retires), and the dry-run
    // guard sees the anchor row alive → the receipt books behind it. The
    // #9076 anchor block then names the receipt ITSELF (the last live row),
    // so the seed carries the receipt and the [tool_call, tool_result] pair
    // reaches the upstream — the compress retry loop is broken. This test IS
    // the old guard test's FLIP NOTE come true: the guard reads the op mapper
    // itself, zero follow-up edits.
    const { st, sid, config, session } = setup();
    const callId = "call_9570_endtoend";
    const toolCallRid = recordCompressToolCall(st, sid, callId);

    const preFoldSrc = egressOpLogSource(session);
    assert.ok(preFoldSrc !== null && !preFoldSrc.some((m) => m.id === callId),
        "the tool-call capture is absent from foldSrc (un-echoed) — #9583: absence no longer retires");
    assert.ok(st.egressStateView(sid).some((r) => r.rid === toolCallRid), "the tool-call capture is live pre-fold");

    const receiptText = bookEgressCompressFold({
        session,
        config,
        core: kernel,
        receiptText: RECEIPT,
        toolCallId: callId,
    });

    const view = st.egressStateView(sid);
    const receiptRow = view.find((r) => r.msgid === `bili_compress_receipt_${callId}`);
    assert.ok(receiptRow, "the receipt booked — the guard saw the anchor (tool-call) row alive");
    assert.equal(receiptRow.role, "tool");
    assert.equal(receiptRow.direction, "res");
    assert.ok(typeof receiptRow.rid === "number" && receiptRow.rid > toolCallRid,
        `the receipt books BEHIND the tool-call (tool-result follows its tool_call): ${receiptRow.rid} > ${toolCallRid}`);
    const bytes = JSON.parse(receiptRow.bytes!) as Record<string, unknown>;
    assert.equal(bytes.toolCallId, callId);
    assert.equal(bytes.toolName, "compress");
    assert.equal(bytes.contentType, "tool-result");
    assert.ok(typeof bytes.text === "string" && bytes.text.includes("[Compressed"), "booked text is the receipt");
    assert.ok(typeof bytes.text === "string" && !bytes.text.includes("<bili-anchor"),
        "the BOOKED receipt is clean — the anchor tag rides only the returned text");
    // #9583: the un-echoed tool-call row survived the fold — the pair is intact.
    assert.ok(view.some((r) => r.rid === toolCallRid),
        "the tool-call row survived the fold (#9583) — the [call, result] pair reaches the upstream");
    // The anchor names the receipt ITSELF — the last live row.
    assert.equal(readLastAnchorRid(sid), receiptRow.rid, "the anchor names the receipt's OWN rid");
    assert.ok(receiptText.includes(`<bili-anchor rid="${receiptRow.rid}"></bili-anchor>`),
        "the returned receipt carries the anchor tag naming its own rid");
    assert.ok(view.some((r) => r.type === "acp_summary"), "the carrier still booked");
});

test("#9570 no toolCallId (internal folds): the receipt is NOT booked and nothing throws — never fabricate an identity", { timeout: 60_000 }, () => {
    // Internal/auto folds (preflight tier-distill, external summaries without
    // a wire id) legitimately carry no toolCallId. They keep the pre-#9570
    // behavior: the fold books, the receipt is handed back unbooked, no
    // throw (a throw would 500 every internal fold — the #9578 CI lesson).
    // Rule 0: NEVER fabricate a random id — an unmatchable receipt identity
    // would silently birth a DUPLICATE tool_result on the next full-parse turn.
    const { st, sid, config, session } = setup();
    const preView = st.egressStateView(sid);
    const lastPreRid = Math.max(...preView.map((r) => r.rid ?? 0));

    const receiptText = bookEgressCompressFold({
        session,
        config,
        core: kernel,
        receiptText: RECEIPT,
        // no toolCallId — internal fold shape
    });

    const view = st.egressStateView(sid);
    assert.ok(!view.some((r) => typeof r.msgid === "string" && r.msgid.startsWith("bili_compress_receipt_")),
        "no receipt row was fabricated without a wire call id");
    assert.ok(view.some((r) => r.type === "acp_summary"), "the fold delta still booked");
    assert.equal(readLastAnchorRid(sid), lastPreRid, "the anchor names the last live row (pre-#9570 behavior)");
    assert.ok(receiptText.includes("<bili-anchor rid="), "the returned receipt still carries an anchor");
});

test("#9570 synthetic marker id (external-summary / preflight external-fold): the receipt is NOT booked — a synthetic id is not a wire identity", { timeout: 60_000 }, () => {
    // The external-summary chain (external-summary-compress.ts:150) and the
    // preflight external-fold path (preflight.ts:2729) overwrite compressCallId
    // with a synthetic display-only marker id (external-summary-<uuid>). The
    // booking guard must refuse those: a receipt booked under a synthetic id
    // would be a tool_result matching NO tool_use on the wire (strict upstream
    // pair validation 400s), and the echo dedup (binding by the WIRE id) would
    // miss it and birth a duplicate. These folds keep the pre-#9570 behavior.
    const { st, sid, config, session } = setup();
    const preView = st.egressStateView(sid);
    const lastPreRid = Math.max(...preView.map((r) => r.rid ?? 0));

    const receiptText = bookEgressCompressFold({
        session,
        config,
        core: kernel,
        receiptText: RECEIPT,
        toolCallId: "external-summary-550e8400-e29b-41d4-a716-446655440000",
    });

    const view = st.egressStateView(sid);
    assert.ok(!view.some((r) => typeof r.msgid === "string" && r.msgid.startsWith("bili_compress_receipt_")),
        "no receipt row was booked under a synthetic marker id");
    assert.ok(view.some((r) => r.type === "acp_summary"), "the fold delta still booked");
    assert.equal(readLastAnchorRid(sid), lastPreRid, "the anchor names the last live row (pre-#9570 behavior)");
    assert.ok(receiptText.includes("<bili-anchor rid="), "the returned receipt still carries an anchor");
});

test("#9570 plugin-forged legacy call id (plugin_<ts36>): the receipt is NOT booked — same non-wire-identity family as the synthetic markers", { timeout: 60_000 }, () => {
    // The plugin channel (#1567) mints `plugin_<ts36>` when the host supplies
    // no native tool-call id (plugin.ts). It is NOT a wire identity either:
    // the echo carries the host's real tool_use id, so an echo-dedup binding
    // by the forged id would never match and would birth a duplicate
    // tool_result. The booking guard skips those too — the fold keeps the
    // pre-#9570 behavior (carrier booked, no receipt row).
    const { st, sid, config, session } = setup();
    const preView = st.egressStateView(sid);
    const lastPreRid = Math.max(...preView.map((r) => r.rid ?? 0));

    const receiptText = bookEgressCompressFold({
        session,
        config,
        core: kernel,
        receiptText: RECEIPT,
        toolCallId: "plugin_m1abc2def3",
    });

    const view = st.egressStateView(sid);
    assert.ok(!view.some((r) => typeof r.msgid === "string" && r.msgid.startsWith("bili_compress_receipt_")),
        "no receipt row was booked under a plugin-forged call id");
    assert.ok(view.some((r) => r.type === "acp_summary"), "the fold delta still booked");
    assert.equal(readLastAnchorRid(sid), lastPreRid, "the anchor names the last live row (pre-#9570 behavior)");
    assert.ok(receiptText.includes("<bili-anchor rid="), "the returned receipt still carries an anchor");
});

test("#9570 echo dedup: the client's echoed receipt binds back onto the booked row by toolCallId — no duplicate tool_result", { timeout: 60_000 }, () => {
    // Without this binding the echo (carrying the host's own part id, never
    // the booked msgid) would flow to the diff as a NEW row → a duplicate
    // tool_result in the seed → upstream 400 (Anthropic/threads). The
    // toolCallId is the wire handle the client sends back verbatim — identity,
    // not content guessing (#8953 keeps its identity-only rule).
    const { st, sid, config, session } = setup();
    const callId = "call_echo_9570_dedup";
    bookEgressCompressFold({ session, config, core: kernel, receiptText: RECEIPT, toolCallId: callId });
    const bookedRow = st.egressStateView(sid).find((r) => r.msgid === `bili_compress_receipt_${callId}`);
    assert.ok(bookedRow && typeof bookedRow.rid === "number", "the receipt was booked first");
    const bookedRid = bookedRow.rid!;

    // The client echoes the receipt back on its next turn — with the host's
    // own part id and a trailing newline (bytes NOT identical to the booked
    // row: proves the binding is identity-based, not content-based).
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [{
            id: "host_part_echo_1",
            role: "tool",
            contentType: "tool-result",
            toolName: "compress",
            toolCallId: callId,
            text: RECEIPT + "\n",
        }] as never,
        systemText: "SYS-9570",
        nowMs: 3_000,
        armed: false,
    });

    const view = st.egressStateView(sid);
    const toolResults = view.filter((r) => r.role === "tool"
        && JSON.parse(r.bytes!).toolCallId === callId);
    assert.equal(toolResults.length, 1, "the echo bound onto the booked row — exactly ONE tool_result for the call");
    assert.equal(toolResults[0].rid, bookedRid, "the surviving tool_result IS the booked receipt (its own rid)");
    assert.ok(!view.some((r) => r.msgid === "host_part_echo_1"), "the echo's host part id did not birth a row");
});
