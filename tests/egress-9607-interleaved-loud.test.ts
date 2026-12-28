/**
 * #9607 — a misaligned (interleaved) resend must be flagged, not silently
 * full-passed.
 *
 * The armed swap (resolveEgressAuthority) pairs the client core against the
 * ledger by STRUCTURAL identity within arrival order. Steady state is
 * append-only: paired (seed) rows first, fresh rows after. When a PAIRABLE
 * ledger row shows up AFTER a fresh (unpaired) client row, the arrival-order
 * pairing misaligned — there is no clean seed/tail boundary. That used to be
 * reported as tailFrom -1 and the lane silently stayed on the FULL pass: the
 * whole history re-rendered and the record leg re-booked it verbatim
 * (duplicate writes, rule 0). #9607: the outcome now carries an explicit
 * `interleaved` flag so the lane (lane-run) refuses the misaligned resend
 * loudly at the authority seam instead of guessing.
 *
 * These tests pin the flag at the swap layer:
 *   1. a misaligned core (fresh row, then a pairable ledger row) → interleaved;
 *   2. a pure resend (zero fresh rows) → NOT interleaved, stays a no-op (#9606).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurnSafely, resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";

const quiet = () => {};

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9607-interleaved-"));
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
    return { id, role, contentType: "text", text, ...(direction ? { direction } as object : {}) } as BiliMessage;
}

/** Record a one-turn baseline: [u1(user), a1(assistant res)]. */
function recordOneTurnBaseline(store: EgressOpLogStore, sessionId: string) {
    const conv: BiliMessage[] = [
        msg("acp_flow", "user", "u1"),
        msg("acp_flow_1", "assistant", "a1", "res"),
    ];
    const rec = recordEgressTurnSafely(store, sessionId, { prev: undefined, baseSeq: 0, conversation: conv, systemText: "sys", log: quiet, armed: true });
    assert.ok(rec !== null, "baseline turn recorded");
    return store.egressStateView(sessionId);
}

test("#9607: a fresh row followed by a pairable ledger row is flagged interleaved (not silently full-passed)", () => {
    const H = open();
    const sessionId = "9607-interleaved";
    const session = { metadata: {} } as unknown as Session;
    try {
        recordOneTurnBaseline(H.store, sessionId);
        // u1 pairs (ledger row), u2_fresh is unpaired (fresh → tailFrom set),
        // then a1 pairs AGAIN — a pairable row after the fresh row = misaligned.
        const core: BiliMessage[] = [
            msg("acp_flow", "user", "u1"),
            msg("acp_flow_9", "user", "u2 fresh"),
            msg("acp_flow_1", "assistant", "a1", "res"),
        ];
        const outcome = resolveEgressAuthority({ session, st: H.store, sessionId, core, log: quiet, armed: true });
        assert.equal(outcome.interleaved, true, `misaligned pairing must set interleaved (got ${outcome.interleaved})`);
        assert.equal(outcome.tailFrom, -1, "misaligned reports tailFrom -1 (no clean seed/tail boundary)");
        assert.equal(outcome.pureResend, false, "a misaligned resend is NOT a pure resend");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("#9607: a pure resend (zero fresh rows) is NOT interleaved and stays a record-leg no-op (#9606)", () => {
    const H = open();
    const sessionId = "9607-pure-resend";
    const session = { metadata: {} } as unknown as Session;
    try {
        recordOneTurnBaseline(H.store, sessionId);
        // The exact baseline resent: every row pairs, no fresh row → not misaligned.
        const core: BiliMessage[] = [
            msg("acp_flow", "user", "u1"),
            msg("acp_flow_1", "assistant", "a1", "res"),
        ];
        const outcome = resolveEgressAuthority({ session, st: H.store, sessionId, core, log: quiet, armed: true });
        assert.equal(outcome.interleaved, false, "a pure resend must NOT set interleaved");
        assert.equal(outcome.pureResend, true, "a pure resend sets pureResend (record-leg no-op, #9606)");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
