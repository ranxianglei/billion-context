// #8351: the egress byte-swap must pair client parts to ledger rows by
// STRUCTURAL identity, not by the positional core id. When a host (pi) stops
// resending an ephemeral part (reasoning_content), the kernel renumbers every
// later part of the multi-part element from 0 — the client's renumbered
// tool-call id then COLLIDES with a different part's stale ledger id and the
// swap overwrites the compress call with the text's bytes, losing the call
// from the ledger (orphan receipt → summary never recallable).
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressFlowWalkBack, egressMaterializeState, egressStateAt, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { recordAuthorityTurn, resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";

const S = "sess-8351";
const quiet = () => {};

function open(): { db: ReturnType<typeof openSqliteDatabase>["db"]; store: EgressOpLogStore; dir: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8351-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
    };
    return { db, store, dir };
}

// The incident shape: one assistant wire element split into reasoning + text +
// tool-call cores, followed by the compress receipt.
const u1: BiliMessage = { id: "m1", role: "user", contentType: "text", text: "hello" };
const think: BiliMessage = { id: "m2", role: "assistant", contentType: "reasoning", text: "should compress first" };
const text: BiliMessage = { id: "m2#p1", role: "assistant", contentType: "text", text: "now compressing" };
const call: BiliMessage = { id: "m2#p2", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "call_c2", text: '{"content":"m1"}' };
const receipt: BiliMessage = { id: "m3", role: "tool", contentType: "tool-result", toolName: "compress", toolCallId: "call_c2", text: "[Compressed m1 -> 1 block(s), ~10 tokens saved." };

test("#8351: dropping reasoning does not let the renumbered tool-call collide with the text's stale ledger id", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        // T1: full element [reasoning, text, tool-call] + receipt.
        recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [u1, think, text, call, receipt], systemText: "sys", nowMs: 1 });
        // T2: pi drops the reasoning part; the element is now [text, tool-call].
        recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [u1, text, call, receipt], systemText: "sys", nowMs: 2 });

        // T3: the client resends with renumbered ids — text->m2, call->m2#p1.
        // The call's new id (m2#p1) is exactly the text's STALE ledger id.
        const clientCore: BiliMessage[] = [u1, { ...text, id: "m2" }, { ...call, id: "m2#p1" }, receipt];
        const out = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: clientCore, log: quiet, armed: true });

        assert.ok(out.swappedCore !== null, "a healthy flow with a passing probe swaps");
        const swapped = out.swappedCore!;
        const calls = swapped.filter((m) => m.contentType === "tool-call");
        assert.equal(calls.length, 1, "the compress call survives the swap (was overwritten by the text's bytes before the fix)");
        assert.equal(calls[0]!.toolCallId, "call_c2", "the surviving call is the compress call");
        assert.equal(calls[0]!.toolName, "compress");
        // The text part is still present and is the text's bytes, not the call's.
        const texts = swapped.filter((m) => m.contentType === "text" && m.role === "assistant");
        assert.ok(texts.length >= 1, "the assistant text part survives");
        assert.ok(texts.every((m) => m.text === "now compressing"), "no text part was replaced by the call's bytes");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("#8351: structural pairing keeps the call row in the recorded flow after the swap", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [u1, think, text, call, receipt], systemText: "sys", nowMs: 1 });
        recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [u1, text, call, receipt], systemText: "sys", nowMs: 2 });

        const clientCore: BiliMessage[] = [u1, { ...text, id: "m2" }, { ...call, id: "m2#p1" }, receipt];
        const out = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: clientCore, log: quiet, armed: true });
        assert.ok(out.swappedCore !== null);

        // Record the swapped core and confirm the compress call is still a
        // live row in the ledger afterwards (the summary carrier is intact).
        recordAuthorityTurn(H.store, S, out, "sys", quiet);

        // The materialized egress_state is the current view after all I/D/U
        // ops — the call must still be present there (not deleted by the
        // renumbered-turn diff).
        const stateRows = H.db
            .prepare(`SELECT bytes FROM egress_state WHERE session_id = ?`)
            .all(S) as { bytes: string | null }[];
        const hasCall = stateRows.some((r) => {
            if (!r.bytes) return false;
            try {
                const p = JSON.parse(r.bytes) as { contentType?: string; toolCallId?: string };
                return p.contentType === "tool-call" && p.toolCallId === "call_c2";
            } catch {
                return false;
            }
        });
        assert.ok(hasCall, "the compress call row is still live in the materialized state after the swapped turn is recorded");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});