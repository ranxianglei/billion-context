/**
 * Owner decision 2026-12-09: bounded identity convergence for the
 * restart-lane deadlock. A session that loses its envelope ids (pi's msgid
 * walker bails on a poisoned journal → the kernel content-derives h_ ids →
 * they re-mint over the session's host-id rows) would otherwise brick
 * permanently: every retry replays the SAME twin fault (400), the client
 * cannot reanchor (the walker bails every turn), and each failed turn piles
 * another empty assistant onto the journal (gate out-pi-8439-gate, restart
 * lanes P0/P1/P2; session 01a25636, three identical 400s in 12s).
 *
 * Convergence: after N=3 consecutive IDENTICAL twin rejections (same
 * {msgid, twin} signature), the Nth records the resent view under the h_
 * ids. The host rows retire as a D-run — the structural key is msgid-scoped
 * (egressStructKeys), so an h_ row never byte-matches its host twin and the
 * diff emits I + D, never a U (the U-gate never fires); the D gate's
 * reanchor branch is the sanctioned retirement path. The response carries
 * x-bili-msgid-mode: full (the pin-state reset, relay 2xx chokepoint).
 * After a FULL rebase every ledger row is h_ → hostIds=false → the twin
 * check never runs again: the session is stable, not merely un-bricked.
 *
 * The freeze class (a wire id reused for a DIFFERENT message — no
 * twinReMint payload) NEVER converges: one fault class, not an amnesty.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EgressIdentityFaultError, EGRESS_SYSTEM_MSGID, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { recordEgressTurnConvergent, consumeEgressIdentityRebase } from "../src/server/egress-lane-io.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-rebase-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
let now = 1_000;
/** A plain armed record turn (the seed / control shape, as in the #8098 suite). */
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean } = {},
): EgressViewRow[] {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? true,
    });
}
/** The convergence-wrapped record step (what the four lanes call). */
function cTurn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[]): { view: EgressViewRow[]; rebased: boolean } {
    return recordEgressTurnConvergent({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: true,
    }, () => {});
}
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n);
/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex. */
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
const twinFault = (msgid: string, twin: string) => (err: unknown): boolean =>
    err instanceof EgressIdentityFaultError && err.twinReMint?.msgid === msgid && err.twinReMint?.twin === twin;

test("rebase-1: twin fault is atomic below the threshold; the 3rd IDENTICAL rejection converges under h_ ids", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rebase-1";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo")]);
    const before = flowCount(dbOf(st), sid);
    // the disconnect remint: the client lost its ids, the kernel content-hashed
    // the SAME messages — rejections 1 and 2 rethrow unchanged (the 400 path)
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    assert.equal(flowCount(dbOf(st), sid), before, "both rejections are atomic: nothing recorded");
    // the 3rd identical rejection converges
    const { view, rebased } = cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]);
    assert.equal(rebased, true, "the Nth rejection reports the convergence");
    assert.ok(view.some((r) => r.msgid === H(1)), "the resent view recorded under its h_ id");
    assert.ok(view.some((r) => r.msgid === H(2)), "…and the second row");
    assert.ok(!view.some((r) => r.msgid === "a1" || r.msgid === "b1"), "the host rows retired (D-run, reanchor branch)");
    assert.ok(flowCount(dbOf(st), sid) > before, "the converged turn advanced the flow");
    // the response-side receipt fires exactly once (the relay stamps full-mode off it)
    assert.equal(consumeEgressIdentityRebase(sid), true, "the rebase receipt is consumable");
    assert.equal(consumeEgressIdentityRebase(sid), false, "…exactly once");
});

test("rebase-2: post-convergence stability — the next msgid-less resend records cleanly (hostIds=false, twin check disarmed)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rebase-2";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo")]);
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]); // converges
    // the client is STILL msgid-less (the poisoned journal never healed) — the
    // next turn grows the history; every ledger row is h_ now, so the twin
    // check never runs and the turn records as a plain diff
    const { view, rebased } = cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo"), M(H(3), "charlie")]);
    assert.equal(rebased, false, "a post-rebase turn is a clean record, not a convergence");
    assert.ok(view.some((r) => r.msgid === H(3)), "the fresh row recorded");
    assert.equal(consumeEgressIdentityRebase(sid), false, "no second receipt (the session is stable, not re-converging)");
});

test("rebase-3: a DIFFERENT twin signature resets the counter (only identical consecutive rejections converge)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rebase-3";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo")]);
    // alternating signatures never accumulate: A, B, A, B — all rethrow
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(2), "bravo")]), twinFault(H(2), "b1"));
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(2), "bravo")]), twinFault(H(2), "b1"));
    assert.equal(flowCount(dbOf(st), sid) > 0, true, "the seed turn recorded; no convergence fired");
    // three of the SAME signature now converge on the third
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha")]), twinFault(H(1), "a1"));
    const { rebased } = cTurn(st, sid, [M(H(1), "alpha")]);
    assert.equal(rebased, true, "identical triple converges");
});

test("rebase-4: a successful turn clears the rejection counter (the convergence needs 3 CONSECUTIVE identical rejections)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rebase-4";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo")]);
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    // the envelope recovered for one turn (host ids back) → clean record, counter cleared
    const view = cTurn(st, sid, [M("a1", "alpha"), M("b1", "bravo"), M("c1", "charlie")]);
    assert.equal(view.rebased, false);
    assert.ok(view.view.some((r) => r.msgid === "c1"), "the clean turn recorded");
    // had the counter survived, the NEXT twin rejection would have converged
    // (count 3) — it must rethrow instead (count restarted at 1)
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo")]), twinFault(H(1), "a1"));
    assert.equal(consumeEgressIdentityRebase(sid), false, "no receipt — the counter restarted, nothing converged");
});

test("rebase-5: the freeze class (wire id reused for a DIFFERENT message, no twinReMint) NEVER converges", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rebase-5";
    turn(st, sid, [M("a1", "the tool result", "tool")]);
    const before = flowCount(dbOf(st), sid);
    // four identical rejections of the #8098-2 collision shape — the wrapper
    // rethrows untouched every time (no twinReMint payload → not the lost-envelope class)
    for (let i = 0; i < 4; i++) {
        assert.throws(
            () => cTurn(st, sid, [M("a1", "a brand-new assistant message", "assistant")]),
            (err: unknown) => err instanceof EgressIdentityFaultError && /reused for a different message/.test(err.message) && err.twinReMint === undefined,
        );
    }
    assert.equal(flowCount(dbOf(st), sid), before, "the freeze class is atomic too — nothing recorded across four attempts");
    assert.equal(consumeEgressIdentityRebase(sid), false, "no convergence receipt for the freeze class");
});

test("rebase-6: the converged ledger is a clean h_ baseline — host rows gone, resent content preserved, no U op", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rebase-6";
    turn(st, sid, [M("a1", "alpha"), M("b1", "bravo"), M("c1", "charlie")]);
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo"), M(H(3), "charlie")]), twinFault(H(1), "a1"));
    assert.throws(() => cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo"), M(H(3), "charlie")]), twinFault(H(1), "a1"));
    const { view } = cTurn(st, sid, [M(H(1), "alpha"), M(H(2), "bravo"), M(H(3), "charlie")]);
    // every live row is the system row or an h_ row (a full rebase leaves no host id)
    assert.ok(
        view.every((r) => r.msgid === EGRESS_SYSTEM_MSGID || r.msgid.startsWith("h_")),
        `the baseline is all-h_ (got: ${view.map((r) => r.msgid).join(",")})`,
    );
    // the resent content survived under the new ids
    const h1 = view.find((r) => r.msgid === H(1))!;
    assert.ok(h1.bytes.includes("alpha"), "the content rode under the h_ id");
    // the structural key is msgid-scoped: the diff emitted I + D, never a U
    // (a U on a host row would be the unauthorized-update 500)
    const uRows = (dbOf(st).prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(sid) as { n: number }).n;
    assert.equal(Number(uRows), 0, "no U op — the host rows retired as a D-run, not updated in place");
});