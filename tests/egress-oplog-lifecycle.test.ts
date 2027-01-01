/**
 * Egress op-log self-containment (revised design discussions/7439 ruling 1,
 * #6785): the op-log must be byte-self-contained — recording and replaying
 * NEVER touch the global content table (the old casRef design put every row
 * into it with a refcount bump per turn; that seam is gone):
 *   1. three recorded turns (append / fold / edit) leave the content table
 *      EMPTY and every view row carries its bytes inline; replayed views
 *      stay byte-equal across turns;
 *   2. deleteSession cascades egress_state/egress_flow — the tables are now
 *      plain rows (no CAS refs to release), and the session disappears
 *      atomically.
 * Both directions asserted (#3617): the content table IS untouched on the
 * happy path AND the cascade DOES delete (a kept row would be a leak).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.js";
import { migrateSchema } from "../src/storage/schema.js";
import { egressAppendTurn, egressStateView, type EgressOp } from "../src/storage/egress-state.js";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.js";
import { planEgressTurn } from "../src/server/egress-turn-planner.js";
import { buildEgressViewRows } from "../src/storage/egress-view.js";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.js";
import { UnifiedStore } from "../src/storage/store.js";


// egressStateAppend (the unguarded legacy append primitive) was deleted in the
// eg-ON dead-code sweep — the production write path is egressAppendTurn (the
// same body plus the baseSeq CAS guard). Test seeds recompute the guard value
// exactly like UnifiedStore.egressStateMaxSeq (MAX(op_seq) of the flow).
function seedAppend(db: SqliteDatabase, sid: string, ops: EgressOp[], nowMs: number): void {
    const mx = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number };
    egressAppendTurn(db, sid, ops, nowMs, { baseSeq: Number(mx.mx) || 0 });
}

// #9648: booked rows carry the #9612 write nonce (_wn) — a per-write random
// bookkeeping marker, not content. Owner ruling: _wn is intentional, so strip
// it in content comparisons (an expectation can't hardcode a random nonce).
const stripWriteNonce = (bytes: string): string => {
    let o: unknown;
    try {
        o = JSON.parse(bytes);
    } catch {
        return bytes; // non-JSON bytes (e.g. the system row's raw systemText, rid 0 — stampEgressWriteNonce skips it, so no _wn) carry no nonce
    }
    if (o !== null && typeof o === "object" && !Array.isArray(o)) delete (o as Record<string, unknown>)._wn;
    return JSON.stringify(o);
};
const stripMsgWriteNonce = (m: Record<string, unknown>): Record<string, unknown> => {
    const o = { ...m };
    if (Object.hasOwn(o, "_wn")) delete o._wn;
    return o;
};

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = mkdtempSync(join(tmpdir(), "bili-egress-lifecycle-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

const M = (id: string, text: string, role: string = "user") => ({ id, role, contentType: "text", text });

test("recording is content-table-free: rows carry bytes, content stays empty, replay is byte-equal", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-egress-lifecycle-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const db = (store as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;
        migrateSchema(db);
        const sid = "sess-egress-selfcontained";

        const ops: EgressOpLogStore = {
            egressAppendTurn: (s, o, baseSeq, nowMs) => store.egressAppendTurn(s, o, baseSeq, nowMs),
            egressStateView: (s) => store.egressStateView(s),
            egressStateMaxSeq: (s) => store.egressStateMaxSeq(s),
        };
        // turn 1: two messages; turn 2: tail append + fold shape; turn 3: an
        // edit — under #8908 rid-only binding these host-id rows carry no rid,
        // so each turn's rows re-enter fresh (I); the edit lands as its own row
        // and the accepted bytes are never overwritten (append-only).
        let view = recordEgressTurn(planEgressTurn({ store: ops, sessionId: sid, prev: undefined, conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "sys", nowMs: 1000 }));
        view = recordEgressTurn(planEgressTurn({ store: ops, sessionId: sid, prev: view, conversation: [M("m1", "alpha"), { id: "acp_summary_1", role: "system", contentType: "text", text: "<summary>beta</summary>" }], systemText: "sys", nowMs: 2000 }));
        view = recordEgressTurn(planEgressTurn({ store: ops, sessionId: sid, prev: view, conversation: [M("m1", "alpha!"), { id: "acp_summary_1", role: "system", contentType: "text", text: "<summary>beta</summary>" }], systemText: "sys", nowMs: 3000 }));
        assert.ok(view.every((r) => typeof r.bytes === "string" && r.bytes.length > 0), "every row carries its bytes inline");
        const rebuilt = rebuildCoreFromLog(view);
        assert.ok(rebuilt !== null, "the in-turn view rebuilds");
        assert.equal(JSON.stringify(rebuilt.map((m) => stripMsgWriteNonce(m as unknown as Record<string, unknown>))), JSON.stringify([
            { id: "m1", role: "user", contentType: "text", text: `<acp dir="req" tokens="2" type="text">m00001</acp>\nalpha` },
            { id: "m2", role: "user", contentType: "text", text: `<acp dir="req" tokens="1" type="text">m00002</acp>\nbeta` },
            { id: "m1", role: "user", contentType: "text", text: `<acp dir="req" tokens="2" type="text">m00003</acp>\nalpha` },
            { id: "acp_summary_1", role: "system", contentType: "text", text: `<acp dir="req" tokens="6" type="text">m00004</acp>\n<summary>beta</summary>` },
            { id: "m1", role: "user", contentType: "text", text: `<acp dir="req" tokens="2" type="text">m00005</acp>\nalpha!` },
            { id: "acp_summary_1", role: "system", contentType: "text", text: `<acp dir="req" tokens="6" type="text">m00006</acp>\n<summary>beta</summary>` },
        ]), "rebuilt core is the append-only ledger (with the #8856 record-time tag layer) — under #8908 rid-only binding these host-id rows carry no rid, so each turn re-enters fresh (I); the turn-3 edit lands as its own row (m00005) and never overwrites the accepted bytes (m00001)");
        const uRows = (db.prepare("SELECT count(*) AS n FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(sid) as { n: number }).n;
        assert.equal(uRows, 0, "no U row exists — the no-U contract holds (2026-12-16 owner ruling)");

        // the replayed (table) view is byte-equal to the in-turn view
        const fromTable = egressStateView(db, sid);
        assert.deepEqual(fromTable.map((r) => [r.msgid, stripWriteNonce(r.bytes)]), view.map((r) => [r.msgid, stripWriteNonce(r.bytes)]), "table replay is byte-equal");

        // THE self-containment claim: three turns of recording + fold +
        // edit appended NOTHING to the content table.
        const contentRows = (db.prepare("SELECT count(*) AS n FROM content").get() as { n: number }).n;
        assert.equal(contentRows, 0, "the content table stayed untouched — the op-log is self-contained");
    } finally {
        // Windows locks open SQLite files: release the handle before the
        // cleanup, then retry the unlink (same pattern as egress-state.test.ts).
        try { store.close(); } catch { /* already closed */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch { /* leaked temp dir on a Windows runner is harmless */ }
    }
});

test("deleteSession cascades egress_state/egress_flow (plain rows, no CAS to release)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-egress-lifecycle-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const db = (store as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;
        migrateSchema(db);
        const sid = "sess-egress-cascade";

        seedAppend(db, sid, [
            { type: "I", rid: 1, msgid: "m1", after: null, tokens: 5, typeTag: "text", bytes: '{"id":"m1","role":"user","text":"alpha"}', role: "user" },
            { type: "I", rid: 2, msgid: "m2", after: 1, tokens: 5, typeTag: "text", bytes: '{"id":"m2","role":"user","text":"beta"}', role: "user" },
            { type: "D", start: 1, end: 1 },
            { type: "U", rid: 2, bytes: '{"id":"m2","role":"user","text":"beta!"}', role: "user" },
        ], Date.now());
        const count = (t: string) => (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
        assert.equal(count("egress_flow"), 4, "the flow keeps every op (append-only)");
        assert.equal(count("egress_state"), 1, "the state plane is materialized — the live rows only (7773)");
        const v = egressStateView(db, sid);
        assert.deepEqual(v.map((r) => r.msgid), ["m2"]);
        assert.equal(stripWriteNonce(v[0].bytes), '{"id":"m2","role":"user","text":"beta!"}', "the +U replaced the bytes in place");

        store.deleteSession(sid);

        assert.equal(count("egress_state"), 0, "egress_state rows cascade-deleted");
        assert.equal(count("egress_flow"), 0, "egress_flow rows cascade-deleted");
    } finally {
        try { store.close(); } catch { /* already closed */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch { /* leaked temp dir on a Windows runner is harmless */ }
    }
});
