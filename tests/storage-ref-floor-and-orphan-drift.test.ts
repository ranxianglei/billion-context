import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore } from "../src/persist.ts";
import {
    createSession,
    REF_FLOOR_RAW_ID,
    reserveRefsThrough,
    resetSessionCompression,
} from "../src/session.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

function rmBestEffort(p: string): void {
    try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* Windows best-effort cleanup */
    }
}

test("bili:ref-floor sentinel never leaks into messageRefs.byRef on cold load or triggers [diverged: state; state: messageRefs]", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-ref-floor-drift-"));
    try {
        const session = createSession("01a29d6a-ref-floor-repro");
        session.meta.protocol = "responses";
        session.state.messageRefs.byRaw["h_live_1"] = "m06324";
        session.state.messageRefs.byRef["m06324"] = "h_live_1";
        // Simulate pre-compaction high-water floor pin (`ord: 0` or arbitrary key order):
        // `byRaw["bili:ref-floor"] = "m06323"` with NO `byRef["m06323"]` entry.
        session.state.messageRefs = {
            byRaw: {
                [REF_FLOOR_RAW_ID]: "m06323",
                h_live_1: "m06324",
            },
            byRef: {
                m06324: "h_live_1",
            },
        };
        session.lastMessages = [
            { id: "h_live_1", role: "user", contentType: "text", text: "post-compaction turn" },
        ];
        session.lastMessagesFolded = false;

        // Also test reserveRefsThrough raising the floor above existing refs.
        assert.equal(reserveRefsThrough(session, 6400), true);
        assert.equal(session.state.messageRefs.byRaw[REF_FLOOR_RAW_ID], "m06400");
        assert.equal(session.state.messageRefs.byRef["m06400"], undefined);

        const store = new SessionStore({ dir, debounceMs: 1, enabled: true });
        try {
            await store.writeNow(session);
            const shadow = (store as unknown as {
                shadow?: { stats: { verifySamples: number; verifyOk: number; verifyDrift: number } };
            }).shadow;
            assert.ok(shadow, "unified shadow sidecar must be open");
            assert.equal(shadow.stats.verifySamples, 1, "first ingest runs sampled parity verification");
            assert.equal(shadow.stats.verifyDrift, 0, "bili:ref-floor must NOT trigger [diverged: state; state: messageRefs]");
            assert.equal(shadow.stats.verifyOk, 1);
        } finally {
            store.cancelAll();
            store.closeQuietly();
        }

        const reader = new SessionStore({ dir, debounceMs: 1, enabled: true });
        try {
            const loaded = reader.loadSync(session.id, { protocol: "responses" });
            assert.ok(loaded, "cold load from unified store must succeed");
            assert.equal(loaded.state.messageRefs.byRaw[REF_FLOOR_RAW_ID], "m06400");
            assert.equal(
                loaded.state.messageRefs.byRef["m06400"],
                undefined,
                "cold load must never map m06400 -> bili:ref-floor in byRef",
            );
            assert.equal(loaded.state.messageRefs.byRef["m06324"], "h_live_1");
        } finally {
            reader.cancelAll();
            reader.closeQuietly();
        }
    } finally {
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgress;
        rmBestEffort(dir);
    }
});

test("orphan_blocks journal: trimmed resident blockContents do not trigger [diverged: blockContents] and resetSessionCompression sweeps stale pre-rebase orphans", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-orphan-drift-"));
    try {
        const session = createSession("01a26791-orphan-drift-repro");
        session.meta.protocol = "responses";
        session.state.nextBlockId = 4;
        session.state.blocks = [
            {
                blockId: "b1",
                runId: "r1",
                tier: 1,
                summary: "summary b1 " + "x".repeat(60),
                directMessageIds: ["h_m1"],
                effectiveMessageIds: ["h_m1"],
                directBlockIds: [],
                compressedTokens: 1200,
                createdAt: 1000,
                survivedCount: 0,
                generation: "young" as never,
                active: true,
            },
        ];
        session.blockContents.set("b1", { one: null, full: { text: "b1 original", count: 1 } });
        // Reaped orphan b3 (#2695 shape): present in blockContents, absent from state.blocks.
        session.blockContents.set("b3", { one: null, full: { text: "b3 reaped original", count: 1 } });
        session.state.messageRefs = {
            byRaw: { h_m1: "m00001", h_m2: "m00002" },
            byRef: { m00001: "h_m1", m00002: "h_m2" },
        };
        session.lastMessages = [
            { id: "h_m1", role: "user", contentType: "text", text: "m1" },
            { id: "h_m2", role: "assistant", contentType: "text", text: "m2" },
        ];
        session.lastMessagesFolded = false;

        const store = new SessionStore({ dir, debounceMs: 1, enabled: true });
        try {
            // Save 1 (sampled: count=1): persists b3 into orphan_blocks.
            await store.writeNow(session);
            const shadow = (store as unknown as {
                shadow?: { stats: { verifySamples: number; verifyOk: number; verifyDrift: number } };
            }).shadow!;
            assert.equal(shadow.stats.verifyDrift, 0, "initial orphan save must verify clean");

            // Simulate LazyBlockContents / memory trim dropping b3 from live resident map
            // while orphan_blocks retains b3 per #4242/#6785 merge contract.
            session.blockContents.delete("b3");
            for (let i = 2; i <= 21; i++) {
                session.stats.requests = i;
                await store.writeNow(session);
            }
            assert.equal(shadow.stats.verifySamples, 2, "21st save runs second sampled verification");
            assert.equal(
                shadow.stats.verifyDrift,
                0,
                "retained orphan_blocks entry trimmed from resident blockContents must NOT fire [diverged: blockContents]",
            );

            // Now simulate full native compaction rebase (`resetSessionCompression` + `reserveRefsThrough`),
            // restarting block numbering from b1 in the new generation.
            resetSessionCompression(session);
            reserveRefsThrough(session, 78417);
            session.state.nextBlockId = 2;
            session.state.blocks = [
                {
                    blockId: "b1",
                    runId: "r_new",
                    tier: 1,
                    summary: "post-rebase b1 " + "y".repeat(60),
                    directMessageIds: ["h_post_1"],
                    effectiveMessageIds: ["h_post_1"],
                    directBlockIds: [],
                    compressedTokens: 900,
                    createdAt: 5000,
                    survivedCount: 0,
                    generation: "young" as never,
                    active: true,
                },
            ];
            session.blockContents.set("b1", { one: null, full: { text: "post-rebase b1 original", count: 1 } });
            session.state.messageRefs.byRaw["h_post_1"] = "m78418";
            session.state.messageRefs.byRef["m78418"] = "h_post_1";
            session.lastMessages = [
                { id: "h_post_1", role: "user", contentType: "text", text: "post-rebase turn" },
            ];

            for (let i = 22; i <= 41; i++) {
                session.stats.requests = i;
                await store.writeNow(session);
            }
            assert.equal(shadow.stats.verifySamples, 3, "41st save runs third sampled verification");
            assert.equal(shadow.stats.verifyDrift, 0, "post-rebase sampled verification must report 0 drift");
        } finally {
            store.cancelAll();
            store.closeQuietly();
        }

        // Verify SQLite orphan_blocks table no longer retains pre-rebase generation's b3.
        const { db } = openSqliteDatabase(path.join(dir, "index.db"));
        try {
            const orphans = db.prepare("SELECT block_id FROM orphan_blocks WHERE session_id = ?").all(session.id) as { block_id: string }[];
            assert.deepEqual(orphans, [], "resetSessionCompression must sweep stale pre-rebase orphan_blocks rows");
        } finally {
            db.close();
        }
    } finally {
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgress;
        rmBestEffort(dir);
    }
});
