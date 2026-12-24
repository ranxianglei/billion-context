import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { UnifiedStore } from "../src/storage/store.ts";
import { UnifiedShadow, VERIFY_EVERY_INGESTS } from "../src/storage/shadow.ts";
import { identityOfStoredContent, stripVolatileWireItemMetadata } from "../src/storage/identity.ts";
import { DIGEST_SKIPPED_KEYS } from "../src/storage/canonical.ts";
import type { LegacySessionLike } from "../src/storage/ingest.ts";
import type { CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmBestEffort(dir: string): void {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // Windows SQLite handle release best-effort
    }
}

const T_CREATED = 1_700_000_000_000;
const T_SEEN = 1_700_000_000_500;

/** Exact production payload shapes from Codex session 01a26791 (`seq 73872` vs `seq 73945`). */
function codexInMemoryUserMessage(id = "h_8cc27170ca14e9b1", text = "find more yacht angles", wireIndex = 0): CoreMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        text,
        wireIndex,
        rawResponsesItem: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
            id: "msg_0650926e5315f38001694b8ef2eb848194a595c0be94d055b2",
            metadata: {
                turn_id: "01a2a6de-603e-7573-8b10-630ab52b63f4",
            },
            internal_chat_message_metadata_passthrough: {
                content_token_count: 39,
                create_time: 1798095986.9062407,
                turn_id: "01a2a6de-603e-7573-8b10-630ab52b63f4",
            },
        },
    } as unknown as CoreMessage;
}

function codexJsonlReloadedUserMessage(id = "h_8cc27170ca14e9b1", text = "find more yacht angles", wireIndex = 0): CoreMessage {
    return {
        id,
        role: "user",
        contentType: "text",
        text,
        wireIndex,
        rawResponsesItem: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
            id: "msg_0650926e5315f38001694b8ef2eb848194a595c0be94d055b2",
            internal_chat_message_metadata_passthrough: {
                turn_id: "01a2a6de-603e-7573-8b10-630ab52b63f4",
                create_time: 1798095986.9062407,
                content_item_kinds: ["unknown"],
            },
        },
    } as unknown as CoreMessage;
}

function plainMsg(i: number): CoreMessage {
    return {
        id: `h_plain_${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        contentType: "text",
        text: `turn payload ${i}`,
    } as CoreMessage;
}

function mkLegacySession(id: string, lastMessages: CoreMessage[]): LegacySessionLike {
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    lastMessages.forEach((m, idx) => {
        const ref = `m${String(idx + 1).padStart(5, "0")}`;
        byRaw[m.id] = ref;
        byRef[ref] = m.id;
    });
    return {
        id,
        createdAt: T_CREATED,
        lastSeen: T_SEEN,
        meta: { protocol: "responses" },
        stats: { requests: lastMessages.length },
        metadata: {},
        state: {
            blocks: [],
            messageRefs: { byRaw, byRef },
            nextBlockId: 1,
            nextRunId: 1,
        } as unknown as LegacySessionLike["state"],
        blockContents: new Map(),
        lastMessages,
        lastMessagesFolded: false,
    };
}

test("stripVolatileWireItemMetadata & identityOfStoredContent normalize Codex volatile telemetry while preserving user metadata", () => {
    const inMem = codexInMemoryUserMessage("h_8cc27170ca14e9b1", "find more yacht angles", 12);
    const reloaded = codexJsonlReloadedUserMessage("h_8cc27170ca14e9b1", "find more yacht angles", 4);

    assert.equal(
        identityOfStoredContent(JSON.stringify(inMem)),
        identityOfStoredContent(JSON.stringify(reloaded)),
        "in-memory and .jsonl-reloaded Codex message shapes must share identical storage identity",
    );

    // Non-mutating guarantee
    assert.ok(
        (inMem as unknown as { rawResponsesItem: Record<string, unknown> }).rawResponsesItem.metadata,
        "input object must never be mutated in place",
    );

    // Custom user metadata keys inside rawResponsesItem.metadata MUST be preserved
    const withUserMetaA = {
        ...codexJsonlReloadedUserMessage(),
        rawResponsesItem: {
            ...(codexInMemoryUserMessage() as unknown as { rawResponsesItem: Record<string, unknown> }).rawResponsesItem,
            metadata: { turn_id: "01a2a6de-603e-7573-8b10-630ab52b63f4", user_tag: "alpha" },
        },
    };
    const withUserMetaB = {
        ...codexJsonlReloadedUserMessage(),
        rawResponsesItem: {
            ...(codexJsonlReloadedUserMessage() as unknown as { rawResponsesItem: Record<string, unknown> }).rawResponsesItem,
            metadata: { user_tag: "beta" },
        },
    };
    assert.notEqual(
        identityOfStoredContent(JSON.stringify(withUserMetaA)),
        identityOfStoredContent(JSON.stringify(withUserMetaB)),
        "non-turn_id custom metadata must remain part of message identity",
    );
    const strippedA = stripVolatileWireItemMetadata(withUserMetaA);
    assert.deepEqual(
        (strippedA.rawResponsesItem as Record<string, unknown>).metadata,
        { user_tag: "alpha" },
        "turn_id is stripped while custom user_tag survives",
    );

    // DIGEST_SKIPPED_KEYS global contract must stay untouched (#4392)
    assert.deepEqual(Object.keys(DIGEST_SKIPPED_KEYS).sort(), ["storageMode", "tailGaps"]);
});

test("UnifiedShadow: Codex .jsonl reload mutating volatile rawResponsesItem telemetry below watermark triggers zero DIGEST DRIFT", () => {
    const dir = tmpdir("bili-codex-volatile-drift-");
    let shadow: UnifiedShadow | null = null;
    try {
        shadow = UnifiedShadow.maybeOpen(
            dir,
            { BILI_STORAGE_UNIFIED: "shadow", BILI_ROLLOUT_EGRESS_PLANE: "0" },
            (r) => r as LegacySessionLike,
        );
        assert.ok(shadow, "shadow must open");

        // Save 1 (sampled verify #1): tail[0] carries in-memory Codex telemetry (584B shape)
        const history: CoreMessage[] = [codexInMemoryUserMessage(), plainMsg(1)];
        shadow.record(mkLegacySession("sess-codex-drift", [...history]));
        assert.equal(shadow.stats.verifySamples, 1);
        assert.equal(shadow.stats.verifyDrift, 0);

        // Save 2: boundary itself (`tail[L-1]`) has volatile Codex telemetry mutated -> must still take delta fast path!
        const boundaryInMem = codexInMemoryUserMessage("h_boundary_codex", "boundary turn", 2);
        history.push(boundaryInMem);
        shadow.record(mkLegacySession("sess-codex-drift", [...history]));
        const deltasBeforeReload = shadow.stats.deltaIngests;

        // Codex reloads from .jsonl: BOTH tail[0] (below watermark) AND tail[2] (at watermark boundary!) flip to reloaded shape
        history[0] = codexJsonlReloadedUserMessage("h_8cc27170ca14e9b1", "find more yacht angles", 0);
        history[2] = codexJsonlReloadedUserMessage("h_boundary_codex", "boundary turn", 2);
        history.push(plainMsg(3));
        shadow.record(mkLegacySession("sess-codex-drift", [...history]));
        assert.equal(
            shadow.stats.deltaIngests,
            deltasBeforeReload + 1,
            "delta ingest must succeed across Codex volatile metadata mutation on the boundary row",
        );

        // Drive through the next sampled verification (VERIFY_EVERY_INGESTS + 1st save)
        while (shadow.stats.verifySamples < 2) {
            history.push(plainMsg(history.length + 10));
            shadow.record(mkLegacySession("sess-codex-drift", [...history]));
        }

        assert.equal(shadow.stats.verifySamples, 2);
        assert.equal(
            shadow.stats.verifyDrift,
            0,
            "sampled BatchedViewVerification must report ZERO digest drift when interior slot differs only by Codex volatile rawResponsesItem telemetry",
        );
        assert.equal(shadow.driftedSessions.size, 0);
    } finally {
        shadow?.close();
        rmBestEffort(dir);
    }
});

test("UnifiedShadow: genuine rawResponsesItem semantic mutation below watermark still triggers DIGEST DRIFT", () => {
    const dir = tmpdir("bili-codex-real-drift-");
    let shadow: UnifiedShadow | null = null;
    try {
        shadow = UnifiedShadow.maybeOpen(
            dir,
            { BILI_STORAGE_UNIFIED: "shadow", BILI_ROLLOUT_EGRESS_PLANE: "0" },
            (r) => r as LegacySessionLike,
        );
        assert.ok(shadow);

        const history: CoreMessage[] = [codexInMemoryUserMessage(), plainMsg(1)];
        shadow.record(mkLegacySession("sess-real-drift", [...history]));
        assert.equal(shadow.stats.verifyDrift, 0);

        // Mutate semantic text inside rawResponsesItem while keeping m.id identical (simulating real wire corruption below watermark)
        const tampered = codexJsonlReloadedUserMessage();
        ((tampered as unknown as { rawResponsesItem: { content: Array<{ text: string }> } }).rawResponsesItem.content[0]!).text =
            "TAMPERED WIRE PAYLOAD";
        history[0] = tampered;

        while (shadow.stats.verifySamples < 2) {
            history.push(plainMsg(history.length + 10));
            shadow.record(mkLegacySession("sess-real-drift", [...history]));
        }
        assert.equal(shadow.stats.verifyDrift, 1, "genuine wire content divergence must still be caught");
    } finally {
        shadow?.close();
        rmBestEffort(dir);
    }
});

test("UnifiedStore: pre-upgrade row with legacy un-normalized identity column heals in place without minting duplicate seq", () => {
    const dir = tmpdir("bili-codex-legacy-upgrade-");
    const dbPath = path.join(dir, "index.db");
    let store: UnifiedStore | null = null;
    let shadow: UnifiedShadow | null = null;
    try {
        shadow = UnifiedShadow.maybeOpen(
            dir,
            { BILI_STORAGE_UNIFIED: "full", BILI_ROLLOUT_EGRESS_PLANE: "0" },
            (r) => r as LegacySessionLike,
        );
        assert.ok(shadow);

        const sid = "sess-upgrade";
        const m0InMem = codexInMemoryUserMessage();
        shadow.record(mkLegacySession(sid, [m0InMem, plainMsg(1)]));
        shadow.close();
        shadow = null;

        // Simulate a pre-upgrade database row whose `messages.identity` column was hashed BEFORE volatile-metadata stripping
        store = UnifiedStore.open(dbPath, undefined, { legacyTables: true });
        const legacyUnstripped = { ...m0InMem } as Record<string, unknown>;
        delete legacyUnstripped.id;
        delete legacyUnstripped.wireIndex;
        const preUpgradeIdentity = createHash("sha256").update(JSON.stringify(legacyUnstripped)).digest("hex");
        const rawDb = (store as unknown as { db: { prepare: (sql: string) => { run: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } } }).db;
        rawDb.prepare("UPDATE messages SET identity = ? WHERE session_id = ? AND seq = 0").run(preUpgradeIdentity, sid);
        store.close();
        store = null;

        // Re-open after upgrade and simultaneously reload Codex .jsonl (changing content_hash from 584B -> 558B)
        shadow = UnifiedShadow.maybeOpen(
            dir,
            { BILI_STORAGE_UNIFIED: "full", BILI_ROLLOUT_EGRESS_PLANE: "0" },
            (r) => r as LegacySessionLike,
        );
        assert.ok(shadow);
        // Trigger a full ingest (shorter tail after fold/rewind) with the reloaded .jsonl shape
        const m0Reloaded = codexJsonlReloadedUserMessage();
        shadow.record(mkLegacySession(sid, [m0Reloaded]));
        shadow.close();
        shadow = null;

        store = UnifiedStore.open(dbPath, undefined, { legacyTables: true });
        const allRows = (store as unknown as { db: { prepare: (sql: string) => { all: (...a: unknown[]) => Array<{ seq: number; msg_id: string; retired_at: number | null; identity: string }> } } }).db
            .prepare("SELECT seq, msg_id, retired_at, identity FROM messages WHERE session_id = ? AND msg_id = ? ORDER BY seq")
            .all(sid, m0InMem.id);
        assert.equal(allRows.length, 1, "must heal seq 0 in place instead of retiring seq 0 and minting a duplicate row");
        assert.equal(allRows[0]!.seq, 0);
        assert.equal(allRows[0]!.retired_at, null);
        assert.equal(allRows[0]!.identity, identityOfStoredContent(JSON.stringify(m0Reloaded)));
    } finally {
        shadow?.close();
        store?.close();
        rmBestEffort(dir);
    }
});

