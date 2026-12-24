import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore } from "../src/storage/store.ts";

/**
 * #8597 — the historian sweep retires slid-out rows but keeps their CAS
 * bytes counted forever (refcount stays > 0), so a session that only re-sends
 * a sliding window pins its whole history in content. `gc` must reclaim
 * bodies whose every counted owner is a retired row; rewind-redo must re-put
 * the body when it reactivates the tombstone; archiving must not emit rows
 * whose body is already gone; and the streamed archive line must stay a
 * single, restorable JSON line.
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_CONFIG_FILE = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue8597-")),
    "no-config.json",
);

interface CoreMsg { id: string; role: string; contentType: string; text: string }
const mkMsg = (id: string, text: string): CoreMsg => ({ id, role: "user", contentType: "text", text });

const mkSession = (id: string, msgs: CoreMsg[]): LegacySessionLike => ({
    id,
    createdAt: 1_000,
    lastSeen: 2_000,
    meta: { protocol: "openai" },
    stats: {},
    metadata: { label: `label-${id}` },
    state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
    blockContents: new Map(),
    lastMessages: msgs as unknown as LegacySessionLike["lastMessages"],
    lastMessagesFolded: false,
    pluginSnapshot: undefined,
    contentStore: undefined,
} as unknown as LegacySessionLike);

interface RawStmt { all(...a: unknown[]): { n?: number | null; foreign_keys?: number | null }[]; run(...a: unknown[]): { changes: number } }
interface RawDb { prepare(q: string): RawStmt }
const rawDb = (store: UnifiedStore): RawDb => (store as unknown as { db: RawDb }).db;
const contentRowCount = (store: UnifiedStore): number => Number(rawDb(store).prepare("SELECT COUNT(*) AS n FROM content").all()[0]?.n ?? 0);
const foreignKeysOn = (store: UnifiedStore): boolean => Number(rawDb(store).prepare("PRAGMA foreign_keys").all()[0]?.foreign_keys ?? 0) === 1;

const withDir = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (dir: string): void => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* Windows stray handles */ } };
const readLines = (exportPath: string): unknown[] => fs.readFileSync(exportPath, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown);

test("#8597: gc reclaims CAS bodies owned only by retired rows; reactivation re-puts them", () => {
    const dir = withDir("issue8597-reclaim-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        const SID = "sess-reclaim";
        const alpha = mkMsg("m-alpha", "alpha-retired-body-unique");
        const beta = mkMsg("m-beta", "beta-retired-body-unique");
        const gamma = mkMsg("m-gamma", "gamma-live-body-unique");
        store.ingestSession(planIngest(mkSession(SID, [alpha, beta, gamma])), undefined, { completeLog: true });
        store.ingestSession(planIngest(mkSession(SID, [gamma])), undefined, { completeLog: true });

        const rows = store.getMessages(SID, { includeRetired: true });
        assert.equal(rows.length, 3, "historian keeps all rows");
        assert.equal(rows.filter((r) => r.retiredAt !== null).length, 2, "the slid-out prefix is retired");
        assert.equal(rows.filter((r) => r.retiredAt === null).length, 1, "only the window stays live");
        const retiredBodies = rows.filter((r) => r.retiredAt !== null).map((r) => r.content).sort();
        assert.ok(retiredBodies.every((b) => b !== ""), "retired rows still carry their bytes before gc");
        assert.equal(store.contentRefCountOfBody("alpha-retired-body-unique"), 1, "retired row still counts its body");
        assert.equal(store.contentRefCountOfBody("beta-retired-body-unique"), 1);
        assert.equal(store.contentRefCountOfBody("gamma-live-body-unique"), 1);
        const before = contentRowCount(store);

        // Retired-only bodies are counted (refcount > 0), so the zero-ref sweep
        // cannot see them — only the new retired-only pass can.
        const gcResult = store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive") });
        assert.equal(gcResult.archived, 0, "age sweep disabled");
        assert.equal(gcResult.contentRowsDeleted, 2, "exactly the retired-only bodies are reclaimed");
        assert.deepEqual(gcResult.failed, []);
        assert.equal(foreignKeysOn(store), true, "the reclaim window restores the constraint it suspended");
        assert.equal(contentRowCount(store), before - 2, "content rows dropped");
        assert.equal(store.contentRefCountOfBody("alpha-retired-body-unique"), 0, "alpha body gone");
        assert.equal(store.contentRefCountOfBody("beta-retired-body-unique"), 0, "beta body gone");
        assert.equal(store.contentRefCountOfBody("gamma-live-body-unique"), 1, "live row's body untouched");
        assert.deepEqual(store.getMessages(SID, { includeRetired: true }).filter((r) => r.retiredAt !== null).map((r) => r.content), ["", ""], "reclaimed tombstones read back empty");

        // Fork after the sweep: the cloned ledger must not carry a dangling
        // FK child for an unreadable tombstone, and the live row must survive.
        assert.equal(store.cloneSessionRows(SID, "sess-reclaim-fork", rows[rows.length - 1].seq), true, "fork succeeds after gc reclaimed the tombstones");
        const forkRows = store.getMessages("sess-reclaim-fork", { includeRetired: true });
        assert.deepEqual(forkRows.map((r) => r.msgId), ["m-gamma"], "reclaimed tombstones are omitted, the live row is copied");
        assert.equal(forkRows[0]?.content.includes("gamma-live-body-unique"), true, "the copied live body stays readable");
        assert.equal(store.contentRefCountOfBody("gamma-live-body-unique"), 2, "the fork takes its own ref on the live body");

        // Rewind-redo: the full history returns — every tombstone reactivates
        // in place and the swept body must be re-put, not left dangling.
        store.ingestSession(planIngest(mkSession(SID, [alpha, beta, gamma])), undefined, { completeLog: true });
        const live = store.getMessages(SID);
        assert.equal(live.length, 3, "reactivation restored every row");
        assert.equal(live.every((r) => r.content !== ""), true, "all bodies readable again");
        assert.equal(live.find((r) => r.msgId === "m-alpha")?.content.includes("alpha-retired-body-unique"), true);
        assert.equal(live.find((r) => r.msgId === "m-beta")?.content.includes("beta-retired-body-unique"), true);
        assert.equal(store.contentRefCountOfBody("alpha-retired-body-unique"), 1, "reactivated row re-owns its body");
        assert.equal(store.contentRefCountOfBody("beta-retired-body-unique"), 1);
        store.close();
    } finally {
        cleanup(dir);
    }
});

test("#8597: archive omits reclaimed retired rows but keeps intact retired ones restorable", () => {
    const dir = withDir("issue8597-archive-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        const archiveDir = path.join(dir, "archive");

        // Session 1: retired rows still own bytes — the dump must carry them.
        const intact = "sess-intact";
        const a1 = mkMsg("m-a1", "intact-alpha-unique");
        const a2 = mkMsg("m-a2", "intact-beta-unique");
        const a3 = mkMsg("m-a3", "intact-live-unique");
        store.ingestSession(planIngest(mkSession(intact, [a1, a2, a3])), undefined, { completeLog: true });
        store.ingestSession(planIngest(mkSession(intact, [a3])), undefined, { completeLog: true });
        const intactArchive = store.archiveSession(intact, { archiveDir });
        assert.ok(intactArchive.ok && intactArchive.exportPath);
        const intactDump = readLines(intactArchive.exportPath!)[0] as { messages: { msg_id: string }[]; content: Record<string, string> };
        assert.deepEqual(intactDump.messages.map((m) => m.msg_id), ["m-a1", "m-a2", "m-a3"], "intact retired rows are exported");
        assert.ok(JSON.stringify(intactDump.content).includes("intact-alpha-unique"), "their bodies ride the dump");

        // Session 2: retired rows whose bodies gc already reclaimed — exporting
        // them would poison restore's strict "archive content missing" check.
        const reclaimed = "sess-reclaimed";
        const b1 = mkMsg("m-b1", "reclaimed-alpha-unique");
        const b2 = mkMsg("m-b2", "reclaimed-beta-unique");
        const b3 = mkMsg("m-b3", "reclaimed-live-unique");
        store.ingestSession(planIngest(mkSession(reclaimed, [b1, b2, b3])), undefined, { completeLog: true });
        store.ingestSession(planIngest(mkSession(reclaimed, [b3])), undefined, { completeLog: true });
        assert.equal(store.gc({ archiveAfterDays: 0, archiveDir }).contentRowsDeleted, 2, "retired-only bodies reclaimed first");
        const reclaimedArchive = store.archiveSession(reclaimed, { archiveDir });
        assert.ok(reclaimedArchive.ok);
        const lines = readLines(reclaimedArchive.exportPath!);
        assert.equal(lines.length, 2, "each archive appends one line");
        const dump = lines[1] as { messages: { msg_id: string }[]; content: Record<string, string> };
        assert.deepEqual(dump.messages.map((m) => m.msg_id), ["m-b3"], "rows without a body are omitted");
        assert.ok(!JSON.stringify(dump.content).includes("reclaimed-alpha-unique"), "reclaimed bodies are not exported");
        assert.ok(!JSON.stringify(dump.content).includes("reclaimed-beta-unique"));

        // Both dumps restore cleanly from the same log.
        const restoredIntact = store.restoreArchived(intact, { archiveDir });
        assert.ok(restoredIntact.ok, "intact dump restores");
        assert.equal(store.getMessages(intact, { includeRetired: true }).length, 3, "retired rows survive restore");
        assert.equal(store.getMessages(intact).length, 1, "replay still sees only the live row");
        const restoredReclaimed = store.restoreArchived(reclaimed, { archiveDir });
        assert.ok(restoredReclaimed.ok, "dump without reclaimed bodies restores");
        assert.equal(store.getMessages(reclaimed).length, 1, "only the live row comes back");
        assert.equal(store.getMessages(reclaimed)[0]?.content.includes("reclaimed-live-unique"), true);
        store.close();
    } finally {
        cleanup(dir);
    }
});

test("#8597: fork copies readable retired rows (only reclaimed bodies are omitted)", () => {
    const dir = withDir("issue8597-fork-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        const SID = "sess-fork";
        const msgs = [mkMsg("m-f1", "fork-alpha-unique"), mkMsg("m-f2", "fork-beta-unique"), mkMsg("m-f3", "fork-live-unique")];
        store.ingestSession(planIngest(mkSession(SID, msgs)), undefined, { completeLog: true });
        store.ingestSession(planIngest(mkSession(SID, [msgs[2]!])), undefined, { completeLog: true });
        assert.equal(store.cloneSessionRows(SID, "sess-fork-child", 2), true);
        const childRows = store.getMessages("sess-fork-child", { includeRetired: true });
        assert.deepEqual(childRows.map((r) => r.msgId), ["m-f1", "m-f2", "m-f3"], "readable retired rows are copied, marks and bodies intact");
        assert.equal(childRows[0]?.content.includes("fork-alpha-unique"), true);
        assert.equal(store.contentRefCountOfBody("fork-alpha-unique"), 2, "the fork takes its own ref per copied row");
        store.close();
    } finally {
        cleanup(dir);
    }
});

test("#8597: one session's archive failure does not abort gc's sweep for the rest", () => {
    const dir = withDir("issue8597-gc-isolation-");
    try {
        const now = Date.now();
        const DAY = 86_400_000;
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        store.ingestSession(planIngest(mkSession("sess-fail", [mkMsg("m-fail", "fail body".repeat(20))])), undefined, { completeLog: true });
        store.ingestSession(planIngest(mkSession("sess-ok", [mkMsg("m-ok", "ok body".repeat(20))])), undefined, { completeLog: true });
        const archiveDir = path.join(dir, "archive");

        const patched = store as unknown as { archiveSession: (id: string, opts: { archiveDir: string }) => { ok: boolean } };
        const original = store.archiveSession.bind(store);
        patched.archiveSession = (id, opts) => {
            if (id === "sess-fail") throw new Error("simulated archive failure");
            return original(id, opts);
        };
        const first = store.gc({ archiveAfterDays: 365, archiveDir, now });
        assert.equal(first.archived, 1, "the healthy stale session still archives");
        assert.equal(store.contentRefCountOfBody("ok body".repeat(20)), 0, "its bodies were swept");
        assert.equal(first.failed.length, 1, "the failure is reported, not swallowed");
        assert.equal(first.failed[0]?.sessionId, "sess-fail");
        assert.match(first.failed[0]?.error ?? "", /simulated archive failure/);
        assert.equal((store.getSessionRow("sess-fail") as unknown as { status?: string }).status, "active", "failed session stays active for retry");
        assert.equal((store.getSessionRow("sess-ok") as unknown as { status?: string }).status, "archived", "other session archived");

        patched.archiveSession = original;
        const retry = store.gc({ archiveAfterDays: 365, archiveDir, now });
        assert.equal(retry.archived, 1, "the retried session archives on the next run");
        assert.deepEqual(retry.failed, []);
        assert.equal((store.getSessionRow("sess-fail") as unknown as { status?: string }).status, "archived");
        store.close();
    } finally {
        cleanup(dir);
    }
});

test("#8597: a multi-chunk archive line is one restorable JSON line", () => {
    const dir = withDir("issue8597-stream-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        const big = "L".repeat(1_300_000);
        const msgs = [mkMsg("m-big", big), mkMsg("m-small", "tail-unique")];
        store.ingestSession(planIngest(mkSession("sess-big", msgs)), undefined, { completeLog: true });
        const archiveDir = path.join(dir, "archive");
        const archive = store.archiveSession("sess-big", { archiveDir });
        assert.ok(archive.ok && archive.exportPath);
        const text = fs.readFileSync(archive.exportPath!, "utf8");
        assert.equal(text.endsWith("\n"), true, "line terminates with a newline");
        assert.equal(text.split("\n").filter((l) => l.trim()).length, 1, "the streamed dump is still exactly one line");
        const dump = JSON.parse(text) as { messages: { msg_id: string }[]; content: Record<string, string> };
        assert.deepEqual(dump.messages.map((m) => m.msg_id), ["m-big", "m-small"]);
        assert.equal(Object.values(dump.content).some((b) => b.includes(big)), true, "body survives the chunked write byte-for-byte");
        const restored = store.restoreArchived("sess-big", { archiveDir });
        assert.ok(restored.ok);
        const back = store.getMessages("sess-big");
        assert.equal(back.length, 2);
        assert.equal(back[0]?.content.includes(big), true, "restored big body is intact");
        store.close();
    } finally {
        cleanup(dir);
    }
});


test("#8597: a fork-shared body reclaimed with both owners retired is rebuilt at BOTH refs on a one-sided rewind", () => {
    const dir = withDir("issue8597-fork-reclaim-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        const A = "sess-share-a";
        const B = "sess-share-b";
        const body = "fork-shared-body-unique";
        const alpha = mkMsg("m-alpha", body);
        store.ingestSession(planIngest(mkSession(A, [alpha])), undefined, { completeLog: true });
        const alphaSeq = store.getMessages(A)[0]!.seq;
        assert.equal(store.cloneSessionRows(A, B, alphaSeq), true, "fork clone succeeds");
        assert.equal(store.contentRefCountOfBody(body), 2, "fork rows share one counted body");

        // Retire the shared row on BOTH sides: the sweep now sees a body whose
        // every counted owner is a retired row and reclaims it.
        store.ingestSession(planIngest(mkSession(A, [mkMsg("m-tail-a", "tail-a-unique")])), undefined, { completeLog: true });
        store.ingestSession(planIngest(mkSession(B, [mkMsg("m-tail-b", "tail-b-unique")])), undefined, { completeLog: true });
        assert.equal(store.getMessages(A, { includeRetired: true }).filter((r) => r.retiredAt !== null).length, 1);
        assert.equal(store.getMessages(B, { includeRetired: true }).filter((r) => r.retiredAt !== null).length, 1);
        const gc = store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive") });
        assert.equal(gc.contentRowsDeleted, 1, "exactly the shared retired-only body is reclaimed");
        assert.equal(store.contentRefCountOfBody(body), 0, "body gone before the rewind");

        // Rewind ONLY A. Its reactivation row owns one ref; B's still-retired
        // row owns the other, so the re-created body must start at 2 — not 1.
        store.ingestSession(planIngest(mkSession(A, [alpha])), undefined, { completeLog: true });
        const liveA = store.getMessages(A);
        assert.equal(liveA.length, 1, "rewind restored A's row");
        assert.equal(liveA[0]!.content.includes(body), true, "A's live row reads its body back");
        assert.equal(store.contentRefCountOfBody(body), 2, "the re-created body counts BOTH owners (live A + retired B)");
        const retiredB = store.getMessages(B, { includeRetired: true }).find((r) => r.msgId === "m-alpha");
        assert.equal(retiredB?.content.includes(body), true, "the still-retired sibling keeps a readable body");

        // While A stays live the next sweep must skip the shared body.
        const again = store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive") });
        assert.equal(store.contentRefCountOfBody(body), 2, `a live owner protects the body (sweep deleted ${again.contentRowsDeleted})`);
        store.close();
    } finally {
        cleanup(dir);
    }
});

test("#8597: the reclaim DELETE skips a body a live row still references (reactivation race guard)", () => {
    const dir = withDir("issue8597-gc-race-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        const C = "sess-race-c";
        const D = "sess-race-d";
        const body = "race-guard-body-unique";
        store.ingestSession(planIngest(mkSession(C, [mkMsg("m-a", body)])), undefined, { completeLog: true });
        assert.equal(store.cloneSessionRows(C, D, store.getMessages(C)[0]!.seq), true, "fork shares the exact body row");
        assert.equal(store.contentRefCountOfBody(body), 2, "two sessions share the body");

        // Slide C's window: its row retires while D's row stays live. Then
        // emulate the racing reactivation's undercount (the count the sweep
        // read before the live row appeared): refcount === retired count while
        // a live row references the hash. The equality alone would delete;
        // NOT EXISTS must keep the body.
        store.ingestSession(planIngest(mkSession(C, [mkMsg("m-tail-c", "tail-c-unique")])), undefined, { completeLog: true });
        const hash = store.getMessages(C, { includeRetired: true }).find((row) => row.msgId === "m-a")!.contentHash;
        rawDb(store).prepare("UPDATE content SET refcount = 1 WHERE hash = ?").run(hash);

        const gc = store.gc({ archiveAfterDays: 0, archiveDir: path.join(dir, "archive") });
        assert.equal(gc.contentRowsDeleted, 0, "the live row's body is not reclaimed");
        assert.equal(store.contentRefCountOfBody(body), 1, "the guarded DELETE left the row in place");
        assert.equal(store.getMessages(D)[0]!.content.includes(body), true, "the live row still reads its body");
        store.close();
    } finally {
        cleanup(dir);
    }
});
