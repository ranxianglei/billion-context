/**
 * 2026-12-10 (owner task — server-issued identity): the IDLESS lane.
 *
 * A client without stable message ids (pure proxy, MCP, any lane that never
 * sends an envelope / msgid header) used to be unable to record at all: the
 * kernel content-hash id (h_) reached the flow write and the 2026-12-09
 * universal gate failed the WHOLE request. The ruling is amended: an h_ id
 * is a FINGERPRINT, not an identity — the ledger records such rows under the
 * server-issued "" msgid, and the rid diffEgressView allocates IS the
 * message's stable number (the ACP tag "m"+rid). Matching never depends on
 * the hash: structural key + occurrence order pair a resend with its row,
 * so an edit lands on the SAME rid — and since the 2026-12-16 no-U ruling
 * the accepted row is FROZEN: the edit is dropped, never recorded as a U.
 *
 * Pinned here:
 *  1. first turn records: msgid "", rids dense from 1, system row 0;
 *  2. an identical resend is a no-op (zero ops, rids preserved);
 *  3. an EDIT on an idless row is FROZEN — zero ops, the ledger's bytes win
 *     (2026-12-16 owner ruling; the record-only "edit = +U" contract is
 *     superseded);
 *  4. an append continues the rid sequence above the frontier;
 *  5. duplicate-content rows (ClusterCounter _N variants) stay distinct —
 *     occurrence matching, no collapse;
 *  6. a server restart preserves every rid, and the cold-load overlay seeds
 *     the citation space from the recorded BYTES ids (no tag drift);
 *  7. stampEgressRids (positional) and stampFlowNumbers (structured row rid,
 *     #9052) both stamp the issued numbers onto idless cores.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EGRESS_SYSTEM_MSGID, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { rebuildEgressKstateOverlay, egressBlockReplayPaged, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { stampEgressRids, stampFlowNumbers, recordEgressReply } from "../src/server/egress-lane-io.ts";
import type { BiliMessage } from "acp-kernel/wire";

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

/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex (+ ClusterCounter _N). */
const H = (n: number, suffix?: number) => `h_${n.toString(16).padStart(16, "0")}${suffix === undefined ? "" : `_${suffix}`}`;
const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;

let now = 5_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], opts: { systemText?: string; armed?: boolean } = {}) {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    });
}
const flowOps = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT row_type, rid, msgid FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ row_type: string; rid: number | null; msgid: string | null }>);
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) => flowOps(db, sid).length;

test("1: an idless first turn records under the server-issued \"\" identity — rids dense from 1", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-1";
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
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
    const t1 = [M(H(1), "hello"), M(H(2), "the answer", "assistant")];
    turn(st, sid, t1);
    const before = flowCount(dbOf(st), sid);
    const view = turn(st, sid, t1);
    assert.equal(flowCount(dbOf(st), sid), before, "an unchanged resend records NOTHING (the diff is sparse)");
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2], "rids preserved");
});

test("3: an EDIT on an idless row is FROZEN — zero ops, the ledger's bytes win (2026-12-16 no-U ruling)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-3";
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    // the client edits its own history: the content hash CHANGES (the kernel
    // re-mints), yet the row is matched by structure + occurrence order —
    // the rid is the identity, not the fingerprint. Under the 2026-12-16
    // no-U ruling the accepted row is FROZEN: the drift is dropped, never
    // recorded as a U (the old permissive "edit = +U" contract is gone).
    const view = turn(st, sid, [M(H(1), "hello"), M(H(9), "the answer, corrected", "assistant")]);
    assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]], "same rids — no re-base");
    const u = flowOps(dbOf(st), sid).filter((o) => o.row_type === "U");
    assert.equal(u.length, 0, "zero U — the edited row is frozen to the ledger bytes");
    const row = view.find((r) => r.rid === 2)!;
    assert.ok(row.bytes.includes("the answer"), "the ledger's bytes are live");
    assert.ok(!row.bytes.includes("corrected"), "the client's edit never lands");
    // a repeated drifted resend stays op-free (the freeze is idempotent)
    const before = flowCount(dbOf(st), sid);
    turn(st, sid, [M(H(1), "hello"), M(H(9), "the answer, corrected", "assistant")]);
    assert.equal(flowCount(dbOf(st), sid), before, "a repeated drifted resend records NOTHING");
});

test("4: an idless append continues the rid sequence above the frontier", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-4";
    turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant"), M(H(3), "follow-up")]);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "the fresh row takes rid 3 (above the flow frontier)");
});

test("5: duplicate-content rows stay distinct — occurrence matching, no collapse", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-5";
    // the kernel's ClusterCounter gives identical content distinct _N ids —
    // both map to the "" identity; the diff pairs them by occurrence order.
    const t1 = [M(H(1), "same text"), M(H(1, 1), "same text"), M(H(1, 2), "same text")];
    const view = turn(st, sid, t1);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2, 3], "three distinct rows, three rids");
    const before = flowCount(dbOf(st), sid);
    const view2 = turn(st, sid, t1);
    assert.equal(flowCount(dbOf(st), sid), before, "the resend collapses nothing and records nothing");
    assert.deepEqual(view2.map((r) => r.rid), [0, 1, 2, 3], "rids preserved through the duplicate group");
});

test("6: a server restart preserves every rid and seeds the citation space from the recorded bytes", { timeout: 60_000 }, () => {
    const sid = "s-idless-6";
    const store1 = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(store1);
    _setStoreForTest(store1);
    const st1 = store1.egressOpLogStore()!;
    const t1 = [M(H(1), "hello"), M(H(2), "the answer", "assistant")];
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
    // the cold-load overlay: "" rows are keyed by their recorded bytes ids,
    // so the kernel's citation space re-seeds with the ISSUED numbers.
    const db = dbOf(st2);
    const blk = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_block_flow WHERE session_id = ?").get(sid) as { mx: number };
    const replay = Number(blk.mx) > 0
        ? egressBlockReplayPaged(db, sid, Number(blk.mx))
        : { blocks: new Map<string, EgressBlockSnapshot>(), kstate: null };
    const overlay = rebuildEgressKstateOverlay(replay, st2.egressStateView(sid)) as {
        messageRefs?: { byRaw: Record<string, string>; byRef: Record<string, string> };
    };
    assert.equal(overlay.messageRefs?.byRaw[H(1)], "m00001", "the cold seed keys the recorded bytes id at its issued number");
    assert.equal(overlay.messageRefs?.byRaw[H(2)], "m00002", "second row, second number");
    assert.equal(overlay.messageRefs?.byRef["m00001"], H(1), "byRef maps the number back to the wire id");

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
    const seqs = stampFlowNumbers(rebuilt, rows) as Array<{ ledgerSeq?: number }>;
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
    turn(st1, sid, [M(H(1), "what is 2+2?")]);
    const before = st1.egressStateView(sid);
    const frontierBefore = Math.max(...before.map((r) => r.rid ?? 0));

    // The server returns the reply — recordEgressReply mints its rid NOW
    // (2026-12-10 server-issued identity: the reply is a first-class ledger
    // row, not a metadata stash that egress sessions strip on persist).
    const reply = [{ id: H(2), role: "assistant", contentType: "text", text: "4" }] as unknown as BiliMessage[];
    const ok = recordEgressReply(sid, reply, undefined, st1);
    assert.equal(ok, true, "the reply is recorded");

    const after = st1.egressStateView(sid);
    assert.equal(after.length, before.length + 1, "exactly one new row — the reply");
    const replyRow = after[after.length - 1]!;
    assert.equal(replyRow.msgid, "", "the reply carries the server-issued \"\" identity");
    assert.ok((replyRow.rid ?? 0) > frontierBefore, "the reply rid is above the request frontier");
    assert.equal(replyRow.role, "assistant");
    assert.ok(replyRow.bytes!.includes(H(2)), "the reply bytes carry the deterministic kernel id");
    // The request rows are untouched — the rebuild is byte-faithful, so the
    // diff sees them unchanged and records ONLY the reply tail (no spurious U).
    assert.deepEqual(
        after.slice(0, before.length).map((r) => [r.msgid, r.rid, r.bytes]),
        before.map((r) => [r.msgid, r.rid, r.bytes]),
        "the request rows are unchanged — no spurious ops",
    );

    // Idempotency: re-recording the SAME reply (a retry / degenerate
    // continuation) is a no-op — the ledger already holds it at the tail.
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
    assert.ok(survived.some((r) => r.role === "assistant" && r.bytes!.includes(H(2))), "the recorded reply is still there after the restart");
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

test("10: a multi-part reply is idempotent — a repeated 2-message reply at the tail is NOT re-recorded (review M3/M1)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-10";
    // An idless request turn.
    turn(st, sid, [M(H(1), "do both", "user")]);
    const before = st.egressStateView(sid);
    // A multi-part server reply (the chain-continuation shape: assistant text +
    // a second part). Record it.
    const reply = [
        { id: H(2), role: "assistant", contentType: "text", text: "sure" },
        { id: H(3), role: "assistant", contentType: "text", text: "and again" },
    ] as unknown as BiliMessage[];
    const ok = recordEgressReply(sid, reply, undefined, st);
    assert.equal(ok, true, "the multi-part reply is recorded");
    const after = st.egressStateView(sid);
    assert.equal(after.length, before.length + 2, "exactly two new rows — the reply pair");

    // The SAME multi-part reply again (a retry / degenerate continuation — a
    // chain client uses previous_response_id and NEVER re-sends history, so this
    // tail comparison is the only signal). The generalized guard compares the
    // whole tail sequence (same count, same role + kernel id per position) → a
    // retry → NOT re-recorded. PRE-FIX the guard was gated on length===1, so a
    // multi-part reply duplicated PERMANENTLY (no later request diff can remove
    // it, and a restart shows the reply twice to the model).
    const ok2 = recordEgressReply(sid, reply, undefined, st);
    assert.equal(ok2, false, "a repeated 2-message reply at the tail is not re-recorded");
    assert.equal(st.egressStateView(sid).length, after.length, "no duplicate rows");

    // A genuinely DIFFERENT continuation (different kernel ids) still records.
    const reply2 = [
        { id: H(4), role: "assistant", contentType: "text", text: "next" },
        { id: H(5), role: "assistant", contentType: "text", text: "steps" },
    ] as unknown as BiliMessage[];
    const ok3 = recordEgressReply(sid, reply2, undefined, st);
    assert.equal(ok3, true, "a genuinely different continuation is recorded");
    assert.equal(st.egressStateView(sid).length, after.length + 2, "the new continuation adds two rows");
});

test("11: a record-only/idless lane keeps recording its reply after an ordering repair mints an acp_turn_sep carrier — the server-issued separator is NOT a host id (run4 proxy rv4-rv6: the carrier flipped ledgerIsHost and the assistant reply was never appended)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-idless-carrier-11";
    // An idless request turn records under "" (the kernel minted no client id).
    turn(st, sid, [M(H(1), "what is 2+2?")]);
    assert.equal(st.egressHasHostMsgid?.(sid), false, "idless session is not proven before any ordering repair");

    // The Responses ordering repair appends its SERVER-ISSUED turn-separator
    // carrier (msgid=acp_turn_sep_1, role=user/text) through the normal
    // recordEgressTurn path — it lands in flow AND state as the only non-empty,
    // non-system msgid in the session (kernel/src/turn-separator.ts:5-17: a
    // protocol-ordering artifact, not compressible raw history).
    turn(st, sid, [M(H(1), "what is 2+2?"), M("acp_turn_sep_1", "\n\n", "user")]);
    const withCarrier = st.egressStateView(sid);
    assert.ok(withCarrier.some((r) => r.msgid === "acp_turn_sep_1"), "the ordering-repair carrier is in the view");
    assert.equal(st.egressHasHostMsgid?.(sid), false, "the acp_turn_sep carrier is server-issued, not client proof — the session stays idless");

    // The reply is STILL recorded at return time. PRE-FIX the view-based
    // ledgerIsHost check counted the carrier and skipped the reply — the
    // opencode2proxyreview rv4-rv6 reply check failed ("last is I/tool
    // msgid='' — no assistant reply recorded"). The separator exclusion
    // (e0165d1a gate arming + b0697d0b reply/orphan path) keeps a record-only /
    // idless lane recording its reply after an ordering repair.
    const reply = [{ id: H(2), role: "assistant", contentType: "text", text: "4" }] as unknown as BiliMessage[];
    const ok = recordEgressReply(sid, reply, undefined, st);
    assert.equal(ok, true, "the reply is recorded despite the ordering-repair carrier");
    const after = st.egressStateView(sid);
    assert.equal(after.length, withCarrier.length + 1, "exactly one new row — the reply");
    const replyRow = after[after.length - 1]!;
    assert.equal(replyRow.msgid, "", "the reply carries the server-issued \"\" identity");
    assert.equal(replyRow.role, "assistant");
    assert.ok(replyRow.bytes!.includes(H(2)), "the reply bytes carry the deterministic kernel id");
});