// PR #8854 review round 3 A-P2-2: the sliding-window test in
// proxy-surgery-degrade.test.ts asserts CONTENT equality between the client's
// rows and the ledger's — it would pass even if the retained window rode the
// CLIENT's bytes (`core.map((cc) => cc)` instead of `base[windowK + j]`).
// This seam-level pin makes the red line explicit: the retained window IS the
// LEDGER's rows, the fresh tail IS the client's. Identical texts, different
// row identities: the served rows must carry the ledger's identity, and the
// window branch must be the one that fired (not a plain swap).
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
} from "../src/storage/egress-state.ts";
import { recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";

const quiet = () => {};

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-window-bytes-"));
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


test("window surgery: the retained window rides the LEDGER rows, the fresh tail the client's (review A-P2-2)", () => {
    const H = open();
    const sessionId = "window-bytes";
    const session = { metadata: {} } as unknown as Session;
    const lines: string[] = [];
    const log = (_level: string, msg: string) => { lines.push(msg); };
    try {
        // Bootstrap: the ledger holds [u1, a1, u2] with LEDGER identities.
        // Ids use the r-root shape — structElementOf only demotes h_/r roots
        // to the "" pairing sentinel (egress-lane-io.ts), so free-form ids
        // would never pair across sides and the window branch could not fire.
        const bootstrap = resolveEgressAuthority({ session, st: H.store, sessionId, core: [
            message("r1", "user", "text", "AAA-first"),
            message("r2", "assistant", "text", "ok"),
            message("r3", "user", "text", "BBB-second"),
        ], log, armed: true });
        assert.ok(recordOutcome(H.store, sessionId, bootstrap) !== null, "bootstrap records");

        // The client slides — drops AAA-first, keeps the rest under its OWN
        // h-root identities, appends a fresh tail. Same texts, different ids:
        // the equivalence compare (role+contentType+text) still pairs them,
        // the window detection fires, and the served rows must be the LEDGER's
        // — not the content-equal client rows (the unpinned failure A-P2-2
        // describes: `core.map((cc) => cc)` would pass the e2e content
        // assertions while silently serving client bytes).
        const next = resolveEgressAuthority({ session, st: H.store, sessionId, core: [
            message("h_00000000000000c1", "assistant", "text", "ok"),
            message("h_00000000000000c2", "user", "text", "BBB-second"),
            message("h_00000000000000c3", "user", "text", "CCC-third"),
        ], log, armed: true, surgeryEligible: true });
        assert.equal(next.surgery, true, "a front-truncation window re-anchors the log (the surgery record path)");
        assert.ok(next.swappedCore !== null, "the window swaps");
        assert.ok(lines.some((l) => l.includes("sliding context window")), `the window branch fired (logs: ${JSON.stringify(lines.slice(-8))})`);
        const served = next.swappedCore;
        assert.equal(served.length, 3, "the retained window + the fresh tail");
        assert.equal(served[0]!.id, "r2", "the retained assistant row IS the ledger's row — not the client's content-equal copy");
        assert.equal(served[1]!.id, "r3", "the retained user row IS the ledger's row");
        assert.equal(served[2]!.id, "h_00000000000000c3", "the fresh tail is the client's own new row");
        assert.equal(served[0]!.text, `<acp tokens="1" type="text">m00002</acp>\nok`, "the retained row rides the LEDGER bytes (with the #8856 tag layer)");
        assert.equal(served[1]!.text, `<acp tokens="3" type="text">m00003</acp>\nBBB-second`);
        assert.equal(served[2]!.text, "CCC-third", "the fresh tail is the client's own bytes (no tag — not yet recorded)");

        // The record re-anchors without faulting: the windowed core lands.
        assert.ok(recordOutcome(H.store, sessionId, next, { reanchor: true, retireAll: true }) !== null, "the window turn records (reanchor + retireAll)");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});