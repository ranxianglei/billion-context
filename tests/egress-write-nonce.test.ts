/**
 * Write nonce (owner request 2026-12-28, #9612 — the duplicate-write assertion aid):
 * every booked message row's bytes JSON carries ONE random number (`_wn`),
 * minted at the write seam — egressAppendTurnBody stamps BEFORE the batch is
 * judged (#9656: stamp first, judge after). Pinned here:
 *  - booked rows carry the nonce in BOTH egress_flow.bytes and
 *    egress_state.bytes, byte-identical per op;
 *  - every observable read (egressStateView, egressConversationAtOpSeq)
 *    serves the bytes AS BOOKED — nonce included, so every read shows the
 *    identity the write minted;
 *  - the system row (rid 0, raw text) and non-JSON rows are never stamped;
 *  - #9656 (replaces the old read-back tripwire): a stale nonce on an
 *    incoming op is FORCE-STRIPPED and a fresh one minted — a read-back
 *    write never books the nonce it read back; intercepting booked-rid
 *    rewrites is the one-shot rid check (I) and the armed U-gate (U)'s job;
 *  - same-content rows still get distinct nonces (crafting identical rows
 *    cannot pass for an incremental append);
 *  - fork/rebuild copies keep the nonce in the tables; every read serves it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressStateView,
    egressConversationAtOpSeq,
    rebuildEgressStateFromFlow,
    egressFork,
    EgressStateCorruptError,
    EGRESS_SYSTEM_MSGID,
    type EgressOp,
} from "../src/storage/egress-state.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-nonce-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

interface Harness {
    db: SqliteDatabase;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-nonce-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return { db, dir };
}

function close(h: Harness): void {
    h.db.close();
    try { fs.rmSync(h.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function seedAppend(db: SqliteDatabase, sid: string, ops: EgressOp[], nowMs: number): void {
    const mx = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number };
    egressAppendTurn(db, sid, ops, nowMs, { baseSeq: Number(mx.mx) || 0 });
}

const maxSeq = (db: SqliteDatabase, sid: string): number =>
    Number((db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx);

const flowRows = (db: SqliteDatabase, sid: string) =>
    db.prepare("SELECT row_type, rid, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ row_type: string; rid: number | null; bytes: string }>;

const stateRows = (db: SqliteDatabase, sid: string) =>
    db.prepare("SELECT rid, bytes FROM egress_state WHERE session_id = ? ORDER BY rid").all(sid) as Array<{ rid: number; bytes: string }>;

const I = (rid: number, msgid: string, after: number | null, bytes: string): EgressOp =>
    ({ type: "I", direction: "req", rid, msgid, after, tokens: 1, typeTag: "text", bytes });

test("booked rows carry the write nonce in BOTH tables, byte-identical per op", () => {
    const H = open();
    try {
        const sid = "s-nonce-both";
        const a = JSON.stringify({ id: "a", text: "hello" });
        const b = JSON.stringify({ id: "b", text: "world" });
        seedAppend(H.db, sid, [I(1, "m-a", null, a), I(2, "m-b", 1, b)], 1_000);

        const flow = flowRows(H.db, sid).filter((r) => r.row_type === "I");
        const state = stateRows(H.db, sid);
        assert.equal(flow.length, 2, "two I rows booked");
        assert.equal(state.length, 2, "two state rows booked");
        const recorded = [a, b];
        flow.forEach((f, i) => {
            const fo = JSON.parse(f.bytes) as Record<string, unknown>;
            assert.ok(Number.isInteger(fo._wn) && (fo._wn as number) >= 1 && (fo._wn as number) < 2 ** 31,
                `flow row ${i}: _wn is a positive int32 (got ${String(fo._wn)})`);
            const withoutNonce = { ...fo };
            delete withoutNonce._wn;
            assert.deepEqual(withoutNonce, JSON.parse(recorded[i]), "content keys preserved verbatim");
            assert.equal(state[i].bytes, f.bytes, `state row ${i} books byte-identical bytes to its flow row`);
            assert.equal((JSON.parse(state[i].bytes) as Record<string, unknown>)._wn, fo._wn);
        });
    } finally { close(H); }
});

test("same-content rows get DISTINCT nonces — identical rows cannot pass for incremental", () => {
    const H = open();
    try {
        const sid = "s-nonce-distinct";
        const same = JSON.stringify({ id: "same", text: "twin" });
        seedAppend(H.db, sid, [I(1, "m-1", null, same), I(2, "m-2", 1, same)], 1_000);
        const flow = flowRows(H.db, sid).filter((r) => r.row_type === "I");
        assert.equal(flow.length, 2);
        assert.equal(JSON.parse(flow[0].bytes).text, JSON.parse(flow[1].bytes).text, "content identical");
        assert.notEqual(JSON.parse(flow[0].bytes)._wn, JSON.parse(flow[1].bytes)._wn,
            "but the booked bytes differ — crafted identical rows are visible as distinct writes");
    } finally { close(H); }
});

test("observable reads serve the booked bytes as-is — the nonce is part of what is served", () => {
    const H = open();
    try {
        const sid = "s-nonce-served";
        const a = JSON.stringify({ id: "a", text: "hello" });
        const b = JSON.stringify({ id: "b", text: "world" });
        seedAppend(H.db, sid, [I(1, "m-a", null, a), I(2, "m-b", 1, b)], 1_000);
        const flow = flowRows(H.db, sid);
        assert.ok(flow[0].bytes.includes('"_wn"'), "flow bytes carry the nonce");
        // Every observable read serves the bytes AS BOOKED — nonce included.
        // A writer that read them back and replayed them books a FRESH nonce
        // (#9656: the stale one is stripped, never content — see below).
        const view = egressStateView(H.db, sid);
        assert.equal(view.find((r) => r.rid === 1)!.bytes, flow[0].bytes, "egressStateView serves rid 1 as booked");
        assert.equal(view.find((r) => r.rid === 2)!.bytes, flow[1].bytes, "egressStateView serves rid 2 as booked");
        const conv = egressConversationAtOpSeq(H.db, sid, maxSeq(H.db, sid));
        assert.equal(conv.find((r) => r.rid === 1)!.bytes, flow[0].bytes, "egressConversationAtOpSeq serves rid 1 as booked");
        assert.equal(conv.find((r) => r.rid === 2)!.bytes, flow[1].bytes, "egressConversationAtOpSeq serves rid 2 as booked");
        // Echo stability: parse→re-stringify preserves the booked bytes exactly
        // (key order included), so a writer echoing the served bytes re-sends
        // them unchanged — the ledger sees the same bytes it booked.
        assert.equal(JSON.stringify(JSON.parse(flow[0].bytes)), flow[0].bytes, "parse→stringify round-trip is byte-exact");
    } finally { close(H); }
});

test("the system row (rid 0, raw text) and non-JSON rows are never stamped", () => {
    const H = open();
    try {
        const sid = "s-nonce-skip";
        seedAppend(H.db, sid, [
            { type: "I", direction: "req", rid: 0, msgid: EGRESS_SYSTEM_MSGID, after: null, tokens: 0, typeTag: "system", bytes: "SYS raw text" },
            I(1, "m-raw", null, "not json at all"),
            I(2, "m-json", 1, JSON.stringify({ id: "j" })),
            I(3, "m-corrupt", 2, 'broken {"_wn": 5 not json'),
        ], 1_000);
        const flow = flowRows(H.db, sid);
        assert.equal(flow[0].bytes, "SYS raw text", "system row: raw text untouched");
        assert.equal(flow[1].bytes, "not json at all", "non-JSON row: booked as-is (no object to carry a nonce)");
        assert.ok(JSON.parse(flow[2].bytes)._wn !== undefined, "JSON row: stamped");
        const view = egressStateView(H.db, sid);
        assert.equal(view.find((r) => r.rid === 0)!.bytes, "SYS raw text", "view: system raw text intact");
        assert.equal(view.find((r) => r.rid === 1)!.bytes, "not json at all", "view: non-JSON row served as booked");
        assert.ok(JSON.parse(view.find((r) => r.rid === 2)!.bytes)._wn !== undefined, "view: JSON row served with its nonce");
        assert.equal(flow[3].bytes, 'broken {"_wn": 5 not json', "corrupt row carrying the substring: booked as-is (the stamp never touches non-JSON)");
        assert.equal(view.find((r) => r.rid === 3)!.bytes, 'broken {"_wn": 5 not json', "view: corrupt row served as booked");
    } finally { close(H); }
});

test("#9656 read-back replay: the stale nonce is force-stripped and re-minted — the booked bytes never carry the nonce that was read back", () => {
    const H = open();
    try {
        const sid = "s-nonce-readback";
        seedAppend(H.db, sid, [I(1, "m-a", null, JSON.stringify({ id: "a" }))], 1_000);
        // the read-back shape: take the booked bytes BACK out of the table
        // (nonce included) and replay them — the bytes align with the DB by
        // construction. #9656: the stale nonce is never content; the write
        // force-strips it and mints a fresh one. (Interception of booked-rid
        // rewrites is NOT the nonce's job — the one-shot rid check and the
        // armed U-gate in the record leg do that; the fold leak that used to
        // fault here is pinned by tests/egress-fold-delta-9232.test.ts.)
        const booked = JSON.parse(flowRows(H.db, sid)[0].bytes) as Record<string, unknown>;
        assert.ok("_wn" in booked, "the booked row carries the nonce");
        const bookedNonce = booked._wn;

        // an I replay on a FRESH rid lands (rid 2 is above the one-shot
        // frontier) — but it books a FRESH nonce, never the one read back;
        // and the returned view is the CONTENT contract — the nonce stripped
        // back out (#9656).
        const returnedI = egressAppendTurn(H.db, sid, [I(2, "m-replay", 1, JSON.stringify(booked))], 2_000, { baseSeq: maxSeq(H.db, sid) });
        const flow = flowRows(H.db, sid);
        assert.equal(flow.length, 2, "the read-back I on a fresh rid is booked");
        const replayedI = JSON.parse(flow[1].bytes) as Record<string, unknown>;
        assert.equal(replayedI.id, "a", "content keys preserved verbatim");
        assert.notEqual(replayedI._wn, bookedNonce, "the booked nonce did NOT ride along — a fresh one was minted");
        const returnedIBytes = JSON.parse(returnedI.find((r) => r.rid === 2)!.bytes) as Record<string, unknown>;
        assert.equal(returnedIBytes.id, "a", "the returned view keeps the content");
        assert.ok(!("_wn" in returnedIBytes), "the returned view strips the nonce — content contract");

        // a U replay against a BOOKED rid: at this (store) seam the stale
        // nonce is stripped and re-minted the same way — refusing booked-rid
        // rewrites is the armed U-gate's job upstream (record leg), which the
        // stamp must not preempt or second-guess.
        const returnedU = egressAppendTurn(H.db, sid, [{ type: "U", rid: 1, bytes: JSON.stringify(booked) }], 3_000, { baseSeq: maxSeq(H.db, sid) });
        const flow2 = flowRows(H.db, sid);
        const uRow = flow2.find((r) => r.row_type === "U")!;
        assert.ok(uRow, "the U landed");
        const restamped = JSON.parse(uRow.bytes) as Record<string, unknown>;
        assert.equal(restamped.id, "a", "U content preserved");
        assert.notEqual(restamped._wn, bookedNonce, "the U books a fresh nonce — the read-back one never lands");
        const returnedUBytes = JSON.parse(returnedU.find((r) => r.rid === 1)!.bytes) as Record<string, unknown>;
        assert.ok(!("_wn" in returnedUBytes), "the U's returned view strips the nonce — content contract");
        assert.equal(stateRows(H.db, sid).find((r) => r.rid === 1)!.bytes, uRow.bytes, "flow and state book byte-identical bytes");

        // the interception half (#9656 point 3): replaying a BOOKED rid as an
        // I is refused by the ONE-SHOT rid check — the ledger never re-issues
        // a number, stale nonce or not. Nothing is written by the refusal.
        const before = flowRows(H.db, sid).length;
        assert.throws(
            () => egressAppendTurn(H.db, sid, [I(1, "m-replay", null, JSON.stringify(booked))], 4_000, { baseSeq: maxSeq(H.db, sid) }),
            (err: unknown) => err instanceof EgressStateCorruptError && /rids are one-shot/.test((err as Error).message),
            "a booked rid replayed as I is refused by the one-shot check",
        );
        assert.equal(flowRows(H.db, sid).length, before, "the refused batch wrote nothing (transaction rolled back)");
    } finally { close(H); }
});

test("incremental turns: booked nonces stay stable; only the new row is written", () => {
    const H = open();
    try {
        const sid = "s-nonce-stable";
        const a = JSON.stringify({ id: "a" });
        seedAppend(H.db, sid, [I(1, "m-a", null, a)], 1_000);
        const nonce1 = JSON.parse(flowRows(H.db, sid)[0].bytes)._wn;
        // turn 2: the survivor is NOT re-written (no U); the fresh tail is an I
        seedAppend(H.db, sid, [I(2, "m-b", 1, JSON.stringify({ id: "b" }))], 2_000);
        const flow = flowRows(H.db, sid);
        assert.deepEqual(flow.map((r) => r.row_type), ["I", "I"], "the survivor produced no U — incremental only");
        assert.equal(JSON.parse(flow[0].bytes)._wn, nonce1, "the booked row's nonce is untouched by later turns");
        assert.ok(JSON.parse(flow[1].bytes)._wn !== undefined, "the fresh row carries its own nonce");
    } finally { close(H); }
});

test("fork and rebuild copy the nonce; every read serves it as booked", () => {
    const H = open();
    try {
        const P = "s-nonce-parent", C = "s-nonce-child";
        const a = JSON.stringify({ id: "a" });
        seedAppend(H.db, P, [I(1, "m-a", null, a)], 1_000);
        const parentBytes = flowRows(H.db, P)[0].bytes;

        const forked = egressFork(H.db, P, C);
        assert.ok(forked > 0, "the fork copied rows");
        assert.equal(flowRows(H.db, C)[0].bytes, parentBytes, "the child's flow bytes keep the nonce verbatim");
        assert.equal(stateRows(H.db, C)[0].bytes, parentBytes, "the child's state bytes keep the nonce verbatim");
        const childConv = egressConversationAtOpSeq(H.db, C, maxSeq(H.db, C));
        assert.equal(childConv.find((r) => r.rid === 1)!.bytes, parentBytes, "the child's conversation-at-opseq serves the nonce as booked");

        // the deliberate repair path: wipe the derived view, rebuild from the
        // flow — the rebuild mirrors the flow's nonced bytes; every read
        // serves them as booked.
        H.db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(P);
        rebuildEgressStateFromFlow(H.db, P, 5_000);
        assert.equal(stateRows(H.db, P)[0].bytes, parentBytes, "rebuild mirrors the flow's nonced bytes");
        assert.equal(egressStateView(H.db, P).find((r) => r.rid === 1)!.bytes, parentBytes, "the rebuilt view serves the nonce as booked");
    } finally { close(H); }
});
