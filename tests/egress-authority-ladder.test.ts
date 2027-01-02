import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead, egressStateView } from "../src/storage/egress-state.ts";
import { recordEgressTurn, recoverEgressBase, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { EgressAuthorityRejectError } from "../src/storage/egress-record.ts";
import { egressAuthorityProbe, egressIncrementalPassEligible, egressSwapConsume, recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";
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
        let view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", TAG(1) + "alpha")], systemText: "sys", nowMs: 1 }));
        view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", TAG(1) + "alpha"), M("m2", TAG(2) + "beta")], systemText: "sys", nowMs: 2 }));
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

test("recoverEgressBase: an unreplayable tail hard-fails to null (walk-back recovery removed, pending redesign)", () => {
    const H = open();
    try {
        const view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", TAG(1) + "alpha")], systemText: "sys", nowMs: 1 }));
        recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", TAG(1) + "alpha"), M("m2", TAG(2) + "beta")], systemText: "sys", nowMs: 2 }));
        // damage the newest point so the serving read notices the corruption:
        // the newest flow row (op_seq 3 = m2's I op) gets a payload that does
        // not parse, and a stray state row without an I twin forces the read
        // onto the rebuild path. The full-table-read machinery (walk back to the
        // newest healthy point, truncate past it, re-materialize the state) was
        // removed in d245355bf pending a redesign; recoverEgressBase now
        // hard-fails to null so the caller latches and never serves client bytes
        // over a log it cannot replay.
        H.db.prepare(`UPDATE egress_flow SET payload = ? WHERE session_id = ? AND op_seq = 3`).run('{"x":1}', S);
        H.db.prepare(`INSERT INTO egress_state (session_id, rid, msgid, pos, tokens, type, direction, role, ts, sys_in, bytes, created_at) VALUES (?, 99, 'ghost', 99, 0, 'text', 'req', 'user', 0, 0, 'x', 9)`).run(S);
        const got = recoverEgressBase(H.store, S);
        assert.equal(got, null, "an unreplayable tail returns null — the caller hard-fails and latches; walk-back recovery was removed pending a redesign (d245355bf)");
        // nothing is truncated — the corrupt rows stay for the operator
        assert.equal(H.store.egressStateMaxSeq(S), 3, "nothing truncated — the corrupt rows remain for the operator");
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
        let view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", TAG(1) + "alpha")], systemText: "sys", nowMs: 1 }));
        view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", TAG(1) + "alpha"), M("m2", TAG(2) + "beta")], systemText: "sys", nowMs: 2 }));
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
function recordOutcome(store: EgressOpLogStore, sessionId: string, outcome: EgressAuthorityOutcome) {
    if (outcome.recordCore === null) return null;
    return recordEgressTurnSafely(store, sessionId, {
        prev: outcome.base.length > 0 ? outcome.base : undefined,
        baseSeq: outcome.baseSeq,
        conversation: outcome.recordCore,
        systemText: "sys",
        log: quiet,
    });
}


test("egressAuthorityProbe: identity + order + sampled-byte rows (#3617 both directions)", () => {
    const base = [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma")];
    // unchanged client resend => pass
    assert.equal(egressAuthorityProbe(base, [base[0], base[1], base[2], M("m4", "delta")], S, quiet), true, "identical rows + fresh tail pass");
    // reordered client row => fail (legacy this turn)
    assert.equal(egressAuthorityProbe(base, [base[1], base[0], base[2]], S, quiet), false, "reorder fails the probe");
    // byte divergence under a stable msgid => STILL passes (server bytes win; divergence is logged, not fatal)
    assert.equal(egressAuthorityProbe(base, [base[0], M("m2", "tampered beta"), base[2]], S, quiet), true, "divergence is non-fatal (ruling 7439-5: server wins)");
    // pure fresh tail (empty base ids in client) => pass
    assert.equal(egressAuthorityProbe(base, [M("m9", "fresh")], S, quiet), true, "all-fresh client rows pass");
});

test("egressAuthorityProbe: rendered acp tag on server rows is not divergence (#8316)", () => {
    const logs: string[] = [];
    const collect = (_level: string, msg: string) => logs.push(msg);
    // server rows hold kernel output: the rendered tag rides ahead of the body
    const base = [M("m1", "<acp tokens=\"2\" type=\"text\" time=\"2026-12-05T00:00:00Z\">m00001</acp>\nalpha"), M("m2", "<acp tokens=\"1\" type=\"text\" time=\"2026-12-05T00:00:01Z\">m00002</acp>\nbeta")];
    // unchanged client resend carries the untagged body only => no divergence warn
    assert.equal(egressAuthorityProbe(base, [M("m1", "alpha"), M("m2", "beta")], S, collect), true);
    assert.equal(logs.length, 0, "tagged server rows vs untagged identical client rows stay quiet");
    // a real body edit under the tag still warns
    assert.equal(egressAuthorityProbe(base, [M("m1", "alpha"), M("m2", "tampered beta")], S, collect), true);
    assert.equal(logs.length, 1, "real divergence still logs");
});

// Server-issued identity lanes (#8514/#8716, opencodeeg 2026-12-15): tool results
// and idless conversations are recorded with the placeholder id "" — it is NOT a
// client-asserted identity, so several rows legitimately share it. The probe's
// order check must not read an in-order echo of such rows as a reorder.
// #8949: on the egress plane the codec mints "" for an idless body (the
// acp_flow placeholder and the #8953 bytes-id rejection are retired together —
// an identity-less row is a birth, never a fault). The fixtures carry the
// production "" id directly; the probe's duplicate-id semantics are unchanged.
const toolMsg = (id: string, text: string): BiliMessage => ({ id, role: "tool", contentType: "tool-result", text });

test("egressAuthorityProbe: duplicate server-issued ids echoed in order pass (#opencodeeg flow-freeze)", () => {
    const base = [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB")];
    // A first-wins id index collapses both "" rows onto the FIRST base index, so
    // the second "" client row matches the same index it already passed => i<=cursor
    // => "reorder" => the probe fails and the flow freezes forever (opencodeeg:
    // stuck at 7 rows, no ack, client re-creates every turn). An in-order echo of
    // duplicate ids MUST pass.
    assert.equal(egressAuthorityProbe(base, [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB")], S, quiet), true, "in-order echo of duplicate ids passes");
    // duplicate ids plus a fresh tail still pass
    assert.equal(egressAuthorityProbe(base, [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB"), M("m9", "fresh")], S, quiet), true, "duplicate ids + fresh tail pass");
    // a genuinely reordered unique-id echo still fails (the guard is not weakened)
    assert.equal(egressAuthorityProbe([M("m1", "a"), M("m2", "b"), M("m3", "c")], [M("m2", "b"), M("m1", "a"), M("m3", "c")], S, quiet), false, "unique-id reorder still fails");
});

// #8728 review follow-up: the fresh-passthrough branch (occurrence >= the base
// occurrence count) was only exercised above with a UNIQUE fresh id — m9 exits
// at the id-absent check and never reaches the occurrence-count branch. The
// opencodeeg shape that matters is a "" row beyond the base count: a new tool
// result on a session that already recorded idless rows.
test("egressAuthorityProbe: three duplicate '' rows echo in order; a 4th '' beyond the base count is fresh content (#opencodeeg)", () => {
    const base = [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB"), toolMsg("", "toolC")];
    // in-order echo of ALL THREE "" rows: occurrences 0,1,2 each match a DISTINCT
    // base index (first-wins collapsed rows 2-3 onto the first "" index => reorder
    // => the flow-freeze this PR fixes).
    assert.equal(egressAuthorityProbe(base, [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB"), toolMsg("", "toolC")], S, quiet), true, "in-order echo of three duplicate ids passes");
    // the 4th "" row is a NEW tool result: occurrence 3 >= positions.length =>
    // fresh passthrough, not an echo — it must NOT read as a reorder.
    assert.equal(egressAuthorityProbe(base, [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB"), toolMsg("", "toolC"), toolMsg("", "toolD")], S, quiet), true, "a '' row beyond the base occurrence count passes as fresh content");
    // the duplicate echo, a fresh "" row, and a unique fresh tail together: both
    // passthrough branches (id-absent and occurrence-exhausted) in one turn.
    assert.equal(egressAuthorityProbe(base, [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB"), toolMsg("", "toolC"), toolMsg("", "toolD"), M("m9", "fresh")], S, quiet), true, "duplicate echo + fresh '' row + unique fresh tail pass");
});

// #8728 review follow-up (negative direction, #3617 both directions): the
// occurrence counter must not become a pass-always loophole. A "" row that moved
// EARLIER than its base position — relative to a unique row the server ordered
// after it — is a real reorder and must still fail.
test("egressAuthorityProbe: reordering duplicate ids against a unique row still fails (#3617 both directions)", () => {
    // base order: toolA(""), m1, toolB(""). The client puts m1 AFTER both "" rows:
    // the 2nd "" consumes base index 2, then m1's base index 1 <= cursor => fail.
    const base = [toolMsg("", "toolA"), M("m1", "alpha"), toolMsg("", "toolB")];
    assert.equal(egressAuthorityProbe(base, [toolMsg("", "toolA"), toolMsg("", "toolB"), M("m1", "alpha")], S, quiet), false, "a '' row pair reordered around a unique row fails");
    // mirror shape: base m1, toolA(""), toolB("") — the client leads with "" rows.
    const base2 = [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB")];
    assert.equal(egressAuthorityProbe(base2, [toolMsg("", "toolA"), M("m1", "alpha"), toolMsg("", "toolB")], S, quiet), false, "leading '' rows ahead of their base position fail");
    // the fresh-passthrough branch is not a reorder loophole either: a "" row
    // INSERTED before the echo order consumes occurrence 0, so the following m1
    // lands behind the cursor => strict fail (append-only echo contract).
    assert.equal(egressAuthorityProbe(base2, [toolMsg("", "fresh0"), M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB")], S, quiet), false, "a '' row inserted ahead of the echo order fails (fresh0 consumes occurrence 0)");
    // positive control: the same base echoed in order passes (the counter is not
    // over-strict — duplicate ids alone never fail the probe).
    assert.equal(egressAuthorityProbe(base, [toolMsg("", "toolA"), M("m1", "alpha"), toolMsg("", "toolB")], S, quiet), true, "in-order echo of the same base passes");
});

test("egress-lane-io: a flow with duplicate server-issued ids keeps advancing (#opencodeeg flow-freeze)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        // turn 1 (bootstrap): a conversation whose two tool results carry the
        // server-issued placeholder id "".
        const c1 = [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB")];
        const a1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c1, log: quiet, armed: true });
        assert.equal(a1.bootstrapping, true);
        recordOutcome(H.store, S, a1);
        // turn 2: the client echoes the two "" tool rows IN ORDER and adds one new
        // message. The probe must pass, the seam must swap, and the flow must keep
        // appending. Pre-fix the probe misread the in-order echo as a reorder,
        // swappedCore stayed null, and the flow froze at the bootstrap rows forever.
        const c2 = [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB"), M("m2", "beta")];
        const a2 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c2, log: quiet, armed: true });
        assert.ok(a2.swappedCore !== null, "an in-order echo of duplicate server-issued ids swaps");
        assert.ok(recordOutcome(H.store, S, a2) !== null, "turn 2 records");
        assert.ok(a2.swappedCore!.some((m) => m.id === "m2"), "the served core contains this turn's new message");
        const rows = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        assert.ok(rows.n > 4, `the flow advanced past the bootstrap rows (rows: ${rows.n})`);
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// #8728 review follow-up (seam level): the opencodeeg steady state is a session
// that KEEPS ACCUMULATING idless tool results — turn 2's core carries a "" row
// beyond the recorded occurrence count (the probe's fresh-passthrough branch),
// and one echoed row differs from the log (the client edited its text). The seam
// must swap, serve the op-log bytes for the echoed rows, keep the new row's
// client bytes (no base counterpart in the structural pass), and advance the flow.
test("egress-lane-io: a NEW '' row beyond the recorded count swaps; echoed '' rows serve the op-log bytes (#opencodeeg)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        // turn 1 (bootstrap): two idless tool results recorded under "".
        const c1 = [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB")];
        const a1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c1, log: quiet, armed: true });
        assert.equal(a1.bootstrapping, true);
        recordOutcome(H.store, S, a1);
        const rowsBefore = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        // turn 2: echo both "" rows IN ORDER and append a THIRD idless tool
        // result — one occurrence beyond the base count.
        const c2 = [M("m1", "alpha"), toolMsg("", "toolA"), toolMsg("", "toolB"), toolMsg("", "toolC")];
        const a2 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c2, log: quiet, armed: true });
        assert.equal(a2.bootstrapping, false, "a non-empty flow is never bootstrap again");
        assert.ok(a2.swappedCore !== null, "an echo plus one fresh '' row swaps");
        assert.ok(recordOutcome(H.store, S, a2) !== null, "turn 2 records");
        assert.ok(a2.swappedCore!.some((m) => m.text === "toolC"), "the new '' row keeps its client bytes (no base counterpart to swap onto)");
        // #8856: the op-log bytes carry the record-time citation tag — the
        // echoed row serves the tagged ledger bytes (toolB = rid 3,
        // contentType tool-result → classifyType "tool", "toolB" → 2 tokens).
        assert.ok(a2.swappedCore!.some((m) => m.text === `<acp dir="req" tokens="2" type="tool">m00003</acp>\ntoolB`), "the echoed '' row serves the op-log bytes");
        const rowsAfter = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        assert.ok(rowsAfter.n > rowsBefore.n, `the flow advanced past the bootstrap rows (before: ${rowsBefore.n}, after: ${rowsAfter.n})`);
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("egress-lane-io: authority seam records first, then serves the written view (#7439-4, P1-1 regression)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        const c1 = [M("m1", "alpha"), M("m2", "beta")];
        // turn 1 (bootstrap): empty flow → client bytes are recorded once
        const a1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c1, log: quiet, armed: true });
        assert.equal(a1.bootstrapping, true, "row-less session is the turn-1 bootstrap");
        assert.equal(a1.swappedCore, null);
        assert.ok(recordOutcome(H.store, S, a1) !== null, "a bootstrap turn records the client core");
        assert.deepEqual(a1.recordCore!.map((m) => m.id), ["m1", "m2"], "core rows only — the system row stays out");
        assert.equal(a1.recordCore![0].text, "alpha");
        assert.equal(session.metadata["egressAuthority"], true, "the KDD#23 latch is set on the first armed turn");
        const rowsBefore = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        // turn 2 (swapped): unchanged echo + ONE new message — the served
        // core must already contain this turn's message (record-first), and
        // the flow must keep appending (pre-fix serve-before-record dropped
        // it and froze the flow on a zero-op diff)
        const c2 = [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma")];
        const a2 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c2, log: quiet, armed: true });
        assert.equal(a2.bootstrapping, false, "a non-empty flow is never bootstrap again");
        assert.ok(a2.swappedCore !== null, "a healthy flow with a passing probe swaps");
        assert.ok(recordOutcome(H.store, S, a2) !== null, "turn 2 records");
        assert.deepEqual(a2.swappedCore!.map((m) => m.id), ["m1", "m2", "m3"], "the served core contains THIS turn's new message");
        const rowsAfter = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        assert.ok(rowsAfter.n > rowsBefore.n, `the flow keeps appending — it is not frozen (before: ${rowsBefore.n}, after: ${rowsAfter.n})`);
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// The legacy fallback (serve client bytes, re-attempt next turn) is NON-eg only.
// rule 0 / owner ruling "eg mode: failure is failure" ("a3 不要回退，eg 模式不能
// 回退到其他模式") reversed this for eg mode — the eg-side hard-fail is pinned in
// the next test. The gate is read per-call (knobs.ts egressPlaneGateOn), so each
// test pins BILI_ROLLOUT_EGRESS_PLANE explicitly and restores it.
test("egress-lane-io: probe failure degrades to legacy — flow NOT advanced (NON-eg path, #3617 both directions)", () => {
    const savedGate = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0"; // the legacy degrade lives OUTSIDE eg mode
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        let view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "sys", nowMs: 1 }));
        const rowsBefore = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        void view;
        // reordered client rows → probe fails → legacy: no swap, no record
        const a = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m2", "beta"), M("m1", "alpha")], log: quiet, armed: true });
        assert.equal(a.bootstrapping, false);
        assert.equal(a.swappedCore, null, "probe failure keeps the client core");
        assert.equal(a.recordCore, null, "legacy — nothing to record from the seam");
        const rowsAfter = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        assert.equal(rowsAfter.n, rowsBefore.n, "the flow did NOT advance on untrusted bytes");
        // ...and the re-attempt with a well-formed echo DOES swap (gate opens again)
        const ok = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma")], log: quiet, armed: true });
        assert.ok(ok.swappedCore !== null, "a conforming next turn swaps again");
    } finally {
        if (savedGate === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedGate;
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// rule 0 / A3: in EG mode the same probe failure is a LOUD fault — the turn
// fails, the flow is NOT advanced, and we never serve legacy client bytes. No
// egressFlowUnreadable latch (a probe failure is per-turn; the flow is healthy),
// so a conforming re-attempt still swaps. Deleting the eg-gate throw in
// resolveEgressAuthority's probe-fail branch fails this test (it would degrade
// instead of throwing).
test("egress-lane-io: probe failure in EG mode is a LOUD fault — no legacy fallback (rule 0 / A3)", () => {
    const savedGate = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1"; // eg mode: failure is failure
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        let view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "sys", nowMs: 1 }));
        const rowsBefore = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        void view;
        // reordered client rows → probe fails → eg mode REFUSES the legacy fallback
        assert.throws(
            () => resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m2", "beta"), M("m1", "alpha")], log: quiet, armed: true }),
            EgressAuthorityRejectError,
            "eg mode never degrades to legacy bytes on a probe failure",
        );
        const rowsAfter = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(S) as { n: number };
        assert.equal(rowsAfter.n, rowsBefore.n, "the flow did NOT advance on the failed turn");
        assert.equal(session.metadata["egressFlowUnreadable"], undefined, "a probe failure is per-turn — NO operator-reset latch (the flow itself is healthy)");
        // ...and a conforming re-attempt still swaps (the failure was per-turn, not a latch)
        const ok = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma")], log: quiet, armed: true });
        assert.ok(ok.swappedCore !== null, "a conforming next turn still swaps — no latch was set");
    } finally {
        if (savedGate === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedGate;
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("egress-lane-io: no healthy point → hard fail + egressFlowUnreadable latch (ruling 7439-5)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        let view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha")], systemText: "sys", nowMs: 1 }));
        void view;
        H.db.prepare(`UPDATE egress_flow SET payload = ? WHERE session_id = ? AND row_type != 'D'`).run('{"x":1}', S);
        H.db.prepare(`DELETE FROM egress_state WHERE session_id = ?`).run(S);
        assert.throws(() => resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha")], log: quiet, armed: true }), EgressAuthorityRejectError, "unreadable flow never degrades to client bytes");
        assert.equal(session.metadata["egressFlowUnreadable"], true, "the operator-recovery latch is set");
        // #7574: a retry of the latched session fails at once — no replay
        // pass is repeated on every request.
        H.db.prepare(`UPDATE egress_flow SET payload = ? WHERE session_id = ? AND row_type != 'D'`).run('{"x":2}', S);
        assert.throws(() => resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha")], log: quiet, armed: true }), EgressAuthorityRejectError, "a latched session keeps failing until an operator resets the log");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// #9160: the swap reports the fresh-tail boundary. The incremental kernel pass
// (processTurnIncremental) feeds the kernel ONLY the tail and judges the seed
// prefix from the ledger view — the boundary is the first index the swap could
// not pair with a ledger row. A contiguous suffix reports that index; a pure
// echo (nothing fresh) reports -1, keeping the full pass. #9607: an interleaved
// insert no longer reports -1 — it throws EgressAuthorityRejectError (pinned in
// its own test below).
test("egress-lane-io: the swap reports a contiguous fresh-tail boundary (#9160)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        // turn 1 (bootstrap): the bootstrap branch carries no boundary.
        const c1 = [M("m1", "alpha"), M("m2", "beta")];
        const a1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c1, log: quiet, armed: true });
        assert.equal(a1.bootstrapping, true);
        assert.equal(a1.tailFrom, undefined, "the bootstrap branch carries no boundary");
        recordOutcome(H.store, S, a1);
        // turn 2: echo both rows and append a fresh tail — a contiguous suffix.
        const c2 = [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma"), M("m4", "delta")];
        const a2 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c2, log: quiet, armed: true });
        assert.ok(a2.swappedCore !== null, "the echo plus a fresh tail swaps");
        assert.equal(a2.tailFrom, 2, "the boundary is the first unpaired index");
        recordOutcome(H.store, S, a2);
        // turn 3: a pure echo — nothing fresh, the full pass stays.
        const c3 = [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma"), M("m4", "delta")];
        const a3 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c3, log: quiet, armed: true });
        assert.ok(a3.swappedCore !== null);
        assert.equal(a3.tailFrom, -1, "a pure echo has no fresh tail");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// #9607: the misaligned resend is a LOUD reject, never a silent full pass.
// The old behavior (report -1, stay full) re-rendered the whole history and
// wrote it back into the ledger — the duplicate-write storm the frozen
// dupwrite gate had to catch. Now: the turn fails, the ledger is untouched,
// and no latch is set (a later conforming turn still swaps).
test("egress-lane-io: an interleaved insert is a loud reject, not a silent full pass (#9607)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        // turn 1 (bootstrap): a user row and a tool row — two structural groups.
        const c1 = [M("u1", "alpha"), toolMsg("", "toolA")];
        const a1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c1, log: quiet, armed: true });
        assert.equal(a1.bootstrapping, true);
        recordOutcome(H.store, S, a1);
        const seqAfterBootstrap = H.store.egressStateMaxSeq(S);
        assert.ok(seqAfterBootstrap > 0, "the bootstrap actually wrote ledger rows — otherwise the not-advanced assertion below is vacuous");
        // turn 2: echo u1, INSERT a fresh user row BEFORE the echoed tool row —
        // u2 is a row the ledger has never seen (no structural group → fresh),
        // but the tool row still pairs with the ledger after it: the resend
        // does not line up.
        const c2 = [M("u1", "alpha"), M("u2", "beta"), toolMsg("", "toolA")];
        assert.throws(
            () => resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c2, log: quiet, armed: true }),
            (err: unknown) => err instanceof EgressAuthorityRejectError,
            "an interleaved resend is a loud reject (#9607) — not a silent -1 / full pass",
        );
        // #9607: the refused turn leaves the ledger untouched — no re-rendered
        // history is written back, so the duplicate-write path never runs.
        assert.equal(H.store.egressStateMaxSeq(S), seqAfterBootstrap, "the flow was NOT advanced by a refused turn");
        // No latch: the flow itself is healthy — a conforming resend still swaps.
        const a3 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("u1", "alpha"), toolMsg("", "toolA"), M("u2", "beta")], log: quiet, armed: true });
        assert.ok(a3.swappedCore !== null, "a later conforming turn still swaps (no latch)");
        assert.equal(a3.tailFrom, 2, "the appended row is a contiguous suffix once the resend lines up");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// #9607 boundary, pinned: extra copies of a structurally identical ledger row
// BEYOND the count the ledger holds are booked as fresh rows, not rejected.
// The occurrence model counts per key; a legitimate append of a second idless
// tool row shares the key and content-equality guessing is forbidden (#9533),
// so only a paired row reappearing while its group still has an occurrence
// left (the misalignment above) is a reject.
test("egress-lane-io: extra copies of a paired row beyond the ledger count stay fresh — no throw (permissive occurrence model)", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        // bootstrap: one user row + one idless tool row (the ledger holds ONE toolA).
        const c1 = [M("u1", "alpha"), toolMsg("", "toolA")];
        const a1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c1, log: quiet, armed: true });
        assert.equal(a1.bootstrapping, true);
        recordOutcome(H.store, S, a1);
        // resend carries THREE toolA rows with a fresh row mid-view: the 2nd and
        // 3rd find the toolA group exhausted (occ >= group.length) → booked
        // fresh, never a reject. u2 (no group) is the fresh tail start.
        const c2 = [M("u1", "alpha"), toolMsg("", "toolA"), M("u2", "beta"), toolMsg("", "toolA"), toolMsg("", "toolA")];
        const a2 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: c2, log: quiet, armed: true });
        assert.ok(a2.swappedCore !== null, "the resend still swaps");
        assert.equal(a2.tailFrom, 2, "the fresh tail starts at the first row the ledger has never seen");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// #9160: the incremental-pass gate. Every conjunct is load-bearing — the
// positive direction proves an armed+swapped+contiguous turn is eligible, the
// negative directions prove each single conjunct flipping it off keeps the full
// pass. egTailFrom=0 (whole view fresh) stays eligible and degenerates to a
// full input. NOTE (#9605): the snapshotRenderTailStart conjunct no longer has
// a live trigger under the egress plane — the D-lane render stands down there
// (snapshot-render.ts maybeSnapshotView), so the marker is never set on an
// egress turn. The conjunct is retained as a DEFENSIVE PIN (a future renderer
// re-introducing a synthetic anchor still falls back to full), and the gate
// function itself still honors all four.
test("egress-lane-io: the incremental-pass gate — every conjunct load-bearing, both directions (#9160)", () => {
    const base = { egressArmed: true, egressSwapApplied: true, egTailFrom: 2, snapshotRenderTailStart: undefined };
    // positive: armed + swapped + contiguous boundary + no D-lane render.
    assert.equal(egressIncrementalPassEligible(base), true, "the happy path is eligible");
    // negative — each conjunct alone flips it off:
    assert.equal(egressIncrementalPassEligible({ ...base, egressArmed: false }), false, "unarmed stays full");
    assert.equal(egressIncrementalPassEligible({ ...base, egressSwapApplied: false }), false, "no swap stays full");
    assert.equal(egressIncrementalPassEligible({ ...base, egTailFrom: -1 }), false, "a pure echo stays full (#9607: an interleaved resend throws at the swap, never reaches the gate)");
    assert.equal(egressIncrementalPassEligible({ ...base, snapshotRenderTailStart: 3 }), false, "D-lane render stays full");
    // degenerate boundary: the whole view is fresh (tailFrom 0) — eligible.
    assert.equal(egressIncrementalPassEligible({ ...base, egTailFrom: 0 }), true, "a whole-view-fresh tail is eligible");
});

// #9160 follow-up: the shared swap-consumption + splice helpers that all four
// lanes now route through. The swap has three outcomes (no swap / incremental
// core / full byte-swap); the splice reattaches the untouched ledger seed.
test("egressSwapConsume: all three branches (#9160)", () => {
    const seed = M("u1", "seed-1");
    const tail = M("u2", "tail-2");
    // (a) no swapped core (null) → not consumed, tail boundary -1.
    const noSwap = egressSwapConsume({ swappedCore: null, tailFrom: 1, incrActive: false, incrSeedCount: 1, msgs: [seed, tail] });
    assert.equal(noSwap.consumed, false);
    assert.equal(noSwap.egTailFrom, -1);
    assert.equal(noSwap.msgs.length, 2, "msgs echoed unchanged when there is no swap");
    // (b) incremental core active → msgs kept as-is, boundary = seedCount.
    const incr = egressSwapConsume({ swappedCore: [seed, tail], tailFrom: undefined, incrActive: true, incrSeedCount: 1, msgs: [seed, tail] });
    assert.equal(incr.consumed, true);
    assert.equal(incr.egTailFrom, 1, "the seed prefix length is the tail boundary");
    assert.equal(incr.msgs.length, 2, "the core is already authoritative — no byte replacement");
    // (c) full byte-swap → msgs replaced by swappedCore, boundary = tailFrom.
    const swapped = egressSwapConsume({ swappedCore: [tail], tailFrom: 1, incrActive: false, incrSeedCount: -1, msgs: [seed, tail] });
    assert.equal(swapped.consumed, true);
    assert.equal(swapped.egTailFrom, 1);
    assert.equal(swapped.msgs.length, 1, "the core replaces the bytes on a full swap");
    assert.equal(swapped.msgs[0].id, "u2", "swappedCore is the consumed core");
    // tailFrom undefined on a byte-swap degrades to -1 (full pass).
    const noBoundary = egressSwapConsume({ swappedCore: [tail], tailFrom: undefined, incrActive: false, incrSeedCount: -1, msgs: [seed, tail] });
    assert.equal(noBoundary.egTailFrom, -1);
});
