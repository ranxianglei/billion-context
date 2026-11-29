/**
 * E2E — server restart + client restart, before AND after compression:
 * the numbering never moves and the 2026-11-28/29 incident classes are
 * structurally impossible (2026-11-28 owner ruling, discussions/7903,
 * PR #7910; 2026-11-29 re-cut, live rid stamp).
 *
 * Incident 1 (2026-11-28, session 01a2222a, owner's box): a turn with a
 * MULTI-PART assistant message (reasoning + text → two rows under one
 * element msgid) was recorded; the client restarted (in-memory pf state
 * died) and resent the FULL conversation; the first diff turn after the
 * restart stamped a kernel citation number onto a live row that already
 * owned it → the batch was refused → and because the identical diff
 * repeats every turn, the egress record FROZE for the rest of the
 * session. Root cause: two number issuers (live kernel counter vs
 * cold-rebuilt m+rid) disagreed by one.
 *
 * Incident 2 (2026-11-29, owner's box): even after the #7910 fix, a
 * first-ever restart re-stamped EVERY message's tag (+1, old foreign tag
 * left inside the new one) because the live counter and the cold rebuild
 * still used different spaces. Root cause fixed here: the system row is
 * sentinel rid 0 and the LIVE conversation is stamped from the flow's rid
 * space (stampEgressRids) — live and cold are ONE space by construction.
 *
 * This test replays both shapes — multi-part turn, server restart (store
 * close + cold load in the SAME directory), client restart (full resend),
 * a FOLD, then ANOTHER server restart — and pins the owner's acceptance:
 *   - the model-visible numbers (ledgerSeq stamps → "m"+rid tags) are
 *     IDENTICAL before and after every restart — a byte is never changed;
 *   - existing rows keep their rids and BYTES across restarts and folds
 *     (no renumbering, no U ops on unchanged rows);
 *   - new rows take fresh rids strictly above the frontier (numbering
 *     continues auto-incrementing across server AND client restarts,
 *     before AND after compression);
 *   - a fold's summary takes a FRESH rid; retired rids stay spent forever;
 *   - nothing throws: no cited-number collision, no "already live".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import type { BiliMessage } from "acp-kernel/wire";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-rid-restart-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const SID = "sess-rid-restart";
const M = (id: string, text: string, role = "user", contentType?: string) =>
    ({ id, role, text, ...(contentType ? { contentType } : {}) }) as EgressSourceMsg;

/** the live stamp: what the kernel (and therefore the upstream body's
 *  tags) will carry for this exact conversation on this exact store. */
const stamps = (st: EgressOpLogStore, msgs: EgressSourceMsg[]): (number | undefined)[] =>
    (stampEgressRids(st, SID, msgs as unknown as BiliMessage[], undefined) as Array<{ ledgerSeq?: number }>).map((m) => m.ledgerSeq);

test("restart both endpoints (before AND after compression): bytes and numbers never move", { timeout: 90_000 }, () => {
    setRegistryForTest({});
    const openStores: SessionStore[] = [];
    const open = () => {
        const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
        openStores.push(s);
        _setStoreForTest(s);
        return s;
    };
    let db: ReturnType<typeof openSqliteDatabase>["db"] | null = null;
    const vd = (): ReturnType<typeof openSqliteDatabase>["db"] => {
        if (db === null) db = openSqliteDatabase(path.join(dir, "sessions", "index.db")).db;
        return db;
    };
    try {
        // ================= phase 1 — the live session =================
        const store1 = open();
        const st1 = store1.egressOpLogStore();
        assert.ok(st1, "unified egress op-log store present");

        // turn 1: a user message + a MULTI-PART assistant reply (the
        // incident shape: reasoning + text under one element msgid "a1").
        const t1 = [
            M("u1", "hello"),
            M("a1", "the answer", "assistant"),
            M("a1#p1", "reasoning…", "assistant"),
        ];
        let view = recordEgressTurn({ store: st1, sessionId: SID, prev: undefined, conversation: t1, systemText: "SYS", nowMs: 1_000 });
        assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [
            ["egress-system", 0], ["u1", 1], ["a1", 2], ["a1", 3],
        ], "turn 1: system sentinel 0, user + two parts of the assistant element (shared element msgid, Path A), rids dense from 1");

        // the LIVE stamp (what the model sees as tags this turn):
        // u1=m00001, a1=m00002, a1#p1=m00003 — exactly the fresh-session
        // kernel counter values.
        assert.deepEqual(stamps(st1, t1), [1, 2, 3], "live stamp turn 1: first real message is m00001");

        // turn 2: the tail grows (the client is still alive here)
        const t2 = [...t1, M("u2", "more")];
        view = recordEgressTurn({ store: st1, sessionId: SID, prev: view, baseSeq: st1.egressStateMaxSeq(SID), conversation: t2, systemText: "SYS", nowMs: 2_000 });
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 2, 3, 4], "turn 2: u2 takes rid 4");
        const preRestart = view.map((r) => [r.msgid, r.rid, r.bytes] as const);
        assert.equal(st1.egressStateMaxRid?.(SID) ?? Math.max(...view.map((r) => r.rid!)), 4);
        const liveStampsBefore = [1, 2, 3, 4] as (number | undefined)[];
        assert.deepEqual(stamps(st1, t2), liveStampsBefore, "live stamp turn 2: existing rows keep their numbers, u2 = m00004");

        // ============ phase 2 — the SERVER restarts ====================
        // The process dies: every in-memory view, cursor and ledger is
        // gone; only the on-disk tables survive. A new process opens the
        // SAME directory (cold load).
        store1.closeQuietly();
        openStores.splice(openStores.indexOf(store1), 1);
        const store2 = open();
        const st2 = store2.egressOpLogStore();
        assert.ok(st2, "the restarted server exposes the egress op-log store");

        // the cold-loaded view is byte-identical to the pre-restart one —
        // nothing was renumbered, nothing was re-issued
        const reloaded = st2.egressStateView(SID);
        assert.deepEqual(reloaded.map((r) => [r.msgid, r.rid, r.bytes] as const), preRestart, "server restart: the view comes back from disk, rows keep their rids and bytes");

        // AND the model-visible numbers did not move: the live stamp on
        // the restarted server is identical to the pre-restart stamp
        // (incident 2's acceptance — a byte is never changed).
        assert.deepEqual(stamps(st2, t2), liveStampsBefore, "server restart: the LIVE stamp is byte-identical (m00001..m00004 both sides)");

        // ============ phase 3 — the CLIENT restarts ====================
        // The client lost its in-memory state and resends the FULL
        // conversation (no pf headers), now with a fresh message at the
        // tail. The prepare layer reads `prev` from the store — exactly
        // like recordAuthorityTurn does.
        const t3 = [...t2, M("u3", "after the client restarted")];
        const prevAfterRestart = st2.egressStateView(SID);
        view = recordEgressTurn({
            store: st2, sessionId: SID, prev: prevAfterRestart, baseSeq: st2.egressStateMaxSeq(SID),
            conversation: t3, systemText: "SYS", nowMs: 3_000,
        });
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 2, 3, 4, 5], "client restart: u3 takes rid 5 — numbering CONTINUED across both restarts");
        assert.equal(view.filter((r) => r.rid! <= 4).every((r) => r.bytes === preRestart.find((p) => p[1] === r.rid)![2]), true, "pre-restart rows are byte-identical (no renumber, no rewrite)");
        // ZERO update ops: the client restart must not have touched a
        // single existing row (the "5 appears inside 4" foreign-tag shape
        // had exactly these U rows).
        assert.equal(
            (vd().prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(SID) as { c: number }).c,
            0,
            "no U ops anywhere — the resend renumbered nobody",
        );

        // ============ phase 4 — a FOLD (compression) ==================
        // The incident's fatal combo: fold + restarted endpoints. The
        // summary takes a FRESH rid above the frontier; the retired range
        // (2..4) stays spent forever; survivors keep bytes AND numbers.
        const t4 = [M("u1", "hello"), M("sum", "Folded the early exchange", "assistant", "acp_summary"), M("u3", "after the client restarted")];
        view = recordEgressTurn({ store: st2, sessionId: SID, prev: view, baseSeq: st2.egressStateMaxSeq(SID), conversation: t4, systemText: "SYS", nowMs: 4_000 });
        const sumRow = view.find((r) => r.msgid === "sum");
        assert.ok(sumRow, "the fold recorded its summary row");
        assert.equal(sumRow!.rid!, 6, "the summary takes the next FRESH rid (frontier was 5)");
        assert.deepEqual(view.map((r) => r.msgid), ["egress-system", "u1", "sum", "u3"], "the folded range is gone from the live view; its rids are retired");
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 6, 5], "survivors keep their rids across the fold");

        // ============ phase 5 — restart AGAIN, now post-compression ====
        // The acceptance runs on BOTH sides of a fold: the compressed
        // view must also come back from disk byte-identical, and the
        // numbering must keep auto-incrementing past the fold.
        store2.closeQuietly();
        openStores.splice(openStores.indexOf(store2), 1);
        const store3 = open();
        const st3 = store3.egressOpLogStore();
        assert.ok(st3, "second server restart exposes the egress op-log store");
        assert.deepEqual(
            st3.egressStateView(SID).map((r) => [r.msgid, r.rid, r.bytes] as const),
            view.map((r) => [r.msgid, r.rid, r.bytes] as const),
            "restart AFTER compression: the folded view comes back from disk, one byte for the change",
        );
        assert.deepEqual(stamps(st3, t4), [1, 6, 5], "post-compression stamp: u1=m00001, summary=m00006, u3=m00005 — nothing moved");

        // and the numbering still auto-increments past the fold
        const t5 = [...t4, M("u4", "one more")];
        view = recordEgressTurn({ store: st3, sessionId: SID, prev: st3.egressStateView(SID), baseSeq: st3.egressStateMaxSeq(SID), conversation: t5, systemText: "SYS", nowMs: 5_000 });
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 6, 5, 7], "post-fold: u4 takes rid 7 — the retired 2/3/4 are never re-issued");
        assert.deepEqual(stamps(st3, t5), [1, 6, 5, 7], "post-fold stamp: the fresh row is m00007, the survivors are untouched");

        // the model-visible tag is derived from the rid at render time —
        // the kernel and the egress plane share ONE number by
        // construction (this is what the dead cited-number path could
        // never guarantee).
        const tag = (r: { rid?: number }) => "m" + String(r.rid).padStart(5, "0");
        assert.equal(tag(sumRow!), "m00006", "the model would see the summary as m00006");

        // the state rows point at their producing flow op (the owner's
        // checkpoint-table seam: the pointer may later target historical
        // ops, which is why it is called op_seq and not last_op_seq).
        const rows = vd().prepare("SELECT rid, op_seq FROM egress_state WHERE session_id = ? ORDER BY rid").all(SID) as Array<{ rid: number; op_seq: number }>;
        assert.ok(rows.every((r) => Number.isInteger(r.op_seq) && r.op_seq >= 1), `every state row points at its producing op (rows: ${JSON.stringify(rows)})`);
        const sysRow = rows.find((r) => r.rid === 0)!;
        assert.equal(sysRow.op_seq, 1, "the system row's op_seq is its own first op");
    } finally {
        for (const s of openStores) s.closeQuietly();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep on failure */ }
    }
});
