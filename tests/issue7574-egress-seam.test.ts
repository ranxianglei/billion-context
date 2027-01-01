// #7574 (review of PR #6785), the authority seam between the lanes and the
// outbound op log — checked against an in-memory store so every branch can be
// reached:
//   - a session whose log is the authority and is unreadable fails at once
//     and is remembered (latched): the next request must NOT scan the log
//     again (it used to replay up to 17 points on every request);
//   - after the operator resets the log the latch clears and the session
//     bootstraps again;
//   - a session that is NOT on the log (plain proxy, or a plugin turn without
//     a pin) is served normally when the log is unreadable — before, it was
//     failed with 500 on three of the four wires;
//   - a turn that lost the race against another request on the same session
//     throws loudly (rule 0, 2026-12-22: the warn-and-skip "served, not
//     recorded, not failed" contract is retired);
//   - one arming rule for all four lanes.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { EgressConcurrentWriteError, EgressStateCorruptError, egressReplay, type EgressOp, type EgressViewRow } from "../src/storage/egress-state.ts";
import { EgressAuthorityRejectError, EgressInvariantFaultError, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressAuthorityArmed, egressTinyBudget, recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";

// The record step in the shape the LANES use it (post-#8312: the lanes call
// recordEgressTurnSafely inline with the kernel's output). The old
// recordAuthorityTurn wrapper was test-only dead code and was removed; these
// tests pin the same contract through the production call itself: the
// outcome's recordCore IS the conversation, an empty base means undefined
// prev, recordCore null means the lane skips the record entirely.
function recordOutcome(
    st: EgressOpLogStore,
    sessionId: string,
    outcome: EgressAuthorityOutcome,
    log: (level: string, msg: string) => void,
    flags: { armed?: boolean; reanchor?: boolean } = {},
): EgressViewRow[] | null {
    if (outcome.recordCore === null) return null;
    return recordEgressTurnSafely(st, sessionId, {
        prev: outcome.base.length > 0 ? outcome.base : undefined,
        baseSeq: outcome.baseSeq,
        conversation: outcome.recordCore,
        systemText: "sys",
        log,
        ...flags,
    });
}


process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

class MemStore implements EgressOpLogStore {
    unreadable = false;
    race = false;
    rows: EgressViewRow[] = [];
    seq = 0;
    reads = 0;
    scans = 0;
    walks = 0;
    truncations = 0;
    egressAppendTurn(sessionId: string, ops: EgressOp[], baseSeq: number): EgressViewRow[] {
        if (this.race) throw new EgressConcurrentWriteError(sessionId, baseSeq, baseSeq + 2);
        this.seq += ops.length;
        this.rows = egressReplay(this.rows, ops, sessionId);
        return this.rows;
    }
    egressStateView(): EgressViewRow[] {
        this.reads++;
        if (this.unreadable) throw new EgressStateCorruptError("s", "payload at op_seq=3 is not an object");
        return this.rows;
    }
    egressStateViewAt(): EgressViewRow[] {
        this.scans++;
        throw new EgressStateCorruptError("s", "payload at op_seq=3 is not an object");
    }
    egressFlowWalkBack(): { seq: number; view: EgressViewRow[] } | null {
        this.walks++;
        throw new EgressStateCorruptError("s", "payload at op_seq=3 is not an object");
    }
    egressStateMaxSeq(): number {
        return this.unreadable ? 3 : this.seq;
    }
    egressStateTruncateAfter(): number {
        this.truncations++;
        return 0;
    }
}

const M = (id: string, text: string): BiliMessage => ({ id, role: "user", contentType: "text", text });
const CORE = [M("a", "1"), M("b", "2"), M("c", "3")];

test("an authority session with an unreadable log fails at once, is remembered, and starts over after a reset", () => {
    const st = new MemStore();
    st.unreadable = true;
    const session = { metadata: {} } as Session;
    const lines: string[] = [];
    const log = (_lvl: string, m: string) => { lines.push(m); };

    // 1. the log cannot be read anywhere: the turn fails (ruling 7439-5 kept)
    assert.throws(
        () => resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: true }),
        (e: unknown) => e instanceof EgressAuthorityRejectError && /no healthy op-log point/.test(e.message),
    );
    assert.equal(session.metadata["egressFlowUnreadable"], true, "the session is latched");
    assert.equal(session.metadata["egressAuthority"], undefined, "a session that never reached a healthy point is not marked as the authority");
    const readsAfterFailure = st.reads;
    assert.ok(readsAfterFailure > 0, "the first failure attempted to read the log before latching");

    // 2. the next request fails again WITHOUT touching the log
    assert.throws(() => resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: true }), EgressAuthorityRejectError);
    assert.equal(st.reads, readsAfterFailure, "no read — the latch short-circuits before the log");

    // 3. the operator resets the log: the latch clears and the session bootstraps again
    st.unreadable = false;
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: true });
    assert.deepEqual(out, { base: [], baseSeq: 0, bootstrapping: true, swappedCore: null, recordCore: CORE });
    assert.equal(session.metadata["egressFlowUnreadable"], undefined, "latch cleared");
    assert.ok(lines.some((l) => l.includes("op log was reset")), `the reset is logged (log: ${lines.slice(-3).join(" | ")})`);
    recordOutcome(st, "s", out, log);
    assert.deepEqual(st.rows.map((r) => r.msgid), ["egress-system", "a", "b", "c"], "the bootstrap turn records the client's conversation");
    assert.equal(session.metadata["egressAuthority"], true, "the session is the authority from its first healthy point on");
});

test("a session that is not on the log keeps working when the log is unreadable", () => {
    const st = new MemStore();
    st.unreadable = true;
    const session = { metadata: {} } as Session;
    const lines: string[] = [];
    const log = (_lvl: string, m: string) => { lines.push(m); };
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: false });
    assert.deepEqual(out, { base: [], baseSeq: 0, bootstrapping: false, swappedCore: null, recordCore: null });
    assert.equal(session.metadata["egressFlowUnreadable"], undefined, "a record-only session is never latched");
    assert.equal(st.reads, 1, "the damaged log is opened exactly once — enough to know it cannot be used");
    assert.equal(st.scans, 0, "no per-point scans");
    assert.equal(st.walks, 0, "no walk-back: a mirror log is never repaired by deleting rows");
    assert.equal(st.truncations, 0, "nothing was deleted");
    assert.ok(lines.some((l) => l.includes("turn not recorded")), `the skip is logged (log: ${lines.slice(-3).join(" | ")})`);
});

test("a healthy log + a session that is not on it: the turn is NOT recorded (#9704), the outbound is the lane's own", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const quiet = () => undefined;
    // the operator reset the log while the session was not loaded: no rows, no latch to clear
    session.metadata["egressFlowUnreadable"] = true;
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log: quiet, armed: false });
    assert.equal(session.metadata["egressFlowUnreadable"], undefined, "a latch without a log is stale");
    assert.equal(out.swappedCore, null, "no swap — the client's bytes stay the lane's input");
    // #9704: record-only turns are retired — an unarmed turn (internal
    // fallback lane) is served but never recorded.
    assert.equal(out.recordCore, null, "unarmed — nothing is recorded (#9704)");
    assert.equal(recordOutcome(st, "s", out, quiet), null, "the record step is skipped entirely");
    assert.deepEqual(st.rows, [], "the ledger stays empty");
});

test("another request on the same session recorded first: this turn throws loudly instead of being silently skipped (rule 0, 2026-12-22)", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const quiet = () => undefined;
    recordOutcome(st, "s", resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log: quiet, armed: true }), quiet);
    // turn 2 started from turn 1's view, but another request wrote in between
    st.race = true;
    const next = [...CORE, M("d", "4")];
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: next, log: quiet, armed: true });
    assert.deepEqual(out.swappedCore?.map((m) => m.id), ["a", "b", "c", "d"], "the three known rows come from the log, the new one from the client");
    assert.equal(out.swappedCore?.[3], next[3], "the new message is the client's object, untouched");
    // rule 0 (2026-12-22): losing the record race is now a LOUD failure —
    // recordEgressTurnSafely rethrows EgressConcurrentWriteError instead of
    // warn-and-skip (return null). The old "served, not recorded, not failed"
    // contract is retired.
    assert.throws(
        () => recordOutcome(st, "s", out, quiet),
        (err: unknown) => err instanceof EgressConcurrentWriteError,
    );
    assert.equal(st.rows.length, 4, "nothing was written on top of the other request's turn");
});

test("one arming rule for all four lanes: plane on, not a side request, not an internal fallback", () => {
    // #8964: one egress authority seam for the plugin AND proxy conversation
    // lanes alike — a turn arms when the plane is on, it is not a side request,
    // and it is NOT an internal fallback lane. Full→delta (server-side record +
    // swap) now happens for plugin AND proxy; the #8880 "idless/proxy retire to
    // record-only" split is reversed. Internal fallback lanes (degraded zombie
    // #2155, compression proxy #4855, memory workers) stay unarmed: they do not
    // carry the session's echoed conversation, so position-pairing would feed
    // the model wrong bytes. The pi-subagent channel (#2268) is NOT one of them
    // since #9006: a child's payload IS its own session's echoed conversation
    // (own conversation key, session, ledger), so it arms like every other
    // conversation lane.
    const armed = (input: { sideRequest: boolean; internalFallback: boolean }) => egressAuthorityArmed(input);
    assert.equal(armed({ sideRequest: false, internalFallback: false }), true, "a plugin OR proxy conversation turn arms — full→delta happens server-side for both");
    assert.equal(armed({ sideRequest: true, internalFallback: false }), false, "a title request (or any side request) never touches the log");
    assert.equal(armed({ sideRequest: false, internalFallback: true }), false, "an internal fallback lane never arms — position-pairing would feed wrong bytes");
    // "plane off" must be forced, not "unset": unset resolves against the
    // code default (0) AND any local config file — env "0" wins over both.
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    assert.equal(armed({ sideRequest: false, internalFallback: false }), false, "plane off: nothing arms");
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
});

test("the side-request budget test for lanes without a title flag", () => {
    assert.equal(egressTinyBudget({ max_tokens: 100 }), true);
    assert.equal(egressTinyBudget({ max_tokens: 201 }), false);
    assert.equal(egressTinyBudget({ max_tokens: 0 }), false);
    assert.equal(egressTinyBudget({}), false);
    assert.equal(egressTinyBudget("not an object"), false);
});

// OWNER RULING (#9667 item ②, 2026-12-29): bricking the session IS the
// correct behavior under the current design. The frozen full-duplicate-write
// assertion (#9590, egress-record.ts — FROZEN bytes, no bypass, runs on EVERY
// armed record) rejects any armed record whose next view restates a surviving
// rid, and a rid-tagged diverging create always does: the fold preserves
// cited-row identity, so the create's view re-states the ledger's rids. The
// expectation pinned here before the ruling — a diverging create is a no-op
// upsert (no reanchor) and the reanchor passthrough retires the diverging
// row — is the #8908-era contract that #9590 reversed. This test now pins
// MUST-BRICK: a diverging create faults loudly (EgressInvariantFaultError,
// write-free — the gate throws before any append), with or without the
// reanchor flag. The #8349 "permanent 500 loop on the protocol's own
// recovery path" concern is the accepted consequence of this ruling (the
// 2026-12-15 create fence already removes mid-session recovery; the seam
// stays as defense in depth).
test("an armed diverging create bricks via the frozen full-duplicate gate — owner ruling #9667②: must-brick, reanchor passthrough retired", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const quiet = () => undefined;
    // turn 1: the authority records [a, b, c].
    const out1 = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log: quiet, armed: true });
    recordOutcome(st, "s", out1, quiet);
    assert.deepEqual(st.rows.map((r) => r.msgid), ["egress-system", "a", "b", "c"]);
    // turn 2: the client re-anchors (create) with a structurally diverged
    // view — "b" is gone with no fold carrier, no suffix run, no flank. The
    // fold preserves cited-row identity, so the record leg's next view
    // restates surviving rids and the frozen gate faults. BOTH record shapes
    // must brick: plain AND reanchor (the gate runs on every armed record;
    // the reanchor flag feeds the U-gate's D-leg rule, not the dup-write
    // assertion).
    const expectFullDupBrick = (fn: () => void, label: string) => {
        let caught;
        try { fn(); } catch (err) { caught = err; }
        assert.ok(caught instanceof EgressInvariantFaultError,
            label + " — expected EgressInvariantFaultError (owner ruling #9667②: must-brick), got: " + String(caught));
        assert.match(String((caught instanceof Error ? caught.message : "")), /full-duplicate write to existing ledger row rid/,
            label + " — the brick must be the frozen full-duplicate-write gate");
    };
    const diverged = resolveEgressAuthority({ session, st, sessionId: "s", core: [M("a", "1"), M("c", "3")], log: quiet, armed: true });
    expectFullDupBrick(() => recordOutcome(st, "s", diverged, quiet, { armed: true }),
        "a diverging create without reanchor");
    expectFullDupBrick(() => recordOutcome(st, "s", diverged, quiet, { armed: true, reanchor: true }),
        "a diverging create WITH reanchor");
    // The brick is write-free: the gate throws BEFORE egressAppendTurn runs,
    // so the frozen rows persist untouched.
    assert.deepEqual(st.rows.map((r) => r.msgid), ["egress-system", "a", "b", "c"],
        "the brick happened before any write — the ledger keeps the diverging row");
});
