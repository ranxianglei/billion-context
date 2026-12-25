/**
 * #9121 — the REAL egressOpLogSource replay drops legacy separator rows.
 *
 * The fold/fork/compress consumers all rebuild their conversation through
 * egressOpLogSource (src/plugin.ts): view → filter (drop the system row, the
 * rows the kernel doesn't know by r<rid>, and — since #9121 — the legacy
 * acp_turn_sep_* rows a pre-fix server booked into the flow) → rebuild →
 * stampFlowNumbers. Before #9121 a dirty ledger's separator rows rode back
 * into every replay, re-welding the illegal assistant order and re-booked the
 * separators under fresh position ids.
 *
 * This drives the ACTUAL exported egressOpLogSource over a dirty ledger with a
 * REAL SessionStore (the c6 harness pattern), with byRaw covering EVERY rid so
 * the byRaw clause cannot be what drops the separators — the #9121 msgid
 * clause has to. It pins: the replay is separator-free, the real history
 * survives with its flow rids, and the separator rows are gone at the source
 * (so the fold's full diff force-retires them — the self-heal the issue asked
 * for).
 */
process.env.BILI_PERSIST_ZSTD = "0";
// Force the full DDL so the egress tables exist beside any legacy ones, the
// same shape the c6 seq-authority suite runs under.
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
const hermetic = mkdtempSync(join(tmpdir(), "9121-replay-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { RESPONSES_TURN_SEPARATOR } from "../src/server/responses-separator.ts";
import { RESPONSES_TURN_SEPARATOR_ID_PREFIX, isResponsesTurnSeparatorId } from "../src/turn-separator.ts";
import type { EgressOp } from "../src/storage/egress-state.ts";

// A real history row (the shape recordEgressTurn/bookEgressViewRows writes).
const realRow = (rid: number, id: string, role: "user" | "assistant", text: string): EgressOp => ({
    type: "I", direction: "req", rid, msgid: id, after: rid - 1, tokens: 3, typeTag: "text",
    bytes: JSON.stringify({ id, role, contentType: "text", text }),
});

// A booked separator row — exactly what the pre-fix flow writer accepted and
// #9121 now refuses (src/turn-separator.ts: OUTBOUND-ONLY).
const sepRow = (rid: number, n: number): EgressOp => ({
    type: "I", direction: "req", rid, msgid: `${RESPONSES_TURN_SEPARATOR_ID_PREFIX}${n}`, after: rid - 1,
    tokens: 12, typeTag: "text",
    bytes: JSON.stringify({ id: `${RESPONSES_TURN_SEPARATOR_ID_PREFIX}${n}`, role: "user", contentType: "text", text: RESPONSES_TURN_SEPARATOR }),
});

test("#9121 real replay: egressOpLogSource drops legacy acp_turn_sep_* rows at the source — the fold conversation is separator-free", () => {
    const dir = mkdtempSync(join(tmpdir(), "9121-replay-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    const sid = "s-9121-replay";
    try {
        const ustore = store.egressOpLogStore();
        assert.ok(ustore, "the full-mode store exposes the egress op-log surface");
        // Seed the DIRTY ledger a pre-fix server left behind: system + real
        // rows + two booked separators (rids 2 and 4 — the issue's shape).
        ustore.egressAppendTurn(sid, [
            { type: "I", direction: "req", rid: 0, msgid: "egress-system", after: null, tokens: 5, typeTag: "system", bytes: "SYS" },
            realRow(1, "u1", "user", "hello"),
            sepRow(2, 1),
            realRow(3, "a2", "assistant", "answer"),
            sepRow(4, 2),
        ], 0, 1_000);
        const dirty = ustore.egressStateView(sid);
        assert.equal(dirty.filter((r) => isResponsesTurnSeparatorId(r.msgid)).length, 2, "the seeded ledger is dirty");

        // The session the fold would replay. byRaw covers EVERY rid (r1..r4),
        // so the "#8841 kernel knows it" clause keeps the separator rows — the
        // #9121 msgid clause is the ONLY thing that can drop them. That is the
        // control this test turns on.
        const session = {
            id: sid,
            metadata: { egressAuthority: true },
            state: { messageRefs: { byRaw: { r1: "u1", r2: "x", r3: "a2", r4: "y" } } },
        } as unknown as Parameters<typeof egressOpLogSource>[0];

        const replay = egressOpLogSource(session);
        assert.ok(replay, "the dirty ledger still replays — the drop is a filter, not a refusal");
        assert.equal(replay.length, 2, "only the real history survives — both booked separators dropped at the source");
        assert.ok(
            replay.every((m) => !isResponsesTurnSeparatorId(m.id)),
            "no separator id rides into the fold/fork/compress conversation",
        );
        // stampFlowNumbers re-keys the surviving rows to the kernel's r<rid>
        // and bakes the flow rid — the real history keeps its place in the
        // sequence (rids 1 and 3); the separator rids (2, 4) are gone.
        assert.deepEqual(replay.map((m) => (m as { ledgerSeq?: number }).ledgerSeq), [1, 3]);
    } finally {
        _resetStoreForTest();
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch { /* leaked temp dir on a Windows runner is harmless */ }
    }
});
