/**
 * Recall-quality benchmark for the egress-plane lexical recall index (#8379 family, PR #8381).
 *
 * What it pins: with the fold plane ON, content that has been FOLDED (its
 * original messages covered by a block) must still be findable by search —
 * both at message level (flow I rows) and block level (block payload.full).
 * The benchmark plants distinctive phrases at known positions, then measures
 * recall@k and MRR across corpus sizes.
 *
 * Method:
 *   - one session per scale (S/M/L);
 *   - seed N flow messages (pl every 25th) + M block snapshots (pl every block);
 *   - query with each planted phrase, measure hits (source flow/block, msgid match);
 *   - recall@k = fraction of queries whose target appears in top-k;
 *   - MRR = mean reciprocal rank of the target's first appearance.
 *
 * Gate: ACP_TEST_RECALL_BENCH=1 (CI lane ci-e2e-recall-bench.yml, not per-PR).
 * Calibration: without a baseline file, prints measured values and passes;
 * commit the printed values into tests/e2e/bench/recall-bench.baseline.json.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressStateAppend, type EgressOp } from "../src/storage/egress-state.ts";
import { egressBlockAppend, type EgressBlockOp, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { ensureRecallIndex, recallSearch, type RecallHit } from "../src/storage/egress-recall.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = mkdtempSync(join(tmpdir(), "bili-recall-bench-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

const RUN = process.env.ACP_TEST_RECALL_BENCH === "1";
const BASELINE = join(dirname(fileURLToPath(import.meta.url)), "e2e", "bench", "recall-bench.baseline.json");

// ---------------------------------------------------------------- corpus gen

const CJK = ["网关", "倒排索引", "缓存淘汰", "会话压缩", "模型切换", "召回测试", "块账本", "性能回归"];
const ASCII = ["gateway", "cache", "session", "fold", "block", "recall", "benchmark"];

function filler(seed: number, n: number): string {
    const out: string[] = [];
    let x = seed >>> 0 || 1;
    while (out.join("").length < n) {
        x = (x * 1103515245 + 12345) >>> 0;
        out.push(x % 2 === 0 ? CJK[x % CJK.length]! : ASCII[(x >> 3) % ASCII.length]!);
        out.push(" ");
    }
    return out.join("").slice(0, n);
}

const TARGETS = ["折叠密钥阿尔法", "召回信标贝塔", "网关暗号伽马", "块账本指纹德尔塔"];
function target(i: number): string {
    return TARGETS[i % TARGETS.length]! + (i >= TARGETS.length ? `-${i}` : "");
}

interface Planted {
    query: string;
    expectedMsgid: string | null;
    expectedBlockId: string | null;
}

function seedSession(tag: string, msgCount: number, blockCount: number, msgChars: number): { db: ReturnType<typeof openSqliteDatabase>["db"]; dir: string; planted: Planted[] } {
    const dir = mkdtempSync(join(tmpdir(), `bili-recall-bench-${tag}-`));
    const { db } = openSqliteDatabase(join(dir, "index.db"));
    migrateSchema(db);
    const S = "bench";
    const planted: Planted[] = [];

    // flow messages
    let rid = 1;
    let prev: number | null = null;
    let ops: EgressOp[] = [];
    for (let i = 0; i < msgCount; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        const isTarget = i % 25 === 13;
        const phrase = isTarget ? target(Math.floor(i / 25)) : "";
        const text = (isTarget ? phrase + " " : "") + filler(i + 7, msgChars - (isTarget ? phrase.length + 1 : 0));
        const msgid = `m${String(rid).padStart(5, "0")}`;
        ops.push({
            type: "I", rid, msgid, after: prev,
            tokens: Math.max(1, Math.ceil(text.length / 4)),
            typeTag: "text",
            bytes: JSON.stringify({ id: msgid, role, text }),
            role,
        } as EgressOp);
        if (isTarget) planted.push({ query: phrase, expectedMsgid: msgid, expectedBlockId: null });
        prev = rid;
        rid++;
        if (ops.length >= 200) { egressStateAppend(db, S, ops, 1_700_000_000_000); ops = []; }
    }
    if (ops.length) egressStateAppend(db, S, ops, 1_700_000_000_000);

    // block snapshots (batched: one view replay per 250, not per block)
    for (let i = 0; i < blockCount; i += 250) {
        const blockOps: EgressBlockOp[] = [];
        for (let k = i; k < Math.min(i + 250, blockCount); k++) {
            const phrase = target(k);
            const text = `${phrase} ${filler(k + 991, 2000 - phrase.length)}`;
            const snap: EgressBlockSnapshot = {
                tier: 1,
                startMsgid: `m${String(k * 20 + 1).padStart(5, "0")}`, startSeq: k * 20 + 1,
                endMsgid: `m${String(k * 20 + 20).padStart(5, "0")}`, endSeq: k * 20 + 20,
                supersedesBlockId: null, active: true, reaped: false,
                one: JSON.stringify({ text: text.slice(0, 200), count: 20 }),
                full: JSON.stringify({ text, count: 20 }),
                summaryText: `摘要 ${k}`,
                effectiveMessageIds: [],
            } as unknown as EgressBlockSnapshot;
            blockOps.push({ type: "I", blockId: `b${k}`, snapshot: snap });
            planted.push({ query: phrase, expectedMsgid: null, expectedBlockId: `b${k}` });
        }
        egressBlockAppend(db, S, blockOps, null, 1_700_000_100_000 + i);
    }

    ensureRecallIndex(db, S);
    return { db, dir, planted };
}

function closeSession(h: { db: ReturnType<typeof openSqliteDatabase>["db"]; dir: string }): void {
    h.db.close();
    try { rmSync(h.dir, { recursive: true, force: true }); } catch { /* harmless */ }
}

// ---------------------------------------------------------------- metrics

interface RecallMetrics {
    recall1: number;
    recall3: number;
    recall5: number;
    mrr: number;
    total: number;
}

function measureRecall(db: ReturnType<typeof openSqliteDatabase>["db"], S: string, planted: Planted[], limit = 10): RecallMetrics {
    let r1 = 0, r3 = 0, r5 = 0, rrSum = 0;
    for (const p of planted) {
        const hits: RecallHit[] = recallSearch(db, S, p.query, limit);
        const found = hits.findIndex((h) =>
            (p.expectedMsgid && h.msgid === p.expectedMsgid) ||
            (p.expectedBlockId && h.ref === p.expectedBlockId)
        );
        if (found === 0) r1++;
        if (found >= 0 && found < 3) r3++;
        if (found >= 0 && found < 5) r5++;
        if (found >= 0) rrSum += 1 / (found + 1);
    }
    const n = planted.length;
    return {
        recall1: r1 / n,
        recall3: r3 / n,
        recall5: r5 / n,
        mrr: rrSum / n,
        total: n,
    };
}

// ---------------------------------------------------------------- scales

interface Scale {
    label: string;
    msgs: number;
    blocks: number;
    chars: number;
}

const SCALES: Scale[] = [
    { label: "S (1k msgs, 40 blocks)", msgs: 1000, blocks: 40, chars: 800 },
    { label: "M (5k msgs, 200 blocks)", msgs: 5000, blocks: 200, chars: 800 },
    { label: "L (20k msgs, 800 blocks)", msgs: 20000, blocks: 800, chars: 800 },
];

test("recall benchmark: planted-phrase recovery across corpus scales", { timeout: 30 * 60_000 }, async (t) => {
    if (!RUN) { t.skip("gated off (ACP_TEST_RECALL_BENCH=1)"); return; }

    const results: Record<string, RecallMetrics & { seedMs: number; buildMs: number }> = {};

    for (const scale of SCALES) {
        await t.test(scale.label, async (t2) => {
            const t0 = performance.now();
            const h = seedSession(scale.label[0]!, scale.msgs, scale.blocks, scale.chars);
            const seedMs = performance.now() - t0;
            const S = "bench";

            // already built by seedSession; measure a re-run (steady)
            const tBuild = performance.now();
            ensureRecallIndex(h.db, S);
            const buildMs = performance.now() - tBuild;

            const metrics = measureRecall(h.db, S, h.planted);
            results[scale.label] = { ...metrics, seedMs: Math.round(seedMs), buildMs: Math.round(buildMs) };

            console.log(`[recall-bench] ${scale.label}: recall@1=${(metrics.recall1 * 100).toFixed(1)}% @3=${(metrics.recall3 * 100).toFixed(1)}% @5=${(metrics.recall5 * 100).toFixed(1)}% MRR=${metrics.mrr.toFixed(3)} (n=${metrics.total}, seed=${Math.round(seedMs)}ms)`);

            // sanity floor: recall@5 must be ≥80% even at L scale
            assert.ok(metrics.recall5 >= 0.8, `recall@5 dropped below 80% at ${scale.label}: ${(metrics.recall5 * 100).toFixed(1)}%`);

            closeSession(h);
        });
    }

    // Baseline comparison (if present)
    if (!existsSync(BASELINE)) {
        console.log(`[recall-bench] CALIBRATION (no baseline at ${BASELINE}) — commit these values:\n${JSON.stringify({
            scales: SCALES.map((s) => s.label),
            results,
            measured_at: new Date().toISOString(),
        }, null, 2)}`);
        return;
    }

    const bl = JSON.parse(readFileSync(BASELINE, "utf8")) as { results: Record<string, RecallMetrics> };
    for (const [label, metrics] of Object.entries(results)) {
        const expected = bl.results[label];
        if (!expected) continue;
        assert.ok(metrics.recall5 >= expected.recall5 - 0.05,
            `${label}: recall@5 regressed: ${(metrics.recall5 * 100).toFixed(1)}% < baseline ${(expected.recall5 * 100).toFixed(1)}% - 5%`);
        assert.ok(metrics.mrr >= expected.mrr - 0.05,
            `${label}: MRR regressed: ${metrics.mrr.toFixed(3)} < baseline ${expected.mrr.toFixed(3)} - 0.05`);
    }
});

test.after(() => { try { rmSync(hermetic, { recursive: true, force: true }); } catch { /* */ } });