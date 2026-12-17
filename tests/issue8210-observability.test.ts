/**
 * #8210 observability — the two "system fails silently" gaps from the field
 * case (persistence dead 12h, sidecar gone with no trace):
 *
 *  (a) ingest-failure escalation: the per-failure log line is deduped to one
 *      warn per distinct message (#5140), so a 3,460-failure persistence death
 *      left exactly ONE warn line. The streak now escalates at named steps
 *      (100 / 1k / 10k / 100k) with an ERROR line, and the status wire carries
 *      `ingestFailures` + `sidecarLastError` so the panel can show the count
 *      and the cause without re-reading the log.
 *
 *  (b) sidecar exit logging: a process that exits WITHOUT going through the
 *      graceful shutdown (event-loop drain, a stray process.exit, a native
 *      engine crash that unwinds the JS stack) previously left NO exit trace.
 *      The `exit` handler is the one place that catches all of those (SIGKILL
 *      cannot log — nothing runs — that is the host's liveness-check problem).
 *
 * Both directions pinned (#3617): the escalation fires at the threshold AND
 * not below it; the exit handler is registered on server start AND removed on
 * close.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import type { Server } from "node:http";
import { defaultConfig } from "acp-kernel";
import { UnifiedShadow, INGEST_FAILURE_ESCALATION_STEPS } from "../src/storage/shadow.ts";
import { setLogCapture } from "../src/logger.ts";
import { storageStatusWire, recordSidecarInstance, _resetStorageRuntimeStatusForTest } from "../src/storage/runtime-status.ts";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { LegacySessionLike } from "../src/storage/ingest.ts";
// Egress plane defaults ON since #8452 (7-table schema, no legacy `messages`;
// any self-generated h_ id fails the egress_flow write). This suite exercises
// #8210 ingest-failure observability, not the egress plane — pin it OFF.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

const HERMETIC = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8210-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(HERMETIC, "no-config.json");
delete process.env.BILI_STORAGE_UNIFIED;
delete process.env.BILI_ENCRYPTION_KEY;

function mkShadow(): UnifiedShadow {
    const dir = fs.mkdtempSync(path.join(HERMETIC, "sh-"));
    const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "shadow" }, (r) => r as LegacySessionLike);
    assert.ok(shadow !== null, "hermetic shadow must open (real sqlite engine present)");
    return shadow;
}

let seq = 0;
function fix(): LegacySessionLike {
    seq++;
    return {
        id: `obs-s${seq}`,
        createdAt: 1_000,
        lastSeen: 2_000 + seq,
        meta: { protocol: "anthropic" },
        stats: { requests: 1 },
        metadata: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        blockContents: new Map<string, string>(),
        lastMessages: [],
        lastMessagesFolded: false,
    } as unknown as LegacySessionLike;
}

// Fault seam on the verify leg's read-back (same shape as the #5140 test):
// record()'s ingest runs for real, then getBlocks throws the exact engine
// error text — the throw travels the same catch as a genuine sqlite failure
// and reaches noteIngestFailure without stubbing the store itself.
type SyncLike = { getBlocks: (id: string, opts?: { limit: number; offset?: number }) => unknown[] };
function installFault(shadow: UnifiedShadow, message: string): () => void {
    const sync = (shadow as unknown as { sync: SyncLike }).sync;
    const orig = sync.getBlocks;
    sync.getBlocks = () => { throw new Error(message); };
    return () => { sync.getBlocks = orig; };
}

const MALFORMED = "SQLITE_CORRUPT: database disk image is malformed";

test("ingestFailures getter tracks the consecutive-failure streak and resets on success", () => {
    const shadow = mkShadow();
    try {
        assert.equal(shadow.ingestFailures, 0, "fresh sidecar has no failures");
        const off = installFault(shadow, MALFORMED);
        for (let i = 0; i < 3; i++) shadow.record(fix());
        off();
        assert.equal(shadow.ingestFailures, 3, "three consecutive failures");
        const before = shadow.stats.ingests;
        shadow.record(fix());
        assert.ok(shadow.stats.ingests > before, "healthy save after the cause clears");
        assert.equal(shadow.ingestFailures, 0, "streak resets to zero on a successful save");
    } finally {
        shadow.close();
    }
});

test("escalation ERROR fires at the first step and NOT below it (#8210)", () => {
    const shadow = mkShadow();
    const lines: string[] = [];
    setLogCapture((level, msg) => { if (level === "error") lines.push(msg); });
    const firstStep = INGEST_FAILURE_ESCALATION_STEPS[0];
    try {
        // firstStep - 1 failures: below the first escalation step — no ERROR line.
        const off = installFault(shadow, MALFORMED);
        for (let i = 0; i < firstStep - 1; i++) shadow.record(fix());
        assert.equal(lines.filter((l) => /CONSECUTIVE ingest failures/.test(l)).length, 0, `${firstStep - 1} failures: no escalation yet`);
        // The firstStep-th failure: exactly at the first step — one ERROR line.
        shadow.record(fix());
        const escalation = lines.filter((l) => /CONSECUTIVE ingest failures/.test(l));
        assert.equal(escalation.length, 1, `${firstStep}th failure escalates exactly once`);
        assert.match(escalation[0], new RegExp(`${firstStep} CONSECUTIVE ingest failures`), "names the streak count");
        off();
    } finally {
        setLogCapture(null);
        shadow.close();
    }
});

test("status wire carries ingestFailures + sidecarLastError (#8210)", () => {
    _resetStorageRuntimeStatusForTest();
    const shadow = mkShadow();
    try {
        recordSidecarInstance(shadow);
        const off = installFault(shadow, MALFORMED);
        for (let i = 0; i < 2; i++) shadow.record(fix());
        off();
        const wire = storageStatusWire();
        assert.equal(wire.ingestFailures, 2, "wire carries the streak count");
        assert.equal(typeof wire.sidecarLastError, "string", "wire carries the latest failure detail");
        assert.match(wire.sidecarLastError ?? "", /malformed|CORRUPT|disk image/, "detail names the cause");
    } finally {
        _resetStorageRuntimeStatusForTest();
        shadow.close();
    }
});

test("sidecar exit handler logs on every non-SIGKILL exit and is removed on close (#8210)", async () => {
    const before = process.listenerCount("exit");
    const lines: string[] = [];
    setLogCapture((level, msg) => { if (level === "info") lines.push(msg); });
    const server = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1:9", routes: {},
        modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
        compress: { injectTool: false, injectNudge: false }, promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session", log: true, debug: false, passthrough: false,
        autoUpdate: false, mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    try {
        await once(server, "listening");
        assert.equal(process.listenerCount("exit"), before + 1, "exit handler registered on server start");
        // Emit the exit event (does NOT actually exit the process): the
        // handler must log a final line naming the exit code.
        process.emit("exit", 0);
        const exitLines = lines.filter((l) => /process exiting/.test(l));
        assert.equal(exitLines.length, 1, "exit handler logged exactly one line");
        assert.match(exitLines[0], /code 0/, "names the exit code");
    } finally {
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
        }
        assert.equal(process.listenerCount("exit"), before, "exit handler removed on close");
        setLogCapture(null);
    }
});
