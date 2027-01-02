/**
 * #9842: egressForkAtOpSeq copied the parent's WHOLE egress_usage stream on a
 * point fork (forkOpSeq = W), leaking every usage event after the fork point
 * into the child. Contract (src/storage/egress-usage.ts:20-24):
 *   - fork-to-now (forkOpSeq === null) → copy the WHOLE stream;
 *   - point-fork (forkOpSeq = W) → copy only the at <= watermark prefix, where
 *     the watermark is the fork-point flow row's created_at (same epoch-ms
 *     clock as egress_usage.at; egressResolveForkOpSeq maps time → op_seq).
 * Both directions + idempotent re-fork are asserted here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressForkAtOpSeq } from "../src/storage/egress-block.ts";
import { egressAppendTurn, egressResolveForkOpSeq } from "../src/storage/egress-state.ts";
import { egressUsageAppend, egressUsageRows } from "../src/storage/egress-usage.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-fork-usage-9842-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-fork-usage-9842-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return { db, dir };
}

function close(h: Harness): void {
    h.db.close();
    try {
        fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* leaked temp dir on a Windows runner is harmless */ }
}

function msgI(rid: number) {
    return { type: "I" as const, rid, msgid: `m0000${rid}`, after: rid === 1 ? null : rid - 1, tokens: 2, typeTag: "text", bytes: `body-${rid}` };
}

// Parent fixture: 4 flow turns at created_at 1_000/2_000/3_000/4_000
// (op_seq 1..4) and usage events straddling every boundary.
function seedParent(db: Harness["db"], sid: string): void {
    egressAppendTurn(db, sid, [msgI(1)], 1_000, { baseSeq: 0 });
    egressAppendTurn(db, sid, [msgI(2)], 2_000, { baseSeq: 1 });
    egressAppendTurn(db, sid, [msgI(3)], 3_000, { baseSeq: 2 });
    egressAppendTurn(db, sid, [msgI(4)], 4_000, { baseSeq: 3 });
    egressUsageAppend(db, sid, [
        { type: "S", at: 500, payload: { n: 1 } },
        { type: "F", at: 1_500, payload: { n: 2 } },
        { type: "S", at: 2_000, payload: { n: 3 } },
        { type: "S", at: 2_001, payload: { n: 4 } },
        { type: "S", at: 3_500, payload: { n: 5 } },
        { type: "S", at: 4_500, payload: { n: 6 } },
    ]);
}

const usageAt = (db: Harness["db"], sid: string): number[] => egressUsageRows(db, sid).map((r) => r.at);

test("#9842 point fork copies only the usage prefix at <= the fork-point flow created_at", () => {
    const H = open();
    try {
        const P = "parent-point";
        seedParent(H.db, P);
        // W = 2 → fork-point flow row created_at = 2_000.
        egressForkAtOpSeq(H.db, P, "child-point", 2);
        // at == watermark (2_000) is included; 2_001 (the parent's post-fork
        // tail) is NOT; flow is the op_seq <= 2 prefix.
        assert.deepEqual(usageAt(H.db, "child-point"), [500, 1_500, 2_000]);
        const flowCount = (H.db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get("child-point") as { c: number }).c;
        assert.equal(flowCount, 2);
        // The parent's own stream is untouched by the fork.
        assert.deepEqual(usageAt(H.db, P), [500, 1_500, 2_000, 2_001, 3_500, 4_500]);
        // op_seq is preserved (child keeps the parent's numbering space).
        assert.deepEqual(egressUsageRows(H.db, "child-point").map((r) => r.opSeq), [1, 2, 3]);
    } finally { close(H); }
});

test("#9842 fork-to-now (forkOpSeq=null) still copies the WHOLE usage stream", () => {
    const H = open();
    try {
        const P = "parent-now";
        seedParent(H.db, P);
        egressForkAtOpSeq(H.db, P, "child-now", null);
        assert.deepEqual(usageAt(H.db, "child-now"), [500, 1_500, 2_000, 2_001, 3_500, 4_500]);
    } finally { close(H); }
});

test("#9842 repeated point fork is idempotent and replaces a child's later rows", () => {
    const H = open();
    try {
        const P = "parent-repeat";
        seedParent(H.db, P);
        egressForkAtOpSeq(H.db, P, "child-repeat", 2);
        egressForkAtOpSeq(H.db, P, "child-repeat", 2);
        assert.deepEqual(usageAt(H.db, "child-repeat"), [500, 1_500, 2_000]);
        // The child appends its own post-fork usage; a re-fork replaces the
        // child's stream with the prefix again (no duplicates, no leak).
        egressUsageAppend(H.db, "child-repeat", [{ type: "S", at: 9_000, payload: { n: 99 } }]);
        assert.deepEqual(usageAt(H.db, "child-repeat"), [500, 1_500, 2_000, 9_000]);
        egressForkAtOpSeq(H.db, P, "child-repeat", 2);
        assert.deepEqual(usageAt(H.db, "child-repeat"), [500, 1_500, 2_000]);
    } finally { close(H); }
});

test("#9842 time-anchor fork resolves op_seq then cuts usage at that fork-point clock", () => {
    const H = open();
    try {
        const P = "parent-time";
        seedParent(H.db, P);
        const w = egressResolveForkOpSeq(H.db, P, { time: 2_000 });
        assert.equal(w, 2);
        egressForkAtOpSeq(H.db, P, "child-time", w!);
        assert.deepEqual(usageAt(H.db, "child-time"), [500, 1_500, 2_000]);
    } finally { close(H); }
});

test("#9842 point fork at W=0 (empty flow prefix) inherits no usage", () => {
    const H = open();
    try {
        const P = "parent-zero";
        seedParent(H.db, P);
        // Pre-existing child usage must also be replaced (with nothing).
        egressUsageAppend(H.db, "child-zero", [{ type: "S", at: 50, payload: { n: 7 } }]);
        egressForkAtOpSeq(H.db, P, "child-zero", 0);
        assert.deepEqual(usageAt(H.db, "child-zero"), []);
        assert.deepEqual(usageAt(H.db, P), [500, 1_500, 2_000, 2_001, 3_500, 4_500]);
    } finally { close(H); }
});
