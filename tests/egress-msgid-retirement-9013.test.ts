/**
 * #9013 — msgid retirement in the egress ledger.
 *
 * The owner ruling: "现在都是rid权威，msgid需要退役" — the rid is the sole
 * identity of a ledger row. What this file pins:
 *
 *  1. The FORK case the issue was filed for: a forked session's clean context
 *     re-renders rows whose msgids no longer match the parent ledger, but the
 *     server-stamped rid tag survives the fork — the row must BIND by rid
 *     (a +U on the bound rid, or nothing when the bytes are identical), never
 *     re-enter as a fresh row and never D+I churn.
 *  2. The U op carries NO msgid: the flow U row writes NULL there, and a full
 *     flow replay (egressStateAt) applies it by rid while the row keeps its
 *     birth msgid. The system row is addressed by the sentinel rid 0 alone —
 *     the latent applyRow bug that rejected rid < 1 on flow replay can't
 *     return.
 *  3. The armed freeze gate keys on rid: a content-drift U on a non-system
 *     row is rejected BY RID (the error names the rid, not a msgid), while the
 *     system row's U (rid 0) passes the same armed gate.
 *
 * The #8841 guards (direction, fork cutoff) and the #8351 structural pairing
 * (now only biliStructKeys on the wire side) are pinned by their own suites.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    diffEgressView,
    upsertEgressRows,
    egressAppendTurn,
    egressStateAtPaged,
    egressStateRead,
    egressMaterializeStatePaged,
    egressStateView,
    egressFlowWalkBackPaged,
    EGRESS_SYSTEM_MSGID,
    type EgressOp,
    type EgressViewRow,
} from "../src/storage/egress-state.ts";
import {
    recordEgressTurn,
    EgressInvariantFaultError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9013-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

// ---- pure diff/upsert fixtures ------------------------------------------

const row = (msgid: string, bytes: string, extra: Partial<EgressViewRow> = {}): EgressViewRow =>
    ({ msgid, tokens: 1, type: "text", bytes, direction: "req", ...extra });

test("#9013 diff: the fork case — a re-rendered row whose msgid changed still BINDS by its rid tag (+U, never D+I churn)", () => {
    // The parent ledger: rid 4 was stamped into the conversation by the serve
    // path's citation tag. The fork's clean context re-renders the SAME row
    // under a different msgid (the fork's own id space) — the tag survives.
    const prev = [row("host-u1", "v1", { rid: 4 })];
    const next = [row("child-u1", "v2", { declaredRid: 4 })];
    const ops = diffEgressView(prev, next, 4);
    assert.equal(ops.length, 1, `the bound row produced exactly one op (got ${JSON.stringify(ops.map((o) => o.type))})`);
    assert.equal(ops[0].type, "U");
    assert.equal((ops[0] as { rid: number }).rid, 4, "the U addresses rid 4 — the sole identity");
    assert.equal((ops[0] as { bytes: string }).bytes, "v2");
    assert.equal((ops[0] as { msgid?: string }).msgid, undefined, "the U op carries NO msgid field (#9013)");
    // The idless variant: a client that never had msgids of its own binds the
    // same way (the issue's second failure mode: "有的客户端无msgid，也失效").
    const ops2 = diffEgressView(prev, [row("", "v2", { declaredRid: 4 })], 4);
    assert.equal(ops2.length, 1);
    assert.equal(ops2[0].type, "U");
});

test("#9013 diff: a rid that names no live row still enters fresh — rid-only binding does not fabricate binds", () => {
    const prev = [row("host-u1", "v1", { rid: 4 })];
    const ops = diffEgressView(prev, [row("x", "vx", { declaredRid: 99 })], 4);
    assert.equal(ops.length, 2, "the old row retires (D) and the unknown rid enters fresh (I)");
    assert.deepEqual(ops.map((o) => o.type).sort(), ["D", "I"]);
    assert.equal((ops.find((o) => o.type === "I") as { rid: number }).rid, 5, "the fresh row takes the next number");
});

test("#9013 upsert: the fork case binds by rid alone — one +U on the bound row, no second row", () => {
    const prev = [row("host-u1", "v1", { rid: 4 })];
    const next = [row("child-u1", "v2", { declaredRid: 4 })];
    const ops = upsertEgressRows(prev, next, 4);
    assert.equal(ops.length, 1, `(got ${JSON.stringify(ops.map((o) => o.type))})`);
    assert.equal(ops[0].type, "U");
    assert.equal((ops[0] as { rid: number }).rid, 4);
    assert.equal((ops[0] as { msgid?: string }).msgid, undefined, "the U op carries NO msgid field (#9013)");
});

test("#9013 diff: the #8841 guards survive the retirement — a direction change still never binds", () => {
    const prev = [row("host-u1", "v1", { rid: 4, direction: "res" })];
    const ops = diffEgressView(prev, [row("child-u1", "v2", { declaredRid: 4, direction: "req" })], 4);
    assert.deepEqual(ops.map((o) => o.type).sort(), ["D", "I"], "the direction guard still rejects the bind");
});

// ---- DB round-trip fixtures ----------------------------------------------

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9013-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return { db, dir };
}

function close(h: Harness): void {
    h.db.close();
    try {
        fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* leaked temp dir on a Windows runner is harmless */ }
}

function seedAppend(db: Harness["db"], sid: string, ops: EgressOp[], nowMs: number): void {
    const mx = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number };
    egressAppendTurn(db, sid, ops, nowMs, { baseSeq: Number(mx.mx) || 0 });
}

test("#9013 U round-trip: the flow U row writes NULL msgid; a full replay applies it by rid and the row keeps its birth msgid", () => {
    const H = open();
    const S = "s-9013-roundtrip";
    try {
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 1, msgid: "u1", after: null, tokens: 3, typeTag: "text", bytes: "hello" },
        ], 1_000);
        seedAppend(H.db, S, [{ type: "U", rid: 1, bytes: "hello-updated" }], 2_000);
        const uRow = H.db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(S) as { rid: number; msgid: string | null };
        assert.equal(uRow.rid, 1);
        assert.equal(uRow.msgid, null, "the U flow row writes NULL msgid — the rid is the sole address (#9013)");
        const maxSeq = (H.db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(S) as { mx: number }).mx;
        const replayed = egressStateAtPaged(H.db, S, maxSeq);
        assert.equal(replayed.length, 1);
        assert.equal(replayed[0].msgid, "u1", "the U updates bytes only — the birth msgid survives");
        assert.equal(replayed[0].bytes, "hello-updated");
        const view = egressStateView(H.db, S);
        assert.equal(view[0].msgid, "u1");
        assert.equal(view[0].bytes, "hello-updated");
        // The twin check (state ⇔ flow) passes on the replayed U — the flow
        // replay path accepts NULL-msgid U rows end to end.
        assert.deepEqual(egressStateRead(H.db, S), view);
    } finally {
        close(H);
    }
});

test("#9013 system U (sentinel rid 0) replays through the flow — no msgid needed to address it", () => {
    const H = open();
    const S = "s-9013-system-u";
    try {
        seedAppend(H.db, S, [
            { type: "I", direction: "req", rid: 0, msgid: EGRESS_SYSTEM_MSGID, after: null, tokens: 0, typeTag: "system", bytes: "sys-a" },
            { type: "I", direction: "req", rid: 1, msgid: "u1", after: 0, tokens: 3, typeTag: "text", bytes: "hello" },
        ], 1_000);
        seedAppend(H.db, S, [{ type: "U", rid: 0, bytes: "sys-b" }], 2_000);
        const maxSeq = (H.db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(S) as { mx: number }).mx;
        const replayed = egressStateAtPaged(H.db, S, maxSeq);
        assert.equal(replayed.length, 2, "the system U (rid 0) applies on flow replay — the latent rid<1 rejection can't return");
        assert.equal(replayed[0].rid, 0);
        assert.equal(replayed[0].msgid, EGRESS_SYSTEM_MSGID, "the system row keeps its sentinel msgid (birth metadata)");
        assert.equal(replayed[0].bytes, "sys-b");
        assert.equal(replayed[1].msgid, "u1");
        const view = egressStateView(H.db, S);
        assert.equal(view[0].bytes, "sys-b");
        assert.deepEqual(egressStateRead(H.db, S), view);
    } finally {
        close(H);
    }
});

// ---- armed freeze gate ----------------------------------------------------

function openStore(): { db: Harness["db"]; store: EgressOpLogStore; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9013-store-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAtPaged(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateMaxRid: (sid) => (db.prepare("SELECT COALESCE(MAX(rid), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const removed = db.prepare("DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?").run(sid, seq);
            egressMaterializeStatePaged(db, sid, egressStateAtPaged(db, sid, seq), Date.now());
            return Number(removed.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBackPaged(db, sid),
    };
    return { db, store, dir };
}

// The rid-only ruling (2026-12-18) shape: a recorded row carries its rid as a
// leading acp tag, exactly as the production stampEgressCitations does.
const TAG = (rid: number) => `\x3cacp dir="req" tokens="177" type="text\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
const M = (id: string, text: string): EgressSourceMsg => ({ id, role: "user", contentType: "text", text });

test("#9013 armed lane: content drift on a bound non-system row is rejected BY RID; the system U (rid 0) passes the same gate", () => {
    const H = openStore();
    const sid = "s-9013-armed";
    try {
        const turn = (msgs: EgressSourceMsg[], systemText: string | undefined, armed: boolean) =>
            recordEgressTurn({
                store: H.store,
                sessionId: sid,
                prev: H.store.egressStateView(sid),
                conversation: msgs,
                systemText,
                armed,
                nowMs: 1_000,
            });
        turn([M("a1", TAG(1) + "alpha")], "SYS", false);
        // The client resends the SAME row with changed content: a content-drift
        // U on rid 1. The freeze rejects it — the error names the rid, not a
        // msgid (#9013).
        assert.throws(
            () => turn([M("a1", TAG(1) + "alpha CHANGED")], "SYS", true),
            (err: unknown) => err instanceof EgressInvariantFaultError && /unauthorized update on ledger row rid 1/.test(String(err)),
            "the armed gate rejects the drift U by rid with the #9013 message",
        );
        // The rejected turn wrote nothing: the ledger still holds the original
        // bytes, and the system row's U (sentinel rid 0) passes the armed gate.
        const v = turn([M("a1", TAG(1) + "alpha")], "SYS v2", true);
        const sys = v.find((r) => r.msgid === EGRESS_SYSTEM_MSGID);
        assert.ok(sys, "the system row is present");
        assert.equal(sys.bytes, "SYS v2", "the system U applied under the armed gate (rid 0 is exempt)");
        assert.ok(v.some((r) => r.msgid === "a1" && r.bytes.includes("alpha")), "the bound row is untouched (the drift turn wrote nothing)");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
        fs.rmSync(hermetic, { recursive: true, force: true });
    }
});

test("#9013 armed lane: an id-only remint on a bound row is EXEMPT (isIdRemintU) — the fork re-render must not hard-fail every armed turn", () => {
    const H = openStore();
    const sid = "s-9013-armed-fork";
    try {
        const turn = (msgs: EgressSourceMsg[], systemText: string | undefined, armed: boolean) =>
            recordEgressTurn({
                store: H.store,
                sessionId: sid,
                prev: H.store.egressStateView(sid),
                conversation: msgs,
                systemText,
                armed,
                nowMs: 1_000,
            });
        // Seed unarmed: the host's row enters at rid 1 under element id "host-u1".
        turn([M("host-u1", TAG(1) + "alpha")], "SYS", false);
        // The fork re-renders the SAME row (same rid tag, same content) under a
        // fresh element id. The rid binds it; the bytes differ ONLY in the id
        // field — a re-identification, not content drift. The armed gate must
        // EXEMPT it (isIdRemintU), not hard-fail the session. (Agent B's
        // repro: without the exemption every armed fork turn throws and the
        // session is wedged.)
        const v = turn([M("child-u1", TAG(1) + "alpha")], "SYS", true);
        const row = v.find((r) => r.bytes.includes("child-u1"));
        assert.ok(row, "the reminted row is present (the id-only U applied, no fault)");
        assert.equal(row!.rid, 1, "it bound the EXISTING rid 1 — no fresh row, no churn");
        // Idempotent: the same remint again converges (bytes identical → no U).
        const v2 = turn([M("child-u1", TAG(1) + "alpha")], "SYS", true);
        assert.equal(v2.filter((r) => r.rid === 1).length, 1, "still exactly one row at rid 1");
        // The negative: same id, changed CONTENT is still a fault (not a remint).
        assert.throws(
            () => turn([M("child-u1", TAG(1) + "alpha CHANGED")], "SYS", true),
            (err: unknown) => err instanceof EgressInvariantFaultError && /unauthorized update on ledger row rid 1/.test(String(err)),
            "content drift on the same id is still rejected by the armed gate",
        );
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
