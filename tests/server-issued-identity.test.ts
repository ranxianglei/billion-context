/**
 * 2026-12-10 (owner task — server-issued identity): the IDLESS lane.
 * 2026-12-24 (#9271): re-pinned to the CURRENT contract after the #8953
 * identity-only reconcile and the #8949 "" birth landed.
 *
 * A client without stable message ids (pure proxy, MCP, any lane that never
 * sends an envelope / msgid header) records under the server-issued "" msgid:
 * rows are born WITHOUT an id (KDD #28 — the codec mints nothing on the
 * plane) and the rid the record leg allocates IS the message's stable number.
 * The wire shape that comes back binds by that number: rows echo with their
 * r<rid> bytes.id (or the m<rid> citation tag), reconcileEchoedOrphans binds
 * by rid with content as confirmation (#8953), and a row that carries a
 * content-hash (h_) identity is a HARD FAULT — the identity chain broke, and
 * there is no fingerprint fallback (test 12).
 *
 * Pinned here:
 *  1. first turn records: msgid "", rids dense from 1, system row 0;
 *  2. an identical resend is a no-op (zero ops, rids preserved);
 *  3. an EDIT on a recorded row converges to a U on the SAME rid (unarmed —
 *     the #8953 req-convergence contract; the rid never re-bases), the edit
 *     is a fixed point, and an ARMED session refuses the full rewrite
 *     (35d77c9: re-writing an accepted rid is a full-mode fault);
 *  4. an append continues the rid sequence above the frontier;
 *  5. identical-content rows stay distinct — identity is the rid, not the
 *     content, so nothing collapses;
 *  6. a server restart preserves every rid, and the cold-load overlay seeds
 *     the citation space from the recorded r<rid> bytes ids;
 *  7. stampEgressRids (positional) and stampFlowNumbers (structured row rid,
 *     #9052) both stamp the issued numbers onto idless cores;
 *  8. the server-issued reply is recorded at return time with the r<rid>
 *     bytes identity (#8908 res rewrite — never a kernel h_/"" id) and is
 *     idempotent at the tail;
 *  9. the return-time path never re-bases a HOST ledger (#8751);
 *  10. a multi-part reply is idempotent (review M3/M1) — #9271: the tail
 *     guard compares CONTENT (the recorded bytes.id is r<rid>, the incoming
 *     reply id is "" — comparing ids could never match);
 *  11. a turn-separator row is refused at the record seam (#9121 —
 *     ordering separators are outbound-only);
 *  12. an h_ row identity is a hard fault, fail-closed (#8953 point-1);
 *  13. "" birth + the issued r<rid> wire shape binds back onto the born row
 *      (the identity chain completes; #8949 birth, #8953 binding) — and the
 *      "" strip never makes content optional (drift lands as a U, not a
 *      silent absorption);
 *  14. deriveCanonicalMessageId mints "" under egressPlaneOn (#8949) — the
 *     plumbing baseIdOfCore now passes (#9271 fix A);
 *  15. baseIdOfCore itself mints "" for all four core kinds on the plane —
 *     the fix-A regression pin (revert handoff-response.ts → this goes red).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EGRESS_SYSTEM_MSGID, EgressIdentityFaultError, EgressInvariantFaultError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { rebuildEgressKstateOverlay, egressBlockView } from "../src/storage/egress-block.ts";
import { stampEgressRids, stampFlowNumbers, recordEgressReply } from "../src/server/egress-lane-io.ts";
import { deriveCanonicalMessageId } from "acp-kernel/wire";
import type { BiliMessage } from "acp-kernel/wire";
import { baseIdOfCore } from "../src/server/handoff-response.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-server-issued-"));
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

/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex (+ ClusterCounter _N).
 *  Post-#9271 this shape is a HARD FAULT on the record leg (#8953) — it only
 *  appears here as the fault trigger (test 12) and the host-ledger reply id
 *  (test 9, refused by the ledgerIsHost guard before identity handling). */
const H = (n: number, suffix?: number) => `h_${n.toString(16).padStart(16, "0")}${suffix === undefined ? "" : `_${suffix}`}`;
const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;

let now = 5_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], opts: { systemText?: string; armed?: boolean } = {}) {
    return recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    }));
}
const flowOps = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT row_type, rid, msgid FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ row_type: string; rid: number | null; msgid: string | null }>);
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) => flowOps(db, sid).length;

test("1: an idless first turn records under the server-issued \"\" identity — rids dense from 1", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-1";
    const view = turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")]);
    assert.deepEqual(
        view.map((r) => [r.msgid, r.rid]),
        [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]],
        "system sentinel 0; both idless rows under msgid \"\" with issued rids 1,2",
    );
    assert.ok(flowOps(dbOf(st), sid).every((o) => o.msgid === null || o.msgid !== "" || o.row_type === "I"), "flow rows carry the \"\" identity");
    assert.ok(!view.some((r) => r.msgid.startsWith("h_")), "no content-hash id entered the ledger");
});

test("2: an identical idless resend is a no-op — zero ops, rids preserved", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-2";
    const t1 = [M("r1", "hello"), M("r2", "the answer", "assistant")];
    turn(st, sid, t1);
    const before = flowCount(dbOf(st), sid);
    const view = turn(st, sid, t1);
    assert.equal(flowCount(dbOf(st), sid), before, "an unchanged resend records NOTHING (the diff is sparse)");
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2], "rids preserved");
});

test("3: an EDIT on a recorded row converges to a U on the SAME rid — the rid never re-bases, the edit is a fixed point, and an ARMED session refuses the full rewrite (#8953 convergence, 35d77c9)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-3";
    turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")]);
    // The client edits its own history: the row is matched by its issued rid,
    // and the content drift converges to a U ON THE SAME RID (the #8953
    // req-convergence contract). The 2026-12-16 no-U freeze pinned the
    // h_-fingerprint era, where the client re-minted the hash on every edit;
    // the hash is gone (#8949), the rid is the identity, and an edit of a rid
    // is a U — never a re-base.
    const view = turn(st, sid, [M("r1", "hello"), M("r2", "the answer, corrected", "assistant")]);
    assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]], "same rids — no re-base");
    const u = flowOps(dbOf(st), sid).filter((o) => o.row_type === "U");
    assert.equal(u.length, 1, "the edit lands as exactly one U on the edited row's rid");
    const row = view.find((r) => r.rid === 2)!;
    assert.ok(row.bytes!.includes("the answer, corrected"), "the edited bytes are live");
    // The edit is a fixed point: re-sending the edited content records nothing.
    const before = flowCount(dbOf(st), sid);
    turn(st, sid, [M("r1", "hello"), M("r2", "the answer, corrected", "assistant")]);
    assert.equal(flowCount(dbOf(st), sid), before, "a repeated edit is a no-op");
    // An ARMED session must not accept a full-conversation rewrite of accepted
    // rids — even a converged resend is the full-mode shape (35d77c9).
    assert.throws(
        () => turn(st, sid, [M("r1", "hello"), M("r2", "the answer, corrected", "assistant")], { armed: true }),
        (err: unknown) => err instanceof EgressInvariantFaultError && /full-duplicate write to existing ledger row rid/.test((err as Error).message),
        "armed refuses the full rewrite of accepted rids",
    );
    assert.equal(flowCount(dbOf(st), sid), before, "the armed refusal is fail-closed — nothing recorded");
});

test("4: an idless append continues the rid sequence above the frontier", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-4";
    turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")]);
    const view = turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant"), M("r3", "follow-up")]);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "the fresh row takes rid 3 (above the flow frontier)");
});

test("5: identical-content rows stay distinct — identity is the rid, not the content, so nothing collapses", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-5";
    // Three rows with byte-identical content, each issued its own rid: the
    // ledger pairs a resend with its row BY RID, so the duplicate group stays
    // distinct without any content guessing (#8953).
    const t1 = [M("r1", "same text"), M("r2", "same text"), M("r3", "same text")];
    const view = turn(st, sid, t1);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "three distinct rows, three rids");
    const before = flowCount(dbOf(st), sid);
    const view2 = turn(st, sid, t1);
    assert.equal(flowCount(dbOf(st), sid), before, "the resend collapses nothing and records nothing");
    assert.deepEqual(view2.map((r) => r.rid), [0, 1, 2, 3], "rids preserved through the duplicate group");
});

test("6: a server restart preserves every rid and seeds the citation space from the recorded r<rid> bytes", { timeout: 60_000 }, () => {
    const sid = "s-idless-6";
    const store1 = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(store1);
    _setStoreForTest(store1);
    const st1 = store1.egressOpLogStore()!;
    const t1 = [M("r1", "hello"), M("r2", "the answer", "assistant")];
    turn(st1, sid, t1);
    const before = st1.egressStateView(sid).map((r) => [r.msgid, r.rid]);

    // the process dies; a new one opens the SAME directory (cold load).
    store1.closeQuietly();
    stores.splice(stores.indexOf(store1), 1);
    const store2 = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(store2);
    _setStoreForTest(store2);
    const st2 = store2.egressOpLogStore()!;

    assert.deepEqual(st2.egressStateView(sid).map((r) => [r.msgid, r.rid]), before, "the view survives the restart byte-for-byte");
    // The cold-load overlay: rows are keyed by their recorded bytes ids —
    // post-#9052 that id IS the issued r<rid>, so the citation space re-seeds
    // with the ISSUED numbers (no id parsing, no hash table).
    const db = dbOf(st2);
    // #9143: the load source — materialized blocks + bounded residual point query.
    const overlay = rebuildEgressKstateOverlay(egressBlockView(db, sid), st2.egressStateView(sid)) as {
        messageRefs?: { byRaw: Record<string, string>; byRef: Record<string, string> };
    };
    assert.equal(overlay.messageRefs?.byRaw["r1"], "m00001", "the cold seed keys the recorded r<rid> at its issued number");
    assert.equal(overlay.messageRefs?.byRaw["r2"], "m00002", "second row, second number");
    assert.equal(overlay.messageRefs?.byRef["m00001"], "r1", "byRef maps the number back to the issued id");

    // the live stamp after the restart: every row is now IN the view, so the
    // positional stamp re-issues the same numbers (no tag drift).
    const stamped = stampEgressRids(st2, sid, t1 as unknown as BiliMessage[], undefined) as Array<{ ledgerSeq?: number }>;
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "stampEgressRids re-stamps the issued numbers after the restart");
});

test("7: both stampers reach idless cores — the structured-rid path (#9052) and the positional path", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-7";
    // #9052: the compress face bakes the row's STRUCTURED rid (row.rid) onto
    // the rebuilt cores — the record leg numbers every row (#8908) and the
    // number travels WITH the row, so an idless ("" identity) row is numbered
    // exactly as precisely as any other. No table, no id parsing: the rid is
    // a structured field, never a string to recover.
    turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")]);
    const rows = st.egressStateView(sid).filter((r) => r.type !== "system");
    const rebuilt = rows.map((r) => JSON.parse(r.bytes) as BiliMessage);
    const seqs = stampFlowNumbers(rebuilt, rows, {}, new Set<string>()) as Array<{ ledgerSeq?: number }>;
    assert.deepEqual(seqs.map((m) => m.ledgerSeq), [1, 2], "stampFlowNumbers bakes each row's structured rid onto the idless cores");
    // the positional stamper (the prepare lanes): rows already in the view
    // keep their issued numbers; a FRESH row takes the kernel counter number,
    // which IS the rid the diff will allocate (one space by construction —
    // the system row consumes no number, 2026-11-29).
    const rids = stampEgressRids(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")] as unknown as BiliMessage[], undefined) as Array<{ ledgerSeq?: number }>;
    assert.deepEqual(rids.map((m) => m.ledgerSeq), [1, 2], "stampEgressRids re-stamps the recorded rows positionally");
    // and after the record, the fresh row's number is its rid:
    const view = turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant"), M("r3", "fresh")]);
    assert.equal(view[3]!.rid, 3, "the fresh row's issued number is rid 3 — the same number the counter hands it live");
});

test("8: the server-issued reply is recorded at return time and survives a restart", { timeout: 60_000 }, () => {
    const sid = "s-idless-8";
    const store1 = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(store1);
    _setStoreForTest(store1);
    const st1 = store1.egressOpLogStore()!;
    // The idless request turn (the client sent no id).
    turn(st1, sid, [M("r1", "what is 2+2?")]);
    const before = st1.egressStateView(sid);
    const frontierBefore = Math.max(...before.map((r) => r.rid ?? 0));

    // The server returns the reply — recordEgressReply mints its rid NOW
    // (2026-12-10 server-issued identity: the reply is a first-class ledger
    // row, not a metadata stash that egress sessions strip on persist).
    // #9271: the reply is BORN WITHOUT AN ID (KDD #28 — the kernel mints
    // nothing on the plane); the record leg issues its rid and rewrites the
    // bytes identity to r<rid> (#8908). PRE-#9271 this reply carried a
    // kernel h_ here — the identity that faulted the record leg and broke
    // the chain (baseIdOfCore derived it off-plane; fix A passes the plane).
    const reply = [{ id: "", role: "assistant", contentType: "text", text: "4" }] as unknown as BiliMessage[];
    const ok = recordEgressReply(sid, reply, undefined, st1);
    assert.equal(ok, true, "the reply is recorded");

    const after = st1.egressStateView(sid);
    assert.equal(after.length, before.length + 1, "exactly one new row — the reply");
    const replyRow = after[after.length - 1]!;
    assert.equal(replyRow.msgid, "", "the reply carries the server-issued \"\" identity");
    assert.ok((replyRow.rid ?? 0) > frontierBefore, "the reply rid is above the request frontier");
    assert.equal(replyRow.role, "assistant");
    assert.ok(replyRow.bytes!.includes(`"id":"r${replyRow.rid}"`), "the reply bytes carry the server-issued r<rid> identity (#8908 rewrite)");
    assert.ok(!replyRow.bytes!.includes("h_"), "no content-hash id in the reply bytes");
    // The request rows are untouched — the rebuild is byte-faithful, so the
    // diff sees them unchanged and records ONLY the reply tail (no spurious U).
    assert.deepEqual(
        after.slice(0, before.length).map((r) => [r.msgid, r.rid, r.bytes]),
        before.map((r) => [r.msgid, r.rid, r.bytes]),
        "the request rows are unchanged — no spurious ops",
    );

    // Idempotency: re-recording the SAME reply (a retry / degenerate
    // continuation) is a no-op — the ledger already holds it at the tail.
    // #9271: the guard compares CONTENT — the recorded bytes.id is r<rid>
    // while the incoming reply id is "", so the old id comparison could
    // never match and every retry duplicated the tail.
    const ok2 = recordEgressReply(sid, reply, undefined, st1);
    assert.equal(ok2, false, "an identical reply at the tail is not re-recorded");
    assert.equal(st1.egressStateView(sid).length, after.length, "no duplicate row");

    // The restart: the reply SURVIVES. The old behaviour lost it — the reply
    // lived only in the session-metadata stash, which egress sessions strip on
    // persist, so an idle session's last turn was gone after a restart.
    store1.closeQuietly();
    stores.splice(stores.indexOf(store1), 1);
    const store2 = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(store2);
    _setStoreForTest(store2);
    const st2 = store2.egressOpLogStore()!;
    const survived = st2.egressStateView(sid);
    assert.deepEqual(
        survived.map((r) => [r.msgid, r.rid, r.role]),
        after.map((r) => [r.msgid, r.rid, r.role]),
        "the reply survives the restart byte-for-byte",
    );
    assert.ok(survived.some((r) => r.role === "assistant" && r.bytes!.includes(`"id":"r${replyRow.rid}"`)), "the recorded reply is still there after the restart");
});

test("9: the return-time recordEgressReply never re-bases a HOST ledger under a content-hash reply id — #8751 records the host reply at CAPTURE time instead (msgid=\"\" + server rid, via reply.save(); see egress-orphan-reconcile \"policy (#8751)\")", { timeout: 60_000 }, () => {
    const sid = "s-host-9";
    const store1 = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(store1);
    _setStoreForTest(store1);
    const st1 = store1.egressOpLogStore()!;
    // A HOST/client-id ledger (the plugin lane): the request row carries its
    // client msgid, NOT "". This is the lane the request re-base guard protects.
    turn(st1, sid, [M("host-u1", "what is 2+2?", "user")]);
    const before = st1.egressStateView(sid);
    assert.ok(before.some((r) => r.msgid === "host-u1"), "the request row carries its host id");

    // #8751: a host reply IS recorded — but at CAPTURE time (reply.save() calls
    // recordEgressGenerationOrphan), landing a msgid="" row with a server rid;
    // see egress-orphan-reconcile "policy (#8751)". This test pins the OTHER
    // path: the return-time recordEgressReply re-base. Called standalone with a
    // content-hash (h_) reply on a host ledger it must record NOTHING — the
    // re-base guard refuses to re-base a host ledger under hash ids (the
    // permanent client-id loss it exists to prevent). In the live flow the
    // capture pass lands the reply first and this path is idempotent, so it
    // never reaches the re-base guard; standalone it faults safe (returns false).
    const reply = [{ id: H(2), role: "assistant", contentType: "text", text: "4" }] as unknown as BiliMessage[];
    const ok = recordEgressReply(sid, reply, undefined, st1);
    assert.equal(ok, false, "the return-time re-base path records nothing on a host ledger (the capture-time pass owns the host reply)");

    // The host ledger is untouched by THIS path — no "" reply row, no re-base.
    const after = st1.egressStateView(sid);
    assert.deepEqual(
        after.map((r) => [r.msgid, r.rid, r.bytes]),
        before.map((r) => [r.msgid, r.rid, r.bytes]),
        "the host ledger is unchanged — the return-time path appended nothing",
    );
    assert.ok(!after.some((r) => r.msgid === ""), "no \"\" reply row from the return-time path");
    assert.equal(after.length, before.length, "the row count is unchanged");
});

test("10: a multi-part reply is idempotent — a repeated 2-message reply at the tail is NOT re-recorded (review M3/M1, #9271 content comparison)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-10";
    // An idless request turn.
    turn(st, sid, [M("r1", "do both", "user")]);
    const before = st.egressStateView(sid);
    // A multi-part server reply (the chain-continuation shape: assistant text +
    // a second part), born without ids (#8949). Record it.
    const reply = [
        { id: "", role: "assistant", contentType: "text", text: "sure" },
        { id: "", role: "assistant", contentType: "text", text: "and again" },
    ] as unknown as BiliMessage[];
    const ok = recordEgressReply(sid, reply, undefined, st);
    assert.equal(ok, true, "the multi-part reply is recorded");
    const after = st.egressStateView(sid);
    assert.equal(after.length, before.length + 2, "exactly two new rows — the reply pair");

    // The SAME multi-part reply again (a retry / degenerate continuation — a
    // chain client uses previous_response_id and NEVER re-sends history, so this
    // tail comparison is the only signal). The generalized guard compares the
    // whole tail sequence (same count, same role + same content per position) →
    // a retry → NOT re-recorded. PRE-#9271 the guard compared the id field —
    // recorded r<rid> vs incoming "" — which never matched, so a multi-part
    // reply duplicated PERMANENTLY (no later request diff can remove it, and a
    // restart shows the reply twice to the model).
    const ok2 = recordEgressReply(sid, reply, undefined, st);
    assert.equal(ok2, false, "a repeated 2-message reply at the tail is not re-recorded");
    assert.equal(st.egressStateView(sid).length, after.length, "no duplicate rows");

    // A genuinely DIFFERENT continuation (different content) still records.
    const reply2 = [
        { id: "", role: "assistant", contentType: "text", text: "next" },
        { id: "", role: "assistant", contentType: "text", text: "steps" },
    ] as unknown as BiliMessage[];
    const ok3 = recordEgressReply(sid, reply2, undefined, st);
    assert.equal(ok3, true, "a genuinely different continuation is recorded");
    assert.equal(st.egressStateView(sid).length, after.length + 2, "the new continuation adds two rows");
});

test("11: a turn-separator row is refused at the record seam — ordering separators are outbound-only (#9121); the idless lane keeps its issued identity either way", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-11";
    turn(st, sid, [M("r1", "what is 2+2?")]);
    assert.equal(st.egressHasHostMsgid?.(sid), false, "idless session is not proven by the record leg");
    // #9121: the record seam refuses separator rows outright
    // (EgressInvariantFaultError) — ordering separators are OUTBOUND-ONLY
    // (src/turn-separator.ts). PRE-#9121 the ordering repair booked its
    // acp_turn_sep_* carrier through recordEgressTurn and the carrier flipped
    // ledgerIsHost (run4 proxy rv4-rv6: the assistant reply was never
    // appended); the seam now makes that corruption shape unreachable at the
    // write. The read-time heal (withoutTurnSeparators) covers legacy ledgers
    // that still hold pre-seam carrier rows.
    assert.throws(
        () => turn(st, sid, [M("r1", "what is 2+2?"), M("acp_turn_sep_1", "\n\n", "user")]),
        (err: unknown) => err instanceof EgressInvariantFaultError && /turn separator row/.test((err as Error).message),
        "the separator row is refused at the record seam",
    );
    // The refusal is fail-closed: the ledger still holds exactly the first turn.
    const view = st.egressStateView(sid);
    assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1]], "nothing was booked past the refused separator");
    // And the idless reply path is unaffected — the reply still records.
    const ok = recordEgressReply(sid, [{ id: "", role: "assistant", contentType: "text", text: "4" }] as unknown as BiliMessage[], undefined, st);
    assert.equal(ok, true, "the reply records despite the refused separator attempt");
});

test("12: a content-hash (h_) row identity is a HARD FAULT — fail-closed, nothing recorded (#8953 point-1: no fingerprint fallback)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-fault-12";
    // The h_ shape means the identity chain broke somewhere upstream (a codec
    // that minted a content-hash id on the plane — exactly what #9271's fix A
    // removed from baseIdOfCore). The record leg refuses it loudly: an h_ id
    // is a FINGERPRINT, never an identity, and there is no fallback.
    assert.throws(
        () => turn(st, sid, [M(H(1), "hello")]),
        (err: unknown) => err instanceof EgressIdentityFaultError && /content-hash id/.test((err as Error).message),
        "the h_ identity faults the record leg",
    );
    assert.equal(flowCount(dbOf(st), sid), 0, "fail-closed — the faulted row never reaches the ledger");
});

test("13: rows born with \"\" (KDD #28) take dense rids, and the issued r<rid> wire shape binds back onto the born row — zero ops (#8953 binding completes the identity chain)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-birth-13";
    const born = turn(st, sid, [M("", "hello"), M("", "the answer", "assistant")]);
    assert.deepEqual(born.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]], "born rows take the issued rids 1,2");
    // The same rows in their issued wire shape: the record leg stamped r<rid>
    // onto the res row, and the req row echoes its issued number the same way
    // the wire codec does. The echo binds onto the born rows by rid — the
    // "" birth marker is stripped as a server-managed id (#9271), the tag
    // layer is stripped, and the content confirms (#8953).
    const before = flowCount(dbOf(st), sid);
    const view = turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")]);
    assert.equal(flowCount(dbOf(st), sid), before, "the issued shape binds onto the born rows — nothing re-recorded");
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2], "rids preserved");
    assert.ok(!view.some((r) => r.bytes!.includes("h_")), "no content-hash id anywhere");
    // The negative direction (#9271 review): the "" strip never makes content
    // optional. A born-"" row whose content DIFFERS from its r<rid> echo is
    // NOT absorbed — the drift converges to a U on the same rid (test 3's
    // shape), never a silent zero-op absorption.
    const beforeDrift = flowCount(dbOf(st), sid);
    const drifted = turn(st, sid, [M("r1", "hello"), M("r2", "a DIFFERENT answer", "assistant")]);
    assert.ok(flowCount(dbOf(st), sid) > beforeDrift, "content drift is not absorbed by the \"\" strip — it lands as a U");
    assert.ok(drifted.find((r) => r.rid === 2)!.bytes!.includes("a DIFFERENT answer"), "the drifted bytes converge onto the same rid");
});

test("14: deriveCanonicalMessageId mints no id under egressPlaneOn (#8949) — baseIdOfCore now passes the plane flag (#9271 fix A)", { timeout: 60_000 }, () => {
    assert.equal(deriveCanonicalMessageId("user", "text", "hello", { egressPlaneOn: true }), "", "on-plane: no identity — the record leg issues it");
    assert.equal(deriveCanonicalMessageId("assistant", "tool-call", "{}", { egressPlaneOn: true, toolName: "bash" }), "");
    const off = deriveCanonicalMessageId("user", "text", "hello");
    assert.match(off, /^h_[0-9a-f]{16}$/, "off-plane: content-addressed fingerprint, unchanged");
    assert.equal(deriveCanonicalMessageId("user", "text", "hello", { egressPlaneOn: false }), off, "explicit false is the same off-plane bytes");
});

test("15: baseIdOfCore mints NO content-hash id on the plane — the #9271 fix-A regression pin (revert handoff-response.ts and this goes red)", { timeout: 60_000 }, () => {
    // The reply-fallback leg derives reply ids through baseIdOfCore →
    // ClusterCounter. PRE-#9271 it derived the off-plane h_ fingerprint even
    // on the plane, leaking h_ into the recorded reply bytes (the identity-
    // chain break this issue fixes). On-plane every core kind must mint ""
    // (KDD #28) — the record leg issues the server-issued r<rid>. Tests 8/10
    // hand-build "" replies and bypass this function, so without this pin a
    // refactor dropping the plane argument would ship silently green.
    const cores: BiliMessage[] = [
        { role: "user", contentType: "text", text: "hello" } as BiliMessage,
        { role: "assistant", contentType: "reasoning", text: "thinking" } as BiliMessage,
        { role: "assistant", contentType: "tool-call", text: '{"command":"ls"}', toolName: "bash" } as BiliMessage,
        { role: "tool", contentType: "tool-result", text: "out", toolName: "bash" } as BiliMessage,
    ];
    for (const m of cores) {
        assert.equal(baseIdOfCore(m), "", `on-plane base id for ${m.contentType} must be "" (the record leg issues r<rid>), got ${JSON.stringify(baseIdOfCore(m))}`);
    }
});
