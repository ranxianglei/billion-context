/** #9606 — a PURE RESEND (the client re-sent the history verbatim, zero fresh
 * rows) is a NO-OP in the record leg. The MISALIGNED shape it used to be
 * conflated with (interleaved pairing, #8966) is now a loud reject: #9607
 * turns it into an explicit EgressAuthorityRejectError at the pairing loop.
 *
 * The authority seam reported ONE -1 for two different shapes: "no fresh rows"
 * (a pure resend — nothing new to record) and "pairing misaligned" (a real
 * fault the lane must not guess past). Both flowed into the full-view record
 * leg, where the frozen full-duplicate assertion (#9590) faults the resend's
 * re-declared rids — an armed pure resend 500'd instead of being the no-op it
 * is. The fix (#9606) removes the SOURCE of the full write: resolveEgressAuthority
 * now marks the zero-fresh-rows outcome (pureResend), and recordEgressLaneTurn
 * — the single record-leg choke point every lane goes through — returns null on
 * it, like the #7574 gate. The frozen assertion itself is UNTOUCHED
 * (#9590/#9591): the gate stays, the full write never reaches it.
 *
 * Pinned at both layers the fix touches:
 *  1. resolveEgressAuthority sets pureResend ONLY on the zero-fresh-rows swap
 *     outcome; the interleaved shape no longer reaches this layer at all —
 *     #9607 made it throw EgressAuthorityRejectError in the pairing loop.
 *  2. recordEgressLaneTurn lands ZERO ops on a pureResend outcome (view
 *     byte-identical, no pending batch booked), while a turn with fresh rows
 *     still records — the skip is surgical, not a new full-path bypass. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead, type EgressViewRow } from "../src/storage/egress-state.ts";
import { resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import { recordEgressLaneTurn, serveFromLedger } from "../src/server/core-pipeline.ts";
import { EgressAuthorityRejectError, type EgressOpLogStore } from "../src/storage/egress-record.ts";

const quiet = () => {};

type Db = ReturnType<typeof openSqliteDatabase>["db"];

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-pure-resend-9606-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateMaxSeq: (sid) => (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateMaxRid: (sid) => (db.prepare("SELECT COALESCE(MAX(rid), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
    };
    return { db, store, dir };
}

function message(id: string, role: BiliMessage["role"], contentType: string, text: string): BiliMessage {
    return { id, role, contentType, text } as BiliMessage;
}

function readFlow(db: Db, sessionId: string) {
    return db.prepare("SELECT op_seq, row_type, rid, msgid, part_num AS partNum, type, payload FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sessionId) as Array<{
        op_seq: number; row_type: "I" | "D" | "U"; rid: number | null; msgid: string | null; partNum: number | null; type: string | null; payload: string;
    }>;
}

function readState(db: Db, sessionId: string): EgressViewRow[] {
    return db.prepare("SELECT rid, msgid, part_num AS partNum, pos, tokens, type, role, bytes FROM egress_state WHERE session_id = ? ORDER BY pos").all(sessionId) as EgressViewRow[];
}

/** Drive the record leg exactly the way lane-run.ts:421 composes it: the
 *  outcome from resolveEgressAuthority in, recordEgressLaneTurn out. */
function recordViaChokepoint(args: {
    store: EgressOpLogStore;
    sessionId: string;
    session: Session;
    log: Parameters<typeof recordEgressLaneTurn>[0]["log"];
    outcome: ReturnType<typeof resolveEgressAuthority>;
    swapApplied: boolean;
    deferTo?: Parameters<typeof recordEgressLaneTurn>[0]["deferTo"];
}) {
    return recordEgressLaneTurn({
        st: args.store,
        sessionId: args.sessionId,
        session: args.session,
        log: args.log,
        egressAuth: args.outcome,
        egressArmed: true,
        egressSwapApplied: args.swapApplied,
        incrementalResend: false,
        conversation: args.outcome.recordCore ?? [],
        systemText: "sys",
        systemInput: "",
        deferTo: args.deferTo ?? quiet,
    });
}

/** Production defers the batch as the session's pending turn and flushes it to
 *  the flow at res-done (save()). The test simulates that flush immediately, so
 *  the batch lands right away — the same end state, minus the HTTP round-trip. */
function flushDefer(store: EgressOpLogStore, sessionId: string) {
    return (batch: Parameters<NonNullable<Parameters<typeof recordEgressLaneTurn>[0]["deferTo"]>>[0]): void => {
        // The production flush (appendEgressTurnBatch, egress-record.ts:1905) resolves
        // an undefined baseSeq to the flow's current max seq — same here.
        store.egressAppendTurn(sessionId, batch.ops, batch.baseSeq ?? store.egressStateMaxSeq(sessionId), batch.nowMs);
    };
}

test("pure resend is marked; a misaligned resend is a loud reject (#9606/#9607)", () => {
    const H = open();
    const sessionId = "authority-9606";
    // syncCarrierRidsFromLedger (run after every successful record) reads
    // session.state.blocks / .messageRefs.byRaw — the fake needs the empty shape.
    const session = { metadata: {}, state: { blocks: [], messageRefs: { byRaw: new Map() } } } as unknown as Session;
    try {
        // Bootstrap: a two-row history (one user, one assistant reply).
        const u1 = message("m1", "user", "text", "hello");
        const a1 = message("h_a1", "assistant", "text", "hi");
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [u1, a1], log: quiet, armed: true });
        assert.ok(recordViaChokepoint({ store: H.store, sessionId, session, log: quiet, outcome: bootstrap, swapApplied: false, deferTo: flushDefer(H.store, sessionId) }) !== null,
            "bootstrap records the conversation");

        // 1. PURE RESEND — every row pairs, nothing fresh: tailFrom stays -1,
        //    and the outcome is marked pureResend (the no-op signal).
        const resend = resolveEgressAuthority({ session, st: H.store, sessionId, core: [u1, a1], log: quiet, armed: true });
        assert.ok(resend.swappedCore !== null, "the resend swaps in the ledger bytes");
        assert.equal(resend.tailFrom, -1, "a pure resend reports tailFrom -1");
        assert.equal(resend.pureResend, true, "zero fresh rows => pureResend");

        // 2. APPEND — a fresh tail: tailFrom points at it, NOT a pure resend.
        const fresh = message("m2", "user", "text", "world");
        const append = resolveEgressAuthority({ session, st: H.store, sessionId, core: [u1, a1, fresh], log: quiet, armed: true });
        assert.equal(append.tailFrom, 2, "the fresh tail is found at its index");
        assert.equal(append.pureResend, false, "an append is not a pure resend");

        // 3. MISALIGNED — a paired row AFTER a fresh row (#9607's shape): no
        //    longer a second flavor of -1. #9607 turns it into an explicit
        //    EgressAuthorityRejectError at the pairing loop — the turn fails
        //    loudly and the ledger is NOT advanced (no silent full rewrite).
        assert.throws(
            () => resolveEgressAuthority({ session, st: H.store, sessionId, core: [u1, fresh, a1], log: quiet, armed: true }),
            (err: unknown) => err instanceof EgressAuthorityRejectError,
            "a misaligned resend throws EgressAuthorityRejectError (#9607)",
        );
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("the record leg is a no-op on a pure resend: zero ops, view byte-identical, turn still served (#9606)", () => {
    const H = open();
    const sessionId = "chokepoint-9606";
    // syncCarrierRidsFromLedger (run after every successful record) reads
    // session.state.blocks / .messageRefs.byRaw — the fake needs the empty shape.
    const session = { metadata: {}, state: { blocks: [], messageRefs: { byRaw: new Map() } } } as unknown as Session;
    try {
        const u1 = message("m1", "user", "text", "hello");
        const a1 = message("h_a1", "assistant", "text", "hi");
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [u1, a1], log: quiet, armed: true });
        assert.ok(recordViaChokepoint({ store: H.store, sessionId, session, log: quiet, outcome: bootstrap, swapApplied: false, deferTo: flushDefer(H.store, sessionId) }) !== null,
            "bootstrap records the conversation");
        const opsAfterBootstrap = readFlow(H.db, sessionId).length;
        const viewAfterBootstrap = JSON.stringify(readState(H.db, sessionId));

        // The pure resend: same history, zero fresh rows.
        const resend = resolveEgressAuthority({ session, st: H.store, sessionId, core: [u1, a1], log: quiet, armed: true });
        assert.equal(resend.pureResend, true, "precondition: the outcome is a pure resend");
        const lines: string[] = [];
        let deferCalled = false;
        const recorded = recordViaChokepoint({
            store: H.store, sessionId, session,
            log: (level: string, msg: string) => { lines.push(level + ":" + msg); },
            outcome: resend,
            swapApplied: true,
            deferTo: () => { deferCalled = true; },
        });
        assert.equal(recorded, null, "the record leg is a no-op — nothing booked");
        assert.equal(readFlow(H.db, sessionId).length, opsAfterBootstrap, "zero new ops landed");
        assert.equal(JSON.stringify(readState(H.db, sessionId)), viewAfterBootstrap, "the view is byte-identical");
        assert.equal(deferCalled, false, "no pending batch is booked for a pure resend");
        assert.ok(lines.some((l) => /pure resend/.test(l)), "the no-op is logged, not silent");

        // The turn is still SERVED: an unrecorded turn falls back to the kernel
        // output (serveFromLedger returns null — the #7574 precedent), it does
        // not fault.
        assert.equal(serveFromLedger(recorded, true, true), null, "serveFromLedger hands the lane its own core — no fault");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("the skip is surgical: a turn with fresh rows still records through the choke point (#9606)", () => {
    const H = open();
    const sessionId = "no-overskip-9606";
    // syncCarrierRidsFromLedger (run after every successful record) reads
    // session.state.blocks / .messageRefs.byRaw — the fake needs the empty shape.
    const session = { metadata: {}, state: { blocks: [], messageRefs: { byRaw: new Map() } } } as unknown as Session;
    try {
        const u1 = message("m1", "user", "text", "hello");
        const a1 = message("h_a1", "assistant", "text", "hi");
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [u1, a1], log: quiet, armed: true });
        assert.ok(recordViaChokepoint({ store: H.store, sessionId, session, log: quiet, outcome: bootstrap, swapApplied: false, deferTo: flushDefer(H.store, sessionId) }) !== null,
            "bootstrap records the conversation");
        const opsAfterBootstrap = readFlow(H.db, sessionId).length;

        // A fresh-rows-only turn (nothing re-declared): pureResend is false, so
        // the choke point must NOT skip — the fresh row lands as an insert.
        const u2 = message("m2", "user", "text", "world");
        const append = resolveEgressAuthority({ session, st: H.store, sessionId, core: [u2], log: quiet, armed: true });
        assert.equal(append.pureResend, false, "precondition: fresh rows => not a pure resend");
        const recorded = recordViaChokepoint({ store: H.store, sessionId, session, log: quiet, outcome: append, swapApplied: true, deferTo: flushDefer(H.store, sessionId) });
        assert.ok(recorded !== null, "a non-pure-resend turn records");
        const newOps = readFlow(H.db, sessionId).slice(opsAfterBootstrap);
        assert.equal(newOps.length, 1, "exactly one op landed");
        assert.equal(newOps[0].row_type, "I", "the fresh row is an insert");
        assert.equal(newOps[0].msgid, "m2", "the insert is the fresh row");
        assert.ok(readState(H.db, sessionId).some((r) => /world/.test(String(r.bytes))), "the fresh row is live in the ledger");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
