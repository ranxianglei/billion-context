/**
 * #9121 — the egress flow table never books Responses ordering separators.
 *
 * The issue: repairResponsesAssistantOrdering synthesizes turn separators
 * (acp_turn_sep_*) whose ids are PER-TURN position numbers that reset to _1
 * every round, yet the record path booked them into egress_flow like real
 * history — the same acp_turn_sep_1 re-booked under a fresh rid every turn →
 * rid inflation (631 rows / rid 738), #9029 collisions (502), ts drift
 * (egress_invariant_fault 500s). The separators are OUTBOUND-ONLY markers
 * (src/turn-separator.ts contract: "exclude them everywhere coverage is
 * stored or compared").
 *
 * These pin:
 *  1. The record-seam GUARD (recordEgressTurn): a separator row reaching the
 *     flow writer is a caller bug — EgressInvariantFaultError, nothing
 *     written (owner directive 2026-12-22: "写入flow表后 不合法的直接跑错").
 *  2. The serve-from-log RE-REPAIR fixed point: the record path strips the
 *     separators, so the rebuilt view must re-run the ordering repair — the
 *     wire keeps its separators and the result is a fixed point of the first
 *     repair (the re-repair cannot drift from what was first served).
 *  3. The legacy-heal path: a fold over a dirty ledger (separator rows booked
 *     before the fix) force-retires them — the booking succeeds and the
 *     replayed view is separator-free.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { CoreMessage } from "acp-kernel";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressFlowWalkBack,
    egressMaterializeState,
    egressStateAt,
    egressStateRead,
    egressStateView,
    type EgressOp,
    type EgressOpLogStore,
    type EgressViewRow,
} from "../src/storage/egress-state.ts";
import {
    recordEgressTurn,
    EgressInvariantFaultError,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { repairResponsesAssistantOrdering } from "../src/server/responses-ordering.ts";
import { RESPONSES_TURN_SEPARATOR, isSeparatorCarrier } from "../src/server/responses-separator.ts";
import { RESPONSES_TURN_SEPARATOR_ID_PREFIX, isResponsesTurnSeparatorId, withoutTurnSeparators } from "../src/turn-separator.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9121-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

// ---- store harness (same shape as the #9013 suite) ------------------------

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9121-"));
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

function close(h: { db: { close(): void }; dir: string }): void {
    h.db.close();
    try {
        fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* leaked temp dir on a Windows runner is harmless */ }
}

function seedAppend(db: Parameters<typeof egressAppendTurn>[0], sid: string, ops: EgressOp[], nowMs: number): void {
    const mx = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number };
    egressAppendTurn(db, sid, ops, nowMs, { baseSeq: Number(mx.mx) || 0 });
}

const M = (id: string, text: string, role: EgressSourceMsg["role"] = "user"): EgressSourceMsg =>
    ({ id, role, contentType: "text", text });

const sepRow = (rid: number, n: number): EgressOp => ({
    type: "I", direction: "req", rid, msgid: `${RESPONSES_TURN_SEPARATOR_ID_PREFIX}${n}`, after: rid - 1,
    tokens: 12, typeTag: "text",
    bytes: JSON.stringify({ id: `${RESPONSES_TURN_SEPARATOR_ID_PREFIX}${n}`, role: "user", contentType: "text", text: RESPONSES_TURN_SEPARATOR }),
});

// ---- 1. the record-seam guard ---------------------------------------------

test("#9121 guard: a separator row reaching recordEgressTurn throws EgressInvariantFaultError and writes NOTHING", () => {
    const H = open();
    const sid = "s-9121-guard";
    try {
        // A real turn first: the ledger is healthy, the separator rides a
        // caller that forgot to strip (the #9121 leak shape).
        const v1 = recordEgressTurn({ store: H.store, sessionId: sid, prev: undefined, conversation: [M("u1", "hello")], systemText: "SYS", nowMs: 1_000 });
        assert.equal(v1.length, 2, "system + u1");
        assert.throws(
            () => recordEgressTurn({
                store: H.store, sessionId: sid, prev: v1,
                conversation: [M("u1", "hello"), M(`${RESPONSES_TURN_SEPARATOR_ID_PREFIX}1`, RESPONSES_TURN_SEPARATOR, "user"), M("a2", "answer", "assistant")],
                systemText: "SYS", nowMs: 2_000,
            }),
            (err: unknown) => err instanceof EgressInvariantFaultError && /turn separator row acp_turn_sep_1 reached the flow writer/.test(String(err)),
            "the guard names the offending row and the contract it broke",
        );
        // Nothing landed: the flow still holds exactly turn 1's rows.
        const v2 = H.store.egressStateView(sid);
        assert.equal(v2.length, 2, "the refused turn wrote nothing");
        assert.deepEqual(v2.map((r) => r.msgid), ["egress-system", "u1"]);
        const sepRows = H.db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ? AND msgid LIKE 'acp_turn_sep_%'").get(sid) as { n: number };
        assert.equal(sepRows.n, 0, "no separator row ever reached the flow table");
    } finally {
        close(H);
    }
});

test("#9121 guard: the separator is caught even as a #pN part row (elementOfCore strips the ordinal)", () => {
    const H = open();
    const sid = "s-9121-guard-part";
    try {
        assert.throws(
            () => recordEgressTurn({
                store: H.store, sessionId: sid, prev: undefined,
                conversation: [M(`${RESPONSES_TURN_SEPARATOR_ID_PREFIX}1#p2`, RESPONSES_TURN_SEPARATOR, "user")],
                systemText: undefined, nowMs: 1_000,
            }),
            (err: unknown) => err instanceof EgressInvariantFaultError && /acp_turn_sep_1/.test(String(err)),
        );
    } finally {
        close(H);
    }
});

// The rid-only ruling shape: a recorded row carries its rid as a leading acp
// tag, exactly as the production stampEgressOpCitations does — the re-record
// leg binds the echoed row BY RID (untagged rows would re-enter fresh).
const TAG = (rid: number) => `\x3cacp dir="req" tokens="177" type="text\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

test("#9121 clean path: a separator-free conversation records normally — the guard is a no-op on legal turns", () => {
    const H = open();
    const sid = "s-9121-clean";
    try {
        const v1 = recordEgressTurn({ store: H.store, sessionId: sid, prev: undefined, conversation: [M("u1", "hello")], systemText: "SYS", nowMs: 1_000 });
        const v2 = recordEgressTurn({ store: H.store, sessionId: sid, prev: v1, conversation: [M("u1", TAG(1) + "hello"), M("a2", "answer", "assistant")], systemText: "SYS", nowMs: 2_000 });
        assert.equal(v2.length, 3, "system + u1 + a2 — the tagged echo binds by rid, no duplicate");
        assert.ok(v2.every((r) => !isResponsesTurnSeparatorId(r.msgid)), "no row carries a separator msgid");
    } finally {
        close(H);
    }
});

// ---- 2. the serve-from-log re-repair fixed point ---------------------------

const msg = (id: string, role: "user" | "assistant", text: string, contentType: CoreMessage["contentType"] = "text"): CoreMessage =>
    ({ id, role, contentType, text });

test("#9121 re-repair fixed point: strip(record(repair(F))) re-repaired ≡ repair(F) — the wire keeps its separators, the ledger stays clean", () => {
    // The #9121 wire shape: original had two assistant runs separated by a
    // user turn; folding dropped the user turn, welding run1's body message
    // and run2's reasoning+body into one run — illegal (message before
    // reasoning). repair inserts the separator between them.
    const A1 = msg("a1", "assistant", "first answer");
    const U1 = msg("u2", "user", "next question");
    const R2 = msg("r2", "assistant", "thinking about the next question", "reasoning");
    const A2 = msg("a3", "assistant", "second answer");
    const original = [A1, U1, R2, A2];
    const folded = [A1, R2, A2]; // U1 folded away — the illegal weld

    const first = repairResponsesAssistantOrdering(folded, original);
    assert.equal(first.messages.length, 4, "the separator was inserted");
    assert.ok(isResponsesTurnSeparatorId(first.messages[1].id), "the inserted marker carries the prefix");
    assert.equal(first.messages[1].text, RESPONSES_TURN_SEPARATOR);

    // The record path (prepare-responses.ts): conversation goes in STRIPPED.
    const recorded = withoutTurnSeparators(first.messages);
    assert.equal(recorded.length, 3);
    assert.ok(recorded.every((m) => !isResponsesTurnSeparatorId(m.id)));

    // The serve path: the ledger rebuild yields the recorded view (legacy
    // ledgers may still carry separator rows — withoutTurnSeparators heals
    // them), then the ordering repair runs AGAIN on it.
    const rebuilt = recorded.map((m) => ({ ...m }));
    const reRepaired = repairResponsesAssistantOrdering(withoutTurnSeparators(rebuilt), original);

    // FIXED POINT: the re-repair output is the same view the first repair
    // produced — separators back on the wire, ids re-minted in the same
    // positions, no drift between what was served and what the ledger replays.
    assert.deepEqual(
        reRepaired.messages.map((m) => ({ id: m.id, role: m.role, text: m.text })),
        first.messages.map((m) => ({ id: m.id, role: m.role, text: m.text })),
        "re-repair(rebuild(strip(repair(F)))) ≡ repair(F)",
    );
    assert.equal(reRepaired.messages.length, 4);
    assert.ok(isResponsesTurnSeparatorId(reRepaired.messages[1].id), "the wire view keeps its separator");
    // The slots the manifest consumer matches by object identity come from
    // the SAME pass as the laneCore — every slot's carrier is present in the
    // re-repaired view (stale slots from the pre-record pass would miss).
    for (const slot of reRepaired.slots) {
        assert.ok(reRepaired.messages.includes(slot.core), "every slot core is in the re-repaired view");
    }
    // And the ledger view (what record would take on a SECOND turn over the
    // same rebuilt core) is separator-free again.
    assert.ok(withoutTurnSeparators(reRepaired.messages).every((m) => !isResponsesTurnSeparatorId(m.id)));
});

test("#9121 separator carriers survive the rebuild round-trip as plain user messages", () => {
    // rebuildCoreFromLog replays row bytes as core messages; a separator that
    // leaked into a legacy ledger comes back as a user-role message carrying
    // the fixed text — the heal filter must catch it by id alone.
    const A1 = msg("a1", "assistant", "first answer");
    const U1 = msg("u2", "user", "next question");
    const R2 = msg("r2", "assistant", "thinking about the next question", "reasoning");
    const first = repairResponsesAssistantOrdering([A1, R2], [A1, U1, R2]);
    const sep = first.messages[1];
    assert.ok(isSeparatorCarrier(sep as unknown as Record<string, unknown>) || sep.role === "user");
    const dirty = [A1, sep, R2];
    const healed = withoutTurnSeparators(dirty);
    assert.deepEqual(healed.map((m) => m.id), ["a1", "r2"]);
});

// ---- 3. the legacy-heal fold -----------------------------------------------

test("#9121 legacy heal: a fold over a dirty ledger force-retires the separator rows — booking succeeds, replay is separator-free", () => {
    const H = open();
    const sid = "s-9121-legacy-fold";
    try {
        // Seed a DIRTY ledger the pre-fix server left behind: system + real
        // rows + two booked separators (rids 2 and 4 — the issue's shape).
        seedAppend(H.db, sid, [
            { type: "I", direction: "req", rid: 0, msgid: "egress-system", after: null, tokens: 5, typeTag: "system", bytes: "SYS" },
            { type: "I", direction: "req", rid: 1, msgid: "u1", after: 0, tokens: 3, typeTag: "text", bytes: JSON.stringify({ id: "u1", role: "user", contentType: "text", text: "hello" }) },
            sepRow(2, 1),
            { type: "I", direction: "req", rid: 3, msgid: "a2", after: 2, tokens: 3, typeTag: "text", bytes: JSON.stringify({ id: "a2", role: "assistant", contentType: "text", text: "answer" }) },
            sepRow(4, 2),
        ], 1_000);
        const dirtyView = H.store.egressStateView(sid);
        assert.equal(dirtyView.filter((r) => isResponsesTurnSeparatorId(r.msgid)).length, 2, "the seeded ledger is dirty");

        // The fold booking (plugin.ts) hands processTurn's output through
        // withoutTurnSeparators first; the full diff force-retires everything
        // not in the fresh conversation — the separator rows die with it.
        const turn = recordEgressTurn({
            store: H.store, sessionId: sid, prev: undefined,
            conversation: [M("u1", "hello"), M("a2", "answer", "assistant")],
            systemText: "SYS", nowMs: 2_000, armed: true, fold: true,
        });
        assert.ok(turn.length > 0);
        assert.ok(turn.every((r) => !isResponsesTurnSeparatorId(r.msgid)), "the booked view is separator-free");
        const replay = H.store.egressStateView(sid);
        assert.ok(replay.every((r) => !isResponsesTurnSeparatorId(r.msgid)), "the replayed flow carries no separator rows");
        assert.ok(replay.some((r) => r.msgid === "u1"), "the real history survived the fold");
    } finally {
        close(H);
    }
});
