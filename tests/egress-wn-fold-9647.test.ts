/**
 * #9647 — the write nonce (_wn) must never leak into fold booking or byte
 * comparison, and the source strip must never change the module's degradation
 * contract.
 *
 * #9612 stamps one random number (_wn) into every booked row's bytes at the
 * final write seam. Booked bytes are served AS-IS on every read (the read-back
 * tripwire depends on it), so any consumer that feeds booked bytes back into a
 * comparison or into the kernel carries the nonce along:
 *  - the fold SOURCE (egressOpLogSource) must strip it, else the kernel's
 *    re-rendered messages carry the stale nonce into fold-delta U ops and the
 *    write seam's corruption tripwire kills a legitimate booking (the issue's
 *    reproduction — #9232-2 was red with exactly this 500);
 *  - booked-vs-fresh comparisons must compare CONTENT (egressBookedBytesEq),
 *    else every byte-identical survivor reports a phantom difference (ghost U
 *    ops on the turn path);
 *  - a damaged row whose bytes contain the "_wn" substring but fail to parse
 *    must degrade exactly like before the strip existed: rebuildCoreFromLog
 *    returns null, the source returns null, the fork route answers a clean 409
 *    — the strip must never turn a degradable row into a thrown 500.
 *
 * These tests pin all three: the source strip (round-trip to the exact
 * pre-stamp bytes), the op-level nonce-free construction + the e2e fold that
 * used to 500, the comparison helper's edges (incl. the array-vs-object guard),
 * and the degradation contract for the corrupt row.
 */
process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs0.mkdtempSync(path0.join(os0.tmpdir(), "bili-wn-9647-"));
process.env.BILI_CONFIG_FILE = path0.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import * as fs0 from "node:fs";
import * as os0 from "node:os";
import * as path0 from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { egressBookedBytesEq, type EgressOp } from "../src/storage/egress-state.ts";
import { recordEgressTurn, recordEgressFoldDelta, buildFoldDeltaOps, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { ingressEgressRows, reasoningBlankRidsFromRefs, egressTruncationRids } from "../src/server/egress-lane-io.ts";
import { createCore, defaultConfig, createInitialState } from "acp-kernel";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    // UNIQUE dir per store (SessionStore shares its index.db under dir — two
    // stores on one dir leak each other's rows). Same isolation rule as the
    // #9232 suite.
    const s = new SessionStore({ dir: path0.join(dir, "sessions-" + ++storeSeq), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}

type InsertOp = Extract<EgressOp, { type: "I" }>;
const row = (rid: number, id: string, role: "user" | "assistant", text: string): InsertOp => ({
    type: "I", direction: "req", rid, msgid: id, after: rid - 1, tokens: 3, typeTag: "text",
    bytes: JSON.stringify({ id, role, contentType: "text", text }),
});
const SYS_ROW: EgressOp = { type: "I", direction: "req", rid: 0, msgid: "egress-system", after: null, tokens: 5, typeTag: "system", bytes: "SYS" };
const hasWn = (bytes: string): boolean => Object.hasOwn(JSON.parse(bytes) as object, "_wn");

test("#9647 source strip: booked rows carry the nonce, egressOpLogSource feeds the kernel nonce-free messages, and stripping restores the exact pre-stamp bytes", () => {
    const st = openStore();
    const sid = "s-9647-strip";
    const clean1 = row(1, "u1", "user", "hello");
    const clean2 = row(2, "a2", "assistant", "answer");
    const clean3 = row(3, "u3", "user", "hello again");
    // Snapshot the pre-stamp bytes FIRST: the write seam mutates op.bytes in
    // place (stampEgressWriteNonce re-stringifies the op), so after the append
    // clean1.bytes IS the booked (nonce-bearing) bytes.
    const preStamp = { u1: clean1.bytes, a2: clean2.bytes, u3: clean3.bytes };
    st.egressAppendTurn(sid, [SYS_ROW, clean1, clean2, clean3], 0, 1_000);
    const view = st.egressStateView(sid);
    const booked = view.filter((r) => (r.rid ?? 0) > 0 && r.type !== "system");
    assert.equal(booked.length, 3, "three message rows booked");
    for (const r of booked) assert.ok(hasWn(r.bytes), "precondition: the write seam stamped the booked row with _wn");
    // The strip round-trip: parse the booked bytes, delete the top-level _wn,
    // re-stringify — byte-identical to the pre-stamp bytes (the stamp appends
    // _wn last, so removal is exact). Match by msgid so view order cannot matter.
    const strip = (rec: Record<string, unknown>) => { const c = { ...rec }; delete c._wn; return JSON.stringify(c); };
    const byMsgid = new Map(booked.map((r) => [r.msgid, r]));
    assert.equal(strip(JSON.parse(byMsgid.get("u1")!.bytes) as Record<string, unknown>), preStamp.u1);
    assert.equal(strip(JSON.parse(byMsgid.get("a2")!.bytes) as Record<string, unknown>), preStamp.a2);
    assert.equal(strip(JSON.parse(byMsgid.get("u3")!.bytes) as Record<string, unknown>), preStamp.u3);
    const session = {
        id: sid,
        metadata: { egressAuthority: true },
        state: { messageRefs: { byRaw: { r1: "u1", r2: "a2", r3: "u3" } } },
    } as unknown as Parameters<typeof egressOpLogSource>[0];
    const replay = egressOpLogSource(session);
    assert.ok(replay, "the healthy ledger replays");
    assert.equal(replay.length, 3);
    assert.ok(!JSON.stringify(replay).includes('"_wn"'), "the kernel-facing conversation carries no write nonce");
    assert.deepEqual(replay.map((m) => (m as { text?: unknown }).text), ["hello", "answer", "hello again"], "the real history survives the strip");
});

test("#9647 degradation contract: a corrupt row carrying the _wn substring degrades the source to null — the strip never turns it into a thrown 500", () => {
    const st = openStore();
    const sid = "s-9647-corrupt";
    const corrupt: EgressOp = { type: "I", direction: "req", rid: 2, msgid: "m-corrupt", after: 1, tokens: 3, typeTag: "text", bytes: 'broken {"_wn": 5 not json' };
    st.egressAppendTurn(sid, [SYS_ROW, row(1, "u1", "user", "hello"), corrupt, row(3, "u3", "user", "again")], 0, 1_000);
    // The stamp skips non-JSON bytes — the corrupt row is booked as-is (pinned
    // in tests/egress-write-nonce.test.ts); the read serves it as booked.
    assert.equal(st.egressStateView(sid).find((r) => r.rid === 2)!.bytes, 'broken {"_wn": 5 not json');
    const sessionAll = {
        id: sid,
        metadata: { egressAuthority: true },
        state: { messageRefs: { byRaw: { r1: "u1", r2: "m-corrupt", r3: "u3" } } },
    } as unknown as Parameters<typeof egressOpLogSource>[0];
    // The damaged row reaches the strip (byRaw covers r2): the parse fails, the
    // row passes through untouched, rebuildCoreFromLog returns null → the source
    // degrades to "no source" (the fork route answers a clean 409) — NOT a throw.
    assert.equal(egressOpLogSource(sessionAll), null, "damaged row → no source, no throw");
    // Control: the same corrupt row OUTSIDE byRaw is filtered before the strip —
    // the healthy rows still replay (proves the session shape works and the
    // null above is the degradation, not a broken fixture).
    const sessionFiltered = {
        id: sid,
        metadata: { egressAuthority: true },
        state: { messageRefs: { byRaw: { r1: "u1", r3: "u3" } } },
    } as unknown as Parameters<typeof egressOpLogSource>[0];
    const replay = egressOpLogSource(sessionFiltered);
    assert.ok(replay && replay.length === 2, "healthy rows replay when the damaged row is filtered out");
});

test("#9647 egressBookedBytesEq: compares CONTENT — the top-level nonce is ignored, everything else (incl. nested _wn and array shapes) is not", () => {
    const withWn = (obj: Record<string, unknown>, wn: unknown) => JSON.stringify({ ...obj, _wn: wn });
    // Byte-identical fast path (system-row raw text shape).
    assert.ok(egressBookedBytesEq("SYS-raw", "SYS-raw"));
    // Same content, different key order, one side nonce-bearing → equal.
    assert.ok(egressBookedBytesEq(JSON.stringify({ id: "a", text: "x" }), withWn({ text: "x", id: "a" }, 12345)));
    // Nonce at ANY position is stripped (the stamp appends it last, but this
    // helper's contract must not depend on that).
    assert.ok(egressBookedBytesEq('{"_wn":7,"id":"a","text":"x"}', '{"id":"a","text":"x"}'));
    // Real content drift is NOT papered over by the strip.
    assert.ok(!egressBookedBytesEq(withWn({ id: "a", text: "x" }, 1), '{"id":"a","text":"y"}'));
    assert.ok(!egressBookedBytesEq(withWn({ id: "a" }, 1), withWn({ id: "b" }, 2)));
    // Non-JSON on either side → NOT equal (a corrupt replay must never compare
    // equal; it fails loud elsewhere — the comparison does not fabricate consent).
    assert.ok(!egressBookedBytesEq('broken {"_wn": 5', '{"id":"a"}'));
    assert.ok(!egressBookedBytesEq('{"id":"a"}', "broken"));
    // A top-level array is never a record: spreading one would alias [1,2] to
    // {"0":1,"1":2} and judge them equal (the guard's regression pin).
    assert.ok(!egressBookedBytesEq("[1,2]", '{"0":1,"1":2}'));
    assert.ok(!egressBookedBytesEq("[1,2]", "[1,3]"));
    // Top-level scalars vs objects → not equal.
    assert.ok(!egressBookedBytesEq("5", '{"a":5}'));
    assert.ok(!egressBookedBytesEq("null", '{"a":5}'));
    // Only the TOP-LEVEL nonce is stripped: a nested _wn is content.
    assert.ok(!egressBookedBytesEq('{"x":{"_wn":1},"_wn":5}', '{"x":{}}'));
    assert.ok(egressBookedBytesEq('{"x":{"_wn":1},"_wn":5}', '{"x":{"_wn":1}}'));
});

const kernel = createCore();

/** The #9232 reasoning harness, compact: turn 1 books through the REAL turn
 *  path (the seam stamps every row), the fold runs through applyCompression
 *  with the ledger view as the declaration input — the production shape. */
function setupReasoning() {
    const st = openStore();
    const sid = "s-9647-fold";
    const SYSTEM = "SYS-9647";
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    (config as { reasoningBlank?: { enabled: boolean; threshold: number; tail: boolean } }).reasoningBlank = { enabled: true, threshold: 2048, tail: true };
    const msgs: Array<Record<string, unknown>> = [];
    const push = (role: string, contentType: string, text: string, extra: Record<string, unknown> = {}) =>
        msgs.push({ id: "", role, contentType, text, ...extra });
    push("user", "text", "u1 " + "A".repeat(400));
    push("assistant", "text", "a1 " + "B".repeat(400));
    push("user", "text", "u2 " + "D".repeat(400));
    push("user", "text", "u3 " + "F".repeat(400));
    push("assistant", "reasoning", "reason " + "R".repeat(3000));
    push("assistant", "text", "a3 " + "G".repeat(400));
    push("assistant", "tool-call", "", { toolCallId: "call_1", toolName: "echo" });
    push("tool", "tool-result", "r1 " + "C".repeat(400), { toolCallId: "call_1" });
    push("user", "text", "u4 " + "H".repeat(400));
    push("assistant", "text", "a4 " + "I".repeat(400));
    push("user", "text", "u5 " + "J".repeat(400));
    const stamped = ingressEgressRows(st as never, sid, msgs as never, SYSTEM, {});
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
    const prevView = st.egressStateView(sid);
    const session = { id: sid, metadata: { egressAuthority: true }, state: t1.state } as never;
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = kernel.applyCompression({
        messages: foldSrc as never,
        state: t1.state,
        config,
        fold: { view: foldSrc as never, config },
        ranges: [{ startRef: "m00001", endRef: "m00003", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    assert.ok(res.fold, "applyCompression exposes the fold declaration");
    return { st, sid, SYSTEM, foldSrc, foldState: res.state, fold: res.fold!, prevView };
}

test("#9647 e2e: the fold of a nonce-booked ledger lands — delta ops are nonce-free at construction, the seam stamps fresh nonces, the tripwire does not fire", { timeout: 60_000 }, () => {
    const { st, sid, SYSTEM, foldSrc, foldState, fold, prevView } = setupReasoning();
    const delta = fold;
    // Precondition: the booked ledger carries nonces (the real turn path stamped
    // them) — and the kernel-facing source does NOT (the strip ran at the source).
    const booked = prevView.filter((r) => r.type !== "system" && (r.rid ?? 0) > 0);
    assert.ok(booked.length > 0, "the turn booked rows");
    for (const r of booked) assert.ok(hasWn(r.bytes), "precondition: booked rows carry _wn");
    assert.ok(!JSON.stringify(foldSrc).includes('"_wn"'), "foldSrc carries no write nonce — the kernel never sees it");
    const rids = reasoningBlankRidsFromRefs(delta.reasoningBlankRefs);
    assert.ok(rids && rids.size > 0, "the blank declaration is present");
    // Op level: EVERY op the delta constructs is nonce-free at construction.
    // Pre-fix, the updated (blanked-reasoning) message carried the booked nonce
    // from the unstripped source into its U bytes.
    const opsB = buildFoldDeltaOps({
        sessionId: sid,
        prev: prevView,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        ridHighWater: st.egressStateMaxRid?.(sid) ?? 0,
    });
    assert.equal(opsB.filter((op) => op.type === "U").length, 1, "exactly one U — the blanked reasoning row (the op that carried the booked nonce pre-fix)");
    for (const op of opsB) {
        if (op.type !== "D") assert.ok(!(op.bytes ?? "").includes('"_wn"'), "the " + op.type + " op is nonce-free at construction");
    }
    // THE booking that used to 500: EgressStateCorruptError "write op rid 5
    // carries the booked write nonce" — the read-back tripwire firing on a
    // legitimate fold. It lands now.
    const postView = recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        systemText: SYSTEM,
        nowMs: 2_000,
        reasoningBlankRids: rids,
        truncatedRids: egressTruncationRids(foldState),
    });
    // Landed: carrier live, retired rids gone, the blanked row converged, and
    // every booked row in the post view carries a nonce (the seam's fresh stamp).
    assert.ok(postView.some((r) => r.type === "acp_summary"), "the carrier lands");
    for (const deletedId of delta.deletedIds) {
        const serverRid = /^r(\d+)$/.exec(deletedId)?.[1];
        if (serverRid) assert.ok(!postView.some((r) => r.rid === Number(serverRid)), "rid " + serverRid + " retired");
    }
    const blanked = postView.find((r) => r.rid === 5);
    assert.ok(blanked, "the reasoning row is live");
    const blankedText = JSON.parse(blanked!.bytes).text as string;
    assert.ok(!blankedText.includes("R".repeat(50)), "the reasoning row converged to the blanked bytes");
    // The RETURNED view is the replayed content — the write seam's doc is
    // explicit: the stamp runs AFTER the replay, "the returned view stays what
    // the batch carried"; the nonce is stamped into the TABLES. Re-read the
    // booked view: every booked row carries a fresh stamp (the tripwire's own
    // write), and the fold's new rows are booked exactly like the turn's.
    const afterView = st.egressStateView(sid);
    const missing = afterView
        .filter((r) => r.type !== "system" && (r.rid ?? 0) > 0 && !hasWn(r.bytes))
        .map((r) => ({ rid: r.rid, type: r.type, msgid: r.msgid, bytes: r.bytes.slice(0, 120) }));
    assert.equal(missing.length, 0, "booked rows without a nonce: " + JSON.stringify(missing));
});
