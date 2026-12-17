/**
 * #8781 follow-up (review round): the writeFlowOps identity guards.
 *
 * egress_flow records HOST/client ids or the server-issued "" sentinel (the rid
 * IS the identity for idless rows — buildEgressViewRows demotes both the h_
 * content-hash root AND the r<rid> server root to ""). A self-minted id
 * reaching the msgid COLUMN means that demotion was skipped — a regression, not
 * a legal write. writeFlowOps fails the WHOLE request (EgressIdentityFaultError,
 * nothing recorded) for BOTH namespaces:
 *   - h_<16hex>  (kernel deriveMessageId mint — a fingerprint, not an identity)
 *   - r<rid>     (#8781 server-issued row identity — must demote to "")
 *
 * The r<rid> leg shipped in #8832 with NO direct test (the #8832 test header
 * claimed coverage it did not have). This pins it, in both directions: it fires
 * on an r<rid> msgid, and it does NOT fire on a legal client id (nor on the
 * part form r<rid>#pN, which buildEgressViewRows never lets reach the column).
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
    EgressIdentityFaultError,
    EGRESS_H_ROOT_RE,
    EGRESS_R_ROOT_RE,
    type EgressOp,
} from "../src/storage/egress-state.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-writeflow-guard-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-writeflow-guard-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    return { db, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

function flowCount(db: Harness["db"], sid: string): number {
    return (db.prepare(`SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?`).get(sid) as { c: number }).c;
}

const insOp = (msgid: string): EgressOp => ({
    type: "I",
    msgid,
    rid: 1,
    after: null,
    tokens: 3,
    typeTag: "text",
    bytes: "a",
});

test("writeFlowOps r<rid> guard: a server-issued r<rid> msgid fails the whole write and records nothing (#8781)", () => {
    const H = open();
    try {
        const S = "sess-r-guard";
        assert.throws(
            () => egressAppendTurn(H.db, S, [insOp("r5")], 1_000, { baseSeq: 0 }),
            (err: unknown) => err instanceof EgressIdentityFaultError && /server-issued row id r5/.test((err as Error).message),
            "an r<rid> in the msgid column is a skipped demotion → EgressIdentityFaultError",
        );
        assert.equal(flowCount(H.db, S), 0, "nothing was recorded — the transaction rolled back");
    } finally {
        close(H);
    }
});

test("writeFlowOps guards do NOT fire on a legal client id (negative control)", () => {
    const H = open();
    try {
        const S = "sess-r-guard-control";
        const view = egressAppendTurn(H.db, S, [insOp("client-1")], 1_000, { baseSeq: 0 });
        assert.equal(flowCount(H.db, S), 1, "a legal client msgid writes normally");
        assert.equal(view.length, 1);
        assert.equal(view[0].msgid, "client-1");
    } finally {
        close(H);
    }
});

test("writeFlowOps h_ guard still fires (the sibling defense is intact)", () => {
    const H = open();
    try {
        const S = "sess-h-guard";
        assert.throws(
            () => egressAppendTurn(H.db, S, [insOp("h_0123456789abcdef")], 1_000, { baseSeq: 0 }),
            (err: unknown) => err instanceof EgressIdentityFaultError && /content-hash id/.test((err as Error).message),
            "an h_ fingerprint in the msgid column → EgressIdentityFaultError",
        );
        assert.equal(flowCount(H.db, S), 0, "nothing was recorded");
    } finally {
        close(H);
    }
});

test("EGRESS_R_ROOT_RE pins the server-issued namespace: r<rid> only, rid >= 1, no part form", () => {
    // matches: r followed by a digit >= 1 (the rid space starts at 1; 0 is the SYSTEM sentinel)
    assert.ok(EGRESS_R_ROOT_RE.test("r1"));
    assert.ok(EGRESS_R_ROOT_RE.test("r5"));
    assert.ok(EGRESS_R_ROOT_RE.test("r9999999"));
    // r0 is the SYSTEM sentinel's number, never a message rid → not the root form
    assert.ok(!EGRESS_R_ROOT_RE.test("r0"));
    // bare / non-numeric / wrong-case prefixes are not server ids
    assert.ok(!EGRESS_R_ROOT_RE.test("r"));
    assert.ok(!EGRESS_R_ROOT_RE.test("rx"));
    assert.ok(!EGRESS_R_ROOT_RE.test("R5"));
    assert.ok(!EGRESS_R_ROOT_RE.test("hr5"));
    // the #pN part form never rides the column as a whole (buildEgressViewRows
    // demotes the ELEMENT, the ordinal lives in part_num) — so it must NOT match
    assert.ok(!EGRESS_R_ROOT_RE.test("r5#p1"));
    // the h_ root is the sibling namespace (pinned here so the two stay distinct)
    assert.ok(EGRESS_H_ROOT_RE.test("h_0123456789abcdef"));
    assert.ok(!EGRESS_H_ROOT_RE.test("r5"));
    assert.ok(!EGRESS_R_ROOT_RE.test("h_0123456789abcdef"));
});

test("writeFlowOps guards do NOT fire on the \"\" idless sentinel (negative control)", () => {
    const H = open();
    try {
        const S = "sess-idless-sentinel";
        const view = egressAppendTurn(H.db, S, [insOp("")], 1_000, { baseSeq: 0 });
        assert.equal(flowCount(H.db, S), 1, "the \"\" idless sentinel writes normally — for idless rows the rid IS the identity");
        assert.equal(view[0].msgid, "");
    } finally {
        close(H);
    }
});
