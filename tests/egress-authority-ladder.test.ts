import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, recoverEgressBase, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { EgressAuthorityRejectError } from "../src/storage/egress-record.ts";
import { egressIncrementalPassEligible, resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import { IncrementalResendError } from "../src/server/egress-incremental.ts";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";

const S = "sess-authority";
const M = (id: string, text: string, role: BiliMessage["role"] = "user"): BiliMessage => ({ id, role, contentType: "text", text });

// rid-only ruling 2026-12-18: rows must carry their rid as a leading acp tag to be
// stable across resends (the structural matching that pinned untagged rows is gone).
const TAG = (rid: number, tokens = 177) =>
  `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-authority-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
    };
    return { db, store, dir };
}

test("recoverEgressBase: healthy flow returns the current point (no degrade, no truncation)", () => {
    const H = open();
    try {
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", TAG(1) + "alpha")], systemText: "sys", nowMs: 1 });
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", TAG(1) + "alpha"), M("m2", TAG(2) + "beta")], systemText: "sys", nowMs: 2 });
        const got = recoverEgressBase(H.store, S);
        assert.ok(got !== null, "a healthy flow always recovers");
        assert.equal(got.degraded, false);
        assert.equal(got.truncated, 0);
        assert.equal(got.seq, 3, "system I + m1 I (turn 1) + m2 I (turn 2)");
        assert.equal(got.view.length, 3, "system + m1 + m2");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("recoverEgressBase: an unreplayable tail walks back to the newest healthy point and truncates past it", () => {
    const H = open();
    try {
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", TAG(1) + "alpha")], systemText: "sys", nowMs: 1 });
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", TAG(1) + "alpha"), M("m2", TAG(2) + "beta")], systemText: "sys", nowMs: 2 });
        // damage the newest point so the serving read notices AND the
        // full-history replay fails: the newest flow row (op_seq 3 = m2's
        // I op — op_seq is the dense op page; the message number is the rid
        // column) gets a payload that does not parse, and a stray
        // state row without an I twin forces the read onto the rebuild path
        H.db.prepare(`UPDATE egress_flow SET payload = ? WHERE session_id = ? AND op_seq = 3`).run('{"x":1}', S);
        H.db.prepare(`INSERT INTO egress_state (session_id, rid, msgid, pos, tokens, type, direction, role, ts, sys_in, bytes, created_at) VALUES (?, 99, 'ghost', 99, 0, 'text', 'req', 'user', 0, 0, 'x', 9)`).run(S);
        const got = recoverEgressBase(H.store, S);
        assert.ok(got !== null);
        assert.equal(got.degraded, true);
        assert.equal(got.seq, 2, "newest healthy point = before the corrupt row");
        assert.equal(got.truncated, 1, "the corrupt row was removed from the flow; the state is re-materialized from the surviving prefix");
        assert.equal(H.store.egressStateMaxSeq(S), 2, "flow max collapsed to the healthy point");
        const stateIds = (H.db.prepare(`SELECT msgid FROM egress_state WHERE session_id = ? ORDER BY pos`).all(S) as { msgid: string }[]).map((r) => r.msgid);
        assert.deepEqual(stateIds, ["egress-system", "m1"], "the state is re-materialized clean — the ghost is gone");
        // healthy replay still works and records can continue after recovery
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: got.view, conversation: [M("m1", TAG(1) + "alpha"), M("m3", TAG(2) + "gamma")], systemText: "sys", nowMs: 3 });
        assert.equal(view.length, 3, "system + m1 + m3 after recovery");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("recoverEgressBase: no healthy point at all returns null (hard fail, ruling 7439-5)", () => {
    const H = open();
    try {
        // a ROW-LESS session is the one legitimate empty-flow case (turn-1 bootstrap)
        const fresh = recoverEgressBase(H.store, "sess-empty");
        assert.ok(fresh !== null && fresh.view.length === 0 && fresh.seq === 0 && fresh.degraded === false, "row-less session recovers to the clean bootstrap point");
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", TAG(1) + "alpha")], systemText: "sys", nowMs: 1 });
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", TAG(1) + "alpha"), M("m2", TAG(2) + "beta")], systemText: "sys", nowMs: 2 });
        // structurally corrupt EVERY flow row AND drop the whole state: the
        // serving read hits the twin check (flow has rows, state is empty),
        // the rebuild replay meets the damaged first row, and the single
        // walk-back pass finds no healthy non-empty prefix. A session that
        // HAS rows and no healthy point is whole-flow-unreadable: the ladder
        // must return null so the caller hard-fails — never client bytes
        // (ruling 7439-5; the old empty-floor escape let the seam re-record
        // them, #7574).
        H.db.prepare(`UPDATE egress_flow SET payload = ? WHERE session_id = ? AND row_type != 'D'`).run('{"x":1}', S);
        H.db.prepare(`DELETE FROM egress_state WHERE session_id = ?`).run(S);
        const got = recoverEgressBase(H.store, S);
        assert.equal(got, null, "rows present + no healthy point => null (hard fail, never client bytes)");
        assert.equal(H.store.egressStateMaxSeq(S), 3, "nothing truncated — the corrupt rows stay for the operator");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

const quiet = () => {};
// The record step in the shape the LANES use it (post-#8312: the lanes call
// recordEgressTurnSafely inline with the kernel's output). The old
// recordAuthorityTurn wrapper was test-only dead code and was removed; these
// tests pin the same contract through the production call itself: the
// outcome's recordCore IS the conversation, an empty base means undefined
// prev, recordCore null means the lane skips the record entirely.

// Server-issued identity lanes (#8514/#8716, opencodeeg 2026-12-15): tool results
// and idless conversations are recorded with the placeholder id "" — it is NOT a
// client-asserted identity, so several rows legitimately share it. The probe's
// order check must not read an in-order echo of such rows as a reorder.
// #8949: on the egress plane the codec mints "" for an idless body (the
// acp_flow placeholder and the #8953 bytes-id rejection are retired together —
// an identity-less row is a birth, never a fault). The fixtures carry the
// production "" id directly; the probe's duplicate-id semantics are unchanged.

// #8728 review follow-up: the fresh-passthrough branch (occurrence >= the base
// occurrence count) was only exercised above with a UNIQUE fresh id — m9 exits
// at the id-absent check and never reaches the occurrence-count branch. The
// opencodeeg shape that matters is a "" row beyond the base count: a new tool
// result on a session that already recorded idless rows.
// #8728 review follow-up (negative direction, #3617 both directions): the
// occurrence counter must not become a pass-always loophole. A "" row that moved
// EARLIER than its base position — relative to a unique row the server ordered
// after it — is a real reorder and must still fail.
// #8728 review follow-up (seam level): the opencodeeg steady state is a session
// that KEEPS ACCUMULATING idless tool results — turn 2's core carries a "" row
// beyond the recorded occurrence count (the probe's fresh-passthrough branch),
// and one echoed row differs from the log (the client edited its text). The seam
// must swap, serve the op-log bytes for the echoed rows, keep the new row's
// client bytes (no base counterpart in the structural pass), and advance the flow.
// The legacy fallback (serve client bytes, re-attempt next turn) is NON-eg only.
// rule 0 / owner ruling "eg mode: failure is failure" ("a3 不要回退，eg 模式不能
// 回退到其他模式") reversed this for eg mode — the eg-side hard-fail is pinned in
// the next test. The gate is read per-call (knobs.ts egressPlaneGateOn), so each
// test pins BILI_ROLLOUT_EGRESS_PLANE explicitly and restores it.
// rule 0 / A3: in EG mode the same probe failure is a LOUD fault — the turn
// fails, the flow is NOT advanced, and we never serve legacy client bytes. No
// egressFlowUnreadable latch (a probe failure is per-turn; the flow is healthy),
// so a conforming re-attempt still swaps. Deleting the eg-gate throw in
// resolveEgressAuthority's probe-fail branch fails this test (it would degrade
// instead of throwing).
test("egress-lane-io: no healthy point → hard fail + egressFlowUnreadable latch (ruling 7439-5)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha")], systemText: "sys", nowMs: 1 });
        void view;
        H.db.prepare(`UPDATE egress_flow SET payload = ? WHERE session_id = ? AND row_type != 'D'`).run('{"x":1}', S);
        H.db.prepare(`DELETE FROM egress_state WHERE session_id = ?`).run(S);
        assert.throws(() => resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha")], log: quiet, armed: true, incrActive: true }), EgressAuthorityRejectError, "unreadable flow never degrades to client bytes");
        assert.equal(session.metadata["egressFlowUnreadable"], true, "the operator-recovery latch is set");
        // #7574: a retry of the latched session fails at once — no replay
        // pass is repeated on every request.
        H.db.prepare(`UPDATE egress_flow SET payload = ? WHERE session_id = ? AND row_type != 'D'`).run('{"x":2}', S);
        assert.throws(() => resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha")], log: quiet, armed: true, incrActive: true }), EgressAuthorityRejectError, "a latched session keeps failing until an operator resets the log");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// #9160: the swap reports the fresh-tail boundary. The incremental kernel pass
// (processTurnIncremental) feeds the kernel ONLY the tail and judges the seed
// prefix from the ledger view — the boundary is the first index the swap could
// not pair with a ledger row. A contiguous suffix reports that index; a pure
// echo (nothing fresh) and an interleaved insert (no contiguous suffix) report
// -1, keeping the full pass.
// #9160: the incremental-pass gate. Every conjunct is load-bearing — the
// positive direction proves an armed+swapped+contiguous turn is eligible, the
// negative directions prove each single conjunct flipping it off keeps the full
// pass. egTailFrom=0 (whole view fresh) stays eligible and degenerates to a
// full input.
test("egress-lane-io: the incremental-pass gate — every conjunct load-bearing, both directions (#9160)", () => {
    const base = { egressArmed: true, egressSwapApplied: true, egTailFrom: 2, snapshotRenderTailStart: undefined };
    // positive: armed + swapped + contiguous boundary + no D-lane render.
    assert.equal(egressIncrementalPassEligible(base), true, "the happy path is eligible");
    // negative — each conjunct alone flips it off:
    assert.equal(egressIncrementalPassEligible({ ...base, egressArmed: false }), false, "unarmed stays full");
    assert.equal(egressIncrementalPassEligible({ ...base, egressSwapApplied: false }), false, "no swap stays full");
    assert.equal(egressIncrementalPassEligible({ ...base, egTailFrom: -1 }), false, "interleaved / pure echo stays full");
    assert.equal(egressIncrementalPassEligible({ ...base, snapshotRenderTailStart: 3 }), false, "D-lane render stays full");
    // degenerate boundary: the whole view is fresh (tailFrom 0) — eligible.
    assert.equal(egressIncrementalPassEligible({ ...base, egTailFrom: 0 }), true, "a whole-view-fresh tail is eligible");
});

// #9160 follow-up: the shared swap-consumption + splice helpers that all four
// lanes now route through. The swap has three outcomes (no swap / incremental
// core / full byte-swap); the splice reattaches the untouched ledger seed.

// #9289: the incremental arm is the ONLY warm-turn reconciliation. A warm turn WITH
// the incremental arm (the client echoed a rid anchor) serves the ledger-seeded core;
// a warm turn WITHOUT it (a full resend carrying no anchor, against a non-empty ledger)
// is a loud rule-0 failure. The pairing/passthrough fallback that re-admitted folded
// content as fresh rows is gone.
test("egress-lane-io: warm turn WITH the incremental arm serves the ledger-seeded core (no swap, #9289)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "sys", nowMs: 1 });
        const core = [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma")];
        const out = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: core as unknown as BiliMessage[], log: quiet, armed: true, incrActive: true });
        assert.equal(out.bootstrapping, false, "a non-empty flow is never bootstrap");
        assert.ok(out.base.length > 0, "the ledger view is returned as base");
        assert.equal(out.recordCore, core, "the incremental core passes through for recording (recordCore is a null-gate only)");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("egress-lane-io: warm turn WITHOUT the incremental arm (full resend, non-empty ledger) fails LOUD — no pairing/passthrough fallback (#9289, rule 0)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "sys", nowMs: 1 });
        const rowsBefore = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        assert.throws(
            () => resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2", "beta")] as unknown as BiliMessage[], log: quiet, armed: true, incrActive: false }),
            IncrementalResendError,
            "a full resend with no rid anchor against a non-empty ledger is a loud rule-0 failure",
        );
        const rowsAfter = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        assert.equal(rowsAfter.n, rowsBefore.n, "the failed turn does not advance the flow");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("egress-lane-io: cold start (empty ledger) boots — the client core is recorded once (#9289)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        const core = [M("m1", "alpha"), M("m2", "beta")];
        const out = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: core as unknown as BiliMessage[], log: quiet, armed: true, incrActive: false });
        assert.equal(out.bootstrapping, true, "an empty ledger is the turn-1 bootstrap");
        assert.equal(out.recordCore, core, "the client core is recorded on bootstrap");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
