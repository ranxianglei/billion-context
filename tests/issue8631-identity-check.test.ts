import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UnifiedStore } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { parseArgs } from "../src/cli.ts";
import { runSessionsCommand } from "../src/storage-maintenance.ts";

/**
 * #8631 self-check surface: `bili sessions identity-check` reports LIVE msg_ids
 * the ledger bound to more than one (role, kind) identity (the split that
 * decompress / fold coverage / fork lineage reads join on id alone), and exits
 * 1 on any finding. Read-only — the command never repairs (the pin guard blocks
 * NEW splits; existing ones need an operator decision).
 *
 * The fixture writes messages rows directly (same helper style as the
 * fork-clone refcount test): a split identity is only expressible at the row
 * level, not through planIngest (which mints a fresh row per (session, hash)).
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_CONFIG_FILE = path.join(
    mkdtempSync(path.join(tmpdir(), "bili-8631-identity-")),
    "no-config.json",
);

interface Fixture {
    dir: string;
    close(): void;
}

interface MsgSeed {
    sessionId: string;
    seq: number;
    msgId: string;
    role: string;
    kind: string;
    hash: string;
    retiredAt?: number | null;
}

function seed(label: string, rows: MsgSeed[]): Fixture {
    const dir = mkdtempSync(path.join(tmpdir(), `bili-8631-identity-${label}-`));
    const dbPath = path.join(dir, "index.db");
    const store = UnifiedStore.open(dbPath);
    const raw = openSqliteDatabase(dbPath);
    const q = raw.db as unknown as { prepare(sql: string): { run(...a: unknown[]): unknown }; close?(): void };
    // messages.content_hash references content(hash) and messages.session_id
    // references sessions — neither parent row exists yet, so seed both first.
    const insertSession = q.prepare("INSERT OR IGNORE INTO sessions (session_id, created_at, updated_at) VALUES (?, 1000, 2000)");
    for (const r of rows) insertSession.run(r.sessionId);
    const insertContent = q.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, bytes) VALUES (?, 1, 1, 'x')");
    for (const r of rows) insertContent.run(r.hash);
    const insert = q.prepare(
        "INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, '', ?)",
    );
    for (const r of rows) insert.run(r.sessionId, r.seq, r.msgId, r.seq, r.role, r.kind, r.hash, r.retiredAt ?? null);
    return {
        dir,
        close() {
            try { store.close(); } catch { /* already closed */ }
            try { q.close?.(); } catch { /* no-op */ }
            rmSync(dir, { recursive: true, force: true });
        },
    };
}

function read(dir: string): ReturnType<UnifiedStore["identityClaimCollisions"]> {
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    try {
        return store.identityClaimCollisions();
    } finally {
        store.close();
    }
}

const SID = "s8631";

/** Two DIFFERENT messages sharing one msg_id: the exact #8631 split. */
function splitRows(): MsgSeed[] {
    return [
        { sessionId: SID, seq: 1, msgId: "shared-id", role: "user", kind: "text", hash: "h-user" },
        { sessionId: SID, seq: 2, msgId: "shared-id", role: "assistant", kind: "text", hash: "h-assistant" },
    ];
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

void test("#8631 read: one msg_id, two roles => one finding naming both identities", () => {
    const f = seed("split", splitRows());
    try {
        const findings = read(f.dir);
        assert.ok(findings !== null);
        assert.equal(findings!.length, 1);
        const hit = findings![0]!;
        assert.equal(hit.sessionId, SID);
        assert.equal(hit.msgId, "shared-id");
        assert.equal(hit.rows, 2);
        assert.deepEqual(hit.roles, ["assistant", "user"]);
        assert.deepEqual(hit.kinds, ["text"]);
        assert.equal(hit.firstSeq, 1);
    } finally {
        f.close();
    }
});

void test("#8631 read: a retired row is excluded (a reconciled split reads clean)", () => {
    const rows = splitRows();
    rows[1]!.retiredAt = 2_000;
    const f = seed("retired", rows);
    try {
        assert.deepEqual(read(f.dir), []);
    } finally {
        f.close();
    }
});

void test("#8631 read: same (role, kind) repeated rows are a legal repeat, not a split", () => {
    const f = seed("repeat", [
        { sessionId: SID, seq: 1, msgId: "repeat-id", role: "user", kind: "text", hash: "h-a" },
        { sessionId: SID, seq: 2, msgId: "repeat-id", role: "user", kind: "text", hash: "h-b" },
    ]);
    try {
        assert.deepEqual(read(f.dir), []);
    } finally {
        f.close();
    }
});

void test("#8631 read: same role, different non-legacy kinds also split", () => {
    const f = seed("kinds", [
        { sessionId: SID, seq: 1, msgId: "kind-id", role: "assistant", kind: "text", hash: "h-text" },
        { sessionId: SID, seq: 2, msgId: "kind-id", role: "assistant", kind: "reasoning", hash: "h-reasoning" },
    ]);
    try {
        const findings = read(f.dir);
        assert.equal(findings!.length, 1);
        assert.deepEqual(findings![0]!.roles, ["assistant"]);
        assert.deepEqual(findings![0]!.kinds, ["reasoning", "text"]);
    } finally {
        f.close();
    }
});

void test("#8631 read: legacy kind \"message\" alone does not split (pre-split wildcard)", () => {
    const f = seed("legacy", [
        { sessionId: SID, seq: 1, msgId: "legacy-id", role: "user", kind: "message", hash: "h-legacy" },
        { sessionId: SID, seq: 2, msgId: "legacy-id", role: "user", kind: "text", hash: "h-text" },
    ]);
    try {
        assert.deepEqual(read(f.dir), []);
    } finally {
        f.close();
    }
});

void test("#8631 CLI: parseArgs accepts sessions identity-check [--json]", () => {
    const p = parseArgs(["sessions", "identity-check", "--json"]);
    assert.equal(p.command, "sessions");
    assert.equal(p.sessionsSub, "identity-check");
    assert.equal(p.jsonOutput, true);
});

void test("#8631 CLI: clean ledger => exit 0, ok:true", async () => {
    const f = seed("cli-clean", [{ sessionId: SID, seq: 1, msgId: "only-id", role: "user", kind: "text", hash: "h-only" }]);
    try {
        const r = await runSessionsCommand({ sub: "identity-check", json: true, dir: f.dir });
        assert.equal(r.code, 0);
        const data = JSON.parse(r.text) as { ok: boolean; findings: unknown[] };
        assert.equal(data.ok, true);
        assert.deepEqual(data.findings, []);
    } finally {
        f.close();
    }
});

void test("#8631 CLI: split ledger => exit 1 with the finding in JSON", async () => {
    const f = seed("cli-split", splitRows());
    try {
        const r = await runSessionsCommand({ sub: "identity-check", json: true, dir: f.dir });
        assert.equal(r.code, 1);
        const data = JSON.parse(r.text) as { ok: boolean; findings: Array<{ msgId: string; roles: string[] }> };
        assert.equal(data.ok, false);
        assert.equal(data.findings.length, 1);
        assert.equal(data.findings[0]!.msgId, "shared-id");
        assert.deepEqual(data.findings[0]!.roles, ["assistant", "user"]);
    } finally {
        f.close();
    }
});

void test("#8631 read: the same id under two DIFFERENT sessions is not a split", () => {
    // Same live id under TWO DIFFERENT sessions: the scan is per (session, msg_id),
    // so two sessions reusing an id is not a split — covered here as a non-finding
    // that also proves the GROUP BY carries session_id.
    const rows = clone(splitRows());
    rows[1]!.sessionId = "s8631-other";
    const f = seed("sessions", rows);
    try {
        assert.deepEqual(read(f.dir), []);
    } finally {
        f.close();
    }
});
