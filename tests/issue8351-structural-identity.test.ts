import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressFork,
    egressFlowWalkBack,
    egressMaterializeState,
    egressStateAt,
    egressStateRead,
    egressStructKeys,
    type EgressViewRow,
} from "../src/storage/egress-state.ts";
import { egressPointFork } from "../src/storage/egress-block.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";

const quiet = () => {};
type Db = ReturnType<typeof openSqliteDatabase>["db"];

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue8351-"));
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
function splitLeadingTag(text: string): { ref: string | null; rest: string } {
    const m = /^\x3cacp\b[^>]*>([^\x3c]*)\x3c\/acp>\n?/.exec(text);
    return m ? { ref: m[1], rest: text.slice(m[0].length) } : { ref: null, rest: text };
}

function callRow(rows: EgressViewRow[]) {
    return rows.find((row) => {
        try {
            const value = JSON.parse(row.bytes) as { role?: string; contentType?: string; toolCallId?: string };
            return value.role === "assistant" && value.contentType === "tool-call" && value.toolCallId === "call_c2";
        } catch {
            return false;
        }
    });
}

function deletesCovering(rows: ReturnType<typeof readFlow>, rid: number) {
    return rows.filter((row) => {
        if (row.row_type !== "D") return false;
        const range = JSON.parse(row.payload) as { start: number; end: number };
        return rid >= range.start && rid <= range.end;
    });
}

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
function recordOutcome(store: EgressOpLogStore, sessionId: string, outcome: EgressAuthorityOutcome, flags: { reanchor?: boolean } = {}) {
    if (outcome.recordCore === null) return null;
    return recordEgressTurnSafely(store, sessionId, {
        prev: outcome.base.length > 0 ? outcome.base : undefined,
        baseSeq: outcome.baseSeq,
        conversation: outcome.recordCore,
        systemText: "sys",
        log: quiet,
        armed: true,
        ...flags,
    });
}


test("#8351 order A: a renumbered compress call keeps its own ledger row", () => {
    const H = open();
    const sessionId = "issue8351-a";
    const session = { metadata: {} } as unknown as Session;
    const t = incidentTurns();
    try {
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [t.user, t.reasoning, t.text, t.call, t.receipt], log: quiet, armed: true });
        assert.ok(recordOutcome(H.store, sessionId, bootstrap) !== null);

        const next = resolveEgressAuthority({ session, st: H.store, sessionId, core: [t.user, t.renumberedText, t.renumberedCall, t.receipt], log: quiet, armed: true });
        assert.ok(next.swappedCore !== null);
        const servedCall = next.swappedCore.find((message) => message.toolCallId === "call_c2" && message.role === "assistant");
        assert.ok(servedCall, "the compress call survives the swap");
        const servedTag = splitLeadingTag(servedCall.text ?? "");
        assert.equal(servedTag.rest, "CALL", "the call is not replaced by the adjacent text row");
        assert.equal(servedCall.id, "m2#p2", "the served call keeps its original ledger part identity");
        assert.ok(recordOutcome(H.store, sessionId, next) !== null);

        const rows = readState(H.db, sessionId);
        const storedCall = callRow(rows);
        assert.ok(storedCall, "the compress call remains in the materialized ledger");
        assert.equal(typeof storedCall.rid, "number");
        assert.equal(servedTag.ref, null, "#8856 exemption: the tool-call row's text IS its wire arguments (kernel wire parsers emit `arguments: m.text`) — never tagged; every OTHER row type carries a tag declaring its own rid");
        assert.deepEqual(deletesCovering(readFlow(H.db, sessionId), storedCall.rid!), [], "no D op retires the compress call");
        assert.equal(rows.filter((row) => row.role === "tool").length, 1, "the receipt remains paired with its call");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("#8351 order B: trimming reasoning then renumbering does not orphan the receipt", () => {
    const H = open();
    const sessionId = "issue8351-b";
    const session = { metadata: {} } as unknown as Session;
    const t = incidentTurns();
    try {
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [t.user, t.reasoning, t.text, t.call, t.receipt], log: quiet, armed: true });
        assert.ok(recordOutcome(H.store, sessionId, bootstrap) !== null);

        const trimmed = resolveEgressAuthority({ session, st: H.store, sessionId, core: [t.user, t.text, t.call, t.receipt], log: quiet, armed: true });
        assert.ok(recordOutcome(H.store, sessionId, trimmed) !== null);

        const renumbered = resolveEgressAuthority({ session, st: H.store, sessionId, core: [t.user, t.renumberedText, t.renumberedCall, t.receipt], log: quiet, armed: true });
        assert.ok(renumbered.swappedCore !== null);
        const servedCall = renumbered.swappedCore.find((message) => message.toolCallId === "call_c2" && message.role === "assistant");
        assert.ok(servedCall);
        const servedTag = splitLeadingTag(servedCall.text ?? "");
        assert.equal(servedTag.rest, "CALL");
        assert.ok(recordOutcome(H.store, sessionId, renumbered) !== null);

        const rows = readState(H.db, sessionId);
        const storedCall = callRow(rows);
        assert.ok(storedCall, "the compress call survives both transitions");
        assert.equal(typeof storedCall.rid, "number");
        assert.equal(servedTag.ref, null, "#8856 exemption: the tool-call row's text IS its wire arguments (kernel wire parsers emit `arguments: m.text`) — never tagged; every OTHER row type carries a tag declaring its own rid");
        assert.deepEqual(deletesCovering(readFlow(H.db, sessionId), storedCall.rid!), [], "the call rid is never deleted");
        assert.equal(rows.filter((row) => row.role === "tool").length, 1);
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("#8351 structural keys ignore part ordinals but preserve single-vs-split shape", () => {
    const row = (msgid: string, partNum: number | undefined, contentType: string, toolCallId?: string): EgressViewRow => ({
        msgid,
        ...(partNum === undefined ? {} : { partNum }),
        tokens: 1,
        type: "text",
        role: "assistant",
        bytes: JSON.stringify({ id: partNum === undefined ? msgid : `${msgid}#p${partNum}`, contentType, ...(toolCallId ? { toolCallId } : {}) }),
    });
    const before = [row("m2", undefined, "reasoning"), row("m2", 1, "text"), row("m2", 2, "tool-call", "call_c2")];
    const after = [row("m2", undefined, "text"), row("m2", 1, "tool-call", "call_c2")];
    const beforeKeys = egressStructKeys(before);
    const afterKeys = egressStructKeys(after);
    assert.equal(afterKeys[0], beforeKeys[1], "text identity does not depend on the removed reasoning part");
    assert.equal(afterKeys[1], beforeKeys[2], "tool identity does not depend on the removed reasoning part");

    const single = egressStructKeys([row("m2", undefined, "text")]);
    const split = egressStructKeys([row("m2", undefined, "text"), row("m2", 1, "text")]);
    assert.notEqual(single[0], split[0], "a one-row element becoming parts remains a structural change");
});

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
        recordEgressTurn({ store: H.store, sessionId, prev: undefined, conversation: [], systemText: "sys-updated", nowMs: Date.now() });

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
        recordEgressTurn({ store: H.store, sessionId, prev: undefined, conversation: [], systemText: undefined, nowMs: Date.now() });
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

// #8960 — msgid retirement at the REPLAY layer. The write path now emits a U
// carrying the BOUND row's write-once msgid (never a divergent one), so a flow
// holding a divergent-msgid U can only come from a legacy / hand-built DB.
// applyRow (the full-history replay behind egressStateAt, fork materialize and
// walkback recovery) must apply such a U by RID and NOT cross-check the msgid
// column — that check was the last msgid identity gate in the repo, and with it
// in place a divergent U wedged replay (fork threw EgressStateCorruptError and
// truncation recovery dropped every healthy row after the divergent U).
test("#8960: a divergent-msgid U in the flow replays by rid without wedging", () => {
    const H = open();
    const sessionId = "issue8960-divergent-u";
    try {
        // I row: rid 1, msgid "q1".
        egressAppendTurn(H.db, sessionId, [
            { type: "I", rid: 1, msgid: "q1", after: null, tokens: 3, typeTag: "text", bytes: '{"id":"r1","role":"user","text":"A"}' },
        ], 1000, { baseSeq: 0 });
        // Divergent U: same rid 1 but msgid "" (differs from the target's "q1").
        // Built directly — the rid-only write path would never emit this shape.
        egressAppendTurn(H.db, sessionId, [
            { type: "U", rid: 1, msgid: "", bytes: '{"id":"r1","role":"user","text":"B"}' },
        ], 2000, { baseSeq: 1 });
        // Full-history replay (applyRow) applies the U by rid — no msgid
        // cross-check, no EgressStateCorruptError. (Fork materialize and
        // walkback recovery go through this same replay, so they are safe too.)
        const view = egressStateAt(H.db, sessionId, 2);
        assert.equal(view.length, 1, "the divergent U did not wedge replay");
        assert.equal(view[0]!.msgid, "q1", "the write-once msgid column is untouched by a U");
        assert.equal(view[0]!.bytes, '{"id":"r1","role":"user","text":"B"}', "the U applied the new bytes by rid");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
