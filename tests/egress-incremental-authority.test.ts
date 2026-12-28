/**
 * #8966 — incremental-lane authority-seam regression.
 *
 * The armed swap (resolveEgressAuthority) pairs the client core against the
 * ledger by arrival order within structural groups. When the core carries
 * interleaved res rows — which the incremental lane's ledger seed always does —
 * the base (which excluded res rows under #8841; #9533 now keeps them in) had
 * fewer rows than the core, so
 * positional pairing misaligns: it drops assistant replies and duplicates user
 * turns. The incremental lane therefore BYPASSES the byte replacement (its seed
 * is already authoritative ledger bytes) while still recording the tail.
 *
 * These tests pin both halves:
 *   1. the swap's behavior on the incremental core, and
 *   2. using the incremental core directly + the record leg yields the correct
 *      ledger (the fix's outcome).
 *
 * #9359 UPDATE: biliStructKeys is now role-aware, so the swap no longer
 * misaligns on interleaved res rows — it no longer drops assistant replies or
 * duplicates user turns. Test 1 now asserts the swap is CORRECT (the #8966
 * latent corruption is fixed). The incremental lane still bypasses the swap
 * (its seed is authoritative ledger bytes), so its production behavior is
 * unchanged; only the latent-bug justification for the bypass is retired.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurnSafely, resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";

const quiet = () => {};

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-incr-authority-"));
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

function msg(id: string, role: BiliMessage["role"], text: string, direction?: "req" | "res"): BiliMessage {
    return { id, role, contentType: "text", text, ...(direction ? { direction } : {}) } as BiliMessage;
}

/** Record a baseline turn (u1, a1=res, u2, a2=res) and return the view. */
function recordBaseline(store: EgressOpLogStore, sessionId: string) {
    const conv: BiliMessage[] = [
        msg("acp_flow", "user", "u1"),
        msg("acp_flow_1", "assistant", "a1", "res"),
        msg("acp_flow_2", "user", "u2"),
        msg("acp_flow_3", "assistant", "a2", "res"),
    ];
    const rec = recordEgressTurnSafely(store, sessionId, { prev: undefined, baseSeq: 0, conversation: conv, systemText: "sys", log: quiet, armed: true });
    assert.ok(rec !== null, "baseline turn recorded");
    return store.egressStateView(sessionId);
}

/** Build the incremental core the lane would: seed = ledger rows 0..a2, tail = u3.
 *  Returns the full core (what the kernel processes against the seed) AND the
 *  tail alone — the record leg persists only the increment (#9174: egress is
 *  incremental by default, each turn records only its delta). */
function buildIncrementalCore(view: ReturnType<EgressOpLogStore["egressStateView"]>): { core: BiliMessage[]; tail: BiliMessage[] } {
    const a2Idx = view.findIndex((r) => r.direction === "res" && r.rid === 4);
    assert.ok(a2Idx >= 0, "a2 res row (rid 4) present in ledger");
    const seed = rebuildCoreFromLog(view.slice(0, a2Idx + 1)) ?? [];
    assert.ok(seed.length > 0, "seed rebuilt from ledger");
    const tail: BiliMessage[] = [msg("acp_flow_4", "user", "u3")];
    return { core: [...seed, ...tail], tail };
}

import assert from "node:assert/strict";

test("incremental core: the armed swap no longer corrupts it (#9359 role-aware pairing fixed the #8966 latent misalignment)", () => {
    const H = open();
    const sessionId = "incr-swap-corrupt";
    const session = { metadata: {} } as unknown as Session;
    try {
        const view = recordBaseline(H.store, sessionId);
        const { core } = buildIncrementalCore(view);
        const outcome = resolveEgressAuthority({ session, st: H.store, sessionId, core, log: quiet, armed: true });
        const swapped = outcome.swappedCore;
        assert.ok(swapped !== null, "probe passes (swap is attempted)");
        // Swapped rows carry ledger bytes with record-time ACP tags; strip the
        // leading tag to compare message bodies.
        const stripLead = (t: string): string => t.replace(/^<acp\b[^>]*>[^<]*<\/acp>\n/, "");
        const texts = swapped.map((m) => stripLead(m.text ?? ""));
        // #9359: biliStructKeys is now role-aware, so the assistant replies (a1,
        // a2) pair into their own group instead of stealing a user row's slot —
        // the swap no longer drops a1 or duplicates u2 (the #8966 latent
        // misalignment is fixed). The incremental lane still bypasses the swap
        // (its seed is authoritative ledger bytes); this now asserts the swap is
        // correct rather than corrupting.
        assert.ok(texts.includes("a1"), `swap retains assistant reply a1 (got ${JSON.stringify(texts)})`);
        assert.equal(texts.filter((t) => t === "u2").length, 1, `swap does not duplicate user turn u2 (got ${JSON.stringify(texts)})`);
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("incremental core: using it directly (skip swap) + record leg yields the correct ledger", () => {
    const H = open();
    const sessionId = "incr-swap-bypass";
    const session = { metadata: {} } as unknown as Session;
    try {
        const view = recordBaseline(H.store, sessionId);
        const { core, tail } = buildIncrementalCore(view);
        const outcome = resolveEgressAuthority({ session, st: H.store, sessionId, core, log: quiet, armed: true });
        // The lane's fix: msgs stays = core (authoritative), swap NOT applied,
        // and the record leg persists ONLY the tail (the increment). Re-writing
        // the accepted seed rows is a full-mode fault the armed gate rejects.
        const recorded = recordEgressTurnSafely(H.store, sessionId, {
            prev: outcome.base,
            baseSeq: outcome.baseSeq,
            conversation: tail,
            systemText: "sys",
            log: quiet,
            armed: true,
        });
        assert.ok(recorded !== null, "record leg ran on the incremental tail");
        const finalView = H.store.egressStateView(sessionId);
        const nonSystem = finalView.filter((r) => r.type !== "system");
        // Ledger bytes carry record-time ACP citation tags
        // (<acp ...>mNNNNN</acp>\n<body>); strip the leading tag to compare bodies.
        const stripLead = (t: string): string => t.replace(/^<acp\b[^>]*>[^<]*<\/acp>\n/, "");
        const texts = nonSystem.map((r) => { try { return stripLead((JSON.parse(r.bytes) as { text?: string }).text ?? ""); } catch { return null; } });
        // Correct outcome: no dropped assistant reply, no duplicated user turn,
        // the new tail (u3) appended exactly once.
        assert.deepEqual(texts, ["u1", "a1", "u2", "a2", "u3"], `ledger correct after incremental record (got ${JSON.stringify(texts)})`);
        // The two assistant replies stay res rows; the rids are stable (no churn).
        const resRids = nonSystem.filter((r) => r.direction === "res").map((r) => r.rid);
        assert.deepEqual(resRids, [2, 4], `assistant replies remain res rows with stable rids (got ${JSON.stringify(resRids)})`);
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
