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
        () => resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: true, incrActive: true }),
        (e: unknown) => e instanceof EgressAuthorityRejectError && /no healthy op-log point/.test(e.message),
    );
    assert.equal(session.metadata["egressFlowUnreadable"], true, "the session is latched");
    assert.equal(session.metadata["egressAuthority"], undefined, "a session that never reached a healthy point is not marked as the authority");
    const walksAfterFailure = st.walks;
    assert.ok(walksAfterFailure > 0, "the first failure looked for a healthy point (single full-history pass, 7773)");
    const readsAfterFailure = st.reads;

    // 2. the next request fails again WITHOUT touching the log
    assert.throws(() => resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: true, incrActive: true }), EgressAuthorityRejectError);
    assert.equal(st.reads, readsAfterFailure, "no read");
    assert.equal(st.walks, walksAfterFailure, "no walk-back");

    // 3. the operator resets the log: the latch clears and the session bootstraps again
    st.unreadable = false;
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: true, incrActive: true });
    assert.deepEqual(out, { base: [], baseSeq: 0, bootstrapping: true, recordCore: CORE });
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
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log, armed: false, incrActive: false });
    assert.deepEqual(out, { base: [], baseSeq: 0, bootstrapping: false, recordCore: null });
    assert.equal(session.metadata["egressFlowUnreadable"], undefined, "a record-only session is never latched");
    assert.equal(st.reads, 1, "the damaged log is opened exactly once — enough to know it cannot be used");
    assert.equal(st.scans, 0, "no per-point scans");
    assert.equal(st.walks, 0, "no walk-back: a mirror log is never repaired by deleting rows");
    assert.equal(st.truncations, 0, "nothing was deleted");
    assert.ok(lines.some((l) => l.includes("turn not recorded")), `the skip is logged (log: ${lines.slice(-3).join(" | ")})`);
});

test("a healthy log + a session that is not on it: the turn is recorded, the outbound is the lane's own", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const quiet = () => undefined;
    // the operator reset the log while the session was not loaded: no rows, no latch to clear
    session.metadata["egressFlowUnreadable"] = true;
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log: quiet, armed: false, incrActive: false });
    assert.equal(session.metadata["egressFlowUnreadable"], undefined, "a latch without a log is stale");
    assert.deepEqual(out.recordCore, CORE, "but the turn is recorded");
    recordOutcome(st, "s", out, quiet);
    assert.deepEqual(st.rows.map((r) => r.msgid), ["egress-system", "a", "b", "c"]);
});

test("another request on the same session recorded first: this turn throws loudly instead of being silently skipped (rule 0, 2026-12-22)", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const quiet = () => undefined;
    recordOutcome(st, "s", resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log: quiet, armed: true, incrActive: false }), quiet);
    // turn 2 started from turn 1's view, but another request wrote in between
    st.race = true;
    const next = [...CORE, M("d", "4")];
    const out = resolveEgressAuthority({ session, st, sessionId: "s", core: next, log: quiet, armed: true, incrActive: true });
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

// #8349 review (Finding A): the three lanes that record through this seam
// (anthropic / google / responses) must forward the envelope `create`
// reanchor exemption exactly like the openai lane's two direct
// recordEgressTurn calls (`reanchor: envDebug?.cmd === "create"`). Without
// it, an armed session whose create view structurally diverges from the
// ledger hits EgressInvariantFaultError → 500 WITHOUT x-bili-env-fault →
// the client keeps its ack → the next create replays the same diff → a
// permanent 500 loop on the protocol's own recovery path. (The 2026-12-15
// create fence removes that mid-session recovery; the seam stays as defense
// in depth for first-message creates and concurrent-create races.)
test("the record ladder forwards reanchor: an armed create turn retires diverging rows instead of bricking the session", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const quiet = () => undefined;
    // turn 1: the authority records [a, b, c].
    const out1 = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log: quiet, armed: true, incrActive: false });
    recordOutcome(st, "s", out1, quiet);
    assert.deepEqual(st.rows.map((r) => r.msgid), ["egress-system", "a", "b", "c"]);
    // turn 2: the client re-anchors (create) with a structurally diverged
    // view — "b" is gone with no fold carrier, no suffix run, no flank.
    // #8908 (D-gate retired, normal path = per-row rid upsert): a diverging
    // create WITHOUT the reanchor exemption no longer faults — the upsert path
    // emits no D, so the diverging row simply persists and nothing is recorded.
    // (The pre-#8908 armed D gate used to fire here; that gate is gone by
    // design — "client-trimmed/diverged history is no longer actively
    // intercepted".) The reanchor passthrough is still what makes a create
    // converge.
    // turn 2 — incremental architecture: the RECORDED conversation is the
    // ledger-seeded view (the kernel echoes the seed with its server identity),
    // never the client's raw resend. A diverging create retires "b": the
    // surviving rows a, c carry their ledger identity, so the rid-bound upsert
    // sees them as already present (no-op) and only the reanchor diff retires
    // the missing row. (#9289: the pairing/passthrough that used to fabricate
    // this view out of the client's raw resend is gone.)
    const warm = resolveEgressAuthority({ session, st, sessionId: "s", core: CORE, log: quiet, armed: true, incrActive: true });
    const seedAC = warm.base
        .filter((r) => r.msgid === "a" || r.msgid === "c")
        .map((r) => JSON.parse(r.bytes) as BiliMessage);
    recordEgressTurnSafely(st, "s", { prev: warm.base, baseSeq: warm.baseSeq, conversation: seedAC, systemText: "sys", log: quiet, armed: true });
    assert.deepEqual(st.rows.map((r) => r.msgid), ["egress-system", "a", "b", "c"],
        "without the reanchor exemption the surviving rows are a no-op upsert — no D, no fault, the diverging row persists");
    // With the passthrough: the create turn converges — the diverging row
    // retires by diff, the flow advances, the session serves the new view.
    recordEgressTurnSafely(st, "s", { prev: warm.base, baseSeq: warm.baseSeq, conversation: seedAC, systemText: "sys", log: quiet, armed: true, reanchor: true });
    assert.deepEqual(st.rows.map((r) => r.msgid), ["egress-system", "a", "c"], "the diverging row retired (create = the client's fresh truth)");
});
