/**
 * #8970 deferred req booking — the regression suite, written independently
 * for the issue re-review (the abandoned attempts' test file never landed on
 * master and is NOT reused).
 *
 * The ruling (issue #8970 body + the 2026-12-20 update):
 *   - a req is NO LONGER booked at prepare time: the fully-computed batch is
 *     buffered as the session's pending turn and lands in the flow AT
 *     RES-DONE (save()) — req rows first, then the res row, atomically;
 *   - an interrupted turn (no done) books NOTHING: foldEarly/discard drop the
 *     pending; a restart drops the in-memory buffer with the process;
 *   - a resend of the SAME request while the res is not done is rejected
 *     (「不收」, fault egress_resend_in_flight); a DIFFERENT tail passes;
 *   - unbooked messages do not exist (Q1-a): after an interrupt the view
 *     carries no trace of the abandoned turn — the resend books fresh, rids
 *     dense from the stored frontier, no holes from speculative rids.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { createHandoffReply } from "../src/server/handoff-response.ts";
import {
    clearEgressPending,
    findEgressPendingResend,
    migrateEgressPendingForRefold,
    registerEgressPending,
    type EgressPendingTurn,
} from "../src/server/egress-pending.ts";
import { buildAck } from "../src/server/envelope.ts";
import type { Session } from "../src/session.ts";
import type { EgressSourceMsg } from "../src/storage/egress-record.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-deferred-8970-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const LEADING_ACP_TAG_RE = /^\x3cacp\b[^\x3c]*>([^\x3c]*)\x3c\/acp\x3e/;

const M = (id: string, text: string, role = "user"): EgressSourceMsg =>
    ({ id, role, contentType: "text", text }) as EgressSourceMsg;

function makeSession(sid: string): Session {
    return {
        id: sid,
        stats: { requests: 1 },
        metadata: {},
        blockContents: new Map(),
    } as unknown as Session;
}

/** One prepare-phase turn: recordEgressTurn with deferTo — the batch is
 *  buffered, NOTHING lands in the flow, the projected view is returned. */
function prepareTurn(
    st: EgressOpLogStore,
    sid: string,
    conversation: EgressSourceMsg[],
    tailKey: string,
    nowMs: number,
): { handle: EgressPendingTurn; projected: ReturnType<typeof recordEgressTurn> } {
    let handle: EgressPendingTurn | undefined;
    const projected = recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: undefined,
        conversation,
        systemText: "SYS",
        nowMs,
        deferTo: (batch) => {
            handle = registerEgressPending(sid, batch, tailKey);
        },
    }));
    assert.ok(handle !== undefined, "deferTo fired — the batch is buffered as pending");
    return { handle: handle!, projected };
}

test("deferred booking: prepare books nothing; res-done lands req rows then the res row on the speculative rid; the wire tag is byte-identical to the row tag", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s1"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-deferred-8970-main";
    const session = makeSession(sid);

    // ===== prepare: the req batch is buffered, the flow stays EMPTY =====
    const { handle, projected } = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-1", 1000);
    // the projected view (what the outbound rebuild consumes) carries the
    // req rows with their speculative rids...
    assert.deepEqual(projected.map((r) => r.rid), [0, 1, 2], "projected view = system row + the two req rows");
    // ...while the store carries NOTHING (the old immediate path booked here).
    assert.equal(st.egressStateView(sid).length, 0, "prepare booked nothing — the flow is empty until res-done");
    assert.equal(st.egressStateMaxSeq(sid), 0, "no op landed");

    // ===== streaming: mintEarly mints SPECULATIVELY (no orphan row lands) =====
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.append("0", "text", "alpha plus beta");
    const wireTag = reply.mintEarly("0");
    assert.ok(wireTag !== null, "the first text chunk mints the res wire tag");
    assert.equal(handle.resRid, 3, "the speculative res rid = pending frontier (2) + 1");
    assert.equal(st.egressStateView(sid).length, 0, "mintEarly landed NOTHING — the row waits for save()");

    // ===== res done: save() flushes req + res atomically, req rows first =====
    const captureRid = reply.save();
    const view = st.egressStateView(sid);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "the flush landed req rows 0-2, then the res row on rid 3");
    const resRow = view[3];
    assert.equal(resRow.direction, "res", "the res row is direction-res");
    assert.equal(resRow.msgid, "", "orphan rows carry no msgid");
    const resBytes = JSON.parse(resRow.bytes);
    assert.equal(resBytes.id, "r3", "the res row's identity is its rid");
    const rowText: string = resBytes.text;
    const leading = LEADING_ACP_TAG_RE.exec(rowText);
    assert.ok(leading !== null, "the res row carries the record-time acp tag");
    assert.equal(leading[0], wireTag, "the row tag is BYTE-IDENTICAL to the tag already on the wire");
    assert.ok(rowText.endsWith("\nalpha plus beta"), "the full reply text follows the tag");
    // save() returns the first text part's rid — the speculative rid minted
    // at the first chunk (the citation the wire tag points at).
    assert.equal(captureRid, 3, "save() returns the first text rid = the speculative rid");

    // the turn is settled: the pending is gone, the same tail is no longer
    // in flight (a resend would be allowed and book fresh).
    assert.equal(findEgressPendingResend(sid, "tail-1"), false, "after done the same tail is no longer in flight");

    store.closeQuietly();
});

test("不收: the matcher flags an identical in-flight request; a different tail passes; after done the same tail passes and re-binds", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s2"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-deferred-8970-resend";
    const session = makeSession(sid);

    // ===== while turn 1 is in flight =====
    const t1 = prepareTurn(st, sid, [M("m1", "alpha")], "tail-1", 1000);
    assert.equal(findEgressPendingResend(sid, "tail-1"), true, "the same tail while in flight = a resend");
    assert.equal(findEgressPendingResend(sid, "tail-2"), false, "a different tail is a new turn, not a resend");

    // ===== turn 1 reaches res-done =====
    const reply = createHandoffReply(session, () => true, "openai", t1.handle);
    reply.append("0", "text", "alpha answer");
    assert.ok(reply.mintEarly("0") !== null);
    reply.save();
    assert.equal(findEgressPendingResend(sid, "tail-1"), false, "after done the same tail is no longer in flight");

    // ===== after done the tail is free again: a resend is allowed (and the
    // in-flight matcher only ever guards the CURRENT turn's window) =====
    const t2 = prepareTurn(st, sid, [M("m1", "gamma")], "tail-2", 2000);
    assert.equal(findEgressPendingResend(sid, "tail-1"), false, "the old tail stays free");
    assert.equal(findEgressPendingResend(sid, "tail-2"), true, "the NEW turn is in flight — its own tail is guarded now");
    assert.deepEqual(t2.projected.map((r) => r.rid as number).sort((x, y) => x - y), [0, 1, 2, 3], "a genuinely new message enters fresh above the frontier (rid 3; the old rows stay — the upsert emits no D)");
    const reply2 = createHandoffReply(session, () => true, "openai", t2.handle);
    reply2.append("0", "text", "gamma answer");
    const tag2 = reply2.mintEarly("0");
    assert.equal(t2.handle.resRid, 4, "the new turn's speculative rid sits above the new frontier (3)");
    reply2.save();
    assert.deepEqual(st.egressStateView(sid).map((r) => r.rid as number).sort((x, y) => x - y), [0, 1, 2, 3, 4], "the new turn landed req (rid 3) + res (rid 4)");
    assert.ok(tag2 !== null, "the new turn minted its tag");

    store.closeQuietly();
});

test("interrupt books nothing: foldEarly drops the pending, the flow keeps no trace, the resend is allowed and books fresh (Q1-a: unbooked = nonexistent)", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s3"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-deferred-8970-interrupt";
    const session = makeSession(sid);

    const { handle } = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-1", 1000);
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.append("0", "text", "partial answer");
    const wireTag = reply.mintEarly("0");
    assert.ok(wireTag !== null, "the speculative tag minted before the interrupt");

    // ===== the turn is interrupted (abort / upstream error): no done =====
    reply.foldEarly();
    assert.equal(st.egressStateView(sid).length, 0, "the interrupted turn booked NOTHING — the flow is empty");
    assert.equal(st.egressStateMaxSeq(sid), 0, "no op landed for the interrupted turn");
    assert.equal(findEgressPendingResend(sid, "tail-1"), false, "foldEarly dropped the pending — after the interrupt the same tail is no longer in flight, the resend is allowed");

    // ===== Q1-a: the client resends; the fresh turn books normally =====
    const { handle: handle2 } = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-1", 2000);
    const reply2 = createHandoffReply(session, () => true, "openai", handle2);
    reply2.append("0", "text", "partial answer");
    const wireTag2 = reply2.mintEarly("0");
    assert.equal(handle2.resRid, 3, "the fresh turn's speculative rid restarts from the stored frontier — the abandoned rid 3 left NO hole");
    reply2.save();
    const view = st.egressStateView(sid);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "the resend booked fresh, rids dense from the frontier");
    assert.ok(wireTag2 !== null, "the fresh turn minted its own tag");
    assert.equal(view[3].direction, "res", "the fresh turn's res row landed");

    store.closeQuietly();
});

test("CAS loser books neither req nor res: two concurrent turns, one flush winner, the loser's save() suppresses the whole turn", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s4"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-deferred-8970-cas";
    const sessionA = makeSession(sid);
    const sessionB = makeSession(sid);

    // two turns in flight on one session (different tails — subagents,
    // title-gen, a client retry with a mutated body): both buffer their
    // batches against the SAME empty view.
    const a = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-A", 1000);
    const b = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-B", 1000);
    assert.equal(findEgressPendingResend(sid, "tail-A"), true);
    assert.equal(findEgressPendingResend(sid, "tail-B"), true);

    const replyA = createHandoffReply(sessionA, () => true, "openai", a.handle);
    const replyB = createHandoffReply(sessionB, () => true, "openai", b.handle);
    replyA.append("0", "text", "A answer");
    replyB.append("0", "text", "B answer");
    const tagA = replyA.mintEarly("0");
    const tagB = replyB.mintEarly("0");
    assert.ok(tagA !== null && tagB !== null);
    assert.equal(a.handle.resRid, 3, "A minted against the empty store");
    assert.equal(b.handle.resRid, 3, "B minted against the same empty store — overlapping speculative rids are fine, only ONE flush can win the CAS");

    // A reaches res-done first and wins the flush.
    replyA.save();
    assert.deepEqual(st.egressStateView(sid).map((r) => r.rid), [0, 1, 2, 3], "A's turn landed fully");

    // B's flush is stale (A appended): the WHOLE turn is suppressed — no req
    // rows, no res row. The wire tag B already sent dangles; the client's
    // echo re-record on the next turn is the existing self-heal class.
    replyB.save();
    const view = st.egressStateView(sid);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "B landed NOTHING — the CAS loser's res is never booked alone");
    assert.equal(view.filter((r) => r.direction === "res").length, 1, "exactly one res row exists (A's)");

    store.closeQuietly();
});

test("HIGH-2: an interrupted turn's foldEarly never overwrites a concurrent turn's booked res row on the same speculative rid", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s-high2"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-deferred-8970-high2";
    const sessionA = makeSession(sid);
    const sessionB = makeSession(sid);

    // Two turns in flight on one session, both buffered against the SAME empty
    // view -> both mint the SAME speculative res rid (pending frontier 2 + 1 = 3).
    const a = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-A", 1000);
    const b = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-B", 1000);

    const replyA = createHandoffReply(sessionA, () => true, "openai", a.handle);
    const replyB = createHandoffReply(sessionB, () => true, "openai", b.handle);
    replyA.append("0", "text", "A partial");
    replyB.append("0", "text", "B answer");

    // A mints FIRST (store still empty) -> A's earlyRid = 3.
    const tagA = replyA.mintEarly("0");
    assert.equal(a.handle.resRid, 3, "A minted the speculative rid 3 against the empty store");
    // B mints against the same empty store, then reaches res-done and books.
    const tagB = replyB.mintEarly("0");
    assert.equal(b.handle.resRid, 3, "B minted the same speculative rid 3 - overlapping rids are the documented safe class");
    replyB.save();
    assert.deepEqual(st.egressStateView(sid).map((r) => r.rid), [0, 1, 2, 3], "B's turn landed fully");
    const bResText = JSON.parse(st.egressStateView(sid)[3].bytes).text;
    assert.ok(bResText.endsWith("B answer"), "B's res row carries B's answer");
    const seqAfterB = st.egressStateMaxSeq(sid);

    // A is interrupted. foldEarly must NOT fold A's partial text into the row
    // that now belongs to B (rid 3).
    replyA.foldEarly();

    // The fix: deferredMint stays true -> foldEarlyIntoRow no-ops -> B's booked
    // row is untouched and no U op is appended. (Pre-fix: foldEarly cleared the
    // pending, reset deferredMint, and updateEgressOrphanRowBytes overwrote B's
    // row with A's partial text plus a spurious U op.)
    const view = st.egressStateView(sid);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "no new rows - A's fold landed nothing");
    assert.equal(st.egressStateMaxSeq(sid), seqAfterB, "no U op appended - A's foldEarly was a no-op");
    assert.equal(JSON.parse(view[3].bytes).text, bResText, "B's res row text is UNCHANGED - A did not overwrite it");
    assert.equal(view.filter((r) => r.direction === "res").length, 1, "exactly one res row exists (B's)");
    assert.ok(tagA !== null && tagB !== null, "both turns minted a wire tag");

    store.closeQuietly();
});

test("ISSUE-1: a hard fault after the pending is registered clears it - the same tail is not zombie-blocked and a retry books fresh", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s-issue1"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-deferred-8970-issue1";

    // A turn registers its pending during prepare...
    const a = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-ISSUE1", 1000);
    assert.equal(findEgressPendingResend(sid, "tail-ISSUE1"), true, "the tail is in flight while prepare holds the pending");

    // ...then the kernel section throws a hard fault (a downstream reject that
    // propagates out of prepare). The prepare catch discards the pending
    // (review ISSUE-1) so the dead attempt cannot zombie-block the tail. Model
    // exactly that cleanup here.
    clearEgressPending(a.handle);
    assert.equal(findEgressPendingResend(sid, "tail-ISSUE1"), false, "the cleared tail is no longer in flight - no zombie 400 on retry");

    // The client's retry of the SAME tail is allowed and books fully on res-done.
    const b = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-ISSUE1", 2000);
    const session = makeSession(sid);
    const reply = createHandoffReply(session, () => true, "openai", b.handle);
    reply.append("0", "text", "alpha plus beta");
    reply.mintEarly("0");
    reply.save();
    assert.deepEqual(st.egressStateView(sid).map((r) => r.rid), [0, 1, 2, 3], "the retry booked fully - the zombie never blocked it");

    store.closeQuietly();
});

test("fold turns are never deferred: the compress fold's booking is not rollbackable", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s5"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-deferred-8970-fold";

    let deferFired = false;
    const view = recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: undefined,
        conversation: [M("m1", "alpha")],
        systemText: "SYS",
        nowMs: 1000,
        fold: true,
        deferTo: () => { deferFired = true; },
    }));
    assert.equal(deferFired, false, "fold:true never defers — the compression already happened");
    assert.ok(view.length > 0, "the fold booked immediately");
    assert.ok(st.egressStateMaxSeq(sid) > 0, "the flow carries the fold's ops");

    store.closeQuietly();
});

test("discard drops the pending like foldEarly (the oversized-reply abandonment path)", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s6"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-deferred-8970-discard";
    const session = makeSession(sid);

    const { handle } = prepareTurn(st, sid, [M("m1", "alpha")], "tail-1", 1000);
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.append("0", "text", "x");
    assert.ok(reply.mintEarly("0") !== null);
    reply.discard();
    assert.equal(st.egressStateView(sid).length, 0, "a discarded turn booked nothing");
    assert.equal(findEgressPendingResend(sid, "tail-1"), false, "discard dropped the pending — the resend is allowed after the discard");

    store.closeQuietly();
});

test("overflow refold migrates the pending in place (review HIGH-1): the reply's original handle stays valid, the REFOLDED batch is what books, the session carries exactly one pending", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s7"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-deferred-8970-refold";
    const session = makeSession(sid);

    // ===== first prepare: the batch is buffered (nothing landed) =====
    const { handle } = prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta-original")], "tail-r", 1000);
    assert.equal(st.egressStateView(sid).length, 0, "prepare booked nothing");

    // ===== overflow refold (#1195): the SAME round is re-prepared with the
    // SAME tailKey (isReprepare only skips the in-flight matcher). deferTo
    // MIGRATES the pending in place — same handle object, refolded batch. =====
    let migratedSeen: EgressPendingTurn | undefined;
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: undefined,
        conversation: [M("m1", "alpha"), M("m2", "beta-refolded")],
        systemText: "SYS",
        nowMs: 2000,
        deferTo: (batch) => {
            const migrated = migrateEgressPendingForRefold(sid, "tail-r", batch);
            assert.ok(migrated !== undefined, "the same-tail refold migrates the existing pending");
            assert.equal(migrated, handle, "the handle object is the SAME — the reply needs no re-wiring");
            migratedSeen = migrated;
        },
    }));
    assert.equal(migratedSeen, handle, "migration returned the original handle");
    // the session still carries exactly the one pending (no eviction, no leak)
    assert.equal(findEgressPendingResend(sid, "tail-r"), true, "the migrated pending is still in flight on the same tail");

    // ===== the reply (built from the ORIGINAL handle) mints and saves =====
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.append("0", "text", "alpha plus beta");
    const wireTag = reply.mintEarly("0");
    assert.ok(wireTag !== null, "the first text chunk mints the res wire tag");
    assert.equal(handle.resRid, 3, "the speculative res rid = pending frontier (2) + 1");
    const captureRid = reply.save();
    const view = st.egressStateView(sid);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "the flush landed req rows 0-2, then the res row on rid 3");
    const texts = view.map((r) => { try { return JSON.parse(r.bytes).text ?? ""; } catch { return ""; } });
    assert.ok(texts[2].includes("beta-refolded"), "the REFOLDED req content is what booked");
    assert.ok(!texts.some((t) => t.includes("beta-original")), "the superseded original batch did not book");
    const resLeading = LEADING_ACP_TAG_RE.exec(texts[3]);
    assert.ok(resLeading !== null, "the res row carries the record-time acp tag");
    assert.equal(resLeading[0], wireTag, "the row tag is byte-identical to the wire tag");
    assert.equal(captureRid, 3, "save() returns the first text rid = the speculative rid");
    // the turn is settled: the same tail is no longer in flight
    assert.equal(findEgressPendingResend(sid, "tail-r"), false, "after done the same tail is no longer in flight");

    store.closeQuietly();
});

test("TOCTOU net: a true concurrent same-tail register evicts the stale pending — the old handle dies silently, the latest attempt books", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s8"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-deferred-8970-toctou";
    const session = makeSession(sid);

    // two same-tail registers: the second slipped through the prepare-top
    // matcher's TOCTOU window (the lock normally serialises prepares, so this
    // is the safety net, not the normal path)
    const t1 = prepareTurn(st, sid, [M("m1", "alpha")], "tail-x", 1000);
    const t2 = prepareTurn(st, sid, [M("m1", "alpha")], "tail-x", 1001);
    assert.notEqual(t1.handle, t2.handle, "the second register produced a fresh handle");

    // the stale attempt's reply suppresses itself: its handle is dead
    const reply1 = createHandoffReply(session, () => true, "openai", t1.handle);
    reply1.append("0", "text", "alpha");
    assert.equal(reply1.save(), null, "the evicted attempt books nothing (pending lost → suppressed)");
    assert.equal(st.egressStateView(sid).length, 0, "the evicted attempt's save landed nothing");

    // the latest attempt books normally
    const reply2 = createHandoffReply(session, () => true, "openai", t2.handle);
    reply2.append("0", "text", "alpha done");
    const wireTag = reply2.mintEarly("0");
    assert.ok(wireTag !== null, "the latest attempt still mints");
    const captureRid = reply2.save();
    const view = st.egressStateView(sid);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2], "the latest attempt landed req + res");
    assert.equal(view[2].direction, "res", "the res row landed");
    assert.equal(captureRid, 2, "save() returns the speculative res rid");

    store.closeQuietly();
});

test("finalizeStream settles unhooked lanes: done books the req batch alone (raw passthrough captures no res); not-done drops the pending and books nothing", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s9"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-deferred-8970-finalize";
    const session = makeSession(sid);

    // ===== done=true: the req batch books (system + req), no res row =====
    const t1 = prepareTurn(st, sid, [M("m1", "alpha")], "tail-f1", 1000);
    const reply1 = createHandoffReply(session, () => true, "openai", t1.handle);
    reply1.finalizeStream(true);
    const view1 = st.egressStateView(sid);
    assert.deepEqual(view1.map((r) => r.rid), [0, 1], "system + req row booked, no res row (raw passthrough captures none)");
    assert.equal(view1[1].direction, "req", "the req row landed");
    assert.equal(findEgressPendingResend(sid, "tail-f1"), false, "the pending was taken — the tail is no longer in flight");

    // ===== done=false: the pending is dropped, nothing books (no done, no book) =====
    const t2 = prepareTurn(st, sid, [M("m1", "beta")], "tail-f2", 2000);
    const reply2 = createHandoffReply(session, () => true, "openai", t2.handle);
    reply2.append("0", "text", "beta partial");
    reply2.finalizeStream(false);
    assert.equal(findEgressPendingResend(sid, "tail-f2"), false, "the pending was dropped");
    const view2 = st.egressStateView(sid);
    assert.equal(view2.length, 2, "the view is unchanged — the dropped turn left no trace");
    const texts2 = view2.map((r) => { try { return JSON.parse(r.bytes).text ?? ""; } catch { return ""; } });
    assert.ok(!texts2.some((t) => t.includes("beta")), "the dropped turn's content never booked");

    store.closeQuietly();
});

test("buildAck advances to the pending frontier while the turn is unbooked - the deferred ack cannot stall (#8970 G-2)", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s-ack"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-ack-8970";

    // Empty live view, nothing pending: no ack owed yet.
    assert.equal(buildAck(sid, undefined), undefined, "empty view + no pending -> no ack");

    // A deferred turn buffers req rows WITHOUT booking them - the live view is
    // still EMPTY at prepare time (the point of #8970). Master booked at prepare
    // time, so its view was never empty here.
    prepareTurn(st, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-ack", 1000);
    assert.equal(st.egressStateView(sid).length, 0, "still unbooked at prepare time");

    // Without the pending term the ack could never advance past the empty view
    // base 0 - the stale-anchor stall (#7658 T9) this pending-aware buildAck
    // prevents. The batch last req rid is 2, so the ack names it.
    assert.equal(buildAck(sid, 2), "2", "ack advances to the pending frontier");

    // Parity: once booked (res-done flush / an envelope turn), the ack tracks the
    // live view with NO pending term - identical to the master immediate-booking ack.
    recordEgressTurn(planEgressTurn({
        store: st, sessionId: sid, prev: undefined,
        conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "SYS", nowMs: 2000,
    }));
    assert.equal(st.egressStateView(sid).length, 3, "the turn is booked now");
    assert.equal(buildAck(sid, undefined), "2", "after booking, the ack tracks the live view (master parity)");

    store.closeQuietly();
});