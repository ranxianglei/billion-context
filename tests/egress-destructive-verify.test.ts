/**
 * DESTRUCTIVE VERIFICATION — discussions/8312, owner ruling 2026-12-05:
 * 「为了验证真的是以表为准,去手动修改数据库,看发出来的内容是否正确」.
 *
 * The egress table is the kernel's INPUT domain on an egress-ON session.
 * These tests tamper with the tables using RAW SQL (exactly what an operator
 * would do on a live index.db) and assert the SERVED content follows the
 * tables — and that the append-only flow remains the permanent authority:
 *
 *   D1  byte-tamper the materialized view (structure intact): the swap seam
 *       serves the tampered bytes — the client's resent original bytes LOSE
 *       (ruling 7439-5: divergence only warns, server bytes win). The flow's
 *       I row keeps the original bytes (append-only history is intact).
 *   D2  wipe the materialized view (structure divergence): egressStateRead's
 *       twin check fails and the view is REBUILT from the full flow history —
 *       the original bytes come back; a derived table can never cost a turn.
 *   D3  corrupt the BLOCK state table: the message plane keeps recording (the
 *       degrade ladder — block-plane damage never bricks the message plane),
 *       and the next turn's diff re-I's the missing block (self-heal).
 *   D4  record-only (unarmed) turns never swap: the table is write-only for
 *       them — the lane serves the client bytes (the OFF-side contract).
 *   D5  a window-shaped divergence (front-shifted resend): the TABLE wins at
 *       every paired slot and only the fresh tail rides — the surgery/window
 *       path is gone (single egress channel), so a divergent slot is server-
 *       side drift (ruling 7439-5) and the probe logs a warn.
 *   D6  record-only (anonymous, #8880) edits: an in-place edit is DROPPED by
 *       the no-U contract (the ledger's bytes win — the stale view is served)
 *       while a mid-list delete IS served (the D op retires the row); the
 *       lane is not uniformly lossy.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressAppendTurn,
    egressStateRead,
    egressStateAt,
    egressRowHighWater,
    egressMaterializeState,
    egressFlowWalkBack,
} from "../src/storage/egress-state.ts";
import { egressAppendFoldTurn } from "../src/storage/egress-fold.ts";
import {
    egressBlockAppend,
    egressBlockView,
    EgressBlockCorruptError,
    type EgressBlockLedgerInput,
} from "../src/storage/egress-block.ts";
import {
    recordEgressTurn,
    LEADING_ACP_TAG_RE,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import type { BiliMessage } from "acp-kernel/wire";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-destructive-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-destructive-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateMaxRid: (sid) => egressRowHighWater(db, sid),
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
        egressBlockView: (sid) => egressBlockView(db, sid),
        egressBlockAppendOps: (sid, ops, kstateJson, nowMs) => egressBlockAppend(db, sid, ops, kstateJson, nowMs),
        egressAppendFold: (sid, ops, baseSeq, nowMs, block) => egressAppendFoldTurn(db, sid, ops, nowMs, { baseSeq }, block),
    };
    return { db, store, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const M = (id: string, text: string, role = "user") => ({ id, role, contentType: "text", text }) as EgressSourceMsg;
const textOf = (m: unknown): string | undefined => (m as { text?: unknown }).text as string | undefined;
// #8856: recorded bytes carry a leading record-time acp tag. Strip it (and the
// newline right after) so an assertion can be about the LOGICAL text, not the
// tag layer — used by the #8880-D6 no-U-contract test below.
const bare = (m: unknown): string | undefined => {
    const t = textOf(m);
    if (t === undefined) return undefined;
    const stripped = t.replace(LEADING_ACP_TAG_RE, "");
    return stripped.startsWith("\n") ? stripped.slice(1) : stripped;
};
const blockStateCount = (db: Harness["db"], sid: string) =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM egress_block_state WHERE session_id = ?").get(sid) as { n: number }).n);
/** The kernel block set a fold hands the recorder — EMPTY (no blocks). */
const emptyLedger = { state: { blocks: [] }, blockContents: new Map() } as unknown as EgressBlockLedgerInput;
/** A kernel block set a fold hands the recorder — one block with an ATTESTED
 *  rid interval [startSeq, endSeq] (#9062: coverage is the interval, not a
 *  msgid list; the recorder reads CompressionBlock.startSeq/endSeq). */
const foldLedger = (blockId: string, startSeq: number, endSeq: number): EgressBlockLedgerInput =>
    ({
        state: {
            blocks: [{ blockId, tier: 1, active: true, summary: `summary ${startSeq}..${endSeq}`, startSeq, endSeq }],
        },
        blockContents: new Map(),
    }) as unknown as EgressBlockLedgerInput;

type SessionArg = Parameters<typeof resolveEgressAuthority>[0]["session"];
const fakeSession = (): SessionArg => ({ metadata: {} } as unknown as SessionArg);

test("#8312-D1: tamper the live view's bytes → the served content follows the TABLE (client bytes lose)", () => {
    const H = open();
    try {
        const S = "s-destructive-bytes";
        const logLines: string[] = [];
        const log = (level: string, msg: string) => { logLines.push(`${level}: ${msg}`); };
        // Turn 1 — bootstrap: the client bytes land exactly once.
        const v1 = recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [M("u1", "hello world"), M("a1", "hi there", "assistant")],
            systemText: "", nowMs: 1_000, armed: true,
        });
        assert.equal(v1.length, 2);
        // Baseline: serve from the table.
        const base0 = rebuildCoreFromLog(egressStateRead(H.db, S));
        assert.ok(base0 !== null);
        assert.equal(textOf(base0[0]), `<acp dir="req" tokens="3" type="text">m00001</acp>\nhello world`, "#8856: the recorded bytes carry the record-time tag");

        // ── 手动破坏: raw SQL. Structure intact, bytes changed. ──
        const row = H.db.prepare("SELECT bytes FROM egress_state WHERE session_id = ? AND rid = 1").get(S) as { bytes: string };
        const tampered = JSON.parse(row.bytes) as { text?: string };
        tampered.text = "TAMPERED-BY-SQL";
        H.db.prepare("UPDATE egress_state SET bytes = ? WHERE session_id = ? AND rid = 1").run(JSON.stringify(tampered), S);

        // Turn 2 — the client resends the ORIGINAL conversation + a new tail.
        const clientCore = [M("u1", "hello world"), M("a1", "hi there", "assistant"), M("u2", "second question")] as unknown as BiliMessage[];
        const outcome = resolveEgressAuthority({ session: fakeSession(), st: H.store, sessionId: S, core: clientCore, log, armed: true });
        assert.ok(outcome.swappedCore !== null, "the swap happened (healthy table)");
        // The table beat the client: existing rows are the TABLE's bytes;
        // the fresh tail is the client's.
        assert.equal(textOf(outcome.swappedCore[0]), "TAMPERED-BY-SQL");
        assert.equal(textOf(outcome.swappedCore[1]), `<acp dir="req" tokens="2" type="text">m00002</acp>\nhi there`, "the untouched row serves the ledger's tagged bytes");
        assert.equal(textOf(outcome.swappedCore[2]), "second question");

        // The kernel's output is recorded; the SERVE follows the table.
        const recorded = recordEgressTurn({
            store: H.store, sessionId: S,
            prev: outcome.base, baseSeq: outcome.baseSeq,
            conversation: outcome.swappedCore,
            systemText: "", nowMs: 2_000, blockLedger: emptyLedger, armed: true,
        });
        const served = rebuildCoreFromLog(recorded);
        assert.ok(served !== null);
        assert.equal(textOf(served[0]), "TAMPERED-BY-SQL", "the emitted content follows the table");
        assert.ok(!JSON.stringify(served).includes("hello world"), "the client's original bytes lost");
        // The append-only flow keeps the history: the original I bytes intact.
        const flowRow = H.db.prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = 1 AND row_type = 'I'").get(S) as { bytes: string };
        assert.ok(flowRow.bytes.includes("hello world"), "the flow's I row keeps the original bytes (append-only history)");
        // The divergence was warned (server bytes win — ruling 7439-5).
        assert.ok(logLines.some((l) => l.startsWith("warn")), "the client/table divergence was warned");
    } finally {
        close(H);
    }
});

test("#8312-D5: window-shaped divergence → TABLE wins at every paired slot (single egress channel; the surgery path is removed)", () => {
    const H = open();
    try {
        const S = "s-destructive-window-plugin";
        const logLines: string[] = [];
        const log = (level: string, msg: string) => { logLines.push(`${level}: ${msg}`); };
        // Turn 1 — bootstrap: three user rows land exactly once.
        const v1 = recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [M("u1", "AAA-first"), M("u2", "BBB-second"), M("u3", "CCC-third")],
            systemText: "", nowMs: 1_000, armed: true,
        });
        assert.equal(v1.length, 3);

        // Turn 2 — the client resends a FRONT-SHIFTED history (every kept row
        // carries the NEXT slot's served text — a divergent echo) plus a fresh
        // tail. The surgery/window path is GONE (single egress channel: only the
        // plugin lane arms, and a plugin resend echoes the server's own
        // conversation), so a divergent slot is server-side drift (ruling
        // 7439-5, D1): the table wins at every paired slot, the probe logs a
        // warn, and only the fresh tail rides.
        const clientCore = [
            M("u1", "BBB-second"), M("u2", "CCC-third"), M("u3", "DDD-fourth"), M("u4", "EEE-fifth"),
        ] as unknown as BiliMessage[];
        const outcome = resolveEgressAuthority({
            session: fakeSession(), st: H.store, sessionId: S, core: clientCore, log,
            armed: true,
        });
        assert.ok(outcome.swappedCore !== null, "the swap happened (healthy table)");
        // The table beat the client at every paired slot; only the fresh tail rides.
        assert.deepEqual(
            (outcome.swappedCore as unknown as { text?: string }[]).map(textOf),
            [`<acp dir="req" tokens="3" type="text">m00001</acp>\nAAA-first`, `<acp dir="req" tokens="3" type="text">m00002</acp>\nBBB-second`, `<acp dir="req" tokens="3" type="text">m00003</acp>\nCCC-third`, "EEE-fifth"],
        );

        // The record keeps the table bytes (no re-anchor): the next faithful
        // echo of the TABLE view must serve it unchanged.
        const recorded = recordEgressTurn({
            store: H.store, sessionId: S,
            prev: outcome.base, baseSeq: outcome.baseSeq,
            conversation: outcome.swappedCore as BiliMessage[],
            systemText: "", nowMs: 2_000, blockLedger: emptyLedger, armed: true,
        });
        const served = rebuildCoreFromLog(recorded);
        assert.ok(served !== null);
        assert.deepEqual((served as unknown as { text?: string }[]).map(textOf), [`<acp dir="req" tokens="3" type="text">m00001</acp>\nAAA-first`, `<acp dir="req" tokens="3" type="text">m00002</acp>\nBBB-second`, `<acp dir="req" tokens="3" type="text">m00003</acp>\nCCC-third`, `<acp dir="req" tokens="3" type="text">m00004</acp>\nEEE-fifth`], "the next faithful echo serves the recorded bytes — the fresh tail is stamped with its own rid on record (#8856)");
        // The divergence was warned (server bytes win — ruling 7439-5).
        assert.ok(logLines.some((l) => l.startsWith("warn")), "the client/table divergence was warned");
    } finally {
        close(H);
    }
});

test("#8312-D2: wipe the materialized view → egressStateRead rebuilds from the flow (original bytes return)", () => {
    const H = open();
    try {
        const S = "s-destructive-wipe";
        recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [M("u1", "hello world"), M("a1", "hi there", "assistant")],
            systemText: "", nowMs: 1_000, armed: true,
        });
        // ── 手动破坏: wipe the DERIVED view with raw SQL. ──
        H.db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(S);
        // The serving read detects the divergence and rebuilds from the FULL
        // flow history — a derived table can never cost a turn.
        const view = egressStateRead(H.db, S);
        assert.equal(view.length, 2, "the view was rebuilt from the flow");
        const core = rebuildCoreFromLog(view);
        assert.ok(core !== null);
        assert.equal(textOf(core[0]), `<acp dir="req" tokens="3" type="text">m00001</acp>\nhello world`, "the ORIGINAL bytes came back (the flow is the permanent authority) — tags included, they ARE the recorded bytes");
        assert.equal(textOf(core[1]), `<acp dir="req" tokens="2" type="text">m00002</acp>\nhi there`);
        // And the session keeps working: the next turn records on top of the
        // rebuilt view (numbering continues above the flow frontier). The
        // steady-turn conversation is the log-rebuilt core (it carries the
        // recorded m<rid> citation tags, so the rid-only upsert binds the
        // existing rows instead of re-entering them fresh — #8908; production
        // always rebuilds from the log, see egress-lane-io.ts requestCore).
        const v2 = recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [...(core as BiliMessage[]), M("u2", "again")],
            systemText: "", nowMs: 2_000, armed: true,
        });
        assert.equal(v2.length, 3);
    } finally {
        close(H);
    }
});

test("#8312-D3 (inverted per rule 0, 2026-12-22): corrupt the BLOCK state → the turn fails loudly; after the operator drops the damaged copy the next diff re-I's the block", () => {
    const H = open();
    try {
        const S = "s-destructive-block";
        // u1=rid 1, a1=rid 2 in the flow (system is sentinel rid 0) → [1, 2].
        const ledger = foldLedger("blk1", 1, 2);
        // steady turns rebuild from the log (rid-tagged) so the rid-only
        // upsert binds existing rows instead of re-entering them fresh —
        // #8908, mirrors production requestCore (egress-lane-io.ts).
        const coreOf = () => (rebuildCoreFromLog(egressStateRead(H.db, S)) ?? []) as BiliMessage[];
        // Turn 1: two messages + a fold ledger — the block lands via diff.
        recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [M("u1", "alpha"), M("a1", "beta", "assistant")],
            systemText: "", nowMs: 1_000, blockLedger: ledger, armed: false,
        });
        assert.equal(blockStateCount(H.db, S), 1, "the block landed");
        // Turn 2: a new message, same ledger — the block persists.
        recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [...coreOf(), M("u2", "gamma")],
            systemText: "", nowMs: 2_000, blockLedger: ledger, armed: false,
        });
        // ── 手动破坏: corrupt the block state payload (the stamp changes →
        // the view cache misses → the parse throws). ──
        H.db.prepare(`UPDATE egress_block_state SET payload = '{"corrupt":', op_seq = op_seq + 1000 WHERE session_id = ?`).run(S);
        assert.throws(() => egressBlockView(H.db, S), (err: unknown) => err instanceof EgressBlockCorruptError);
        // Turn 3: rule 0 (2026-12-22) — block-plane damage is a bug, not a
        // silent degrade. The fold read propagates: the turn FAILS LOUDLY
        // instead of the message plane recording behind the damage. The old
        // "message plane keeps recording (the degrade ladder)" contract is
        // retired.
        assert.throws(
            () => recordEgressTurn({
                store: H.store, sessionId: S,
                prev: undefined,
                conversation: [...coreOf(), M("u3", "delta")],
                systemText: "", nowMs: 3_000, blockLedger: ledger, armed: false,
            }),
            (err: unknown) => err instanceof EgressBlockCorruptError,
        );
        // Repair (NOT silent self-heal): an operator drops the damaged copy;
        // the next diff re-I's the block from the kernel's ledger.
        H.db.prepare("DELETE FROM egress_block_state WHERE session_id = ?").run(S);
        recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [...coreOf()],
            systemText: "", nowMs: 4_000, blockLedger: ledger, armed: false,
        });
        assert.equal(blockStateCount(H.db, S), 1, "the block re-landed via the next diff after repair");
        assert.ok(egressBlockView(H.db, S).has("blk1"));
    } finally {
        close(H);
    }
});

test("#8312-D4: record-only (unarmed) never swaps — the table is write-only for the lane (the OFF-side contract)", () => {
    const H = open();
    try {
        const S = "s-destructive-recordonly";
        recordEgressTurn({
            store: H.store, sessionId: S,
            prev: undefined,
            conversation: [M("u1", "hello world")],
            systemText: "", nowMs: 1_000, armed: false,
        });
        // Tamper the table anyway.
        const row = H.db.prepare("SELECT bytes FROM egress_state WHERE session_id = ? AND rid = 1").get(S) as { bytes: string };
        const tampered = JSON.parse(row.bytes) as { text?: string };
        tampered.text = "TAMPERED-BY-SQL";
        H.db.prepare("UPDATE egress_state SET bytes = ? WHERE session_id = ? AND rid = 1").run(JSON.stringify(tampered), S);
        // A record-only turn: the lane serves its OWN bytes; the table only
        // receives records (the mirror-log contract — the table is not this
        // turn's input domain).
        const outcome = resolveEgressAuthority({
            session: fakeSession(), st: H.store, sessionId: S,
            core: [M("u1", "hello world")] as unknown as BiliMessage[],
            log: () => {}, armed: false,
        });
        assert.equal(outcome.swappedCore, null, "record-only turns never swap — no table read on the serve path");
        assert.ok(outcome.recordCore !== null);
        assert.equal(textOf(outcome.recordCore[0]), "hello world", "the client's original bytes go into the log");
    } finally {
        close(H);
    }
});

test("#8880-D6: record-only (anonymous) edits — an in-place edit is DROPPED by the no-U contract (stale view served) while a mid-list delete IS served (single egress channel)", () => {
    const H = open();
    try {
        const S = "s-destructive-anon-edit";
        // Turn 1 — bootstrap (record-only, armed:false): three rows land once.
        recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("u1", "AAA-original"), M("a1", "BBB-reply", "assistant"), M("u2", "CCC-third")],
            systemText: "", nowMs: 1_000, armed: false,
        });
        let served = rebuildCoreFromLog(egressStateRead(H.db, S));
        assert.ok(served !== null);
        assert.deepEqual(served.map(bare), ["AAA-original", "BBB-reply", "CCC-third"]);

        // Turn 2 — the anonymous client resends with slot0 EDITED in place
        // (AAA-original → AAA-EDITED) plus a fresh tail. Record-only turns
        // never swap (D4): the kernel ate the client's edited bytes. The RECORD
        // diff binds the edit onto its ledger occurrence and emits a non-system
        // U — the no-U contract DROPS it (the ledger's bytes win). The log keeps
        // AAA-original; the served view is the stale log bytes, NOT the edit.
        // The fresh tail (an I op) still rides.
        recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("u1", "AAA-EDITED"), M("a1", "BBB-reply", "assistant"), M("u2", "CCC-third"), M("u3", "DDD-fresh")],
            systemText: "", nowMs: 2_000, armed: false,
        });
        served = rebuildCoreFromLog(egressStateRead(H.db, S));
        assert.ok(served !== null);
        assert.equal(bare(served[0]), "AAA-original", "the in-place edit was DROPPED (no-U contract) — the ledger's bytes win");
        assert.ok(!JSON.stringify(served).includes("AAA-EDITED"), "the edited bytes never reached the ledger");
        assert.equal(bare(served[3]), "DDD-fresh", "the fresh tail rides (I ops are not dropped)");

        // Turn 3 — the anonymous client drops the middle row (BBB-reply). A D
        // op retires it — deletes ARE served (the lane is not uniformly lossy).
        recordEgressTurn({
            store: H.store, sessionId: S, prev: undefined,
            conversation: [M("u1", "AAA-original"), M("u2", "CCC-third"), M("u3", "DDD-fresh")],
            systemText: "", nowMs: 3_000, armed: false,
        });
        served = rebuildCoreFromLog(egressStateRead(H.db, S));
        assert.ok(served !== null);
        assert.ok(!served.some((m) => bare(m) === "BBB-reply"), "the mid-list delete IS served (the D op retired the row)");
    } finally {
        close(H);
    }
});