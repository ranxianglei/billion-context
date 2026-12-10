// Egress-plane recall-index performance benchmark (PR #8381 family).
//
// Run with:  node --import tsx scripts/bench-egress-recall.ts
//
// Measures the three costs the recall index must never regress:
//   1. WRITE  — recording egress turns must be untouched by the index (the
//      index is lazy, built at search time); compares per-turn append cost
//      with the (empty) index tables present vs absent.
//   2. QUERY  — first-search catch-up cost (index build over the whole
//      session) and steady-state search latency across corpus sizes,
//      Chinese and ASCII queries.
//   3. MEMORY — process RSS + index.db growth per corpus size.
//
// Seeding note: egressStateAppend/egressBlockAppend replay the session's
// live view per call (production shape — real sessions fold, so the live
// view stays small). Seeding an UNFOLDED giant session is therefore O(n²);
// the scales below stay inside what a real folded session reaches.
import { performance } from "node:perf_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressStateAppend, type EgressOp } from "../src/storage/egress-state.ts";
import { egressBlockAppend, type EgressBlockOp, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { ensureRecallIndex, recallSearch, type RecallHit } from "../src/storage/egress-recall.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-recall-bench-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

// ---------------------------------------------------------------- corpus gen

const CJK_WORDS = ["网关", "倒排索引", "缓存淘汰", "会话压缩", "模型切换", "召回测试", "块账本", "性能回归", "真模型验证", "消息重放", "词项切分", "存储引擎"];
const ASCII_WORDS = ["gateway", "cache", "session", "fold", "block", "recall", "benchmark", "egress", "replay", "tokenizer"];

function filler(seed: number, n: number): string {
    const out: string[] = [];
    let x = seed >>> 0 || 1;
    while (out.join("").length < n) {
        x = (x * 1103515245 + 12345) >>> 0;
        out.push(x % 2 === 0 ? CJK_WORDS[x % CJK_WORDS.length]! : ASCII_WORDS[(x >> 3) % ASCII_WORDS.length]!);
        out.push(" ");
    }
    return out.join("").slice(0, n);
}

const TARGET_PHRASES = ["折叠密钥阿尔法", "召回信标贝塔", "网关暗号伽马", "块账本指纹德尔塔"];
function targetPhrase(i: number): string {
    return TARGET_PHRASES[i % TARGET_PHRASES.length]! + (i >= TARGET_PHRASES.length ? `-${i}` : "");
}

function openSession(tag: string): { db: ReturnType<typeof openSqliteDatabase>["db"]; dir: string; file: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bili-egress-recall-bench-${tag}-`));
    const file = path.join(dir, "index.db");
    const { db } = openSqliteDatabase(file);
    migrateSchema(db);
    return { db, dir, file };
}

/** Append flow messages in batches; plants targetPhrase every 25th message. */
function seedFlow(db: ReturnType<typeof openSqliteDatabase>["db"], S: string, count: number, msgChars: number): void {
    let rid = 1;
    let prev: number | null = null;
    let ops: EgressOp[] = [];
    const flush = () => { if (ops.length) { egressStateAppend(db, S, ops, 1_700_000_000_000); ops = []; } };
    for (let i = 0; i < count; i++) {
        const role = i % 2 === 0 ? "user" : "assistant";
        const planted = i % 25 === 13 ? targetPhrase(i) + " " : "";
        const text = planted + filler(i + 7, msgChars - planted.length);
        const msgid = `m${String(rid).padStart(5, "0")}`;
        ops.push({
            type: "I", rid, msgid, after: prev,
            tokens: Math.max(1, Math.ceil(text.length / 4)),
            typeTag: "text",
            bytes: JSON.stringify({ id: msgid, role, text }),
            role,
        } as EgressOp);
        prev = rid;
        rid++;
        if (ops.length >= 250) flush();
    }
    flush();
}

function blockSnapshotFor(i: number, chars: number): EgressBlockSnapshot {
    const text = `${targetPhrase(i)} ${filler(i + 991, chars - targetPhrase(i).length)}`;
    return {
        tier: 1, startMsgid: `m${String(i * 20 + 1).padStart(5, "0")}`, startSeq: i * 20 + 1,
        endMsgid: `m${String(i * 20 + 20).padStart(5, "0")}`, endSeq: i * 20 + 20,
        supersedesBlockId: null, active: true, reaped: false,
        one: JSON.stringify({ text: text.slice(0, 200), count: 20 }),
        full: JSON.stringify({ text, count: 20 }),
        summaryText: `摘要 ${i}:块折叠记录`, effectiveMessageIds: [],
    } as unknown as EgressBlockSnapshot;
}

/** Block appends batched (250/call) — one view replay per batch, not per block. */
function seedBlocks(db: ReturnType<typeof openSqliteDatabase>["db"], S: string, count: number, chars: number): void {
    let seq = 1000;
    for (let i = 0; i < count; i += 250) {
        const ops: EgressBlockOp[] = [];
        for (let k = i; k < Math.min(i + 250, count); k++) ops.push({ type: "I", blockId: `b${k}`, snapshot: blockSnapshotFor(k, chars) });
        egressBlockAppend(db, S, ops, null, seq);
        seq += 250;
    }
}

function ms(t: number): string { return t.toFixed(2); }
function rssMb(): number { return process.memoryUsage().rss / 1024 / 1024; }
function mb(bytes: number): string { return (bytes / 1024 / 1024).toFixed(1); }
function p50(sorted: number[]): number { return sorted[Math.floor(sorted.length / 2)]!; }

function argNum(name: string, dflt: number): number {
    const i = process.argv.indexOf(name);
    return i >= 0 && process.argv[i + 1] ? Number(process.argv[i + 1]) : dflt;
}

// ---------------------------------------------------------------- 1. WRITE

function benchWrite(): void {
    console.log("== 1. WRITE: recording egress turns is untouched by the index ==");
    const TURNS = argNum("--turns", 500);      // 500 appends × 10 msgs = 5k live rows (folded-session shape)
    const BATCH = 10;
    const MSG_CHARS = 800;
    for (const withIndex of [false, true]) {
        const h = openSession(withIndex ? "write-idx" : "write-base");
        try {
            const S = "bench-write";
            if (withIndex) ensureRecallIndex(h.db, S); // empty index tables present
            const times: number[] = [];
            let rid = 1;
            let prev: number | null = null;
            for (let i = 0; i < TURNS; i++) {
                const ops: EgressOp[] = [];
                for (let k = 0; k < BATCH; k++) {
                    const role = (i * BATCH + k) % 2 === 0 ? "user" : "assistant";
                    const msgid = `m${String(rid).padStart(5, "0")}`;
                    ops.push({
                        type: "I", rid, msgid, after: prev, tokens: 200, typeTag: "text",
                        bytes: JSON.stringify({ id: msgid, role, text: filler(i * 31 + k, MSG_CHARS) }), role,
                    } as EgressOp);
                    prev = rid; rid++;
                }
                const t0 = performance.now();
                egressStateAppend(h.db, S, ops, 1_700_000_000_000 + i * 1000);
                times.push(performance.now() - t0);
            }
            times.sort((a, b) => a - b);
            console.log(`   ${withIndex ? "index present" : "no index    "}: ${TURNS * BATCH} msgs × ${MSG_CHARS} chars → p50 ${ms(p50(times))} ms/turn(${BATCH} msgs), p95 ${ms(times[Math.floor(times.length * 0.95)]!)} ms, max ${ms(times[times.length - 1]!)} ms`);
        } finally {
            fs.rmSync(h.dir, { recursive: true, force: true });
        }
    }
}

// ---------------------------------------------------------------- 2+3. QUERY & MEMORY

interface Scale { label: string; msgs: number; blocks: number; chars: number; queries: string[] }

const SCALES: Scale[] = [
    { label: "S (1k msgs, 40 blocks)", msgs: 1000, blocks: 40, chars: 800, queries: ["折叠密钥阿尔法", "召回信标贝塔", "egress replay", "tokenizer"] },
    { label: "M (5k msgs, 200 blocks)", msgs: 5000, blocks: 200, chars: 800, queries: ["折叠密钥阿尔法", "块账本指纹德尔塔", "cache eviction", "session fold"] },
    { label: "L (20k msgs, 800 blocks)", msgs: 20000, blocks: 800, chars: 800, queries: ["折叠密钥阿尔法", "网关暗号伽马", "gateway cache", "benchmark recall"] },
];

function benchQueryAndMemory(): void {
    console.log("\n== 2. QUERY: catch-up build + steady search ==  /  3. MEMORY ==");
    const QRUNS = argNum("--queries", 30);
    for (const scale of SCALES) {
        const h = openSession("query-" + scale.label[0]!);
        try {
            const S = "bench-query";
            const rssBase = rssMb();
            const tSeed0 = performance.now();
            seedFlow(h.db, S, scale.msgs, scale.chars);
            seedBlocks(h.db, S, scale.blocks, 2000);
            const seedMs = performance.now() - tSeed0;
            const dbSize = fs.statSync(h.file).size;

            const tBuild = performance.now();
            ensureRecallIndex(h.db, S);
            const buildMs = performance.now() - tBuild;
            const ftsRows = (h.db.prepare("SELECT COUNT(*) AS n FROM egress_recall_fts WHERE session_id = ?").get(S) as { n: number }).n;
            const idxSize = fs.statSync(h.file).size - dbSize;
            const rssAfterBuild = rssMb();

            const perQuery: number[] = [];
            for (const q of scale.queries) {
                for (let r = 0; r < QRUNS; r++) {
                    const t0 = performance.now();
                    recallSearch(h.db, S, q, 10);
                    perQuery.push(performance.now() - t0);
                }
            }
            perQuery.sort((a, b) => a - b);
            console.log(`   ${scale.label}`);
            console.log(`     seed: ${ms(seedMs)} ms · db ${mb(dbSize)} MB`);
            console.log(`     catch-up build (first search): ${ms(buildMs)} ms · ${ftsRows} index rows · index adds ${mb(idxSize)} MB · RSS ${rssBase.toFixed(0)}→${rssAfterBuild.toFixed(0)} MB`);
            console.log(`     steady search (${QRUNS}/query): p50 ${ms(p50(perQuery))} ms · p95 ${ms(perQuery[Math.floor(perQuery.length * 0.95)]!)} ms · max ${ms(perQuery[perQuery.length - 1]!)} ms`);
        } finally {
            fs.rmSync(h.dir, { recursive: true, force: true });
        }
    }
}

// ---------------------------------------------------------------- recall sanity

function benchRecallSanity(): void {
    console.log("\n== recall sanity at scale (planted-phrase recovery) ==");
    const h = openSession("sanity");
    try {
        const S = "bench-sanity";
        seedFlow(h.db, S, 5000, 800);
        seedBlocks(h.db, S, 200, 2000);
        ensureRecallIndex(h.db, S);
        let found = 0, total = 0;
        for (let i = 13; i < 5000; i += 25) {
            total++;
            const hits: RecallHit[] = recallSearch(h.db, S, targetPhrase(i), 5);
            if (hits.some((x) => x.msgid === `m${String(i + 1).padStart(5, "0")}`)) found++;
        }
        console.log(`   planted-message recall: ${found}/${total} (${(100 * found / total).toFixed(1)}%)`);
        let bFound = 0;
        for (let i = 0; i < 200; i++) {
            const hits: RecallHit[] = recallSearch(h.db, S, targetPhrase(i), 5);
            if (hits.some((x) => x.source === "block" && x.ref === `b${i}`)) bFound++;
        }
        console.log(`   planted-block recall: ${bFound}/200 (${(100 * bFound / 200).toFixed(1)}%)`);
    } finally {
        fs.rmSync(h.dir, { recursive: true, force: true });
    }
}

benchWrite();
benchQueryAndMemory();
benchRecallSanity();
fs.rmSync(hermetic, { recursive: true, force: true });