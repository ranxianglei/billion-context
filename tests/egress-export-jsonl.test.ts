/**
 * #8453: `bili export --jsonl` for an egress-only session must carry the
 * conversation, not a header-only stub.
 *
 * An egress session keeps its history in the op log (egress_flow / egress_state),
 * not the legacy `messages` table — KDD #25 leaves the legacy group absent on a
 * 7-table store, so `getMessages` returns [] and the export fell through to a
 * header-only dump. The fix materializes the core messages from the op log
 * (`rebuildCoreForExport`, the SAME rebuild the wire lanes serve) via the new
 * `StorageBackend.getEgressExportMessages` seam.
 *
 * A plain fresh eg instance — egress on, NO forced full DDL — is the exact
 * shape where the legacy `messages` table is absent (precondition asserted
 * below). Mirrors egress-7table-session-list.test.ts's setup.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
// NOTE: deliberately NO BILI_TEST_FORCE_FULL_DDL — a 7-table egress store has
// the egress tables + the identity `sessions` table but NOT the legacy group.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "eg-export-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { SqliteBackend } from "../src/storage/backend.ts";
import { renderSessionJsonlFromTables } from "../src/export.ts";
import { rebuildCoreForExport } from "../src/storage/egress-serve.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import type { EgressViewRow } from "../src/storage/egress-state.ts";

function openStore(dir: string): InstanceType<typeof SessionStore> {
    const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(s);
    return s;
}

/** Core-shape message (what recordEgressTurn serializes: bytes = the FINAL
 *  core JSON {id, role, contentType, text}). */
const coreMsg = (id: string, role: "user" | "assistant", text: string) =>
    ({ id, role, contentType: "text", text }) as never;

function parseLines(text: string): Record<string, any>[] {
    return text.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
}

// --- unit: rebuildCoreForExport ------------------------------------------------

test("rebuildCoreForExport: rebuilds core messages and zips rid/msgid", () => {
    const rows: EgressViewRow[] = [
        { rid: 1, msgid: "u0", type: "text", role: "user", tokens: 2, bytes: JSON.stringify({ id: "u0", role: "user", contentType: "text", text: "hello" }) },
        { rid: 2, msgid: "a0", type: "text", role: "assistant", tokens: 1, bytes: JSON.stringify({ id: "a0", role: "assistant", contentType: "text", text: "hi" }) },
    ];
    const out = rebuildCoreForExport(rows);
    assert.ok(out, "a clean view materializes");
    assert.equal(out.length, 2);
    assert.equal(out[0]!.rid, 1);
    assert.equal(out[0]!.msgid, "u0");
    assert.equal(out[0]!.role, "user");
    assert.equal((out[0]!.message as { text: string }).text, "hello");
    assert.equal(out[1]!.rid, 2);
    assert.equal(out[1]!.msgid, "a0");
    assert.equal(out[1]!.role, "assistant");
    assert.equal((out[1]!.message as { text: string }).text, "hi");
});

test("rebuildCoreForExport: skips the system row, degrades to null on corrupt/empty", () => {
    const withSystem: EgressViewRow[] = [
        { rid: 0, msgid: "egress-system", type: "system", role: "system", tokens: 1, bytes: "sys" },
        { rid: 1, msgid: "u0", type: "text", role: "user", tokens: 2, bytes: JSON.stringify({ id: "u0", role: "user", contentType: "text", text: "hello" }) },
    ];
    const out = rebuildCoreForExport(withSystem);
    assert.ok(out);
    assert.equal(out.length, 1, "the system row is excluded (never a conversation message)");
    assert.equal(out[0]!.msgid, "u0");

    assert.equal(rebuildCoreForExport([]), null, "an empty view → null");
    assert.equal(
        rebuildCoreForExport([{ rid: 1, msgid: "u0", type: "text", role: "user", tokens: 1, bytes: "not-json" }]),
        null,
        "unparseable bytes → null (the export falls through, never guesses)",
    );
});

// --- integration: an egress-only session exports from the op log --------------

test("#8453: an egress-only session exports its conversation from the op log (not header-only)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eg-export-"));
    const store = openStore(dir);
    const sid = "eg-export-1";
    // The fresh read handle opened below must be visible to the finally block
    // so it can be closed before rmSync (Windows refuses to unlink open files).
    let unified: UnifiedStore | undefined;
    try {
        const st = store.egressOpLogStore()!;
        st.ensureEgressIdentity({
            sessionId: sid, parentSessionId: null, protocol: "openai", label: "cli",
            title: "eg export", hostTitle: null, namespace: "proxy", origin: null,
            createdAt: 1_000_000, updatedAt: 1_000_000, metaJson: "{}", metadataJson: "{}",
        });
        recordEgressTurn(planEgressTurn({
            store: st, sessionId: sid, prev: undefined,
            conversation: [coreMsg("u0", "user", "hello"), coreMsg("a0", "assistant", "hi")],
            systemText: "sys", nowMs: 1_000_000,
        }));

        // `bili export` opens its OWN backend from index.db (export.ts
        // openBackend("sqlite", index)) — mirror that: close the live store's
        // handle, then read through a fresh UnifiedStore + SqliteBackend.
        await store.flushAll();
        store.cancelAll();
        unified = UnifiedStore.open(join(dir, "index.db"));
        const backend = new SqliteBackend(unified);
        // Precondition: egress-only — the legacy messages table is absent.
        assert.deepEqual(await backend.getMessages(sid, { includeRetired: true }), [],
            "precondition: a 7-table egress session has no legacy messages rows");
        // The new seam materializes the conversation from the op log.
        const egress = await backend.getEgressExportMessages?.(sid);
        assert.ok(egress && egress.length === 2, "getEgressExportMessages returns both conversation messages");

        const lines = parseLines(await renderSessionJsonlFromTables(backend, sid));
        assert.equal(lines[0]!.type, "session");
        assert.equal(lines[0]!.sessionId, sid);
        const msgs = lines.filter((l) => l.type === "message");
        assert.equal(msgs.length, 2, "both conversation messages export (pre-fix: header-only, 0 messages)");
        assert.equal(msgs[0]!.rawId, "u0");
        assert.equal(msgs[0]!.role, "user");
        // #8856: the export reflects the recorded bytes — which carry the
        // record-time citation tag (u0 = rid 1 "hello" → 2 tokens; a0 = rid 2
        // "hi" → 1 token).
        assert.equal((msgs[0]!.message as { text?: string }).text, `<acp dir="req" tokens="2" type="text">m00001</acp>\nhello`);
        assert.equal(msgs[1]!.rawId, "a0");
        assert.equal(msgs[1]!.role, "assistant");
        assert.equal((msgs[1]!.message as { text?: string }).text, `<acp dir="req" tokens="1" type="text">m00002</acp>\nhi`);
        // The message number (rid) rides as seq.
        assert.equal(typeof msgs[0]!.seq, "number", "seq carries the op-log message number");
    } finally {
        _resetStoreForTest();
        // cancelAll() above already closed the live store's handle (a second
        // closeQuietly() would double-close — "database is not open"), but the
        // fresh read handle is still open. Windows refuses to unlink a file
        // with an open handle (EBUSY after the retry budget — the windows-only
        // ci:full red); POSIX lets the unlink succeed with the fd still open.
        // Close it before rmSync.
        try { unified?.close(); } catch { /* already closed */ }
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});