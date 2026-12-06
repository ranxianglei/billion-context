/**
 * #8168: a running database must check for corrupt pages, not just at startup.
 *
 * The boot-time scan (sync or background) covers only the file state AT open.
 * Corruption that lands later — the #8168 incident's second writer, a future
 * single-write bug, a hardware bit flip — was invisible to it and, with no
 * runtime recheck, stayed undetected until the next boot (unbounded delay; the
 * incident ran 9 h before a THIRD process's boot scan found it). The fix
 * re-schedules the SAME background quick_check periodically for the store's
 * lifetime. This suite pins that re-schedule in both directions:
 *
 *   1. the recheck FIRES during the store's lifetime (a small store that
 *      booted healthy via the sync scan — exactly the #8168 shape — must still
 *      re-verify, not just large/async stores);
 *   2. the recheck STOPS after close() (no new background check may be
 *      scheduled once the store is closing);
 *   3. BILI_STORAGE_QUICK_CHECK=0 skips the recheck entirely (the opt-out means
 *      no check at all, including runtime rechecks).
 *
 * The check machinery itself (worker / read-only connection / ALARM-only /
 * foreign-writer detection) is the open-time background check, already pinned
 * by tests/storage-integrity-cache.test.ts — this suite only pins the new
 * periodic SCHEDULING.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedStore } from "../src/storage/store.js";
import {
    resetIntegrityCheckStateForTests,
    integrityCheckRunsForTests,
    setIntegritySyncThresholdForTests,
    setIntegrityRecheckIntervalForTests,
} from "../src/storage/integrity-check.js";

function tmpDir(): string {
    return mkdtempSync(join(tmpdir(), "bili-recheck-"));
}

async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((r) => setTimeout(r, 25));
    }
    return predicate();
}

test("a runtime recheck fires during the store's lifetime and stops after close (#8168)", { timeout: 30_000 }, async () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null); // small store → sync boot scan
    setIntegrityRecheckIntervalForTests(40); // 40 ms cadence — no 15-min wait
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        assert.equal(integrityCheckRunsForTests(), 1, "boot ran the sync scan");
        // The periodic recheck must fire during the lifetime: at least one
        // background check scheduled after the boot scan. (Two non-skipped
        // firings: the first schedules a check, a slow scan makes the next
        // firings skip while it is in flight, then the next firing schedules
        // the second — counter 1 → 2 → 3.)
        const fired = await waitFor(() => integrityCheckRunsForTests() >= 3, 10_000);
        assert.ok(fired, "the runtime recheck fired during the store's lifetime");
        store.close();
        const afterClose = integrityCheckRunsForTests();
        // No recheck may be scheduled after close: the counter stays put over
        // several would-be intervals.
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(integrityCheckRunsForTests(), afterClose, "no runtime recheck after close");
    } finally {
        setIntegrityRecheckIntervalForTests(null);
        setIntegritySyncThresholdForTests(null);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("BILI_STORAGE_QUICK_CHECK=0 skips the runtime recheck (#8168)", { timeout: 30_000 }, async () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    setIntegrityRecheckIntervalForTests(40);
    const dir = tmpDir();
    const prev = process.env.BILI_STORAGE_QUICK_CHECK;
    process.env.BILI_STORAGE_QUICK_CHECK = "0";
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        assert.equal(integrityCheckRunsForTests(), 0, "env opt-out ran no boot check");
        store.close();
        const afterClose = integrityCheckRunsForTests();
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(integrityCheckRunsForTests(), afterClose, "no runtime recheck under the opt-out");
    } finally {
        if (prev === undefined) delete process.env.BILI_STORAGE_QUICK_CHECK;
        else process.env.BILI_STORAGE_QUICK_CHECK = prev;
        setIntegrityRecheckIntervalForTests(null);
        setIntegritySyncThresholdForTests(null);
        rmSync(dir, { recursive: true, force: true });
    }
});
