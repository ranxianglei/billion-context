/**
 * Load-path guard: for egress-on sessions the cold load IS the rebuild —
 * the kstate overlay (rebuildEgressKstateOverlay) re-derives messageRefs
 * from the op log's rids, and that IS the citation space.
 *
 * Ruling (2026-11-28, discussions/7903): the row rid is the SOLE message
 * number — one-shot, MAX(rid)+1 over the whole flow. The model-visible ref
 * is derived at render/rebuild as "m" + rid; it is never stored and never
 * stamped from the kernel's ledger at record time. The constant system row
 * takes its own rid (1 in a fresh session) but stays OUTSIDE the citation
 * space — the overlay skips it, so the first real message of a fresh
 * session is m00002, not m00001. A pre-arm save's refs rows (kernel map,
 * u1 = m00001) are history: once the plane records the session, the
 * egress tables are the only authority and the rebuilt space wins.
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
// KDD #25: kstate rebuild is folded into egressPlane — no separate env.
// KDD #25: this suite asserts the legacy `refs` ledger shape — simulate a
// pre-gate DB (full 19-table set) so host egressPlane configs cannot drop it
// onto the 7-table eg layout.
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "bili-overlay-refs-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import { assignRefs, createInitialState, emptyRefMap, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";

type Db = SqliteDatabase;

const bm = (id: string): BiliMessage => ({ id, role: "user", content: [{ type: "text", text: id }] } as unknown as BiliMessage);

function makeSession(sessionId: string, messages: BiliMessage[]): object {
    const state = createInitialState();
    state.messageRefs = assignRefs(messages as unknown as CoreMessage[], { existing: emptyRefMap(), nextIndex: 0 }).map;
    const session = {
        id: sessionId,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {} as Record<string, unknown>,
        state,
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
    return session;
}

/** The session record shape SessionStore.writeNow ingests. */
function persistable(session: object, messages: BiliMessage[]): never {
    return {
        ...session,
        lastMessages: messages as never,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,
        contentStore: undefined,
    } as never;
}

test("load: the egress-on kstate rebuild IS the rid citation space (system row takes no ref, first message is m00002)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-overlay-refs-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: Db | null = null;
    const vd = (): Db => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-overlay-refs";
        const ids = ["u1", "u2", "u3", "u4", "u5"];
        const msgs = ids.map(bm);
        const session = makeSession(sid, msgs);
        // A NORMAL (pre-arm) save: sessions row + refs rows from the kernel's
        // own map (u1 = m00001).
        await store.writeNow(persistable(session, msgs));

        // The plane now records this session — the constant system row takes
        // rid 1, the five messages rids 2..6. The pre-arm refs rows above are
        // history: for an egress-on session the op log is the only authority.
        const u = store.egressOpLogStore();
        const rows = recordEgressTurn({ store: u!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", nowMs: 1_000_000 });
        assert.equal(rows.length, 6, "system row + 5 messages");
        await store.writeNow(persistable(session, msgs));

        const refRows = vd().prepare("SELECT raw_id, ref FROM refs WHERE session_id = ? ORDER BY ord").all(sid) as { raw_id: string; ref: string }[];
        assert.deepEqual(refRows.map((r) => r.raw_id), ids, "the refs ledger holds the kernel's five messages");
        assert.equal(refRows[0]!.ref, "m00001", "u1 owns m00001 in the ledger");

        // ---- RESTART -------------------------------------------------------
        await store.closeQuietly();
        _resetStoreForTest();
        store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
        _setStoreForTest(store);
        assert.ok(await store.waitForReplicas(5000), "unified store ready after restart");

        const loaded = await store.loadAsync(sid);
        assert.ok(loaded !== null, "the sessions row from the pre-arm save makes the session loadable");
        const refs = (loaded as { state?: { messageRefs?: { byRaw?: Record<string, string>; byRef?: Record<string, string> } } }).state?.messageRefs;
        assert.ok(refs, "the loaded state carries its message refs");
        assert.equal(refs!.byRef?.["m00002"], "u1", "u1 owns m00002 — rid 2 (the system row takes rid 1 and no ref)");
        assert.equal(refs!.byRef?.["m00006"], "u5", "u5 owns m00006 — the rebuilt space is dense over rids 2..6");
        assert.equal(refs!.byRaw?.["u1"], "m00002");
        assert.equal(refs!.byRef?.["m00001"], undefined, "m00001 is the system row's rid slot — minted for NO message");
        assert.ok(!Object.values(refs!.byRef ?? {}).includes("egress-system"), "the synthetic system row takes no citation number");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        // the handle is assigned inside the vd() closure — a plain `db?.close()`
        // is control-flow-narrowed to null here, so cast to the closeable shape.
        try { (db as { close(): void } | null)?.close(); } catch { /* best-effort */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            // transient OS tmpdir — a cleanup failure must not fail the test.
        }
    }
});
