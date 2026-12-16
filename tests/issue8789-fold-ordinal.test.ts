import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressFlowWalkBack,
    egressMaterializeState,
    egressStateAt,
    egressStateRead,
} from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";

type Row = {
    rid: number;
    msgid: string | null;
    partNum: number | null;
    pos: number;
    tokens: number;
    type: string;
    role: string;
    bytes: string;
};

type FlowRow = {
    op_seq: number;
    row_type: string;
    rid: number | null;
    msgid: string | null;
    partNum: number | null;
    type: string;
    payload: string | null;
    bytes: string | null;
};

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue8789-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateMaxRid: (sid) => (db.prepare("SELECT COALESCE(MAX(rid), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const removed = db.prepare("DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?").run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(removed.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
    };
    return { db, store, dir };
}

function message(id: string, role: string, contentType: string, text: string, extra: Record<string, unknown> = {}): BiliMessage {
    return { id, role, contentType, text, ...extra } as BiliMessage;
}

function readState(db: ReturnType<typeof openSqliteDatabase>["db"], sid: string): Row[] {
    return db.prepare("SELECT rid, msgid, part_num AS partNum, pos, tokens, type, role, bytes FROM egress_state WHERE session_id = ? ORDER BY pos").all(sid) as Row[];
}

function readFlow(db: ReturnType<typeof openSqliteDatabase>["db"], sid: string): FlowRow[] {
    return db.prepare("SELECT op_seq, row_type, rid, msgid, part_num AS partNum, type, payload, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as FlowRow[];
}

const mA = "msg_AAA0000000000000000000001";

/**
 * #8789 — after a fold retires one core of a split message (the reasoning
 * part, ordinal #p0), the next request re-presents the message with its
 * remaining cores re-ordinals AND the folded reasoning re-emitted on top of
 * a live ledger ordinal. The identity gate must reconcile the retired family
 * instead of bricking the session with a 400.
 */
test("#8789 fold retires a message's reasoning core; next request must not 400 on the re-emitted family", () => {
    const H = open();
    const sessionId = "ses_issue8789";
    try {
        const user = message("msg_user0000000000000000001", "user", "text", "hello");
        const reasoning = message(mA, "assistant", "reasoning", "THINKING");
        const text = message(`${mA}#p1`, "assistant", "text", "TEXT");
        const call = message(`${mA}#p2`, "assistant", "tool-call", "CALL", { toolName: "shell", toolCallId: "call_x" });
        const receipt = message(`${mA}#p3`, "tool", "tool-result", "RESULT", { toolName: "shell", toolCallId: "call_x" });

        // Turn 1: original split message [reasoning#p0, text#p1, tool-call#p2, tool-result#p3].
        const t1 = recordEgressTurn({
            store: H.store,
            sessionId,
            prev: undefined,
            conversation: [user, reasoning, text, call, receipt],
            systemText: "sys",
            nowMs: 1_000,
            armed: true,
        });
        assert.equal(t1.filter((r) => r.msgid === mA).length, 4, "turn 1 records all four cores");

        // Turn 2 (the fold): the reasoning core is retired; remaining cores stay.
        const t2 = recordEgressTurn({
            store: H.store,
            sessionId,
            prev: t1,
            conversation: [user, text, call, receipt],
            systemText: "sys",
            nowMs: 2_000,
            armed: true,
        });
        const afterFold = readState(H.db, sessionId);
        const mAAfterFold = afterFold.filter((r) => r.msgid === mA);
        assert.equal(mAAfterFold.length, 3, "fold retires exactly the reasoning core");
        assert.ok(!mAAfterFold.some((r) => r.partNum === null), "reasoning core (bare msgid) is gone");
        const flow = readFlow(H.db, sessionId);
        const dRows = flow.filter((f) => f.row_type === "D");
        assert.ok(dRows.length >= 1, "a D row retires the reasoning core");

        // Turn 3 (the next request): the client view reconstruction re-presents
        // the message with the folded reasoning re-emitted on the re-ordinals.
        // After the fold the ledger holds #p1 text / #p2 tool-call / #p3
        // tool-result; the view re-emits text/tool-call/tool-result AND the
        // folded reasoning — which lands on the live tool-result ordinal.
        const t3View: BiliMessage[] = [
            user,
            text,
            call,
            receipt,
            message(`${mA}#p3`, "assistant", "reasoning", "THINKING"),
        ];

        // master: throws EgressIdentityFaultError → 400 → session bricked.
        // fixed: reconciles the retired reasoning family and records cleanly.
        assert.doesNotThrow(() => {
            recordEgressTurn({
                store: H.store,
                sessionId,
                prev: t2,
                conversation: t3View,
                systemText: "sys",
                nowMs: 3_000,
                armed: true,
            });
        }, "#8789 next request after a fold must not be rejected by the identity gate");
    } finally {
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});