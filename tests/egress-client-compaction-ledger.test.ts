// #9062 egress plane — client-side compaction is an INCREMENT; the authoritative
// ledger records everything and is NEVER cleared by a client compaction.
//
// This is the experiment the #9062 design discussion called for ("压缩后账本到底
// 什么样子"): it proves, against a REAL sqlite egress ledger, that when a client
// (e.g. codex) locally compacts its own history and re-sends a compacted view,
// bili's ledger behaves exactly like the authoritative append-only store the
// design describes:
//
//   * the ledger is a log that only grows — every row it ever recorded survives;
//   * a client compaction can never retire (D) a ledger row. Only bili's OWN
//     compress fold (#8896 egressAppendFold) and reanchor (#8098) ever emit D;
//   * the anchor probe decides "incremental vs full-parse" purely by whether the
//     client echoed the server's rid anchor back — it has NOTHING to do with
//     whether the client compacted;
//   * when the anchor is present, assemble rebuilds the FULL pre-compaction
//     history from the ledger (seed) and appends only the post-anchor tail, so
//     the model always sees the ledger's complete view — the client's compaction
//     is negated on the wire and lives only in the client's own view;
//   * recording the compacted turn simply appends the client's new rows above the
//     frontier; the old rows stay.
//
// Design source (owner, 2026-12-22): the model context only ever grows; bili's
// OWN compress tool is what bounds it; a client's local compaction is unrelated to
// the ledger and is treated as a plain increment.
//
// Mirrors tests/egress-incremental.test.ts's harness (real openSqliteDatabase +
// migrateSchema + a hand-rolled EgressOpLogStore shim). BILI_STORAGE_UNIFIED=legacy
// (unit test — the store is hand-built), same env preamble as that file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { acpTag, indexToRef } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { probeIncrResend, assembleIncrementalView, type IncrGate } from "../src/server/egress-incremental.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { egressAppendTurn, egressFlowWalkBack, egressStateAt, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-client-compact-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

const LOG = (): ((level: string, msg: string) => void) => () => {};
const S = "client-compact";

function resContent(rid: number, text: string, tokens = 1): string {
    return acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + "\n" + text;
}
function openaiBody(messages: unknown[]): string {
    return JSON.stringify({ model: "test-model", messages });
}
const stripLead = (t: string): string => t.replace(/^<acp\b[^>]*>[^<]*<\/acp>\n/, "");
function rowText(r: any): string {
    if (r.type === "system") return String(r.bytes);
    try { return stripLead(JSON.parse(r.bytes).text || ""); } catch { return "(unparseable)"; }
}

interface Harness { db: ReturnType<typeof openSqliteDatabase>["db"]; store: EgressOpLogStore; dir: string; }
function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-client-compact-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store = {
        egressAppendTurn: (sid: string, ops: Parameters<typeof egressAppendTurn>[2], baseSeq: number, nowMs: number) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid: string) => egressStateRead(db, sid),
        egressStateViewAt: (sid: string, seq: number) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid: string) => (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid: string, seq: number) => Number(db.prepare("DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?").run(sid, seq).changes),
        egressFlowWalkBack: (sid: string) => egressFlowWalkBack(db, sid),
    } satisfies EgressOpLogStore;
    return { db, store, dir };
}
function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

/** Book ONE conversation of 3 exchanges (user Q_t + assistant A_t, A_t direction
 *  res) so the ledger ends with a known last res rid the client can echo. */
function seedThreeExchanges(H: Harness): { view: ReturnType<typeof egressStateRead>; lastResRid: number } {
    const conv: BiliMessage[] = [];
    for (let t = 1; t <= 3; t++) {
        conv.push({ id: "u" + t, role: "user", contentType: "text", text: "QUESTION_" + t + "_payload" } as BiliMessage);
        conv.push({ id: "a" + t, role: "assistant", contentType: "text", text: "ANSWER_" + t, direction: "res" } as BiliMessage);
    }
    const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: conv, systemText: "SYS", nowMs: 1000 });
    let lastResRid = -1;
    for (const r of view) if (r.direction === "res" && typeof r.rid === "number" && r.rid >= 1) lastResRid = r.rid;
    assert.ok(lastResRid >= 1, "seed must issue a res rid");
    return { view, lastResRid };
}

function flowOpCounts(H: Harness): Record<string, number> {
    const f = H.db.prepare("SELECT row_type, COUNT(*) AS n FROM egress_flow WHERE session_id = ? GROUP BY row_type").all(S) as { row_type: string; n: number }[];
    const c: Record<string, number> = {};
    for (const x of f) c[x.row_type] = x.n;
    return c;
}
function liveRids(H: Harness): number[] {
    return (egressStateRead(H.db, S) as any[]).map((r) => r.rid).filter((x) => typeof x === "number" && x >= 1).sort((a, b) => a - b);
}

const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({ protocol: "openai", hasIdentity: true, pfOwned: false, responsesCompact: false, ...over });

test("#9062 ledger: the seeded ledger is append-only — 3 exchanges book rid 1..6, only I ops", () => {
    const H = open();
    try {
        const { lastResRid } = seedThreeExchanges(H);
        assert.equal(lastResRid, 6, "3 exchanges book res rids 2,4,6 — last is 6");
        assert.deepEqual(liveRids(H), [1, 2, 3, 4, 5, 6], "live view holds every booked row");
        const ops = flowOpCounts(H);
        assert.equal(ops.I, 7, "7 inserts (system + 6 message rows)");
        assert.equal(ops.D, undefined, "no retirement on a plain record");
    } finally { close(H); }
});

test("#9062 anchor present: a compacted resend is an increment — seed is the FULL pre-compaction ledger, the client summary is dropped, ledger unchanged", () => {
    const H = open();
    try {
        const { lastResRid } = seedThreeExchanges(H);
        const before = liveRids(H);

        // The client compacted its own history but echoed the last server reply
        // (carrying its rid anchor), then asked a new question.
        const bodyA = openaiBody([
            { role: "system", content: "SYS" },
            { role: "user", content: "COMPACT-SUMMARY: earlier conversation folded by the client." },
            { role: "assistant", content: resContent(lastResRid, "ANSWER_3") + renderAnchorTag(lastResRid) },
            { role: "user", content: "NEW-QUESTION-4" },
        ]);
        const probe = probeIncrResend({ gate: baseGate(), bodyText: bodyA, gateOn: true });
        assert.ok(probe !== null, "the echoed anchor arms the incremental arm");
        assert.equal(probe!.hit.anchorRid, lastResRid, "the probe anchors on the echoed rid");

        const view = assembleIncrementalView({ hit: probe!.hit, st: H.store, sessionId: S, log: LOG() });
        // seed = the ledger prefix up to and including the anchor row, rebuilt from
        // RECORDED bytes — i.e. the ENTIRE pre-compaction history the client deleted.
        assert.equal(view.seedCount, 6, "seed = system-skipped ledger prefix rid1..rid6 = 6 core messages");
        assert.equal(view.tailCount, 1, "only the post-anchor tail (NEW-QUESTION-4) is new");
        assert.equal(view.core.length, 7, "model sees the full rebuilt history + the new question");
        const coreText = view.core.map((m) => stripLead(typeof m.text === "string" ? m.text : "")).join("\n");
        assert.match(coreText, /QUESTION_1_payload/, "the model still sees the FIRST pre-compaction question");
        assert.match(coreText, /QUESTION_3_payload/, "the model still sees the LAST pre-compaction question");
        assert.match(coreText, /NEW-QUESTION-4/, "the new question rides in the tail");
        assert.doesNotMatch(coreText, /COMPACT-SUMMARY/, "the client's compaction summary is NOT served — it predates the anchor and the seed comes from the ledger");

        // The ledger itself is untouched by the compacted resend.
        assert.deepEqual(liveRids(H), before, "a compacted resend retires no ledger row");
        assert.equal(flowOpCounts(H).D, undefined, "still no D op — the ledger only ever grows");
    } finally { close(H); }
});

test("#9062 anchor absent: a fully-rewritten resend (anchor deleted) takes the full-parse path — ledger still unchanged", () => {
    const H = open();
    try {
        seedThreeExchanges(H);
        const before = liveRids(H);

        // The client compacted AND dropped the anchor (no server reply retained).
        const bodyB = openaiBody([
            { role: "system", content: "SYS" },
            { role: "user", content: "COMPACT-SUMMARY: earlier conversation folded by the client." },
            { role: "user", content: "NEW-QUESTION-4" },
        ]);
        const probe = probeIncrResend({ gate: baseGate(), bodyText: bodyB, gateOn: true });
        assert.equal(probe, null, "no anchor echoed → the probe declines the incremental arm (full-parse path)");

        // Regardless of which path the request takes, the ledger is never cleared.
        assert.deepEqual(liveRids(H), before, "a compacted resend retires no ledger row even on the full-parse path");
        assert.equal(flowOpCounts(H).D, undefined, "no D op from a client compaction");
    } finally { close(H); }
});

test("#9062 record leg: booking the compacted turn appends the client's new rows above the frontier — old rows all survive, no D", () => {
    const H = open();
    try {
        const { view: view0 } = seedThreeExchanges(H);
        const before = liveRids(H);
        const opsBefore = flowOpCounts(H);

        // The record leg books the client's compacted view as a turn. The normal
        // record path (upsertEgressRows, incrementalResend) binds by rid and NEVER
        // emits D — rows the client trimmed simply leave the view and are not
        // traversed; they stay live.
        const compressedConv: BiliMessage[] = [
            { id: "sum", role: "user", contentType: "text", text: "COMPACT-SUMMARY: earlier conversation folded." } as BiliMessage,
            { id: "u4", role: "user", contentType: "text", text: "NEW-QUESTION-4" } as BiliMessage,
        ];
        recordEgressTurn({ store: H.store, sessionId: S, prev: view0, conversation: compressedConv, systemText: "SYS", nowMs: 2000 });

        const after = liveRids(H);
        // Every pre-compaction row survived.
        for (const rid of before) assert.ok(after.includes(rid), "pre-compaction row rid " + rid + " survived the compacted record");
        // The client's two new rows were appended above the frontier.
        assert.ok(after.length === before.length + 2, "exactly the client's new rows were appended (" + before.length + " -> " + after.length + ")");
        const ops = flowOpCounts(H);
        assert.equal(ops.D, undefined, "booking a compacted turn emits NO retirement — the ledger only grows");
        assert.ok((ops.I ?? 0) > (opsBefore.I ?? 0), "the new rows entered as fresh inserts");
    } finally { close(H); }
});

test("cleanup", () => {
    fs.rmSync(hermetic, { recursive: true, force: true });
});
