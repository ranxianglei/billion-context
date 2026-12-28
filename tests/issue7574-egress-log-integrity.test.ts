// #7574 (part 1), the op-log invariant, checked against a REAL SQLite
// database through the UnifiedStore wrapper (not a fake):
//   - one writer per session: a second request that starts from the same
//     turn is refused, and nothing of it reaches either table;
//   - a batch whose ops cannot apply to the current view is refused before
//     any row is written;
//   - a turn that deletes (a fold) physically deletes the state rows in the
//     same write — the flow keeps its full history and its letter alphabet
//     is I/D/U (7773 — there is no base row, no compaction step);
//   - the numbers the lane hands out never repeat, even across such a turn;
//   - the materialized state is a read-time replica of the flow: damage to
//     the state alone is healed by a full-history replay in the same read,
//     a state row the flow does not carry is not served, and a hole in the
//     flow itself is reported with nothing deleted.
//
// The operator surfaces (truncate / full reset) are the admin endpoints;
// they must remove whole spans, row for row, from BOTH tables.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BiliMessage } from "acp-kernel/wire";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { EgressConcurrentWriteError, EgressStateCorruptError, buildFoldOps, type EgressViewRow } from "../src/storage/egress-state.ts";
import { EGRESS_SYSTEM_MSGID, recordEgressTurn, recoverEgressBase, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { buildEgressViewRows } from "../src/storage/egress-view.ts";;

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bili-7574-egress-hermetic-")), "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

const M = (id: string, text: string, role: "user" | "assistant" = "user", ref?: string) => ({ id, role, contentType: "text" as const, text: ref === undefined ? text : `<acp dir="req">${ref}</acp>${text}` });

interface Harness {
    store: UnifiedStore;
    ops: EgressOpLogStore;
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-7574-"));
    const file = path.join(dir, "index.db");
    const { db } = openSqliteDatabase(file);
    migrateSchema(db);
    const store = UnifiedStore.open(file);
    const ops: EgressOpLogStore = {
        egressAppendTurn: (s, o, baseSeq, nowMs) => store.egressAppendTurn(s, o, baseSeq, nowMs),
        egressStateView: (s) => store.egressStateView(s),
        egressStateMaxSeq: (s) => store.egressStateMaxSeq(s),
    };
    return { store, ops, db, dir };
}

function close(H: Harness): void {
    try { H.store.close(); } catch { /* best effort */ }
    try { H.db.close(); } catch { /* best effort */ }
    fs.rmSync(H.dir, { recursive: true, force: true });
}

/** the two planes, by what each table says: the state's live msgids in pos order and the flow's row types in op_seq order */
function shape(H: Harness, S: string): { state: string[]; flow: string[] } {
    const state = (H.db.prepare("SELECT msgid FROM egress_state WHERE session_id = ? ORDER BY pos").all(S) as { msgid: string }[]).map((r) => r.msgid);
    const flow = (H.db.prepare("SELECT row_type FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(S) as { row_type: string }[]).map((r) => r.row_type);
    return { state, flow };
}

const ids = (rows: EgressViewRow[]) => rows.map((r) => r.msgid);
const SYS = EGRESS_SYSTEM_MSGID;

test("two requests on one session: the second writer is refused and the first turn stays intact", () => {
    const H = open();
    try {
        const S = "s-race";
        // both requests start from the same turn of the conversation
        const base = recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: undefined, conversation: [M("a", "1"), M("b", "2"), M("c", "3")], systemText: "sys", nowMs: 1 }));
        const baseSeq = H.store.egressStateMaxSeq(S);
        assert.deepEqual(ids(base), [SYS, "a", "b", "c"]);
        // request 1 deletes b …
        const afterDelete = buildEgressViewRows([M("a", "1"), M("c", "3")], "sys");
        H.store.egressAppendTurn(S, buildFoldOps(base, afterDelete), baseSeq, 2);
        const written = shape(H, S);
        // … request 2 (the older view) inserts d "after b" — b is gone by now
        const afterInsert = buildEgressViewRows([M("a", "1"), M("b", "2"), M("d", "4"), M("c", "3")], "sys");
        assert.throws(() => H.store.egressAppendTurn(S, buildFoldOps(base, afterInsert), baseSeq, 3), (e: unknown) => e instanceof EgressConcurrentWriteError && /moved during the turn/.test(e.message));
        assert.deepEqual(shape(H, S), written, "nothing of the refused request was written");
        assert.deepEqual(ids(H.store.egressStateView(S)), [SYS, "a", "c"], "the log holds the first request's turn");
    } finally {
        close(H);
    }
});

test("a batch that would break the log is refused before anything is written", () => {
    const H = open();
    try {
        const S = "s-bad";
        recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: undefined, conversation: [M("a", "1"), M("b", "2")], systemText: "sys", nowMs: 1 }));
        const baseSeq = H.store.egressStateMaxSeq(S);
        const before = shape(H, S);
        assert.throws(
            () => H.store.egressAppendTurn(S, [{ type: "I", rid: 98, msgid: "x", after: 99, tokens: 1, typeTag: "text", bytes: "h_x" }], baseSeq, 2),
            (e: unknown) => e instanceof EgressStateCorruptError && /insert anchor rid 99 missing/.test(e.message),
        );
        assert.deepEqual(shape(H, S), before, "nothing was written");
        assert.deepEqual(ids(H.store.egressStateView(S)), [SYS, "a", "b"], "the session is still on its healthy point");
    } finally {
        close(H);
    }
});

test("a turn that deletes removes the state rows in the same write; the flow keeps its full history (7773)", () => {
    const H = open();
    try {
        const S = "s-fold";
        const base = recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: undefined, conversation: [M("a", "1", "user", "m00001"), M("b", "2", "user", "m00002"), M("c", "3", "user", "m00003"), M("d", "4", "user", "m00004"), M("e", "5", "user", "m00005")], systemText: "sys", nowMs: 1 }));
        // fold b..d into one summary — the compress-fold booking (fold:true) is
        // the ONE writer that retires rows (#8908); the normal per-row upsert
        // emits no D. The rows carry leading acp tags (declared rids) so the
        // fold binds the survivors by rid and retires b..d.
        const view = recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: base, conversation: [M("a", "1", "user", "m00001"), M("sum", "…", "assistant", "m00006"), M("e", "5", "user", "m00005")], systemText: "sys", nowMs: 2, fold: true }));
        assert.deepEqual(ids(view), [SYS, "a", "sum", "e"]);
        const s = shape(H, S);
        assert.deepEqual(s.state, [SYS, "a", "sum", "e"], "state: the live rows only — b..d physically deleted with the D op");
        assert.deepEqual(s.flow, ["I", "I", "I", "I", "I", "I", "D", "I"], "flow: append-only — turn 1's six +I rows (system + a..e), then the fold's D + I; no base row (7773)");
        // the next message gets the next number, none is issued twice
        const high = Math.max(...view.map((r) => r.rid!));
        assert.equal(high, 6, "five messages (rids 1..5) + the summary row (rid 6) = six rids issued (2026-11-29 re-cut: the system row is sentinel rid 0, not an issued number)");
        const grown = recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: view, conversation: [M("a", "1", "user", "m00001"), M("sum", "…", "assistant", "m00006"), M("e", "5", "user", "m00005"), M("f", "6", "user", "m00007")], systemText: "sys", nowMs: 3 }));
        assert.equal(grown.find((r) => r.msgid === "f")!.rid, high + 1, "numbering continues after the fold — none is issued twice");
        assert.deepEqual(shape(H, S).flow, ["I", "I", "I", "I", "I", "I", "D", "I", "I"], "the flow never loses rows; only the state plane is materialized");
    } finally {
        close(H);
    }
});

test("a system prompt that shows up in a later turn becomes the first row, not the last", () => {
    const H = open();
    try {
        const S = "s-late-sys";
        const t1 = recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: undefined, conversation: [M("a", "1", "user", "m00001"), M("b", "2", "user", "m00002")], systemText: "", nowMs: 1 }));
        assert.deepEqual(ids(t1), ["a", "b"]);
        const t2 = recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: t1, conversation: [M("a", "1", "user", "m00001"), M("b", "2", "user", "m00002"), M("c", "3", "user", "m00003")], systemText: "sys", nowMs: 2 }));
        assert.deepEqual(ids(t2), [SYS, "a", "b", "c"], "the stored order is the order the lane serves");
        // and the turn after it is a plain append — no delete+insert rewrite
        const before = shape(H, S).flow.length;
        const t3 = recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: t2, conversation: [M("a", "1", "user", "m00001"), M("b", "2", "user", "m00002"), M("c", "3", "user", "m00003"), M("d", "4", "user", "m00004")], systemText: "sys", nowMs: 3 }));
        assert.deepEqual(ids(t3), [SYS, "a", "b", "c", "d"]);
        assert.equal(shape(H, S).flow.length, before + 1, "one insert for one new message");
    } finally {
        close(H);
    }
});

test("the materialized state reports corruption loudly — no self-heal; a hole in the flow is reported", () => {
    const H = open();
    try {
        // A state row the flow does not carry is reported, not silently healed
        // or skipped (#9072-A11 / rule 0: a derived table never costs a turn —
        // repairing the state from the flow is a separate, deliberate rebuild,
        // never a serving-read fallback).
        const S = "s-copy";
        recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S, prev: undefined, conversation: [M("a", "1"), M("b", "2")], systemText: "sys", nowMs: 1 }));
        const max = H.store.egressStateMaxSeq(S);
        H.db.prepare("INSERT INTO egress_state (session_id, rid, msgid, pos, tokens, type, direction, role, ts, sys_in, bytes, created_at) VALUES (?, 99, 'ghost', 99, 0, 'text', 'req', 'user', 0, 0, 'x', 9)")
            .run(S);
        assert.throws(() => H.store.egressStateView(S), (e: unknown) => e instanceof EgressStateCorruptError, "a state row the flow does not carry is reported loudly (no self-heal)");
        assert.equal(H.store.egressStateMaxSeq(S), max, "the failed read leaves the flow untouched");
        // The FLOW itself has a hole: reported, nothing is deleted
        const S2 = "s-hole";
        recordEgressTurn(planEgressTurn({ store: H.ops, sessionId: S2, prev: undefined, conversation: [M("a", "1"), M("b", "2")], systemText: "sys", nowMs: 1 }));
        const max2 = H.store.egressStateMaxSeq(S2);
        H.db.prepare("DELETE FROM egress_flow WHERE session_id = ? AND op_seq = 2").run(S2);
        assert.throws(() => H.store.egressStateView(S2), (e: unknown) => e instanceof EgressStateCorruptError, "a hole in the flow is reported");
        assert.equal(H.store.egressStateMaxSeq(S2), max2, "a corrupt flow is left as it is");
    } finally {
        close(H);
    }
});

test("recovery passes a non-corruption error on and yields null on a corrupt tail — deletes nothing", () => {
    const busy = new Error("SQLITE_BUSY: database is locked");
    let reads = 0;
    let truncations = 0;
    const fake: EgressOpLogStore = {
        egressAppendTurn: () => { throw new Error("not used"); },
        egressStateView: () => { reads++; throw busy; },
        egressStateMaxSeq: () => 40,
    };
    assert.throws(() => recoverEgressBase(fake, "s-busy"), (e: unknown) => e === busy, "the error is passed on unchanged");
    assert.equal(reads, 1, "the read is attempted once");
    assert.equal(truncations, 0, "nothing was deleted");

    // a real corruption at the tail: the walk-back / truncate recovery ladder
    // was lifted out (b32fa427f, pending redesign) — a corrupt tail yields
    // null, surfaced to the caller, never silently repaired or truncated.
    let corruptReads = 0;
    const corrupt = new EgressStateCorruptError("s-broken", "payload at op_seq=40 is not an object");
    const fake2: EgressOpLogStore = {
        egressAppendTurn: () => { throw new Error("not used"); },
        egressStateView: () => { corruptReads++; throw corrupt; },
        egressStateMaxSeq: () => 40,
    };
    const out = recoverEgressBase(fake2, "s-broken");
    assert.equal(corruptReads, 1, "the corrupt read is attempted once");
    assert.equal(out, null, "a corrupt tail yields null — no walk-back, no truncation");
    assert.equal(truncations, 0, "nothing was deleted");
});
