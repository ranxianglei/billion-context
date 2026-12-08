/** Regression (gate 2026-12-07, dsh-anthropic brick): the host converter
 * re-sends OLDER turns without their reasoning parts (pi's openai-completions
 * converter sends reasoning_content only for the LATEST assistant turn —
 * the D-gate's part-trim carve-out already documents this wire-fidelity
 * gap). An element the ledger recorded as a split pair [head, #p1 sibling]
 * (both ct:text: thinking + answer) comes back as ONE single row whose
 * content matches the SIBLING. The structural keys diverge (single vs
 * split), so the occurrence queue does not pair them, and the positional-
 * candidate check (added for #8098 wire-id reuse) threw `egress_identity`
 * on EVERY subsequent turn — the session bricked into an endless 400 retry
 * loop (dsh turn2+ exit 1, session dadc2824, wire id ea1a7f92).
 *
 * The reshape is legitimate: the element survives in the next view in the
 * same (role, type, contentType) family, the D of the retired parts is
 * exempted by the part-trim carve-out, and nothing is overwritten — the
 * record emits D + I (append-only). An identity reuse ACROSS families (a
 * tool result's id re-minted onto an assistant message — the #8098 shape)
 * must still fault. */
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
    egressFlowWalkBack,
    egressMaterializeState,
    egressStateAt,
    egressStateRead,
    type EgressViewRow,
} from "../src/storage/egress-state.ts";
import { recordAuthorityTurn, resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";

const quiet = () => {};
type Db = ReturnType<typeof openSqliteDatabase>["db"];

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-reshape-vp-"));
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

function message(id: string, role: BiliMessage["role"], contentType: string, text: string): BiliMessage {
    return { id, role, contentType, text } as BiliMessage;
}

function readState(db: Db, sessionId: string): EgressViewRow[] {
    return db.prepare(`SELECT rid, msgid, part_num AS partNum, pos, tokens, type, role, bytes
        FROM egress_state WHERE session_id = ? ORDER BY pos`).all(sessionId) as EgressViewRow[];
}

test("a split→single volatile-part reshape records (D+I), not an egress_identity fault", () => {
    const H = open();
    const sessionId = "reshape-volatile";
    const session = { metadata: {} } as unknown as Session;
    // The dsh shape: the model answered [reasoning, text] and the kernel
    // rendered BOTH as ct:text parts of one element (ea1a7f92 head + #p1
    // sibling — thinking body + the actual TITLE answer).
    const user = message("m1", "user", "text", "hello");
    const head = message("ea1a7f92", "assistant", "text", "THINKING-BODY");
    const sibling = message("ea1a7f92#p1", "assistant", "text", "TITLE: GATE-MARK-1\nTITLE: GATE-MARK-2");
    try {
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, head, sibling], log: quiet, armed: true });
        assert.ok(recordAuthorityTurn(H.store, sessionId, bootstrap, "sys", quiet, undefined, true) !== null, "bootstrap records the split element");

        // Turn 2: the host re-sends the older turn WITHOUT the reasoning part
        // — the element comes back as a single row carrying the sibling's
        // content. The ledger freezes it to the sibling (content match) and
        // the turn records; the retired parts ride a part-trim-exempt D.
        const single = message("ea1a7f92", "assistant", "text", "TITLE: GATE-MARK-1\nTITLE: GATE-MARK-2");
        const next = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, single], log: quiet, armed: true });
        assert.ok(recordAuthorityTurn(H.store, sessionId, next, "sys", quiet, undefined, true) !== null,
            "the reshape turn records instead of throwing egress_identity");

        const rows = readState(H.db, sessionId);
        const asstRows = rows.filter((r) => r.msgid === "ea1a7f92");
        assert.equal(asstRows.length, 1, "the element collapses to one live row");
        assert.match(String(asstRows[0]!.bytes), /GATE-MARK-1/, "the surviving row carries the answer content");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("a tool-result identity reused for an assistant message still faults (#8098 preserved)", () => {
    const H = open();
    const sessionId = "reshape-reuse";
    const session = { metadata: {} } as unknown as Session;
    const user = message("m1", "user", "text", "hello");
    const toolResult = { id: "tr-1", role: "tool", contentType: "tool-result", text: "RESULT-BODY", toolCallId: "tc-1" } as unknown as BiliMessage;
    try {
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, toolResult], log: quiet, armed: true });
        assert.ok(recordAuthorityTurn(H.store, sessionId, bootstrap, "sys", quiet, undefined, true) !== null);

        // The #8098 shape: the tool result's wire id re-minted onto a new
        // ASSISTANT message — a different (role, type, contentType) family on
        // a live ordinal. The reshape carve-out must NOT cover it.
        const impostor = message("tr-1", "assistant", "text", "COMPLETELY-DIFFERENT");
        const next = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, impostor], log: quiet, armed: true });
        assert.throws(
            () => recordAuthorityTurn(H.store, sessionId, next, "sys", quiet, undefined, true),
            /reused for a different message|egress_identity/,
            "cross-family identity reuse on a live ordinal is still an identity fault",
        );
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});