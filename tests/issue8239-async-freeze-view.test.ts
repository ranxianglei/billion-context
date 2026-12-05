/**
 * #8239: the async (network-backend) persistence path must not drift-latch
 * on live-session activity that happens DURING the SQL awaits between plan
 * and verify.
 *
 * enqueueAsyncRecord's view holds LIVE REFERENCES into the in-memory
 * session (toLegacyLike passes them through). Between planIngest and the
 * verify sample there are several awaits (primeIngestTrust, ingestWatermark,
 * probeIngestBoundary, ingestSession); a concurrent request appending tail
 * messages or mutating nested metadata during that window mutated the very
 * view verify compared against the plan-time DB write — a spurious DIGEST
 * DRIFT that cleared the watermark and drift-latched every later save into
 * a full re-ingest (the #8239 backlog). The fix freezes the view with
 * structuredClone before the first await.
 *
 * Test A (the bug): a hook fired inside ingestSession — after the plan is
 * captured, before the write/verify — appends a message through the real
 * append path and mutates nested metadata. With the freeze, verify passes:
 * no drift, no watermark clear, no latch.
 * Test B (the control — equally load-bearing): corrupting the STORED bytes
 * (CAS blob, hash column untouched so the repair path never fires) must
 * STILL trip the verifier. A freeze that also hid real corruption would be
 * a regression, not a fix.
 *
 * Both run over a REAL sqlite backend through UnifiedShadow.fromBackend
 * (sync === null forces record() onto enqueueAsyncRecord — the same serial
 * queue a MySQL backend runs on), same seam as the #5412 suite.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { openBackend } from "../src/storage/backend.ts";
import type { StorageBackend } from "../src/storage/backend.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import type { LegacySessionLike } from "../src/storage/ingest.ts";
import type { CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
// Hermeticity pin, same family as the #4323/#5408/#5412 suites: a developer
// machine with storage.unified in its real config must not leak a tier.
const HERMETIC = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8239-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(HERMETIC, "no-config.json");
delete process.env.BILI_STORAGE_UNIFIED;

function rmBestEffort(p: string): void {
    try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* leaked temp dir on a Windows runner is harmless */
    }
}

function tmpDir(tag: string): string {
    return fs.mkdtempSync(path.join(HERMETIC, `${tag}-`));
}

/** Give the serial backend queue turns so enqueueAsyncRecord drains. */
function settle(ms = 300): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

function msg(i: number, text = `hello ${i}`): CoreMessage {
    return { id: `h_msg${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text } as CoreMessage;
}

function mkLegacy(id: string, lastMessages: LegacySessionLike["lastMessages"]): LegacySessionLike {
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "anthropic" },
        stats: { requests: 1 },
        metadata: {},
        state: {
            blocks: [],
            messageRefs: { byRaw: {}, byRef: {} },
            nextBlockId: 1,
            nextRunId: 1,
        },
        blockContents: new Map(),
        lastMessages,
        lastMessagesFolded: false,
    };
}

/** Wrap a backend so `onIngestSession` fires when ingestSession is ENTERED —
 *  after planIngest has captured the plan (it serializes eagerly), before
 *  the DB write and before the verify sample: exactly the await window in
 *  which live session activity mutates the view. Everything else passes
 *  through untouched (SqliteBackend is a plain class over UnifiedStore; no
 *  identity checks ride on the backend object). */
function delayedIngestBackend(backend: StorageBackend, onIngestSession: () => void): StorageBackend {
    return new Proxy(backend, {
        get(target, prop) {
            if (prop === "ingestSession") {
                return async (...args: Parameters<StorageBackend["ingestSession"]>): Promise<boolean> => {
                    onIngestSession();
                    return target.ingestSession(...args);
                };
            }
            return Reflect.get(target, prop);
        },
    });
}

function latched(shadow: UnifiedShadow, id: string): boolean {
    const sh = shadow as unknown as { driftedSessions?: Set<string> };
    return sh.driftedSessions?.has(id) ?? false;
}

/** Rewrite the CAS blob behind one stored message with DIFFERENT VALID JSON.
 *  The messages row's content_hash column is left untouched, so the store's
 *  repair path (which heals on a hash-COLUMN mismatch) never fires and the
 *  corruption survives every later full ingest. The bytes stay valid JSON
 *  because the verifier JSON.parses row content — non-JSON bytes would crash
 *  the sample into the failure path instead of reporting drift. */
function corruptStoredMessage(dir: string, sessionId: string, seq: number): void {
    const conn = openSqliteDatabase(path.join(dir, "index.db")).db;
    try {
        const row = conn.prepare("SELECT content_hash FROM messages WHERE session_id = ? AND seq = ?").get(sessionId, seq) as { content_hash: string } | undefined;
        assert.ok(row, "the stored message row must exist");
        const blob = conn.prepare("SELECT bytes FROM content WHERE hash = ?").get(row.content_hash) as { bytes: Buffer | Uint8Array } | undefined;
        assert.ok(blob, "the CAS blob must exist");
        const parsed = JSON.parse(Buffer.from(blob.bytes).toString("utf8")) as Record<string, unknown>;
        parsed.text = "corrupted: this row no longer matches the live view";
        const corrupted = Buffer.from(JSON.stringify(parsed), "utf8");
        conn.prepare("UPDATE content SET bytes = ?, byte_len = ? WHERE hash = ?").run(corrupted, corrupted.byteLength, row.content_hash);
    } finally {
        conn.close();
    }
}

test("#8239 A: session activity during the SQL awaits must not fake a DIGEST DRIFT on the async path", async () => {
    const dir = tmpDir("freeze");
    let backend: StorageBackend | null = null;
    try {
        const ids = "8239-freeze";
        const view = mkLegacy(ids, Array.from({ length: 5 }, (_, i) => msg(i)));
        // Nested metadata, the shape live sessions carry (and mutate in place).
        view.metadata.nested = { revision: 1 };
        backend = await openBackend("sqlite", path.join(dir, "index.db"));
        let hookFired = 0;
        const delayed = delayedIngestBackend(backend, () => {
            hookFired++;
            // The REAL append path (in-place push onto the live tail) plus a
            // nested metadata mutation — what a concurrent request does while
            // this save is in flight across its awaits.
            view.lastMessages?.push(msg(99, "concurrent append during await"));
            (view.metadata.nested as Record<string, unknown>).touched = "during-await";
        });
        const shadow = UnifiedShadow.fromBackend("shadow", delayed, (r) => r as LegacySessionLike);
        try {
            shadow.record(view);
            await settle(500);

            assert.equal(hookFired, 1, "the concurrent-activity hook must fire exactly once (one full ingest on the first save)");
            assert.equal(view.lastMessages?.length, 6, "sanity: the hook's append landed on the live view");
            assert.equal(shadow.stats.verifySamples, 1, "the first save takes a verify sample");
            assert.equal(shadow.stats.verifyDrift, 0, "the frozen view must verify clean despite the concurrent mutation — no spurious DIGEST DRIFT");
            assert.equal(shadow.stats.verifyOk, 1, "the verify sample must pass");
            assert.equal(latched(shadow, ids), false, "no drift-latch may be set");
            assert.notEqual(await backend.ingestWatermark(ids), null, "the ingest watermark must survive (never cleared by a phantom drift)");
        } finally {
            shadow.close();
        }
    } finally {
        await backend?.close();
        rmBestEffort(dir);
    }
});

test("#8239 B control: corruption of STORED bytes must still be detected as drift", async () => {
    const dir = tmpDir("corrupt");
    let backend: StorageBackend | null = null;
    try {
        const ids = "8239-corrupt";
        const mkView = (): LegacySessionLike => mkLegacy(ids, Array.from({ length: 5 }, (_, i) => msg(i)));
        backend = await openBackend("sqlite", path.join(dir, "index.db"));
        const shadow = UnifiedShadow.fromBackend("shadow", backend, (r) => r as LegacySessionLike);
        try {
            shadow.record(mkView());
            await settle();
            assert.equal(shadow.stats.verifyOk, 1, "the first sample must verify clean");

            // Corrupt the stored side only — the view stays clean. The hash
            // column is untouched, so no repair fires and the bad bytes are
            // what the next verify sample reads back.
            corruptStoredMessage(dir, ids, 2);

            // Saves 2..20 take the delta/re-anchor or no-op full path with no
            // verify sample; save 21 hits the next sample (every 20th ingest).
            for (let i = 0; i < 20; i++) {
                shadow.record(mkView());
                await settle(60);
            }
            await settle(500);

            assert.ok(shadow.stats.verifyDrift >= 1, "corrupted stored bytes must trip the verifier — the freeze must not hide real corruption");
            assert.equal(latched(shadow, ids), true, "drift must latch the session");
            assert.equal(await backend.ingestWatermark(ids), null, "drift must clear the ingest watermark");
        } finally {
            shadow.close();
        }
    } finally {
        await backend?.close();
        rmBestEffort(dir);
    }
});