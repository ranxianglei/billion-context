import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * #8631 core guard: a FULL-LIST pin may hand the ledger a msg_id it already
 * holds. When the live rows under that id speak for a DIFFERENT (role, kind)
 * identity than this turn's core, pinning would append a second LIVE row for
 * one msg_id (ingest keys on (session_id, msg_id, content_hash)) and split the
 * identity — decompress / fold coverage / fork lineage then join on a single
 * id and see two messages. The guard therefore DEGRADES the whole field to
 * content-derived ids (never a partial pin, never a 400).
 *
 * Driven through runStage0 (the production seam) + the real SessionStore, not
 * the helper in isolation: the ordering (cohort → validation → screen → pin)
 * is exactly what this regression pins down.
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
process.env.BILI_CONFIG_FILE = join(mkdtempSync(join(tmpdir(), "bili-8631-cfg-")), "no-config.json");

import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { runStage0 } from "../src/snapshot/stage0.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

interface Probe {
    sid: string;
    dir: string;
    store: SessionStore;
    db: ReturnType<typeof openSqliteDatabase>["db"];
    logs: string[];
    run(incoming: BiliMessage[], ids: string[]): ReturnType<typeof runStage0>;
    close(): void;
}

/** One message shape for the kernel wire: contentType drives the ledger
 *  kind, wireIndex drives the wire-element form when present. */
function msg(id: string, role: "user" | "assistant", text: string, wireIndex?: number): BiliMessage {
    return { id, role, contentType: "text", wireIndex, content: [{ type: "text", text }] } as unknown as BiliMessage;
}

/** Persist a turn with the given host ids (writeNow keeps CoreMessage ids as
 *  the ledger msg_id — the #4491/#5825 pin contract), then hand the test its
 *  own read handle so it can poison a row the way an old split turn did. */
async function probe(seeded: BiliMessage[]): Promise<Probe> {
    const dir = mkdtempSync(join(tmpdir(), "bili-8631-guard-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    const sid = "s8631-guard";
    const session = {
        id: sid,
        meta: { protocol: "anthropic" },
        stats: {} as Record<string, unknown>,
        metadata: {} as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
    session.state.messageRefs = assignRefs(seeded as never, { existing: emptyRefMap(), nextIndex: 0 }).map;
    await store.writeNow({
        ...session,
        lastMessages: seeded as never,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
        contentStore: undefined,
    } as never);
    const db = openSqliteDatabase(join(dir, "index.db")).db;
    const logs: string[] = [];
    return {
        sid,
        dir,
        store,
        db,
        logs,
        run(incoming, ids) {
            return runStage0({
                sessionId: sid,
                lane: "openai",
                msgs: incoming as unknown as BiliMessage[],
                incomingMsgIds: ids,
                incomingSeqs: null,
                pluginMode: true,
                log: (level: string, m: string) => { logs.push(`${level}: ${m}`); },
            } as never);
        },
        close() {
            // _resetStoreForTest() closes the singleton (which also owns the
            // unified handle) — a second closeQuietly here would double-close.
            try { db.close(); } catch { /* shared handle may be gone */ }
            _resetStoreForTest();
            try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* tmpdir */ }
        },
    };
}

void test("#8631: reused id claimed by a different (role, kind) degrades the whole field", async () => {
    const p = await probe([msg("host-id-A", "user", "alpha"), msg("host-id-X", "user", "beta")]);
    try {
        // The host now says host-id-X is an ASSISTANT message; the ledger has
        // it as user/text. Pinning would split host-id-X across two messages.
        const r = p.run(
            [msg("host-id-A", "user", "alpha2"), msg("host-id-X", "assistant", "beta2")],
            ["host-id-A", "host-id-X"],
        );
        assert.equal(r.cohortRan, true, "the full-form cohort still runs (identity is read, not skipped)");
        assert.equal(r.pinned, null, "the pin is refused as a whole — never a partial pin");
        assert.equal(r.pinMode, "full", "the response still asks for the full list next turn");
        const warn = p.logs.filter((l) => l.includes("pin claim conflict"));
        assert.equal(warn.length, 1, "exactly one degrade warning");
        assert.match(warn[0]!, /host-id-X/, "the warning names the offending id");
        assert.match(warn[0]!, /#8631/, "the warning carries the issue reference");
        // Degrade, not repair: the ledger keeps its live rows untouched.
        const rows = p.db.prepare("SELECT seq, msg_id, role, kind FROM messages ORDER BY seq").all() as { msg_id: string; role: string }[];
        assert.deepEqual(rows.map((x) => `${x.msg_id}/${x.role}`), ["host-id-A/user", "host-id-X/user"]);
    } finally {
        p.close();
    }
});

void test("#8631: a same-identity reuse (same role + kind) still pins", async () => {
    const p = await probe([msg("host-id-A", "user", "alpha"), msg("host-id-X", "user", "beta")]);
    try {
        const r = p.run([msg("host-id-A", "user", "alpha2"), msg("host-id-X", "user", "beta2")], ["host-id-A", "host-id-X"]);
        assert.ok(r.pinned !== null, "same identity is a legal repeat — the pin applies");
        assert.deepEqual(r.pinned!.map((m) => m.id), ["host-id-A", "host-id-X"]);
        assert.equal(p.logs.filter((l) => l.includes("pin claim conflict")).length, 0);
    } finally {
        p.close();
    }
});

void test("#8631: fresh ids on an empty claim map pin as before", async () => {
    const p = await probe([msg("host-id-A", "user", "alpha"), msg("host-id-X", "user", "beta")]);
    try {
        const r = p.run([msg("fresh-1", "user", "gamma"), msg("fresh-2", "assistant", "delta")], ["fresh-1", "fresh-2"]);
        assert.ok(r.pinned !== null, "an id the ledger does not hold is free");
        assert.deepEqual(r.pinned!.map((m) => m.id), ["fresh-1", "fresh-2"]);
    } finally {
        p.close();
    }
});

void test("#8631: legacy kind \"message\" matches on role alone (old installs keep their pin)", async () => {
    const p = await probe([msg("host-id-A", "user", "alpha"), msg("host-id-X", "user", "beta")]);
    try {
        // Pre-split rows have no contentType; the guard must not punish them.
        p.db.prepare("UPDATE messages SET kind = 'message' WHERE msg_id = 'host-id-X'").run();
        const r = p.run([msg("host-id-A", "user", "alpha2"), msg("host-id-X", "user", "beta2")], ["host-id-A", "host-id-X"]);
        assert.ok(r.pinned !== null, "legacy row matches on role — pin applies");
        assert.equal(p.logs.filter((l) => l.includes("pin claim conflict")).length, 0);
    } finally {
        p.close();
    }
});

void test("#8631 wire-element form: a conflicting HEAD core degrades the whole field", async () => {
    const p = await probe([msg("wire-head", "user", "one"), msg("wire-two", "user", "two")]);
    try {
        // Three cores in two wire elements: heads are cores 0 and 2. The host
        // stamps wire-head on core 0, but the ledger holds wire-head as a user
        // message while core 0 here is assistant — the wire-form screen must
        // use the HEAD core of each group (the applyWireMsgIdPin convention).
        const incoming = [
            msg("wire-head", "assistant", "one2", 0),
            msg("wire-head-sib", "assistant", "one2b", 0),
            msg("wire-two", "user", "two2", 1),
        ];
        const r = p.run(incoming, ["wire-head", "wire-two"]);
        assert.equal(r.pinned, null);
        assert.equal(r.pinMode, "full");
        const warn = p.logs.filter((l) => l.includes("pin claim conflict"));
        assert.equal(warn.length, 1);
        assert.match(warn[0]!, /wire-head/);
    } finally {
        p.close();
    }
});
