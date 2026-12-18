import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { hydrateHandoffJson, prepareHandoffMetadata, splitHandoffStashes } from "../src/storage/handoff-stashes.js";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.js";
import { UnifiedStore } from "../src/storage/store.js";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "legacy";
process.env.BILI_CONFIG_FILE = path.join(mkdtempSync(path.join(os.tmpdir(), "hs-pin-")), "missing.json");

function session(id: string, metadata: Record<string, unknown>, requests = 1): LegacySessionLike {
    return {
        id, createdAt: 1_000, lastSeen: 2_000 + requests, meta: { protocol: "openai" }, stats: { requests }, metadata,
        state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(),
        lastMessages: [{ id: "message-1", role: "user", contentType: "text", text: "retained history" }],
    } as LegacySessionLike;
}

test("splitHandoffStashes separates only the two known metadata roots", () => {
    const reply = { msgId: "m9", content: "reply".repeat(100), nested: { ok: true } };
    const response = { status: 200, body: { text: "turn-final response" } };
    const original = { protocol: "openai", handoffReply: reply, extra: { handoffReply: "not a root" }, handoffResponse: response };
    const split = splitHandoffStashes(JSON.stringify(original));
    assert.equal(split.parsed, true);
    assert.deepEqual(split.stashes, [
        { field: "handoffReply", valueJson: JSON.stringify(reply) },
        { field: "handoffResponse", valueJson: JSON.stringify(response) },
    ]);
    assert.deepEqual(JSON.parse(split.metadataJson), { protocol: "openai", extra: { handoffReply: "not a root" } });
    assert.deepEqual(JSON.parse(hydrateHandoffJson(split.metadataJson, split.stashes)), original);

    const plain = '{"protocol":"openai"}';
    assert.deepEqual(splitHandoffStashes(plain), { metadataJson: plain, stashes: [], parsed: true });
    const quotedValue = JSON.stringify({ note: 'mentions "handoffReply" in prose' });
    assert.deepEqual(splitHandoffStashes(quotedValue), { metadataJson: quotedValue, stashes: [], parsed: true });
    assert.deepEqual(splitHandoffStashes("null"), { metadataJson: "null", stashes: [], parsed: true });
    assert.deepEqual(splitHandoffStashes('["handoffReply"]'), { metadataJson: '["handoffReply"]', stashes: [], parsed: false });
    const malformed = '{"handoffReply":';
    assert.deepEqual(splitHandoffStashes(malformed), { metadataJson: malformed, stashes: [], parsed: false });
});

test("SQLite keeps turn-final handoff roots off the hot sessions row and hydrates every reader", (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "bili-handoff-stashes-"));
    const dbPath = path.join(root, "index.db");
    let store: UnifiedStore | undefined;
    let raw: ReturnType<typeof openSqliteDatabase> | undefined;
    t.after(() => {
        raw?.db.close();
        store?.close();
        rmSync(root, { recursive: true, force: true });
    });
    store = UnifiedStore.open(dbPath, "node:sqlite");
    raw = openSqliteDatabase(dbPath, "node:sqlite");
    const id = "handoff-session";
    const reply = { msgId: "m-handoff", content: "封存的回复".repeat(40_000) };
    const response = { status: 200, body: { content: "turn-final".repeat(30_000) } };
    const metadata = { protocol: "openai", custom: { enabled: true }, handoffReply: reply, handoffResponse: response };
    const rawSession = () => raw!.db.prepare("SELECT metadata_json AS metadataJson, stats_json AS statsJson FROM sessions WHERE session_id = ?").get(id) as { metadataJson: string; statsJson: string };
    const rawStashes = () => (raw!.db.prepare("SELECT field, value_json AS valueJson FROM handoff_stashes WHERE session_id = ? ORDER BY field").all(id) as { field: string; valueJson: string }[])
        .map((r) => ({ field: r.field, valueJson: r.valueJson }));

    store.ingestSession(planIngest(session(id, metadata)));
    assert.deepEqual(JSON.parse(rawSession().metadataJson), { protocol: "openai", custom: { enabled: true } });
    assert.deepEqual(rawStashes(), [
        { field: "handoffReply", valueJson: JSON.stringify(reply) },
        { field: "handoffResponse", valueJson: JSON.stringify(response) },
    ]);
    const hydrated = () => JSON.parse(store!.getMetadataJson(id)!) as Record<string, unknown>;
    assert.deepEqual(hydrated(), metadata);
    assert.deepEqual(JSON.parse(store.getSessionRow(id)!.metadataJson), metadata);
    assert.deepEqual(JSON.parse(store.webSummaryRows().find((r) => r.sessionId === id)!.metadataJson), metadata);
    const footprint = store.sessionStorageStats(id);
    assert.equal(footprint.rows.handoffStashes, 2);
    assert.ok(Buffer.byteLength(rawSession().metadataJson) < 1_024, "only the small hot metadata bag stays in the sessions row");
    // The public footprint remains a logical, user-facing total: moving bytes
    // off-row must not make storage stats under-report the stash's cost.
    assert.ok(footprint.inlineBytes >= Buffer.byteLength(JSON.stringify(reply)) + Buffer.byteLength(JSON.stringify(response)));

    // A changing stats_json re-ingest rewrites the small hot columns but must
    // not issue an UPDATE for the unchanged (possibly multi-MB) stash rows.
    raw.db.exec("CREATE TRIGGER no_unchanged_stash_update BEFORE UPDATE ON handoff_stashes WHEN OLD.value_json = NEW.value_json BEGIN SELECT RAISE(ABORT, 'unchanged handoff stash was rewritten'); END");
    store.ingestSession(planIngest(session(id, metadata, 2)));
    assert.equal(JSON.parse(rawSession().statsJson).requests, 2);
    assert.deepEqual(hydrated(), metadata);
    raw.db.exec("DROP TRIGGER no_unchanged_stash_update");

    // A replacement metadata bag updates, adds and drops roots independently.
    raw.db.exec("CREATE TRIGGER no_unchanged_stash_update BEFORE UPDATE ON handoff_stashes WHEN OLD.value_json = NEW.value_json BEGIN SELECT RAISE(ABORT, 'unchanged handoff stash was rewritten'); END");
    const newReply = { msgId: "m-next", content: "next turn's reply" };
    const nextMetadata = { custom: { enabled: false }, handoffReply: newReply };
    store.ingestSession(planIngest(session(id, nextMetadata, 3)));
    raw.db.exec("DROP TRIGGER no_unchanged_stash_update");
    assert.deepEqual(rawStashes(), [{ field: "handoffReply", valueJson: JSON.stringify(newReply) }]);
    assert.deepEqual(hydrated(), nextMetadata);

    // Metadata without either root replaces the bag: nothing stale survives.
    const cleared = { custom: { enabled: true } };
    store.ingestSession(planIngest(session(id, cleared, 4)));
    assert.deepEqual(rawStashes(), []);
    assert.deepEqual(JSON.parse(rawSession().metadataJson), cleared);
    assert.deepEqual(hydrated(), cleared);
    assert.equal(store.sessionStorageStats(id).rows.handoffStashes, 0);
});

test("archive, restore, re-ingest and delete preserve the off-row handoff representation", (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "bili-handoff-archive-"));
    const dbPath = path.join(root, "index.db");
    const archiveDir = path.join(root, "archive");
    let store: UnifiedStore | undefined;
    let raw: ReturnType<typeof openSqliteDatabase> | undefined;
    t.after(() => {
        raw?.db.close();
        store?.close();
        rmSync(root, { recursive: true, force: true });
    });
    store = UnifiedStore.open(dbPath, "node:sqlite");
    raw = openSqliteDatabase(dbPath, "node:sqlite");
    const id = "handoff-archive";
    const metadata = {
        protocol: "openai",
        handoffReply: { msgId: "m1", content: "archive me".repeat(10_000) },
        handoffResponse: { status: 200, text: "also archive me" },
    };
    const rawSession = () => raw!.db.prepare("SELECT status, metadata_json AS metadataJson FROM sessions WHERE session_id = ?").get(id) as { status: string; metadataJson: string };
    const stashCount = () => (raw!.db.prepare("SELECT COUNT(*) AS n FROM handoff_stashes WHERE session_id = ?").get(id) as { n: number }).n;

    store.ingestSession(planIngest(session(id, metadata)));
    const archived = store.archiveSession(id, { archiveDir });
    assert.equal(archived.ok, true);
    assert.equal(rawSession().status, "archived");
    assert.equal(stashCount(), 0);
    assert.deepEqual(JSON.parse(rawSession().metadataJson), metadata, "archive tombstone keeps the reader-facing metadata inline");
    assert.deepEqual(JSON.parse(store.getSessionRow(id)!.metadataJson), metadata);
    const dump = JSON.parse(readFileSync(archived.exportPath!, "utf8")) as { session: { metadataJson: string } };
    assert.deepEqual(JSON.parse(dump.session.metadataJson), metadata);

    assert.deepEqual(store.restoreArchived(id, { archiveDir }), { ok: true });
    assert.equal(rawSession().status, "active");
    assert.equal(stashCount(), 0);
    assert.deepEqual(JSON.parse(store.getMetadataJson(id)!), metadata);
    assert.deepEqual(JSON.parse(rawSession().metadataJson), metadata);

    // The next ordinary ingest moves an inline (old-format/restored) bag back
    // out of the hot row, after which archive/restore work in steady state.
    assert.equal(store.ingestSession(planIngest(session(id, metadata, 2))), true);
    assert.equal(stashCount(), 2);
    assert.deepEqual(JSON.parse(store.getSessionRow(id)!.metadataJson), metadata);
    assert.equal(store.archiveSession(id, { archiveDir }).ok, true);
    assert.deepEqual(store.restoreArchived(id, { archiveDir }), { ok: true });
    store.ingestSession(planIngest(session(id, metadata, 3)));
    assert.equal(stashCount(), 2);

    store.deleteSession(id);
    assert.equal(stashCount(), 0);
    assert.equal(store.getMetadataJson(id), null);
});


test("lazy full metadata matches JSON.stringify and hydration overlays side rows as text", () => {
    const reply = { msgId: "m1", content: "quote \" slash \\ newline\n unicode 海🌊", nested: { a: [1, 2, null] } };
    const response = { status: 200, body: { text: "turn response" } };
    const metadata = { protocol: "openai", handoffReply: reply, custom: { handoffResponse: "not a root" }, handoffResponse: response };
    const prepared = prepareHandoffMetadata(metadata);
    assert.equal(prepared.handoffSplit.parsed, true);
    assert.deepEqual(JSON.parse(prepared.handoffSplit.metadataJson), { protocol: "openai", custom: { handoffResponse: "not a root" } });
    assert.equal(prepared.getFullMetadataJson(), JSON.stringify(metadata));
    assert.equal(JSON.stringify(metadata), prepared.getFullMetadataJson());

    const hydrated = hydrateHandoffJson(prepared.handoffSplit.metadataJson, prepared.handoffSplit.stashes);
    const readerFacing = { protocol: "openai", custom: { handoffResponse: "not a root" }, handoffReply: reply, handoffResponse: response };
    assert.equal(hydrated, JSON.stringify(readerFacing), "text overlay matches attach-then-stringify: stripped keys first, stashes appended");
    assert.deepEqual(JSON.parse(hydrated), metadata);

    // Whitespace in a legacy root is normalized by the small root parse;
    // the side value text is already canonical JSON from the planner.
    assert.equal(
        JSON.parse(hydrateHandoffJson('{ "protocol" : "openai" }', prepared.handoffSplit.stashes)).protocol,
        "openai",
    );
    assert.deepEqual(JSON.parse(hydrateHandoffJson("{}", prepared.handoffSplit.stashes)), { handoffReply: reply, handoffResponse: response });
    assert.equal(hydrateHandoffJson("not json", prepared.handoffSplit.stashes), "not json");
    assert.deepEqual(JSON.parse(hydrateHandoffJson("{}", [{ field: "unknown", valueJson: "1" }])), {});

    // Post-plan metadataJson assignment invalidates the precomputed split so
    // SQLite stores the caller's replacement rather than the old stashes.
    const plan = planIngest(session("lazy-plan", metadata, 1));
    assert.equal(plan.session.metadataJson, JSON.stringify(metadata));
    plan.session.metadataJson = JSON.stringify({ protocol: "openai", handoffReply: { msgId: "replaced" } });
    assert.equal(plan.handoffSplit, undefined);
});

test("the bounded stash cache observes external commits and rolled-back writes", (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "bili-handoff-cache-"));
    const dbPath = path.join(root, "index.db");
    let store: UnifiedStore | undefined;
    let raw: ReturnType<typeof openSqliteDatabase> | undefined;
    t.after(() => {
        raw?.db.close();
        store?.close();
        rmSync(root, { recursive: true, force: true });
    });
    store = UnifiedStore.open(dbPath, "node:sqlite");
    raw = openSqliteDatabase(dbPath, "node:sqlite");
    const id = "cache-session";
    const first = { protocol: "openai", handoffReply: { msgId: "m1", content: "first".repeat(100_000) } };
    const rawReply = () => (raw!.db.prepare("SELECT value_json AS v FROM handoff_stashes WHERE session_id = ? AND field = 'handoffReply'").get(id) as { v: string }).v;
    const hydrated = () => JSON.parse(store!.getMetadataJson(id)!) as Record<string, unknown>;

    store.ingestSession(planIngest(session(id, first, 1)));
    assert.deepEqual(hydrated(), first);
    assert.equal(rawReply(), JSON.stringify(first.handoffReply));

    // Another connection replaces the side row. The next read must not serve
    // the cached old value.
    const external = { msgId: "external", content: "changed elsewhere" };
    raw.db.prepare("UPDATE handoff_stashes SET value_json = ? WHERE session_id = ? AND field = 'handoffReply'").run(JSON.stringify(external), id);
    assert.deepEqual(hydrated(), { protocol: "openai", handoffReply: external });

    // A write from this connection compares against the external value,
    // invalidates its old cache and restores the requested payload.
    store.ingestSession(planIngest(session(id, first, 2)));
    assert.equal(rawReply(), JSON.stringify(first.handoffReply));
    assert.deepEqual(hydrated(), first);

    // Fail AFTER the stash rows were updated inside the ingest transaction:
    // rollback must also drop the memo, or the retry would skip its write.
    const failing = planIngest(session(id, { protocol: "openai", handoffReply: { msgId: "m3", content: "retry".repeat(100_000) } }, 3));
    failing.deadRefs = [{ ord: 0, ref: "m-dead", refNum: Number.MAX_SAFE_INTEGER, recordedAt: 1 }];
    raw.db.exec("CREATE TRIGGER fail_after_stash BEFORE INSERT ON dead_refs BEGIN SELECT RAISE(ABORT, 'injected late ingest failure'); END");
    assert.throws(() => store!.ingestSession(failing), /injected late ingest failure/);
    raw.db.exec("DROP TRIGGER fail_after_stash");
    assert.equal(rawReply(), JSON.stringify(first.handoffReply), "the failed ingest rolled back its stash update");

    const retry = planIngest(session(id, { protocol: "openai", handoffReply: { msgId: "m3", content: "retry".repeat(100_000) } }, 4));
    store.ingestSession(retry);
    assert.deepEqual(JSON.parse(rawReply()), { msgId: "m3", content: "retry".repeat(100_000) });
    assert.deepEqual(hydrated(), { protocol: "openai", handoffReply: { msgId: "m3", content: "retry".repeat(100_000) } });
});
