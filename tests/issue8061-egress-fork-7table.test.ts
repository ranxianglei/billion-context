/**
 * #8061: fork of an egress-on session on a FRESH 7-table store.
 *
 * The regression gate (PR #8055, cell dsh-IR-IR-S1-CB) caught the fork
 * endpoint returning 500 `no such table: messages` for an egress-on session
 * on a store whose legacy group was never created (egressPlane on, no forced
 * full DDL). The throw sits in the fork clone path — `createForkAsync`
 * (shadow.ts) calls `lastLiveSeq` + `cloneSessionRows` (store.ts), both of
 * which read the `messages` table unconditionally.
 *
 * This pins the ACTUAL fork path (forkEgressSnapshot), not just the individual
 * readers: the child must be a faithful egress snapshot (op-log byte-equal,
 * loadable, lineage recorded) on a 7-table store.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = mkdtempSync(join(tmpdir(), "issue8061-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
// egress ON + NO BILI_TEST_FORCE_FULL_DDL → 7-table store, `messages` absent.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.js";
import { getSession, _resetSessionsForTest } from "../src/session.js";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.js";
import type { CoreMessage } from "acp-kernel";

const M = (id: string, text: string, role: string = "user"): CoreMessage => ({ id, role, contentType: "text", text }) as CoreMessage;

test("#8061: forkEgressSnapshot on a fresh 7-table egress store yields a faithful snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "issue8061-"));
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 60000 });
    try {
        const ready = await store.waitForReplicas(5000);
        assert.ok(ready, "unified store ready");
        _setStoreForTest(store);
        _resetSessionsForTest();

        const ustore = store.egressOpLogStore();
        assert.ok(ustore, "egress op-log store reachable");
        assert.equal(ustore.hasLegacyTables(), false, "PRECONDITION: 7-table store (legacy group absent)");

        // --- parent: a resident egress-on session with op-log history ------
        const parent = getSession("parent-eg");
        parent.metadata["egressAuthority"] = true;
        const ops: EgressOpLogStore = {
            egressAppendTurn: (s, o, b, n) => ustore!.egressAppendTurn(s, o, b, n),
            egressStateView: (s) => ustore!.egressStateView(s),
            egressStateViewAt: (s, x) => ustore!.egressStateViewAt(s, x),
            egressStateMaxSeq: (s) => ustore!.egressStateMaxSeq(s),
            egressFlowWalkBack: (s) => ustore!.egressFlowWalkBack(s),
            egressStateTruncateAfter: (s, x) => ustore!.egressStateTruncateAfter(s, x),
        };
        const msgs: CoreMessage[] = [M("m1", "hello world"), M("m2", "hi there", "assistant")];
        const recorded = recordEgressTurn({ store: ops, sessionId: "parent-eg", prev: undefined, conversation: msgs, systemText: "sys", nowMs: 1000 });
        assert.ok(recorded.some((r) => r.msgid === "m1") && recorded.some((r) => r.msgid === "m2"), "m1 and m2 recorded on the parent");
        assert.ok(ustore.egressStateMaxSeq("parent-eg") >= 1, "parent has egress history");

        // --- the fork endpoint path (pre-fix: 500 `no such table: messages`)
        const { childId, opSeq } = await store.forkEgressSnapshot("parent-eg");
        assert.ok(childId.startsWith("fork-"), `child is a fresh id: ${childId}`);
        assert.equal(opSeq, ustore.egressStateMaxSeq("parent-eg"), "opSeq = parent flow high water (fork-to-now)");

        // the child is a faithful egress snapshot: every op-log row byte-equal
        const childView = ustore.egressStateView(childId);
        const parentView = ustore.egressStateView("parent-eg");
        assert.equal(childView.length, parentView.length, "child inherited every egress row");
        assert.deepEqual(
            childView.map((r) => [r.msgid, r.bytes, r.rid]),
            parentView.map((r) => [r.msgid, r.bytes, r.rid]),
            "child egress content is byte-equal to the parent's",
        );

        // the child is loadable and records its derivation
        const child = await store.loadAsync(childId);
        assert.ok(child, "child loads from disk");
        assert.equal(child.metadata["derivedFromSessionId"], "parent-eg", "child records its derivation");
    } finally {
        _resetStoreForTest();
        _resetSessionsForTest();
        store.closeQuietly();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
