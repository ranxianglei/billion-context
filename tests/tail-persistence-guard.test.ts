import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { acquireInFlight, getSession, markDirty, releaseInFlight, snapshotMessages } from "../src/session.js";
import type { UnifiedStore } from "../src/storage/store.js";

process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_STORAGE_JSON_WRITER = "off";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

test("TailPersistenceGuard defers mid-turn markDirty while folded and flushes full raw tail once snapshotMessages restores it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-tail-guard-"));
    const ss = new SessionStore({ enabled: true, dir });
    _setStoreForTest(ss);
    try {
        const s = getSession("tail-guard-sess");
        const rawTurn1: CoreMessage[] = Array.from({ length: 10 }, (_, i) => ({
            id: `raw-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `turn1-msg-${i}`,
        }));
        snapshotMessages(s, rawTurn1);
        ss.ingestRowsNow(s);

        // Simulate inter-turn foldResidentTail replacing lastMessages with a 2-msg folded shadow
        s.lastMessages = rawTurn1.slice(-2);
        s.lastMessagesFolded = true;

        // Turn 2 begins: inFlight > 0 and mid-turn metadata mutation calls markDirty before snapshotMessages
        acquireInFlight(s);
        markDirty(s);
        await new Promise((r) => setImmediate(r));
        await new Promise((r) => setTimeout(r, 20));

        const store = (ss as unknown as { shadow?: { sync?: UnifiedStore } }).shadow?.sync;
        const tailBeforeSnap = store?.tailSeqs(s.id);
        assert.ok(
            tailBeforeSnap && tailBeforeSnap.length === 10,
            `expected raw tailSeqs length 10 preserved during mid-turn folded markDirty, got ${tailBeforeSnap?.length}`,
        );

        const rawTurn2: CoreMessage[] = [
            ...rawTurn1,
            { id: "raw-10", role: "user", contentType: "text", text: "turn2-user" },
            { id: "raw-11", role: "assistant", contentType: "text", text: "turn2-asst" },
        ];
        snapshotMessages(s, rawTurn2);
        releaseInFlight(s);
        await new Promise((r) => setTimeout(r, 30));

        const tailAfterSnap = store?.tailSeqs(s.id);
        assert.equal(tailAfterSnap?.length, 12, "deferred save must land full 12-msg raw tail after snapshotMessages");
    } finally {
        (ss as unknown as { shadow?: { close?: () => void } }).shadow?.close?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("TailPersistenceGuard flushes deferred metadata save on releaseInFlight when early-exit skips snapshotMessages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-tail-guard-early-"));
    const ss = new SessionStore({ enabled: true, dir });
    _setStoreForTest(ss);
    try {
        const s = getSession("tail-guard-early-exit");
        const rawTurn1: CoreMessage[] = Array.from({ length: 4 }, (_, i) => ({
            id: `early-${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `early-msg-${i}`,
        }));
        snapshotMessages(s, rawTurn1);
        ss.ingestRowsNow(s);

        s.lastMessages = rawTurn1.slice(-1);
        s.lastMessagesFolded = true;
        acquireInFlight(s);
        s.metadata.earlyExitMarker = "persisted-after-release";
        markDirty(s);

        // Still deferred while inFlight > 0
        await new Promise((r) => setTimeout(r, 20));
        releaseInFlight(s);
        await new Promise((r) => setTimeout(r, 30));

        const reloaded = ss.loadSync(s.id);
        assert.equal(reloaded?.metadata.earlyExitMarker, "persisted-after-release");
    } finally {
        (ss as unknown as { shadow?: { close?: () => void } }).shadow?.close?.();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
