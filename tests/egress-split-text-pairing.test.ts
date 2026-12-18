/** Regression: a split element with TWO text parts (head + #pN sibling, same
 *  msgid, same contentType) must pair by ARRIVAL ORDER within its structural
 *  key, not first-wins. Gate 2026-12-07 (dsh-anthropic): the two-text-part
 *  element ea1a7f92 collapsed every sibling onto the head in the swap, so the
 *  record view carried the same wire id at ordinal 0 twice (split→single
 *  reshape); the freeze then matched the reshaped single key onto the live
 *  (msgid, partNum=0) row and 400'd on `egress_identity` — every later append
 *  for the session bricked. The fix keys the swap (resolveEgressAuthority) by
 *  a per-key QUEUE consumed in arrival order, so head↔head and sibling↔sibling
 *  each stay aligned to their own ledger row. (The freeze side of that fix was
 *  retired wholesale with applyEgressFreeze — #8767, owner ruling 2026-12-17.)
 *  This test reproduces the collision: two ct:text parts of one
 *  element share the structural key `asst-1\u0000split\u0000ct:text`. */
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
import { recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";

const quiet = () => {};
// The record step in the shape the LANES use it (post-#8312: the lanes call
// recordEgressTurnSafely inline with the kernel's output). The old
// recordAuthorityTurn wrapper was test-only dead code and was removed; these
// tests pin the same contract through the production call itself: the
// outcome's recordCore IS the conversation, an empty base means undefined
// prev, recordCore null means the lane skips the record entirely.
function recordOutcome(store: EgressOpLogStore, sessionId: string, outcome: EgressAuthorityOutcome, flags: { reanchor?: boolean; retireAll?: boolean } = {}) {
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

type Db = ReturnType<typeof openSqliteDatabase>["db"];

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-split-pairing-"));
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

function readState(db: Db, sessionId: string): EgressViewRow[] {
    return db.prepare(`SELECT rid, msgid, part_num AS partNum, pos, tokens, type, role, bytes
        FROM egress_state WHERE session_id = ? ORDER BY pos`).all(sessionId) as EgressViewRow[];
}

function readFlow(db: Db, sessionId: string) {
    return db.prepare(`SELECT op_seq, row_type, rid, msgid, part_num AS partNum, type, payload
        FROM egress_flow WHERE session_id = ? ORDER BY op_seq`).all(sessionId) as Array<{
        op_seq: number;
        row_type: "I" | "D" | "U";
        rid: number | null;
        msgid: string | null;
        partNum: number | null;
        type: string | null;
        payload: string;
    }>;
}

function deletesCovering(rows: ReturnType<typeof readFlow>, rid: number) {
    return rows.filter((row) => {
        if (row.row_type !== "D") return false;
        const range = JSON.parse(row.payload) as { start: number; end: number };
        return rid >= range.start && rid <= range.end;
    });
}

test("a split element with two text parts pairs head↔head and sibling↔sibling (no first-wins collapse)", () => {
    const H = open();
    const sessionId = "split-pairing";
    const session = { metadata: {} } as unknown as Session;
    // One element "asst-1" split into TWO ct:text parts — the collision shape
    // from the dsh-anthropic brick (ea1a7f92 head + #p1 sibling, both text).
    const user = message("m1", "user", "text", "hello");
    const head = message("asst-1", "assistant", "text", "HEAD");
    const sibling = message("asst-1#p1", "assistant", "text", "SIB");
    try {
        // Bootstrap: record the split element once (client bytes are the source).
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, head, sibling], log: quiet, armed: true });
        assert.ok(recordOutcome(H.store, sessionId, bootstrap) !== null, "bootstrap records the split element");

        // Turn 2: the client resends the SAME split element. The swap must pair
        // by arrival order — head→HEAD, sibling→SIB — not collapse the sibling
        // onto the head (first-wins) and lose the SIB part.
        const next = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, head, sibling], log: quiet, armed: true });
        assert.ok(next.swappedCore !== null, "the armed turn swaps in the op-log bytes");
        const swapped = next.swappedCore;
        const servedHead = swapped.find((m) => m.id === "asst-1");
        const servedSibling = swapped.find((m) => m.id === "asst-1#p1");
        assert.ok(servedHead, "the head part survives the swap");
        assert.ok(servedSibling, "the sibling part survives the swap (first-wins would drop it onto the head)");
        assert.equal(servedHead!.text, `<acp tokens="1" type="text">m00002</acp>\nHEAD`, "the head keeps its own ledger bytes (with the #8856 record-time tag layer)");
        assert.equal(servedSibling!.text, `<acp tokens="1" type="text">m00003</acp>\nSIB`, "the sibling keeps its OWN ledger bytes, not the head's");

        // The record must NOT throw the egress_identity 400 (the reshape the
        // collapse produced — split→single landing on the live (msgid,0) row —
        // is exactly what bricked the session).
        assert.ok(recordOutcome(H.store, sessionId, next) !== null, "the append turn records without an identity fault");

        // Both parts remain distinct live rows; neither is retired by a D op.
        const rows = readState(H.db, sessionId);
        const asstRows = rows.filter((r) => r.msgid === "asst-1");
        assert.equal(asstRows.length, 2, "the element keeps both its head and its sibling row");
        assert.deepEqual(asstRows.map((r) => r.partNum ?? 0).sort(), [0, 1], "one head (partNum 0) and one sibling (partNum 1)");
        const headRow = asstRows.find((r) => (r.partNum ?? 0) === 0)!;
        const sibRow = asstRows.find((r) => (r.partNum ?? 0) === 1)!;
        assert.deepEqual(deletesCovering(readFlow(H.db, sessionId), headRow.rid!), [], "the head is never deleted");
        assert.deepEqual(deletesCovering(readFlow(H.db, sessionId), sibRow.rid!), [], "the sibling is never deleted");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("a drifted client copy of a split element re-anchors to its OWN ledger row, not the head's (#8854 review P0-1)", () => {
    const H = open();
    const sessionId = "split-pairing-drift";
    const session = { metadata: {} } as unknown as Session;
    const user = message("m1", "user", "text", "hello");
    const head = message("asst-1", "assistant", "text", "HEAD");
    const sibling = message("asst-1#p1", "assistant", "text", "SIB");
    try {
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, head, sibling], log: quiet, armed: true });
        assert.ok(recordOutcome(H.store, sessionId, bootstrap) !== null);

        // Turn 2: the client's copy of BOTH parts drifted. Under #8854 review
        // P0-1 an edited echo is a surgery turn — the swap no longer "freezes"
        // the client onto the ledger's bytes (that silently discarded the
        // client's edit); the client's bytes ride outbound and the record
        // re-anchors the log to them. Each part must still land on its OWN
        // row: the head's edit on the head's row, the sibling's edit on the
        // sibling's row — first-wins would collapse the sibling onto the
        // head's bytes.
        const driftedHead = message("asst-1", "assistant", "text", "HEAD-EDIT");
        const driftedSibling = message("asst-1#p1", "assistant", "text", "SIB-EDIT");
        // surgeryEligible: the surgery contract is the idless (anonymous
        // proxy) lane's — a plugin lane keeps ruling 7439-5 (server bytes
        // win). This drift scenario is the lane the review cared about.
        const next = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, driftedHead, driftedSibling], log: quiet, armed: true, surgeryEligible: true });
        assert.equal(next.surgery, true, "a drifted split element is a surgery turn — the client's bytes ride, the log re-anchors");
        assert.equal(next.swappedCore, null);
        // reanchor + retireAll: the D gate stands down for the bulk retire and
        // the diff force-retires every row. No identity fault may fire on a
        // drifted split element (real ids, no h_ root).
        recordOutcome(H.store, sessionId, next, { reanchor: true, retireAll: true });

        const rows = readState(H.db, sessionId);
        const asstRows = rows.filter((r) => r.msgid === "asst-1");
        assert.equal(asstRows.length, 2);
        const headRow = asstRows.find((r) => (r.partNum ?? 0) === 0)!;
        const sibRow = asstRows.find((r) => (r.partNum ?? 0) === 1)!;
        assert.match(headRow.bytes, /HEAD-EDIT/, "the head row holds the client's edited head");
        assert.match(sibRow.bytes, /SIB-EDIT/, "the sibling row holds the client's edited sibling (not collapsed onto the head's bytes)");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});