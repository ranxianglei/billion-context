/**
 * 2026-12-10 (owner ruling — previous_response_id as identity anchor): the
 * chain anchor guard in recordEgressTurn.
 *
 * The responses lane declares a CHAIN turn when the body carries a non-empty
 * previous_response_id: the client states the turn continues a response. No
 * response-id registry exists server-side (upstream resp ids are never
 * persisted), so the declaration is unverifiable — and the record-only
 * (permissive) diff cannot tell "append a tail" from "my history is now only
 * this tail". A tail-only record against a full ledger therefore emits U
 * (over old rows) + D (the rest) and CORRUPTS the op log. Before the ""
 * server-issued identity (#8514) such turns failed loudly on the h_
 * hard-fail; since #8514 they would corrupt SILENTLY — this guard refuses
 * them BEFORE any write (EgressChainAnchorError → 400 +
 * x-bili-env-fault:chain_anchor_unresolved at the lane catch; recovery =
 * resend the full input without previous_response_id, the WS lane's existing
 * contract). Aligned with the x-bili-env anchor+tail model: an unverifiable
 * anchor is a fault (envelope_reanchor culture), never a guess — the B3
 * removal (#8469, "chain id is opaque") stands; this is its safety residue,
 * not a revival.
 *
 * Pinned here (both directions, AGENTS.md §7.3):
 *  1. idless ledger + declared tail-only chain turn → EgressChainAnchorError,
 *     flow untouched (the corruption case #8514 would have made silent);
 *  2. declared FULL resend with an addition (clean I-only diff) → records;
 *  3. declared turn whose only U is the system row → records (system churn
 *     is a controlled update, the armed gate's only allowed U);
 *  4. declared identical resend (zero-op diff) → records nothing, no fault;
 *  5. declared chain turn on an EMPTY ledger (bootstrap) → records;
 *  6. undeclared tail-only turn → records without a chain fault (the guard is
 *     declaration-driven), and the replacement is FROZEN — no U (the
 *     2026-12-16 no-U ruling; the permissive "edit = +U" contract is gone);
 *  7. host-id ledger + declared h_ tail → EgressIdentityFaultError FIRST
 *     (the re-base guard keeps precedence — identity loss outranks anchor);
 *  8. host-id ledger + declared msgid tail-only (D-run diff) →
 *     EgressChainAnchorError;
 *  9. declared empty-continuation (conversation []) against a full ledger →
 *     the D-run that would retire the WHOLE ledger faults.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    EGRESS_SYSTEM_MSGID,
    EgressIdentityFaultError,
    EgressChainAnchorError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-chain-anchor-"));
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

/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex. */
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;

let now = 9_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; capabilityDeclared?: boolean; chainDeclared?: boolean; prev?: EgressViewRow[] } = {},
) {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: opts.prev !== undefined ? opts.prev : st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
        capabilityDeclared: opts.capabilityDeclared ?? false,
        chainDeclared: opts.chainDeclared ?? false,
    });
}
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n;
const viewShape = (view: EgressViewRow[]) => view.map((r) => [r.msgid, r.rid, r.bytes]);

test("1: idless ledger + declared tail-only chain turn → EgressChainAnchorError, flow untouched", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-1";
    // Turn 1 (full, idless): records under the server-issued "" identity.
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    const before = st.egressStateView(sid);
    const countBefore = flowCount(dbOf(st), sid);
    assert.ok(before.length > 1, "the ledger has real rows to protect");
    // Turn 2: a chain DELTA — the client continues response resp_x and sends
    // only the new tail. The permissive diff would U over the old rows and D
    // the rest: the guard must refuse BEFORE the write.
    assert.throws(
        () => turn(st, sid, [M(H(3), "the tail")], { chainDeclared: true }),
        EgressChainAnchorError,
        "an unverifiable chain declaration with a ledger-rewriting diff is a 400-class fault",
    );
    assert.equal(flowCount(dbOf(st), sid), countBefore, "nothing was recorded — the turn failed atomically");
    assert.deepEqual(viewShape(st.egressStateView(sid)), viewShape(before), "the ledger view is untouched");
});

test("2: declared FULL resend with an addition (clean I-only diff) → records", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-2";
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant"), M(H(3), "next question")], { chainDeclared: true });
    assert.deepEqual(
        view.map((r) => [r.msgid, r.rid]),
        [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2], ["", 3]],
        "the addition records under \"\" with a fresh rid — the client carrying a response id is not punished",
    );
});

test("3: declared turn whose only U is the system row → records (system churn is exempt)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-3";
    turn(st, sid, [M(H(1), "hello")]);
    const view = turn(st, sid, [M(H(1), "hello")], { chainDeclared: true, systemText: "SYS2" });
    assert.deepEqual(
        view.map((r) => [r.msgid, r.rid, r.bytes]),
        [[EGRESS_SYSTEM_MSGID, 0, "SYS2"], ["", 1, JSON.stringify(M(H(1), "hello"))]],
        "the system row updates, the message row pins — no fault",
    );
});

test("4: declared identical resend (zero-op diff) → no fault, nothing new", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-4";
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    const countBefore = flowCount(dbOf(st), sid);
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")], { chainDeclared: true });
    assert.equal(view.length, 3, "the view is unchanged");
    assert.equal(flowCount(dbOf(st), sid), countBefore, "a zero-op diff appends nothing");
});

test("5: declared chain turn on an EMPTY ledger (bootstrap) → records", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-5";
    const view = turn(st, sid, [M(H(1), "hello")], { chainDeclared: true });
    assert.deepEqual(
        view.map((r) => [r.msgid, r.rid]),
        [[EGRESS_SYSTEM_MSGID, 0], ["", 1]],
        "turn-1 bootstrap records under \"\" — the guard protects an existing ledger, not a cold start",
    );
});

test("6: UNDECLARED tail-only turn → records without a chain fault; the replacement is FROZEN, no U (2026-12-16 no-U ruling)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-6";
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    // No previous_response_id declaration: the chain fault fires on the
    // DECLARATION, not on the diff shape — an undeclared tail-only turn
    // must not fault (the rollout gate must not brick a generic client).
    // What the 2026-12-16 no-U ruling CHANGED: the replacement no longer
    // overwrites anything. The h_ ids blank to the server-issued "" identity,
    // the row pairs with the ledger's first ""-row by occurrence and is
    // FROZEN to the accepted bytes; the row that vanished ("the answer")
    // retires as a D. A U row is an error now, in every mode.
    const view = turn(st, sid, [M(H(3), "replaced history")]);
    assert.equal(view.length, 2, "system + the frozen survivor — the turn recorded without faulting");
    assert.ok(view.some((r) => r.bytes.includes("hello")), "the survivor carries the LEDGER's accepted bytes");
    assert.ok(!view.some((r) => r.bytes.includes("replaced history")), "the replacement never overwrote the accepted row");
    const db = dbOf(st);
    const uCount = Number((db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(sid) as { c: number }).c);
    assert.equal(uCount, 0, "no U row exists — the no-U contract holds for undeclared turns too");
});

test("7: host-id ledger + declared h_ tail → EgressIdentityFaultError FIRST (identity outranks anchor)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-7";
    turn(st, sid, [M("u1", "hello")]);
    const countBefore = flowCount(dbOf(st), sid);
    // The session EVER held a real msgid (sticky everProven): an h_ tail is a
    // lost-id bug → the re-base guard fires before the diff, chain guard
    // never reached. Both are 400-class; the identity fault is the precise one.
    assert.throws(
        () => turn(st, sid, [M(H(9), "tail")], { chainDeclared: true }),
        EgressIdentityFaultError,
        "the host-id re-base guard keeps precedence over the chain guard",
    );
    assert.equal(flowCount(dbOf(st), sid), countBefore, "nothing was recorded");
});

test("8: host-id ledger + declared msgid tail-only (D-run diff) → EgressChainAnchorError", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-8";
    turn(st, sid, [M("u1", "hello"), M("a1", "the answer", "assistant")]);
    const before = st.egressStateView(sid);
    const countBefore = flowCount(dbOf(st), sid);
    // Real msgids (no h_ → the re-base guard stays quiet), but the turn is a
    // tail-only chain declaration: recording it would retire the host rows.
    assert.throws(
        () => turn(st, sid, [M("u2", "the tail")], { chainDeclared: true }),
        EgressChainAnchorError,
        "a host ledger is not re-based on an unverifiable chain tail either",
    );
    assert.equal(flowCount(dbOf(st), sid), countBefore, "nothing was recorded");
    assert.deepEqual(viewShape(st.egressStateView(sid)), viewShape(before), "the ledger view is untouched");
});

test("9: declared empty-continuation against a full ledger → the whole-ledger D-run faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-9";
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    const before = st.egressStateView(sid);
    // input absent + previous_response_id: the B3 fast path covers the
    // plugin lane, but an idless client lands here — recording an empty
    // conversation would D the ENTIRE ledger. The guard catches it.
    assert.throws(
        () => turn(st, sid, [], { chainDeclared: true }),
        EgressChainAnchorError,
        "an empty declared continuation must not retire the ledger",
    );
    assert.deepEqual(viewShape(st.egressStateView(sid)), viewShape(before), "the ledger view is untouched");
});

test.after(() => {
    for (const s of stores) { try { s.closeQuietly(); } catch { /* best effort */ } }
    fs.rmSync(dir, { recursive: true, force: true });
});