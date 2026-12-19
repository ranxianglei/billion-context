/**
 * Egress-plane lexical recall (#8379 family — "egress 模式下文本召回").
 *
 * Contract pinned here:
 *   - CJK bigram segmentation (the 2-char-word fix trigram cannot make):
 *     overlapping bigrams for CJK runs, whole lowercase tokens for ASCII,
 *     single chars for one-char runs;
 *   - flow messages are recalled from egress_flow I rows (system rows never
 *     indexed), blocks from egress_block_state payload.full;
 *   - tool rows are down-weighted, so a user/assistant hit outranks a tool
 *     hit of identical text (bm25 tie → weight decides);
 *   - ensureRecallIndex is idempotent (re-running never duplicates) and
 *     incremental for the message plane (new flow rows are picked up);
 *   - an unknown session degrades to an empty list, never throws.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressStateAppend, type EgressOp } from "../src/storage/egress-state.ts";
import { egressBlockAppend, type EgressBlockOp, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { segWords, recallSearch, type RecallHit } from "../src/storage/egress-recall.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-recall-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-recall-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return { db, dir };
}

function close(h: Harness): void {
    h.db.close();
    try {
        fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* leaked temp dir is harmless */ }
}

/** A flow I op carrying a JSON core with `.text` (what buildEgressViewRows stores). */
function flowMsg(rid: number, msgid: string, after: number | null, role: string, typeTag: string, text: string): EgressOp {
    return {
        type: "I",
        rid,
        msgid,
        after,
        tokens: Math.max(1, Math.ceil(text.length / 4)),
        typeTag,
        bytes: JSON.stringify({ id: msgid, role, text }),
        role,
    } as EgressOp;
}

/** A minimal block snapshot whose `full` carries the indexed text. */
function blockSnapshot(text: string, summaryText: string): EgressBlockSnapshot {
    return {
        tier: 1,
        startMsgid: null,
        startSeq: 1,
        endMsgid: null,
        endSeq: 3,
        supersedesBlockId: null,
        active: true,
        reaped: false,
        one: null,
        full: JSON.stringify({ text, count: 3 }),
        summaryText,
        effectiveMessageIds: ["m1", "m2", "m3"],
    };
}

function recall(h: Harness, S: string, query: string, limit = 8): RecallHit[] {
    return recallSearch(h.db, S, query, limit);
}

test("segWords: CJK bigrams, ASCII tokens, single chars", () => {
    assert.deepEqual(segWords("倒排索引"), ["倒排", "排索", "索引"]);
    assert.deepEqual(segWords("世界"), ["世界"]);
    assert.deepEqual(segWords("网"), ["网"]);
    assert.deepEqual(segWords("BM25"), ["bm25"]);
    assert.deepEqual(segWords("hello 世界"), ["hello", "世界"]);
    assert.deepEqual(segWords(""), []);
    // mixed: ASCII word + CJK run
    assert.deepEqual(segWords("建立倒排索引"), ["建立", "立倒", "倒排", "排索", "索引"]);
});

test("flow messages are recalled by Chinese bigram; system rows excluded", () => {
    const h = open();
    try {
        const S = "s-flow";
        const ops: EgressOp[] = [
            // system row: bytes is a bare (non-JSON) string — must never be indexed
            { type: "I", rid: 1, msgid: "__system__", after: null, tokens: 10, typeTag: "system", bytes: "You are a helpful assistant.", role: "system" } as EgressOp,
            flowMsg(2, "m2", 1, "user", "text", "用户问倒排索引应该怎么建"),
            flowMsg(3, "m3", 2, "assistant", "text", "倒排索引把文档切成词项再建表"),
        ];
        egressStateAppend(h.db, S, ops, 1000);
        const hits = recall(h, S, "倒排索引");
        assert.ok(hits.length >= 2, `expected ≥2 hits, got ${hits.length}`);
        for (const hit of hits) {
            assert.equal(hit.source, "flow");
            assert.notEqual(hit.mtype, "system", "system rows must never be recalled");
        }
        const msgids = hits.map((x) => x.msgid);
        assert.ok(msgids.includes("m2") && msgids.includes("m3"));
    } finally {
        close(h);
    }
});

test("2-char CJK words that trigram drops are recalled", () => {
    const h = open();
    try {
        const S = "s-2char";
        egressStateAppend(h.db, S, [flowMsg(1, "m1", null, "user", "text", "网关配置在哪个文件")], 1000);
        const hits = recall(h, S, "网关");
        assert.equal(hits.length, 1);
        assert.equal(hits[0]!.msgid, "m1");
        // a second 2-char word, embedded in a longer sentence
        egressStateAppend(h.db, S, [flowMsg(2, "m2", 1, "user", "text", "这是一段关于缓存淘汰的说明")], 2000);
        const single = recall(h, S, "缓存");
        assert.ok(single.some((x) => x.msgid === "m2"));
    } finally {
        close(h);
    }
});

test("tool rows are down-weighted below an identical-text user row", () => {
    const h = open();
    try {
        const S = "s-weight";
        const text = "倒排索引召回测试";
        egressStateAppend(h.db, S, [
            flowMsg(1, "m-user", null, "user", "text", text),
            flowMsg(2, "m-tool", 1, "tool", "tool", text),
        ], 1000);
        const hits = recall(h, S, "倒排索引");
        const userIdx = hits.findIndex((x) => x.msgid === "m-user");
        const toolIdx = hits.findIndex((x) => x.msgid === "m-tool");
        assert.ok(userIdx >= 0 && toolIdx >= 0, `both rows must be recalled: ${hits.map((x) => x.msgid).join(",")}`);
        assert.ok(userIdx < toolIdx, `user row must outrank the identical tool row (got user@${userIdx}, tool@${toolIdx})`);
    } finally {
        close(h);
    }
});

test("block payloads are recalled with source=block", () => {
    const h = open();
    try {
        const S = "s-block";
        const ops: EgressBlockOp[] = [
            { type: "I", blockId: "b1", snapshot: blockSnapshot("这里记录了向量检索的完整推导过程", "摘要：向量检索推导") },
        ];
        egressBlockAppend(h.db, S, ops, null, 1000);
        const hits = recall(h, S, "向量检索");
        assert.equal(hits.length, 1);
        assert.equal(hits[0]!.source, "block");
        assert.equal(hits[0]!.ref, "b1");
        assert.ok(hits[0]!.preview.includes("向量检索"));
    } finally {
        close(h);
    }
});

test("ensureRecallIndex is idempotent (no duplicate rows on re-run)", () => {
    const h = open();
    try {
        const S = "s-idem";
        egressStateAppend(h.db, S, [flowMsg(1, "m1", null, "user", "text", "幂等性测试文本")], 1000);
        egressBlockAppend(h.db, S, [{ type: "I", blockId: "b1", snapshot: blockSnapshot("幂等性测试块", "摘要") }], null, 1000);
        recall(h, S, "幂等性"); // first build
        const before = (h.db.prepare(`SELECT COUNT(*) AS n FROM egress_recall_fts WHERE session_id = ?`).get(S) as { n: number }).n;
        recall(h, S, "幂等性"); // re-run (block seq unchanged → no rebuild; flow seq unchanged → no delta)
        recall(h, S, "幂等性");
        const after = (h.db.prepare(`SELECT COUNT(*) AS n FROM egress_recall_fts WHERE session_id = ?`).get(S) as { n: number }).n;
        assert.equal(after, before, "re-running must not duplicate index rows");
        assert.ok(before > 0);
    } finally {
        close(h);
    }
});

test("new flow rows are picked up incrementally", () => {
    const h = open();
    try {
        const S = "s-inc";
        egressStateAppend(h.db, S, [flowMsg(1, "m1", null, "user", "text", "第一条消息讲分词")], 1000);
        assert.ok(recall(h, S, "分词").some((x) => x.msgid === "m1"));
        egressStateAppend(h.db, S, [flowMsg(2, "m2", 1, "user", "text", "第二条消息讲召回")], 2000);
        const hits = recall(h, S, "召回");
        assert.ok(hits.some((x) => x.msgid === "m2"), "the newly appended flow row must be recalled");
    } finally {
        close(h);
    }
});

test("unknown session degrades to an empty list, never throws", () => {
    const h = open();
    try {
        const hits = recall(h, "no-such-session", "任何东西");
        assert.deepEqual(hits, []);
    } finally {
        close(h);
    }
});