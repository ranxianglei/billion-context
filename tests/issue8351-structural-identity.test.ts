import * as assert from "node:assert/strict";

// deno-lint-ignore no-explicit-any
function forkWm(db: any, parent: string, rids: number[]): number {
    const placeholders = rids.map(() => '?').join(',');
    const row = db.prepare(
        "SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_flow WHERE session_id = ? AND row_type = 'I' AND rid IN (" + placeholders + ")"
    ).get(parent, ...rids) as { m: number };
    return row.m;
}
const FORK_NOW = 999999;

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
import { biliStructKeys, recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";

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

// #9013: the ledger-side pairing (egressStructKeys, keyed on row.msgid) is
// RETIRED — the diff binds by rid alone. The #8351 structural-identity
// guarantee now lives entirely in the swap layer's biliStructKeys (the only
// structural pairing left), so this test pins it there, on wire messages.
test("#8351 structural keys ignore part ordinals but preserve single-vs-split shape", () => {
    const before = [
        message("m2", "assistant", "reasoning", "THINKING"),
        message("m2#p1", "assistant", "text", "TEXT"),
        message("m2#p2", "assistant", "tool-call", "CALL", { toolCallId: "call_c2" }),
    ];
    const after = [
        message("m2", "assistant", "text", "TEXT"),
        message("m2#p1", "assistant", "tool-call", "CALL", { toolCallId: "call_c2" }),
    ];
    const beforeKeys = biliStructKeys(before);
    const afterKeys = biliStructKeys(after);
    assert.equal(afterKeys[0], beforeKeys[1], "text identity does not depend on the removed reasoning part");
    assert.equal(afterKeys[1], beforeKeys[2], "tool identity does not depend on the removed reasoning part");

    const single = biliStructKeys([message("m2", "assistant", "text", "TEXT")]);
    const split = biliStructKeys([message("m2", "assistant", "text", "TEXT"), message("m2#p1", "assistant", "text", "TEXT")]);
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
        // #9302: fork-to-now is prefixRids=null (whole-table copy).
        egressPointFork(H.db, parent, nowChild, FORK_NOW);
        assert.deepEqual(readFlow(H.db, nowChild).map((row) => row.type), parentFlow.map((row) => row.type));

        const pointChild = "issue8351-fork-point";
        // #9302: a point fork cuts by MEMBERSHIP — forkPrefixRids is the ledger rid of
        // each prefix (non-system) message. The fork point is after the 2nd flow row
        // (system + the first message), so the prefix membership is that row's rid here
        // (the fixture is unfolded, so rid order == view order). The cut never uses an
        // op_seq watermark (review B1: op_seq and view position diverge under U/fold).
        const forkPrefixRids = [parentFlow[1]!.rid as number];
        egressPointFork(H.db, parent, pointChild, forkWm(H.db, parent, forkPrefixRids));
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
