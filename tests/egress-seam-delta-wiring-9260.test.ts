/** #9260 — the production record seam lands the DELTA, never a full view.
 *
 * The armed full-duplicate VIEW assertion (assertNoFullDuplicateWrites,
 * src/storage/egress-record.ts) is the VIEW-recording contract: it faults when
 * a re-record re-declares an already-accepted rid. #9260 was exactly that fault
 * firing in production — the per-turn seam fed the FULL conversation (accepted
 * rows re-declared with their record-time acp tags) into a VIEW-mode record, and
 * the assertion tripped on harmless byte-identical resends. #9253 moved the seam
 * to recordEgressTurnDelta (src/server/egress-lane-io.ts:745), which computes the
 * op DELTA and skips the view assertion (its guard is the armed U-gate, which
 * still runs).
 *
 * This test NAMES that wiring explicitly. It drives the production seam
 * (recordEgressTurnSafely) with the exact #9260 shape — an armed resend of an
 * already-accepted row plus a fresh tail — and pins the delta contract: the
 * byte-identical survivor lands NO op, the fresh tail gets I, and there is no
 * full-duplicate fault. If the seam ever reverts to view-mode recordEgressTurn,
 * the armed resend trips assertNoFullDuplicateWrites (EgressInvariantFaultError
 * /full-duplicate/, rethrown by the seam's catch) and this test fails. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead, type EgressViewRow } from "../src/storage/egress-state.ts";
import { recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";

const quiet = () => {};
// The record step in the shape the LANES use it: the production seam itself.
function recordOutcome(store: EgressOpLogStore, sessionId: string, outcome: EgressAuthorityOutcome) {
    if (outcome.recordCore === null) return null;
    return recordEgressTurnSafely(store, sessionId, {
        prev: outcome.base.length > 0 ? outcome.base : undefined,
        baseSeq: outcome.baseSeq,
        conversation: outcome.recordCore,
        systemText: "sys",
        log: quiet,
        armed: true,
    });
}

type Db = ReturnType<typeof openSqliteDatabase>["db"];

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-seam-delta-9260-"));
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

function message(id: string, role: BiliMessage["role"], contentType: string, text: string): BiliMessage {
    return { id, role, contentType, text } as BiliMessage;
}

function readFlow(db: Db, sessionId: string) {
    return db.prepare("SELECT op_seq, row_type, rid, msgid, part_num AS partNum, type, payload FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sessionId) as Array<{
        op_seq: number; row_type: "I" | "D" | "U"; rid: number | null; msgid: string | null; partNum: number | null; type: string | null; payload: string;
    }>;
}

function readState(db: Db, sessionId: string): EgressViewRow[] {
    return db.prepare("SELECT rid, msgid, part_num AS partNum, pos, tokens, type, role, bytes FROM egress_state WHERE session_id = ? ORDER BY pos").all(sessionId) as EgressViewRow[];
}

test("the record seam lands a delta, not a full view: an armed resend of an accepted row is a no-op for the survivor and I for the fresh tail (#9260)", () => {
    const H = open();
    const sessionId = "seam-delta-wiring-9260";
    const session = { metadata: {} } as unknown as Session;
    const user = message("m1", "user", "text", "hello");
    try {
        // Bootstrap: record the conversation once (the system row + the user row).
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user], log: quiet, armed: true, incrActive: false });
        assert.ok(recordOutcome(H.store, sessionId, bootstrap) !== null, "bootstrap records the conversation");
        const opsAfterBootstrap = readFlow(H.db, sessionId).length;

        // #9260 production shape: the client resends the SAME accepted row (the
        // swap re-stamps it with its record-time acp tag — a byte-identical
        // survivor that re-declares its rid) PLUS a fresh tail. A VIEW-mode
        // record faults here; the delta seam lands the tail and nothing else.
        const fresh = message("m2", "assistant", "text", "world");
        // #9289 refactor: the armed warm turn no longer swaps (pairing removed);
        // the incremental arm is the warm-turn reconciliation. The RECORD seam
        // still lands a delta (the assertion below), which is what this test pins.
        const resend = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, fresh], log: quiet, armed: true, incrActive: true });

        // #9289 refactor: the armed warm turn no longer swaps (pairing removed); the
        // incremental arm is the warm-turn reconciliation, and the RECORD seam lands
        // the conversation that arm produced — the ledger-seeded survivor (rebuilt off
        // the ledger, so it re-declares its record-time rid via the acp tag) plus the
        // fresh tail. recordCore is now the raw client core (no server identity), so
        // the seam is driven directly off the ledger here — exactly how the production
        // incremental arm feeds it.
        const ledgerSeed = rebuildCoreFromLog(resend.base) ?? [];
        assert.doesNotThrow(
            () =>
                recordEgressTurnSafely(H.store, sessionId, {
                    prev: resend.base,
                    baseSeq: resend.baseSeq,
                    conversation: [...ledgerSeed, fresh],
                    systemText: "sys",
                    log: quiet,
                    armed: true,
                }),
            "an armed full-view resend does not trip the full-duplicate assertion — the seam lands the delta",
        );

        // The survivor landed NO op (byte-identical); only the fresh tail was
        // inserted. A view-mode seam would have faulted before reaching here.
        const opsAfterResend = readFlow(H.db, sessionId);
        const resendOps = opsAfterResend.slice(opsAfterBootstrap);
        assert.equal(resendOps.length, 1, "the resend landed exactly one op — no op for the byte-identical survivor");
        assert.ok(!resendOps.some((op) => op.msgid === "m1"), "the survivor (m1) landed no op");
        assert.equal(resendOps[0].row_type, "I", "the one op the resend inserted is an insert");
        assert.equal(resendOps[0].msgid, "m2", "the insert is the fresh tail, not the survivor");

        // The fresh tail is live in the ledger.
        const rows = readState(H.db, sessionId);
        assert.ok(rows.some((r) => /world/.test(String(r.bytes))), "the fresh tail landed in the ledger");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
