/** #9843: on a 7-table (egress) store, webSummaryRows() counts egress_state
 *  rows for the web list's `egressRecords` (isEmptyStub checks it). The
 *  subquery excluded only the system head row ('egress-system'), so the
 *  second head row added by #9801 (EGRESS_TOOLS_MSGID='egress-tools', rid -1)
 *  was counted as a real message — a session with head rows and no messages
 *  looked non-empty. Pin both directions: head rows alone → 0; a real message
 *  row → 1.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "eg9843-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import { UnifiedStore } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { EGRESS_SYSTEM_MSGID, EGRESS_TOOLS_MSGID, EGRESS_TOOLS_RID } from "../src/storage/egress-state.ts";

test("#9843: 7-table webSummaryRows excludes both egress head rows from egressRecords", () => {
    const dir = mkdtempSync(join(tmpdir(), "eg9843-"));
    const dbPath = join(dir, "index.db");
    const store = UnifiedStore.open(dbPath, undefined, { legacyTables: false });
    const { db } = openSqliteDatabase(dbPath);
    try {
        assert.equal(store.hasLegacyTables(), false, "7-table instance (no legacy group)");
        const sid = "eg9843-head-only";
        const now = 1_000_000;
        store.ensureEgressIdentity({
            sessionId: sid, parentSessionId: null, protocol: "openai", label: "cli",
            title: "eg9843 title", hostTitle: null, namespace: "proxy", origin: null,
            createdAt: now, updatedAt: now, metaJson: "{}", metadataJson: "{}",
        });
        const ins = db.prepare(
            `INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at)
             VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        ins.run(sid, 0, EGRESS_SYSTEM_MSGID, 0, 1, 10, "system", "req", "system", now, null, "{}", "sys", 3);
        ins.run(sid, EGRESS_TOOLS_RID, EGRESS_TOOLS_MSGID, 1, 2, 10, "tools", "req", null, now, null, "{}", "[]", 2);

        const headOnly = store.webSummaryRows().find((r) => r.sessionId === sid);
        assert.ok(headOnly, "the session is listed");
        assert.equal(headOnly!.egressRecords, 0, "head rows alone must not count as egress records (#9843)");
        const probeHeadOnly = store.webListProbes().find((r) => r.sessionId === sid);
        assert.ok(probeHeadOnly, "the session is listed in the probe projection");
        assert.equal(probeHeadOnly!.egressRecords, 0, "probe head rows alone must not count as egress records (#9843)");

        ins.run(sid, 1, "r1", 2, 3, 10, "text", "req", "user", now, null, "{}", "hello", 5);
        const withMessage = store.webSummaryRows().find((r) => r.sessionId === sid);
        assert.ok(withMessage, "the session is still listed");
        assert.equal(withMessage!.egressRecords, 1, "a real message row counts once");
        const probeWithMessage = store.webListProbes().find((r) => r.sessionId === sid);
        assert.ok(probeWithMessage, "the session is still listed in the probe projection");
        assert.equal(probeWithMessage!.egressRecords, 1, "a real message row counts once in the probe projection");
    } finally {
        try { store.close(); } catch { /* shutdown */ }
        try { db.close(); } catch { /* shutdown */ }
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
