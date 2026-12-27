/**
 * #8061 (KDD #25 read-path contract): forking an egress-on session on a
 * FRESH egress-plane store — the 7-table shape, where the legacy `messages`
 * table does not exist — must succeed with an empty messages projection, not
 * 500 on `no such table: messages`.
 *
 * The fork chain (persist.forkEgressSnapshot → shadow.createForkAsync) used
 * to hit unguarded `messages` reads (store.lastLiveSeq, store.cloneSessionRows)
 * that threw the better-sqlite3 exception straight out of the fork path. The
 * egress op log is the content authority for egress-on sessions, so the
 * legacy row copy degrades to a no-op on a 7-table instance and the fork
 * copies the egress tables wholesale instead.
 *
 * Pinned here: egress plane ON, fresh DB (7 tables, no `messages`), an
 * egress-on parent carrying egress content — the fork succeeds, the child is
 * loadable, and its egress content is byte-equal to the parent's.
 */

process.env.BILI_PERSIST_ZSTD = "0";
// The CI storage baseline (tests/preload-storage-baseline.mjs) pins
// BILI_STORAGE_UNIFIED=shadow; this suite needs the unified store OPEN in full
// mode for the egress op-log store, so pin it explicitly (relying on the
// production "full" default passes locally but breaks on the CI baseline —
// the #4011 lesson).
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
// Deliberately NO BILI_TEST_FORCE_FULL_DDL — the production 7-table shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { getSession, _resetSessionsForTest, peekSession } from "../src/session.js";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.js";
import type { CoreMessage } from "acp-kernel";

const M = (id: string, text: string, role: string = "user"): CoreMessage => ({ id, role, contentType: "text", text }) as CoreMessage;

test("#8061: fork an egress-on session on a fresh 7-table egress store — succeeds with an empty messages projection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-egress-fork-7table-"));
    test.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 60000 });
    try {
        const ready = await store.waitForReplicas(5000);
        assert.ok(ready, "unified store ready");
        _setStoreForTest(store);
        _resetSessionsForTest();

        // sanity: the store is a fresh egress instance — the legacy group
        // (messages, content, …) is ABSENT (the 7-table shape).
        const ustore = store.egressOpLogStore();
        assert.ok(ustore, "egress op-log store reachable");
        assert.equal(ustore.hasLegacyTables(), false, "fresh egress store has no legacy tables (the 7-table shape)");

        // --- parent: a RESIDENT egress-on session ----------------------------
        // getSession registers the session into the live map (the resident
        // probe that forkEgressSnapshot's peekSession reads). On a 7-table
        // store the unified leg is frozen (egressProjectionFrozen), so the
        // session's content authority is the egress op log, not the unified
        // store — the parent is resident purely via the live map.
        const parent = getSession("parent-eg");
        parent.metadata["egressAuthority"] = true;
        // Two markers, two outcomes (assertions below):
        //  1. metadata — deep-copied by forkEgressSnapshot, survives reload.
        //     Proves "copied at fork time (snapshot, not alias)".
        //  2. an in-memory kstate constant (terminalStreak) — does NOT survive.
        //     #9151 moved the bounded kernel kstate constants (terminalStreak,
        //     nudge, stats, …) onto session_ext "kstate:constants", written only
        //     at FOLD time; this session is never folded, so there is no
        //     kstate:constants row and the child reloads with the default. This is
        //     a known limitation of an egress-on fork (the egress CONTENT authority
        //     — the op log — survives and is asserted below); not something this
        //     test fixes.
        parent.metadata["kstateMarker"] = 7;
        parent.state.terminalStreak = 7;
        assert.equal(peekSession("parent-eg"), parent, "parent is resident in the live map");

        // give the parent egress CONTENT (the content authority it will hand over)
        const ops: EgressOpLogStore = {
            egressAppendTurn: (s, o, b, n) => ustore!.egressAppendTurn(s, o, b, n),
            egressStateView: (s) => ustore!.egressStateView(s),
            egressStateMaxSeq: (s) => ustore!.egressStateMaxSeq(s),
        };
        const msgs: CoreMessage[] = [M("m1", "hello world"), M("m2", "hi there", "assistant")];
        const recorded = recordEgressTurn({ store: ops, sessionId: "parent-eg", prev: undefined, conversation: msgs, systemText: "sys", nowMs: 1000 });
        // the view carries the system row too; assert the two message rows are present
        assert.ok(recorded.some((r) => r.msgid === "m1") && recorded.some((r) => r.msgid === "m2"), "m1 and m2 recorded on the parent");
        const parentHighWater = ustore.egressStateMaxSeq("parent-eg");
        assert.ok(parentHighWater >= 1, "parent has egress history");

        // --- fork to now (the operation that used to 500) --------------------
        const { childId, opSeq } = await store.forkEgressSnapshot("parent-eg");
        assert.ok(childId.startsWith("fork-"), `child is a fresh id: ${childId}`);
        assert.equal(opSeq, parentHighWater, "opSeq = parent high water (fork-to-now)");
        assert.equal(peekSession(childId), undefined, "the child is NOT registered resident (it is a persisted snapshot)");

        // the child is loadable and its egress content is byte-equal to the parent's
        const child = await store.loadAsync(childId);
        assert.ok(child, "child loads from disk");
        const childView = ustore.egressStateView(childId);
        const parentView = ustore.egressStateView("parent-eg");
        assert.equal(childView.length, parentView.length, "child inherited every egress row");
        assert.deepEqual(
            childView.map((r) => [r.msgid, r.bytes, r.rid]),
            parentView.map((r) => [r.msgid, r.bytes, r.rid]),
            "child egress content is byte-equal to the parent's",
        );
        // (1) metadata marker: COPIED at fork time. Prove it is a snapshot, not an
        // alias: mutate the parent AFTER the fork — the child must keep the value
        // it captured (a shared reference would leak the mutation).
        parent.metadata["kstateMarker"] = 99;
        assert.equal(child.metadata["kstateMarker"], 7, "child marker is a fork-time snapshot, not an alias (post-fork parent mutation does not leak)");
        // (2) in-memory kstate constant: NOT persisted. #9151 keeps kstate
        // constants in session_ext "kstate:constants" (fold-time only); an unfolded
        // session has none, so the child reloads with the default and the
        // in-memory terminalStreak=7 is lost.
        assert.notEqual(child.state.terminalStreak, 7, "in-memory kstate is not persisted through an unfolded fork (#9151: kstate constants live in session_ext, written at fold time)");
        // and the child points back at its origin
        assert.equal(child.metadata["derivedFromSessionId"], "parent-eg", "child records its derivation");
    } finally {
        store.closeQuietly();
        _resetSessionsForTest();
    }
});
