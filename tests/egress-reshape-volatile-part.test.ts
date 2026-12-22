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
 * same (role, type, contentType) family. Under #8908 the normal record path
 * is a per-row rid upsert that emits NO D and the D-gate is retired, so the
 * retired parts simply stay in the append-only ledger (nothing is
 * overwritten, nothing faults) and the single re-enters fresh; the element's
 * content survives. The pre-#8908 contract — a part-trim-exempt D collapsing
 * the split pair to one live row, and an identity reuse ACROSS families (a
 * tool result's id re-minted onto an assistant message — the #8098 shape)
 * faulting — is retired with the D-gate; row identity is the rid now. */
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
    egressFlowWalkBackPaged,
    egressMaterializeStatePaged,
    egressStateAtPaged,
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

type Db = ReturnType<typeof openSqliteDatabase>["db"];

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-reshape-vp-"));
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

function message(id: string, role: BiliMessage["role"], contentType: string, text: string): BiliMessage {
    return { id, role, contentType, text } as BiliMessage;
}

function readState(db: Db, sessionId: string): EgressViewRow[] {
    return db.prepare(`SELECT rid, msgid, part_num AS partNum, pos, tokens, type, role, bytes
        FROM egress_state WHERE session_id = ? ORDER BY pos`).all(sessionId) as EgressViewRow[];
}

test("a split→single volatile-part reshape records instead of faulting (#8908: the D-gate is retired, the append-only ledger keeps the prior parts)", () => {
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
        assert.ok(recordOutcome(H.store, sessionId, bootstrap) !== null, "bootstrap records the split element");

        // Turn 2: the host re-sends the older turn WITHOUT the reasoning part
        // — the element comes back as a single row carrying the sibling's
        // content. Under #8908 the normal record path is a per-row rid upsert
        // that emits NO D, and these core messages carry client ids with no rid
        // signal, so nothing binds: the split pair is NOT retired (the
        // append-only ledger keeps every prior part) and the single re-enters
        // fresh. The contract that matters — and the original dsh bug — is that
        // the turn RECORDS instead of throwing egress_identity.
        const single = message("ea1a7f92", "assistant", "text", "TITLE: GATE-MARK-1\nTITLE: GATE-MARK-2");
        const next = resolveEgressAuthority({ session, st: H.store, sessionId, core: [user, single], log: quiet, armed: true });
        assert.ok(recordOutcome(H.store, sessionId, next) !== null,
            "the reshape turn records instead of throwing egress_identity");

        const rows = readState(H.db, sessionId);
        // The element's answer content survives in the ledger. (Before #8908
        // this asserted the element collapsed to exactly one live row via a
        // part-trim-exempt D; #8908 retires the normal-path D, so the prior
        // parts stay in the append-only ledger and the single is added. The
        // idless/no-rid-signal case is a deferred follow-up in the issue.)
        assert.ok(rows.some((r) => /GATE-MARK-1/.test(String(r.bytes))),
            "the element's answer content survives in the ledger");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// #8098 "cross-family identity reuse still faults" REMOVED (owner ruling
// 2026-12-17, freeze retirement): the fault it asserted was the freeze's
// role tripwire (egress-record.ts, retired with applyEgressFreeze). Row
// identity is the rid now — a re-minted client id is not a fault surface.