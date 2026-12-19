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
 *  2. declared FULL resend with an addition (clean I-only diff) → records;
 *  3. declared turn whose only U is the system row → records (system churn
 *     is a controlled update, the armed gate's only allowed U);
 *  4. declared identical resend (zero-op diff) → records nothing, no fault;
 *  5. declared chain turn on an EMPTY ledger (bootstrap) → records;
 *  6. undeclared tail-only turn → records without a chain fault (the guard is
 *     declaration-driven); the accepted rows stay FROZEN and there is no U
 *     (2026-12-16 no-U ruling). Under #8908 the h_ replacement APPENDS as a
 *     fresh row (it carries no rid) instead of freezing a survivor — the
 *     permissive "edit = +U" contract stays gone.
 * #8908 retired the former tests 1/8/9 (the guard's D-run trigger: a tail-only
 * or empty declared continuation faulted via a partial/whole-ledger D-run).
 * The normal record path is now a per-row rid upsert that emits no D, so those
 * turns append fresh rows and leave the accepted rows frozen in the ledger —
 * see the tombstone below test 6. The guard's live trigger (a non-system U
 * rewrite) is pinned in tests/egress-rid-row-identity.test.ts.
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
    opts: { systemText?: string; armed?: boolean; chainDeclared?: boolean; prev?: EgressViewRow[] } = {},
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
        chainDeclared: opts.chainDeclared ?? false,
    });
}
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n;

// #8908 retirement — former tests 1, 8 and 9 of this file are removed. They
// pinned the chain guard's D-run trigger: a tail-only (1, 8) or empty (9)
// declared continuation that a diff would record as a partial/whole-ledger
// D-run had to fault EgressChainAnchorError. #8908 made the non-reanchor /
// non-fold record path a per-row rid upsert (upsertEgressRows) that emits NO D
// — such a turn appends fresh rows and leaves the accepted rows frozen in the
// append-only ledger, so there is nothing to re-base and the guard's
// `ops.some(op => op.type === "D" || …U…)` never sees a D. "客户端裁剪历史不再
// 被主动拦截" is the stated win of #8908. The guard's LIVE trigger is the
// non-system U (a chain turn that would rewrite accepted bytes); that is still
// pinned by tests/egress-rid-row-identity.test.ts ("chain guard … content
// -rewrite U … the retire-D trigger is retired with the normal-path D"). The
// guard code itself is unchanged — its D branch is simply unreachable on the
// normal path now (diffEgressView only runs for reanchor/fold, and the fold
// booking never carries chainDeclared).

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
    // #8856: the pinned message row's bytes now carry the record-time citation
    // tag declaring their own rid (owner assertion #1 — every addressable flow
    // row's bytes carry one). The tag is the ONLY delta: id/role/contentType/
    // text content unchanged, and the system row still updates to SYS2.
    const pinnedBytes = JSON.stringify({ ...M(H(1), "hello"), text: `<acp dir="req" tokens="2" type="text">m00001</acp>\nhello` });
    assert.deepEqual(
        view.map((r) => [r.msgid, r.rid, r.bytes]),
        [[EGRESS_SYSTEM_MSGID, 0, "SYS2"], ["", 1, pinnedBytes]],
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

test("6: UNDECLARED tail-only turn → records without a chain fault; accepted rows stay FROZEN, no U (2026-12-16 no-U ruling; #8908: the replacement appends instead of freezing a survivor)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-chain-6";
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    // No previous_response_id declaration: the chain fault fires on the
    // DECLARATION, not on the diff shape — an undeclared tail-only turn
    // must not fault (the rollout gate must not brick a generic client).
    // The 2026-12-16 no-U ruling: the replacement never OVERWRITES an
    // accepted row. Pre-#8908 the h_ replacement paired with the ledger's
    // first ""-row by occurrence and was FROZEN to the accepted bytes (the
    // vanished row retired as a D, so the view collapsed to system + one
    // survivor). #8908: the normal record path is a per-row rid upsert that
    // emits no D — the h_ replacement carries no rid, so it APPENDS as a
    // fresh row and the accepted rows stay frozen in the append-only ledger.
    // Either way there is no U: the accepted bytes are never rewritten.
    const view = turn(st, sid, [M(H(3), "replaced history")]);
    assert.ok(view.some((r) => r.bytes.includes("hello")), "the accepted row 'hello' is untouched");
    assert.ok(view.some((r) => r.bytes.includes("the answer")), "the accepted row 'the answer' is untouched");
    assert.ok(view.some((r) => r.bytes.includes("replaced history")), "#8908: the replacement appended as a fresh row");
    const db = dbOf(st);
    const uCount = Number((db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(sid) as { c: number }).c);
    assert.equal(uCount, 0, "no U row exists — the no-U contract holds for undeclared turns too");
});

test.after(() => {
    for (const s of stores) { try { s.closeQuietly(); } catch { /* best effort */ } }
    fs.rmSync(dir, { recursive: true, force: true });
});