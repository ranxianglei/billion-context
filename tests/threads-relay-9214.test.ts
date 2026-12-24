// [#9214] anthropic Threads relay rendering — the continue-vs-create decision.
//
// The ledger (egress_flow) is the single source of truth for a threads session.
// A continue carries only the turn's delta; we assemble the ledger base ahead of
// it so the kernel sees the whole view, then decide what to tell upstream:
//   - CONTINUE (pure append): the pre-turn base is still the exact head of the
//     post-turn ledger view → upstream keeps the thread, send only the delta.
//   - CREATE (fold / content edit / bootstrap): the base is no longer the head
//     (a D-run retired it, or a U changed its bytes) → re-anchor with the whole
//     view.
// ledgerPureAppend is that structural "all-I → continue" test; these cover it in
// isolation and against a real SQLite ledger.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { BiliMessage } from "acp-kernel/wire";
import { ledgerPureAppend, isThreadsBody } from "../src/server/threads-lane.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressAppendTurn, egressStateRead, type EgressViewRow } from "../src/storage/egress-state.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-threads-relay-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

// --- ledgerPureAppend: the structural continue-vs-create test ----------------

function row(rid: number, bytes: string): EgressViewRow {
    return { rid, msgid: "", type: "text", tokens: 1, bytes } as EgressViewRow;
}

test("ledgerPureAppend: a pure tail append keeps the base as the exact head", () => {
    const base = [row(0, "SYS"), row(1, "u1"), row(2, "a2")];
    const next = [row(0, "SYS"), row(1, "u1"), row(2, "a2"), row(3, "u3"), row(4, "a4")];
    assert.equal(ledgerPureAppend(base, next), true, "append-only must continue");
});

test("ledgerPureAppend: a retired base row (fold D-run) forces create", () => {
    const base = [row(0, "SYS"), row(1, "u1"), row(2, "a2")];
    // fold: the summary replaces the head; the old message rows are gone.
    const next = [row(0, "SYS"), row(5, "summary"), row(6, "a4")];
    assert.equal(ledgerPureAppend(base, next), false, "a retired base must re-anchor");
});

test("ledgerPureAppend: a changed base row (content edit U) forces create", () => {
    const base = [row(0, "SYS"), row(1, "u1"), row(2, "a2")];
    // same rids, but row 2's bytes changed → upstream no longer matches.
    const next = [row(0, "SYS"), row(1, "u1"), row(2, "a2-EDITED"), row(3, "u3")];
    assert.equal(ledgerPureAppend(base, next), false, "an edited base must re-anchor");
});

test("ledgerPureAppend: a shrinking ledger (rows dropped) forces create", () => {
    const base = [row(0, "SYS"), row(1, "u1"), row(2, "a2"), row(3, "u3")];
    const next = [row(0, "SYS"), row(1, "u1")];
    assert.equal(ledgerPureAppend(base, next), false, "dropped rows must re-anchor");
});

test("ledgerPureAppend: the rid-0 system sentinel is excluded from the prefix", () => {
    // Only the system row changed (rid 0); every message row is untouched.
    const base = [row(0, "SYS-old"), row(1, "u1"), row(2, "a2")];
    const next = [row(0, "SYS-new"), row(1, "u1"), row(2, "a2"), row(3, "u3")];
    assert.equal(ledgerPureAppend(base, next), true, "a system-row change alone must not re-anchor");
});

test("ledgerPureAppend: an empty base (bootstrap) is trivially a pure append", () => {
    const next = [row(0, "SYS"), row(1, "u1"), row(2, "a2")];
    assert.equal(ledgerPureAppend([], next), true, "first record has no base to diverge from");
});

// --- isThreadsBody ------------------------------------------------------------

test("isThreadsBody: recognizes create and continue, rejects everything else", () => {
    assert.equal(isThreadsBody({ thread: { type: "create" } }), true);
    assert.equal(isThreadsBody({ thread: { type: "continue", previous_message_id: "msg_1" } }), true);
    assert.equal(isThreadsBody({ thread: { type: "bogus" } }), false);
    assert.equal(isThreadsBody({ messages: [] }), false);
    assert.equal(isThreadsBody(null), false);
    assert.equal(isThreadsBody(undefined), false);
});

// --- integration: real SQLite ledger -----------------------------------------

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}
function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-threads-relay-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store = {
        egressAppendTurn: (sid: string, ops: Parameters<typeof egressAppendTurn>[2], baseSeq: number, nowMs: number) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid: string) => egressStateRead(db, sid),
        egressStateMaxSeq: (sid: string) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
    } satisfies EgressOpLogStore;
    return { db, store, dir };
}
function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

function msg(id: string, role: "user" | "assistant", text: string, direction?: "req" | "res"): BiliMessage {
    return { id, role, contentType: "text", text, ...(direction ? { direction } : {}) } as BiliMessage;
}

test("integration: a recorded pure-append turn leaves the base as the head → CONTINUE", () => {
    const H = open();
    try {
        const S = "sess-threads-append";
        // Turn 1 (the create): the whole history lands in the ledger.
        const base = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [msg("u1", "user", "hello"), msg("a2", "assistant", "world", "res")], systemText: "SYS", nowMs: 1000 });
        // Turn 2 (a continue): the kernel saw base+delta and emitted the whole
        // view; the record leg appends the fresh tail on top of the base.
        const next = recordEgressTurn({ store: H.store, sessionId: S, prev: base, conversation: [msg("u1", "user", "hello"), msg("a2", "assistant", "world", "res"), msg("u3", "user", "again"), msg("a4", "assistant", "ok", "res")], systemText: "SYS", nowMs: 2000 });
        assert.equal(ledgerPureAppend(base, next), true, "a pure-append continue must keep the base as the head");
    } finally { close(H); }
});

test("integration: a re-anchored turn retires the base → CREATE", () => {
    const H = open();
    try {
        const S = "sess-threads-reanchor";
        const base = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [msg("u1", "user", "hello"), msg("a2", "assistant", "world", "res")], systemText: "SYS", nowMs: 1000 });
        // A fold / re-anchor: the client (or the compress fold) replaces the head
        // with a summary. reanchor forces diffEgressView's force-retire, exactly
        // as an envelope cmd=create does — the old message rows leave the view.
        const next = recordEgressTurn({ store: H.store, sessionId: S, prev: base, conversation: [msg("sum", "user", "[context management] folded"), msg("a4", "assistant", "ok", "res")], systemText: "SYS", nowMs: 2000, reanchor: true });
        assert.equal(ledgerPureAppend(base, next), false, "a re-anchored ledger must re-anchor upstream");
    } finally { close(H); }
});
