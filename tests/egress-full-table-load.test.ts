/**
 * #9127 (streaming rewrite) forcing-function guard: the full-table-load
 * assertions are the remediation contract — every full egress-table read was
 * replaced by a paged / point-query reader (egressStateView keyset pages,
 * egressStateAtPaged, egressMaterializeStatePaged, egressFlowWalkBackPaged,
 * egressBlockReplayPaged), and the original entries must STAY red: a
 * regression that rewires a caller into a full-table load must keep failing
 * loudly here instead of sneaking the old behavior back. Owner ruling #9130:
 * do not "fix" the red by reverting — this test pins that the assertions
 * still throw, and it must never be deleted or loosened.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    egressMaterializeState,
    egressStateAt,
    egressFlowWalkBack,
    egressStateAtPaged,
    egressMaterializeStatePaged,
    egressFlowWalkBackPaged,
    EgressFullTableLoadError,
} from "../src/storage/egress-state.ts";
import { egressBlockReplay, egressBlockReplayPaged } from "../src/storage/egress-block.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-full-table-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-full-table-"));
const { db } = openSqliteDatabase(path.join(dir, "index.db"));
migrateSchema(db);
const S = "sess-full-table-guard";

const isFullTable = (e: unknown) => e instanceof EgressFullTableLoadError;

test("#9127 forcing function: the full-table-load assertions still throw", () => {
    assert.throws(() => egressStateAt(db, S, Number.MAX_SAFE_INTEGER), isFullTable,
        "egressStateAt must stay red — the paged replacement is egressStateAtPaged");
    assert.throws(() => egressMaterializeState(db, S, [], 1), isFullTable,
        "egressMaterializeState must stay red — the paged replacement is egressMaterializeStatePaged");
    assert.throws(() => egressFlowWalkBack(db, S), isFullTable,
        "egressFlowWalkBack must stay red — the paged replacement is egressFlowWalkBackPaged");
    assert.throws(() => egressBlockReplay(db, S, 1), isFullTable,
        "egressBlockReplay must stay red — the paged replacement is egressBlockReplayPaged");
});

test("#9127: the paged replacements run clean on an empty session", () => {
    assert.deepEqual(egressStateAtPaged(db, S, Number.MAX_SAFE_INTEGER), []);
    assert.equal(egressFlowWalkBackPaged(db, S), null);
    assert.equal(egressMaterializeStatePaged(db, S, [], 1), 0);
    const r = egressBlockReplayPaged(db, S, 5);
    assert.equal(r.blocks.size, 0);
    assert.equal(r.kstate, null);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
