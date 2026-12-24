/**
 * #9229 — outbound system render reads the flow table (sole authority).
 *
 * The write leg (recordEgressLaneTurn) books the client's raw system head (A)
 * into the system row (rid 0, type "system", bytes = A). The read leg
 * (readSystemFromLedger) reads that row back so the outbound render consumes
 * the table, not the client bytes the lane happens to hold. These tests pin:
 *   1. the write leg books A (the client head), not the post-injection A+B;
 *   2. readSystemFromLedger reads the row back, plus its null/empty edges;
 *   3. a system change re-books rid 0 in place (still exactly one row);
 *   4. rid 0 is never retired — a turn that books no system leaves the prior
 *      head in the table, and that table row IS the outbound system (the table
 *      is the sole authority; an empty client head does not drop it to empty).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead, EGRESS_SYSTEM_MSGID } from "../src/storage/egress-state.ts";
import { recordEgressTurnSafely } from "../src/server/egress-lane-io.ts";
import { readSystemFromLedger, seedClientSystemFromFlow } from "../src/server/core-pipeline.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

const quiet = () => {};

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9229-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateMaxSeq: (sid) => (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateMaxRid: (sid) => (db.prepare("SELECT COALESCE(MAX(rid), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
    };
    return { db, store, dir };
}

function msg(id: string, role: BiliMessage["role"], text: string, direction?: "req" | "res"): BiliMessage {
    return { id, role, contentType: "text", text, ...(direction ? { direction } : {}) } as BiliMessage;
}

function systemRow(view: EgressViewRow[]): EgressViewRow | undefined {
    return view.find((r) => r.type === "system");
}

test("#9229 write leg books the client head (A); read leg reads it back", () => {
    const { store } = open();
    const conv = [msg("u1", "user", "hello"), msg("a1", "assistant", "hi", "res")];
    const recorded = recordEgressTurnSafely(store, "s1", {
        prev: undefined, baseSeq: 0, conversation: conv, systemText: "CLIENT_HEAD_A", log: quiet, armed: true,
    });
    const row = systemRow(recorded);
    assert.ok(row, "system row present");
    assert.equal(row.msgid, EGRESS_SYSTEM_MSGID);
    assert.equal(row.bytes, "CLIENT_HEAD_A", "system row bytes == the client head (A), not a post-injection A+B");
    assert.equal(readSystemFromLedger(recorded), "CLIENT_HEAD_A", "read leg returns the booked head");
});

test("#9229 readSystemFromLedger edges: null view / no system row", () => {
    assert.equal(readSystemFromLedger(null), null, "null view (title-gen / egress plane off) → null");
    const { store } = open();
    const recorded = recordEgressTurnSafely(store, "s2", {
        prev: undefined, baseSeq: 0, conversation: [msg("u1", "user", "hello")], systemText: "", log: quiet, armed: true,
    });
    assert.equal(systemRow(recorded), undefined, "empty systemText books no system row");
    assert.equal(readSystemFromLedger(recorded), null, "no system row → null");
});

test("#9229 readSystemFromLedger edge: empty-bytes system row → null (explicit, no ?? fallback)", () => {
    const fakeView = [
        { msgid: EGRESS_SYSTEM_MSGID, rid: 0, type: "system", tokens: 1, bytes: "", role: "system" },
    ] as EgressViewRow[];
    assert.equal(readSystemFromLedger(fakeView), null);
});

test("#9229 a system change re-books rid 0 in place — still exactly one row", () => {
    const { store } = open();
    recordEgressTurnSafely(store, "s3", {
        prev: undefined, baseSeq: 0, conversation: [msg("u1", "user", "q1")], systemText: "HEAD_V1", log: quiet, armed: true,
    });
    const recorded = recordEgressTurnSafely(store, "s3", {
        prev: undefined, baseSeq: 0, conversation: [msg("u2", "user", "q2")], systemText: "HEAD_V2", log: quiet, armed: true,
    });
    const rows = recorded.filter((r) => r.type === "system");
    assert.equal(rows.length, 1, "the system row is a positional carrier — exactly one");
    assert.equal(rows[0].bytes, "HEAD_V2", "the new head replaced the old in place");
    assert.equal(readSystemFromLedger(recorded), "HEAD_V2");
});

test("#9229 rid 0 is never retired: a no-system turn keeps the prior head as the outbound system", () => {
    const { store } = open();
    recordEgressTurnSafely(store, "s4", {
        prev: undefined, baseSeq: 0, conversation: [msg("u1", "user", "q1")], systemText: "HEAD_A", log: quiet, armed: true,
    });
    // Next turn the client sends NO system (systemText empty). The rid-0 row is
    // a positional carrier that is never retired, so the view still carries
    // HEAD_A. The table is the sole authority: readSystemFromLedger returns
    // HEAD_A and seedClientSystemFromFlow keeps it — an empty client head must
    // NOT drop the system to empty (the lane calls
    // clientSystem = seedClientSystemFromFlow(read, cs)).
    const recorded = recordEgressTurnSafely(store, "s4", {
        prev: undefined, baseSeq: 0, conversation: [msg("u2", "user", "q2")], systemText: "", log: quiet, armed: true,
    });
    assert.equal(systemRow(recorded)?.bytes, "HEAD_A", "head persists in the table (rid 0 never retired)");
    const tableHead = readSystemFromLedger(recorded);
    assert.equal(tableHead, "HEAD_A", "read leg returns the table head");
    assert.equal(seedClientSystemFromFlow(tableHead, ""), "HEAD_A", "the table row is the authority: an empty client head does NOT drop the system to empty");
});

test("#9229 seedClientSystemFromFlow: the table row is the authority whenever it exists", () => {
    // Table head + client head → the table wins (flow table is the sole authority).
    assert.equal(seedClientSystemFromFlow("TABLE_HEAD", "CLIENT_HEAD"), "TABLE_HEAD");
    // Table head + EMPTY client head (client dropped its system) → the table row
    // still wins; the render must not drop the system to empty.
    assert.equal(seedClientSystemFromFlow("STALE_TABLE_HEAD", ""), "STALE_TABLE_HEAD");
    // No table read (title-gen / egress plane off / no system row) → keep client.
    assert.equal(seedClientSystemFromFlow(null, "CLIENT_HEAD"), "CLIENT_HEAD");
    // No table read + empty client → empty.
    assert.equal(seedClientSystemFromFlow(null, ""), "");
});
