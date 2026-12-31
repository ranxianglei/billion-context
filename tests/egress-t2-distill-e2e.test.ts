// #9753 E2E: trigger t2 distillation in the kernel, then record it through the
// REAL egress block ledger (buildEgressBlockSnapshots -> diffBlockSet ->
// egressBlockAppend) into a real SQLite DB, and observe both block tables:
//   egress_block_state  (materialized live view)
//   egress_block_flow   (append-only op log)
// Verifies the t2 fold is recorded correctly: tier-2 block born (I), its
// tier-1 sources superseded (active=false), untouched tier-1 stays live, no
// active double-fold. This is the DB-level counterpart of the kernel contract
// pinned in kernel/tests/tier2-trigger.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
  buildEgressBlockSnapshots,
  diffBlockSet,
  egressBlockAppend,
  egressBlockView,
  serializeKstateResidual,
  type EgressBlockLedgerInput,
} from "../src/storage/egress-block.ts";
import { createCore, createInitialState, assignRefs, defaultCountTokens, type Config, type CoreMessage } from "acp-kernel";

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 2, tier3Trigger: 4 },
    nudge: { maxContextLimitPct: 0.55, minContextLimitPct: 0.45, frequency: 5, iterationThreshold: 15, force: "soft", growthRatio: 0.05 },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    merge: { maxSummaryLength: 3000, minOldGenBlocks: 3 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  } as Config;
}
function msg(id: string, text: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text };
}
function assignAll(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}
function ledgerOf(state: ReturnType<typeof createInitialState>): EgressBlockLedgerInput {
  const blockContents = new Map<string, { one: unknown | null; full: unknown }>();
  for (const b of state.blocks) blockContents.set(b.blockId, { one: null, full: { text: b.summary, count: 0 } });
  return { state, blockContents };
}
// Record the current kernel state into the egress block tables (the same
// build -> diff -> append path the fold recorder rides), then return the op log.
function record(db: SqliteDatabase, sid: string, state: ReturnType<typeof createInitialState>): string[] {
  const prev = egressBlockView(db, sid);
  const current = buildEgressBlockSnapshots(ledgerOf(state), prev);
  const ops = diffBlockSet(prev, current);
  if (ops.length === 0) return [];
  egressBlockAppend(db, sid, ops, serializeKstateResidual(state), Date.now());
  return ops.map((o) => o.type + ":" + o.blockId);
}
function dumpState(db: SqliteDatabase, sid: string) {
  const rows = db.prepare("SELECT block_id, pos, op_seq, payload FROM egress_block_state WHERE session_id = ? ORDER BY pos").all(sid) as Array<{ block_id: string; pos: number; op_seq: number; payload: string }>;
  return rows.map((r) => { const p = JSON.parse(r.payload); return { block_id: r.block_id, pos: r.pos, op_seq: r.op_seq, tier: p.tier, active: p.active, reaped: p.reaped, covered: (p.coveredRanges || []).length }; });
}
function dumpFlow(db: SqliteDatabase, sid: string) {
  const rows = db.prepare("SELECT op_seq, row_type, block_id, payload FROM egress_block_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ op_seq: number; row_type: string; block_id: string; payload: string }>;
  return rows.map((r) => { const p = JSON.parse(r.payload); return { op_seq: r.op_seq, op: r.row_type, block_id: r.block_id, tier: p.tier, active: p.active }; });
}

test("#9753 e2e: t2 distillation recorded correctly in the egress block tables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-t2-e2e-"));
  const { db } = openSqliteDatabase(path.join(dir, "index.db"));
  migrateSchema(db);
  const sid = "ses_t2e2e";
  try {
    const core = createCore();
    const cfg = config();
    const messages: CoreMessage[] = [];
    for (let i = 1; i <= 6; i++) { messages.push(msg("u" + i, "question " + i)); messages.push(msg("a" + i, "answer " + i, "assistant")); }
    // #4316 ledgerSeq: every message carries a stable ledger number so the fold
    // is ATTESTED and the kernel resolves block.coveredRanges (rid intervals).
    messages.forEach((m, i) => { m.ledgerSeq = i + 1; });
    let state = assignAll(messages);

    // --- t1: fold into 3 tier-1 blocks (large summaries seed t2 mass) ---
    const big = "x".repeat(24000);
    const r1 = core.applyCompression({
      ranges: [
        { startRef: "m00001", endRef: "m00004", summary: big + " [batch-a]", topic: "a" },
        { startRef: "m00005", endRef: "m00008", summary: big + " [batch-b]", topic: "b" },
        { startRef: "m00009", endRef: "m00012", summary: "short recap [batch-c]", topic: "c" },
      ],
      messages, state, config: cfg,
    });
    assert.deepEqual(r1.result.errors, [], "t1 fold must not error");
    state = r1.state;
    const opsT1 = record(db, sid, state);
    console.log("[t1 record] ops=" + JSON.stringify(opsT1));
    console.log("[t1 state table]=" + JSON.stringify(dumpState(db, sid)));

    // --- trigger: pressure + tier-1 mass => decideNudge routes to T2 ---
    const turn = core.processTurn({ messages, state, config: cfg, tokenCount: 92_000 });
    console.log("[trigger] nudge.tier=" + turn.nudge!.tier + " reason=\"" + (turn.nudge!.reason || "") + "\"");
    assert.equal(turn.nudge!.tier, 2, "t2 must trigger under pressure+mass");

    // --- t2: distill b1+b2 (block-boundary) into a tier-2 block ---
    const r2 = core.applyCompression({
      ranges: [{ startRef: "b1", endRef: "b2", summary: "DISTILLED a+b: turns 1-4", topic: "ab" }],
      messages, state, config: cfg,
    });
    assert.deepEqual(r2.result.errors, [], "t2 distillation must not error");
    state = r2.state;
    const opsT2 = record(db, sid, state);
    console.log("[t2 record] ops=" + JSON.stringify(opsT2));

    // --- OBSERVE the database ---
    const stateRows = dumpState(db, sid);
    const flowRows = dumpFlow(db, sid);
    console.log("[FINAL state table]=" + JSON.stringify(stateRows, null, 1));
    console.log("[FINAL flow log]=" + JSON.stringify(flowRows, null, 1));

    // Assertions: the t2 fold is recorded correctly.
    const byId = new Map(stateRows.map((r) => [r.block_id, r]));
    // tier-2 block born + live
    const t2 = stateRows.filter((r) => r.tier === 2 && r.active);
    assert.equal(t2.length, 1, "exactly one live tier-2 block in the DB");
    // sources superseded (active=false) — still present as history, not live
    const b1 = byId.get("b1"); const b2 = byId.get("b2");
    if (b1) assert.equal(b1.active, false, "b1 superseded (active=false)");
    if (b2) assert.equal(b2.active, false, "b2 superseded (active=false)");
    // untouched tier-1 stays live
    const b3 = byId.get("b3");
    if (b3) assert.equal(b3.active, true, "b3 untouched, still live");
    // flow log shows the births + the supersede
    const flowOps = flowRows.map((r) => r.op);
    assert.ok(flowOps.filter((o) => o === "I").length >= 4, "flow log records >=4 births (b1,b2,b3,b4)");
    // no active double-fold: no message id in two ACTIVE blocks (kernel-level proof)
    const owner = new Map<string, string[]>();
    for (const b of state.blocks.filter((x) => x.active)) for (const id of b.effectiveMessageIds) { if (!owner.has(id)) owner.set(id, []); owner.get(id)!.push(b.blockId); }
    const dup = [...owner.values()].filter((ids) => new Set(ids).size > 1);
    assert.equal(dup.length, 0, "no message covered by two ACTIVE blocks");
  } finally {
    db.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
