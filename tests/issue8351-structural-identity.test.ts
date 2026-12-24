import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressFork, egressStateRead, type EgressViewRow } from "../src/storage/egress-state.ts";
import { egressPointFork } from "../src/storage/egress-block.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";

const quiet = () => {};
type Db = ReturnType<typeof openSqliteDatabase>["db"];

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue8351-"));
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

function message(id: string, role: BiliMessage["role"], contentType: string, text: string, extra: Partial<BiliMessage> = {}): BiliMessage {
    return { id, role, contentType, text, ...extra } as BiliMessage;
}

function incidentTurns() {
    const user = message("m1", "user", "text", "hello");
    const reasoning = message("m2", "assistant", "reasoning", "THINKING");
    const text = message("m2#p1", "assistant", "text", "TEXT");
    const call = message("m2#p2", "assistant", "tool-call", "CALL", { toolName: "compress", toolCallId: "call_c2" });
    const receipt = message("m3", "tool", "tool-result", "RECEIPT", { toolName: "compress", toolCallId: "call_c2" });
    const renumberedText = message("m2", "assistant", "text", "TEXT");
    const renumberedCall = message("m2#p1", "assistant", "tool-call", "CALL", { toolName: "compress", toolCallId: "call_c2" });
    return { user, reasoning, text, call, receipt, renumberedText, renumberedCall };
}

function readState(db: Db, sessionId: string): EgressViewRow[] {
    return db.prepare(`SELECT rid, msgid, part_num AS partNum, pos, tokens, type, role, bytes
        FROM egress_state WHERE session_id = ? ORDER BY pos`).all(sessionId) as EgressViewRow[];
}

function readFlow(db: Db, sessionId: string) {
    return db.prepare(`SELECT op_seq, row_type, rid, msgid, part_num AS partNum, type, payload, bytes
        FROM egress_flow WHERE session_id = ? ORDER BY op_seq`).all(sessionId) as Array<{
        op_seq: number;
        row_type: "I" | "D" | "U";
        rid: number | null;
        msgid: string | null;
        partNum: number | null;
        type: string | null;
        payload: string;
        bytes: string | null;
    }>;
}

// #8856: recorded bytes now carry the record-time citation tag (the ledger's
// bytes win at swap time, so the served core shows the tag too). Split the
// leading tag off to compare the semantic content, and pin that the tag
// declares the row's OWN ledger rid (the owner's assertion, applied to the
// served bytes).
function recordTurn(store: EgressOpLogStore, sessionId: string, conversation: BiliMessage[], systemText = "sys") {
    return recordEgressTurn({
        store,
        sessionId,
        prev: undefined,
        conversation,
        systemText,
        nowMs: Date.now(),
    });
}

// The record step in the shape the LANES use it (post-#8312: the lanes call
// recordEgressTurnSafely inline with the kernel's output). The old
// recordAuthorityTurn wrapper was test-only dead code and was removed; these
// tests pin the same contract through the production call itself: the
// outcome's recordCore IS the conversation, an empty base means undefined
// prev, recordCore null means the lane skips the record entirely.

// #9013: the ledger-side pairing (egressStructKeys, keyed on row.msgid) is
// RETIRED — the diff binds by rid alone.
// #9289: the swap layer's structural pairing (biliStructKeys) is gone too —
// resolveEgressAuthority no longer reconciles a client resend at all (the
// anchor-based incremental arm is the sole warm-turn reconciliation; rule 0).
// There is no structural pairing left anywhere; identity is rid-based end to
// end. The tests below pin the flow-type column (I/U/D) the diff side owns.
test("#8351 flow type is populated for I, U and single-type D", () => {
    const H = open();
    const sessionId = "issue8351-types";
    // rid-only (#8877): a recorded row carries its own rid tag (the serve path
    // stamps it), so re-recording the same row across turns binds it by rid and
    // it does NOT churn. An untagged row would carry no identity and re-enter as
    // a fresh I every turn, polluting the insert-type list this test inspects.
    const ridTag = "\x3cacp tokens=\"177\" type=\"text\x3em00001\x3c/acp\x3e\n";
    const taggedUser = message("m1", "user", "text", ridTag + "hello");
    try {
        recordTurn(H.store, sessionId, [taggedUser]);
        recordEgressTurn({ store: H.store, sessionId, prev: undefined, conversation: [taggedUser], systemText: "sys-updated", nowMs: Date.now() });
        // #8908: the record path (upsert) never emits D — retirement rides the
        // compress fold or a reanchor turn. This test pins the D TYPE, so its
        // retiring turn must reanchor (the user row leaves the view).
        recordEgressTurn({ store: H.store, sessionId, prev: undefined, conversation: [], systemText: "sys-updated", reanchor: true, nowMs: Date.now() });

        const flow = readFlow(H.db, sessionId);
        const insertTypes = flow.filter((row) => row.row_type === "I").map((row) => row.type);
        assert.deepEqual(insertTypes, ["system", "text"]);
        assert.equal(flow.find((row) => row.row_type === "U")?.type, "system");
        const deleteType = flow.find((row) => row.row_type === "D")?.type;
        assert.equal(deleteType, "text", "the single-content-type delete inherits its stored type");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("#8351 mixed-type D remains NULL instead of guessing one type", () => {
    const H = open();
    const sessionId = "issue8351-mixed-d";
    const t = incidentTurns();
    try {
        recordTurn(H.store, sessionId, [t.user, t.call, t.receipt]);
        // #8908: D is produced only by the fold or a reanchor turn (the record
        // path upserts, never retires) — the empty turn here must reanchor.
        recordEgressTurn({ store: H.store, sessionId, prev: undefined, conversation: [], systemText: undefined, reanchor: true, nowMs: Date.now() });
        const deleted = readFlow(H.db, sessionId).find((row) => row.row_type === "D");
        assert.ok(deleted);
        assert.equal(deleted.type, null);
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("#8351 every flow fork path preserves the type column", () => {
    const H = open();
    const parent = "issue8351-parent";
    const t = incidentTurns();
    try {
        recordTurn(H.store, parent, [t.user, t.call, t.receipt]);
        const parentFlow = readFlow(H.db, parent);
        const wholeChild = "issue8351-fork-whole";
        egressFork(H.db, parent, wholeChild);
        assert.deepEqual(readFlow(H.db, wholeChild).map((row) => row.type), parentFlow.map((row) => row.type));

        const nowChild = "issue8351-fork-now";
        egressPointFork(H.db, parent, nowChild, parentFlow.at(-1)!.op_seq);
        assert.deepEqual(readFlow(H.db, nowChild).map((row) => row.type), parentFlow.map((row) => row.type));

        const pointChild = "issue8351-fork-point";
        const watermark = parentFlow[1].op_seq;
        egressPointFork(H.db, parent, pointChild, watermark);
        assert.deepEqual(readFlow(H.db, pointChild).map((row) => row.type), parentFlow.slice(0, 2).map((row) => row.type));
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("#8351 an old egress_flow without type is recreated with the new schema", () => {
    const H = open();
    try {
        H.db.exec("DROP INDEX IF EXISTS idx_egress_flow_type");
        H.db.exec("ALTER TABLE egress_flow DROP COLUMN type");
        assert.equal((H.db.prepare("PRAGMA table_info(egress_flow)").all() as Array<{ name: string }>).some((column) => column.name === "type"), false);

        migrateSchema(H.db);

        const columns = H.db.prepare("PRAGMA table_info(egress_flow)").all() as Array<{ name: string }>;
        assert.ok(columns.some((column) => column.name === "type"));
        const indexes = H.db.prepare("PRAGMA index_list(egress_flow)").all() as Array<{ name: string }>;
        assert.ok(indexes.some((index) => index.name === "idx_egress_flow_type"));
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
