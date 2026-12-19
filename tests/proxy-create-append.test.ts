// #8821 — proxy mode's full resend is split server-side into the plugin
// mode's create+append record shape. The client protocol is unchanged (the
// proxy client still transparently resends the full context); the SERVER
// decides create-vs-append and records through the plugin interface.
//
// Two layers of coverage:
//   1. planProxyCreateAppend's branch logic (fake store, no I/O):
//        empty ledger            → CREATE (the whole resend is the first branch)
//        system-rows-only ledger → CREATE (no client rows yet)
//        non-empty ledger        → APPEND
//   2. the plan tracking the REAL ledger through the record path (in-memory
//      SQLite, the same recordEgressTurn the proxy lane calls): empty → CREATE
//      (full resend recorded), then → APPEND (only the fresh tail enters).

import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { planProxyCreateAppend } from "../src/server/egress-lane-io.js";
import { _resetStoreForTest, _setStoreForTest } from "../src/persist.js";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { migrateSchema } from "../src/storage/schema.js";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.js";
import {
    egressAppendTurn,
    egressFlowWalkBack,
    egressMaterializeState,
    egressStateAt,
    egressStateRead,
} from "../src/storage/egress-state.js";

const SID = "sess-proxy-create-append";

// ---------------------------------------------------------------------------
// 1. branch logic (fake store — mirrors tests/envelope-unit.test.ts)
// ---------------------------------------------------------------------------

/** Install a fake EgressOpLogStore whose egressStateView returns `view` for
 *  SID, and return BOTH the fake (to pass as planProxyCreateAppend's `store`)
 *  and the restore closure. */
function fakeStore(view: { msgid: string; rid?: number }[]): { fake: { egressStateView: (sid: string) => { msgid: string; rid?: number }[] }; restore: () => void } {
    const fake = {
        egressStateMaxSeq: () => 0,
        egressStateView: (sid: string) => (sid === SID ? view : []),
        getEgressBaseRid: () => null,
        setEgressBaseRid: () => undefined,
        egressFlowRowsUpToRid: () => null,
        closeQuietly: () => undefined,
    };
    _setStoreForTest({
        egressOpLogStore: () => fake,
        closeQuietly: () => undefined,
        setSessionCommitListener: () => undefined,
    } as never);
    return { fake, restore: () => _resetStoreForTest() };
}

test("#8821 planProxyCreateAppend: empty ledger → CREATE", () => {
    const { fake, restore } = fakeStore([]);
    try {
        assert.equal(planProxyCreateAppend({ store: fake as never, sessionId: SID }), "create", "empty ledger: the full resend is the session's first branch");
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: system-rows-only ledger → CREATE", () => {
    // A latched system row but no client rows = cold start (the system row is
    // not a conversation branch to append to).
    const { fake, restore } = fakeStore([{ msgid: "egress-system", rid: 0 }]);
    try {
        assert.equal(planProxyCreateAppend({ store: fake as never, sessionId: SID }), "create");
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: non-empty ledger → APPEND", () => {
    const { fake, restore } = fakeStore([
        { msgid: "u1", rid: 1 },
        { msgid: "a1", rid: 2 },
    ]);
    try {
        assert.equal(planProxyCreateAppend({ store: fake as never, sessionId: SID }), "append", "existing client rows: the resend's tail appends");
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: a fold carrier counts as a client row → APPEND", () => {
    // A fold carrier (acp_summary_*) is a real ledger row, not the system row:
    // its presence means the session has history, so a full resend APPENDS to
    // it rather than creating over it.
    const { fake, restore } = fakeStore([
        { msgid: "acp_summary_b1", rid: 50 },
        { msgid: "u1", rid: 1 },
        { msgid: "egress-system", rid: 0 },
    ]);
    try {
        assert.equal(planProxyCreateAppend({ store: fake as never, sessionId: SID }), "append");
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: a different session's rows do not leak in", () => {
    // egressStateView returns [] for non-SID sessions; the plan must read the
    // requested session's view (empty here) → CREATE, not another ledger.
    const { fake, restore } = fakeStore([]);
    try {
        assert.equal(planProxyCreateAppend({ store: fake as never, sessionId: "other-session" }), "create", "other session has no view rows → create");
    } finally { restore(); }
});

// ---------------------------------------------------------------------------
// 2. the plan tracks the real ledger through the record path
// ---------------------------------------------------------------------------

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-proxy-ca-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-proxy-ca-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
    };
    return { db, store, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

const M = (id: string, text: string, role = "user") => ({ id, role, contentType: "text", text });

test("#8821 record path: empty ledger → CREATE records the full resend, then the plan flips to APPEND and only the fresh tail enters", () => {
    const H = open();
    try {
        // Cold start: the plan sees an empty ledger → CREATE.
        assert.equal(planProxyCreateAppend({ store: H.store, sessionId: SID }), "create", "empty ledger → create");

        // Turn 1: the full resend is recorded (create). prev=undefined mirrors
        // the proxy lane (egressBaseRows is null for an unarmed turn), so the
        // record path reads the view itself. #8953: the echoed prefix carries
        // its server-issued r<rid> identity (what the kernel stamp / the served
        // log hand back on a real resend), so the main path binds it — no
        // content-hash client-id fallback.
        const t1 = [M("r1", "1"), M("r2", "2", "assistant")];
        let view = recordEgressTurn({ store: H.store, sessionId: SID, prev: undefined, conversation: t1, systemText: undefined, nowMs: 1000 });
        assert.equal(view.length, 2, "turn 1 records both rows of the first branch");
        assert.ok(view.every((r) => typeof r.rid === "number" && r.rid > 0), "every recorded row carries a server rid");
        const turn1Rids = view.map((r) => r.rid);

        // The ledger now has client rows → the plan flips to APPEND.
        assert.equal(planProxyCreateAppend({ store: H.store, sessionId: SID }), "append", "after a recorded turn → append");

        // Turn 2: a full resend of [r1, r2] plus one fresh tail message [r3]. The
        // echoed prefix (r1, r2) binds to the existing rows by rid; only r3 enters.
        const t2 = [M("r1", "1"), M("r2", "2", "assistant"), M("r3", "3")];
        view = recordEgressTurn({ store: H.store, sessionId: SID, prev: undefined, conversation: t2, systemText: undefined, nowMs: 2000 });
        assert.equal(view.length, 3, "turn 2 appends only the fresh tail (3 rows, not 2+3)");
        const turn2Rids = view.map((r) => r.rid);
        assert.deepEqual(turn2Rids.slice(0, 2), turn1Rids, "the echoed prefix keeps its rids (binds, no re-create)");
        assert.ok(typeof turn2Rids[2] === "number" && turn2Rids[2] > 0, "the fresh tail row got a new rid");
        assert.ok(!turn1Rids.includes(turn2Rids[2] as number), "the new rid is distinct from turn 1's");
    } finally { close(H); }
});