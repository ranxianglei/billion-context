/**
 * #8098: egress-on hard assertions — the op log is the sole source of truth
 * for a pinned session, and three row shapes are CORRUPTION in that context:
 *   1. h_ msgid in an I/U row (pin failed or msgid collision);
 *   2. U row (content edit — a pinned session must never emit one);
 *   3. D row without a fold summary I in the same batch (a move, not a fold).
 * A violation hard-fails with EgressStateCorruptError — the session is
 * already lost and a silent write would make it unrecoverable.
 *
 * Gate: the assertions fire ONLY when `blockLedger` is present (egress-on
 * latch set). Non-egress-on sessions (no blockLedger) are unaffected —
 * h_ mints, U rows, and D moves are all legitimate there.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressFlowWalkBack,
    egressMaterializeState,
    egressStateAt,
    egressStateRead,
    egressStateView,
    EgressStateCorruptError,
    type EgressOp,
} from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-assert-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-assert-"));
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

/** Minimal egress-on block ledger (the assertions fire on its PRESENCE, not
 *  its content — ledgerEgressBlocks is best-effort and runs AFTER the
 *  assertions). */
const EGRESS_ON_LEDGER = {
    state: {} as never,
    blockContents: new Map<string, { one: unknown | null; full: unknown }>(),
};

test("h_ msgid in I row (egress-on) → EgressStateCorruptError", () => {
    const H = open();
    try {
        const S = "sess-h1";
        // Turn 1: a message with an h_ msgid (content-hash mint — pin failed).
        assert.throws(
            () => recordEgressTurn({
                store: H.store, sessionId: S, prev: undefined,
                conversation: [M("h_deadbeef01", "hello")],
                systemText: undefined, nowMs: 1000,
                blockLedger: EGRESS_ON_LEDGER,
            }),
            (e: unknown) => e instanceof EgressStateCorruptError && /h_ msgid/.test(e.message),
        );
    } finally {
        close(H);
    }
});

test("h_ msgid in I row (NOT egress-on) → no assertion, writes fine", () => {
    const H = open();
    try {
        const S = "sess-h2";
        // No blockLedger → non-egress-on → h_ mints are legitimate.
        const view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("h_deadbeef01", "hello")],
            systemText: undefined, nowMs: 1000,
        });
        assert.equal(view.length, 1);
        assert.equal(view[0].msgid, "h_deadbeef01");
    } finally {
        close(H);
    }
});

test("U row (egress-on) → EgressStateCorruptError", () => {
    const H = open();
    try {
        const S = "sess-u1";
        // Turn 1: a normal message.
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("a", "original")],
            systemText: undefined, nowMs: 1000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        assert.equal(view.length, 1);
        // Turn 2: same msgid, different bytes → U row (content edit).
        assert.throws(
            () => recordEgressTurn({
                store: H.store, sessionId: S, prev: view,
                conversation: [M("a", "EDITED")],
                systemText: undefined, nowMs: 2000,
                blockLedger: EGRESS_ON_LEDGER,
            }),
            (e: unknown) => e instanceof EgressStateCorruptError && /U row/.test(e.message),
        );
    } finally {
        close(H);
    }
});

test("system U (egress-on) → no assertion (a system change is a legitimate U on the egress-system row)", () => {
    const H = open();
    try {
        const S = "sess-sys-u";
        // Turn 1: a normal message + system v1.
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("a", "original")],
            systemText: "system v1", nowMs: 1000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        assert.ok(view.some((r) => r.msgid === "egress-system"), "turn 1 must record the system row");
        // Turn 2: same message, system changed → U on the egress-system row only.
        view = recordEgressTurn({
            store: H.store, sessionId: S, prev: view,
            conversation: [M("a", "original")],
            systemText: "system v2", nowMs: 2000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        assert.ok(view.some((r) => r.msgid === "egress-system"), "the system row must survive the system change");
    } finally {
        close(H);
    }
});

test("U row (NOT egress-on) → no assertion, writes fine", () => {
    const H = open();
    try {
        const S = "sess-u2";
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("a", "original")],
            systemText: undefined, nowMs: 1000,
        });
        // Content edit → U row (legitimate for non-egress-on).
        view = recordEgressTurn({
            store: H.store, sessionId: S, prev: view,
            conversation: [M("a", "EDITED")],
            systemText: undefined, nowMs: 2000,
        });
        assert.equal(view.length, 1);
    } finally {
        close(H);
    }
});

test("D row without fold summary (egress-on) → EgressStateCorruptError", () => {
    const H = open();
    try {
        const S = "sess-d1";
        // Turn 1: three messages.
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("a", "1"), M("b", "2"), M("c", "3")],
            systemText: undefined, nowMs: 1000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        // Turn 2: remove "b" WITHOUT a fold summary → D without I acp_summary.
        assert.throws(
            () => recordEgressTurn({
                store: H.store, sessionId: S, prev: view,
                conversation: [M("a", "1"), M("c", "3")],
                systemText: undefined, nowMs: 2000,
                blockLedger: EGRESS_ON_LEDGER,
            }),
            (e: unknown) => e instanceof EgressStateCorruptError && /D row without a fold summary/.test(e.message),
        );
    } finally {
        close(H);
    }
});

test("fold (D + I acp_summary) (egress-on) → no assertion, writes fine", () => {
    const H = open();
    try {
        const S = "sess-d2";
        // Turn 1: three messages.
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("a", "1"), M("b", "2"), M("c", "3")],
            systemText: undefined, nowMs: 1000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        // Turn 2: fold "b" → D b + I acp_summary (legitimate fold).
        view = recordEgressTurn({
            store: H.store, sessionId: S, prev: view,
            conversation: [M("a", "1"), M("acp_summary_1", "…", "assistant"), M("c", "3")],
            systemText: undefined, nowMs: 2000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        assert.equal(view.length, 3);
    } finally {
        close(H);
    }
});

test("plain append (egress-on) → no assertion, writes fine", () => {
    const H = open();
    try {
        const S = "sess-i1";
        // Turn 1: one message.
        let view = recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("a", "1")],
            systemText: undefined, nowMs: 1000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        // Turn 2: tail append (I row only).
        view = recordEgressTurn({
            store: H.store, sessionId: S, prev: view,
            conversation: [M("a", "1"), M("b", "2", "assistant")],
            systemText: undefined, nowMs: 2000,
            blockLedger: EGRESS_ON_LEDGER,
        });
        assert.equal(view.length, 2);
    } finally {
        close(H);
    }
});
