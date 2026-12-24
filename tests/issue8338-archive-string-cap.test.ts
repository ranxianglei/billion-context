import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore, readArchiveLogLines, sha256Hex } from "../src/storage/store.ts";

function session(id: string, text = id) {
    return planIngest({
        id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {},
        state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(), lastMessages: [{ id: `m-${id}`, role: "user", contentType: "text", text }],
        lastMessagesFolded: false,
    } as unknown as LegacySessionLike);
}

test("restoreArchived no longer dies when readFileSync hits the V8 string cap on the archive log (#8338)", (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "issue8338-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        store.ingestSession(session("big"));
        assert.equal(store.archiveSession("big", { archiveDir }).ok, true);
        const file = join(archiveDir, UnifiedStore.ARCHIVE_LOG_NAME);
        const real = fs.readFileSync;
        // Simulate the >512 MiB archive: readFileSync of the whole log throws
        // past V8's MAX_STRING_LENGTH. The streaming restore path must never
        // call it on the archive file, so the restore succeeds.
        const injected = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
            if (typeof args[0] === "string" && args[0] === file) {
                throw new RangeError("Cannot create a string longer than 0x1fffffe8 characters");
            }
            return real(...args);
        });
        syncBuiltinESMExports();
        try {
            assert.deepEqual(store.restoreArchived("big", { archiveDir }), { ok: true });
        } finally {
            injected.mock.restore();
            syncBuiltinESMExports();
        }
        assert.equal(store.getMessages("big")[0].msgId, "m-big");
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("restoreBlock survives the same readFileSync string-cap failure (#8338)", (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "issue8338-block-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        const plan = session("blocky");
        store.ingestSession(plan);
        const body = '{"text":"block-body","count":1}';
        plan.blocks.push({ blockId: "b1", ord: 0, startSeq: 1, endSeq: 2, startRef: 1, endRef: 2, tier: 1,
            summary: body, summaryHash: sha256Hex(body), one: body, oneHash: sha256Hex(body),
            supersedesBlockId: null, active: true, createdAt: 1, coveredHash: "", payloadJson: "{}" });
        store.ingestSession(plan);
        assert.equal(store.archiveBlock("blocky", "b1", { archiveDir }).ok, true);
        const file = join(archiveDir, UnifiedStore.BLOCK_ARCHIVE_LOG_NAME);
        const real = fs.readFileSync;
        const injected = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
            if (typeof args[0] === "string" && args[0] === file) {
                throw new RangeError("Cannot create a string longer than 0x1fffffe8 characters");
            }
            return real(...args);
        });
        syncBuiltinESMExports();
        try {
            assert.deepEqual(store.restoreBlock("blocky", "b1", { archiveDir }), { ok: true });
        } finally {
            injected.mock.restore();
            syncBuiltinESMExports();
        }
        // The restored line was dropped from the log, and the block is live
        // again with both of its CAS references.
        assert.equal(fs.readFileSync(file, "utf8"), "");
        assert.equal(store.contentRefCountOfBody(body), 2);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a read-level failure is labeled export-unreadable, not export-corrupt (#8338)", (t) => {
    const dir = fs.mkdtempSync(join(tmpdir(), "issue8338-unreadable-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        store.ingestSession(session("x"));
        assert.equal(store.archiveSession("x", { archiveDir }).ok, true);
        const file = join(archiveDir, UnifiedStore.ARCHIVE_LOG_NAME);
        const real = fs.openSync;
        const injected = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
            if (typeof args[0] === "string" && args[0] === file) {
                throw Object.assign(new Error("permission denied"), { code: "EACCES" });
            }
            return real(...args);
        });
        syncBuiltinESMExports();
        try {
            assert.deepEqual(store.restoreArchived("x", { archiveDir }), { ok: false, reason: "export-unreadable" });
        } finally {
            injected.mock.restore();
            syncBuiltinESMExports();
        }
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("readArchiveLogLines reports over-cap lines as null instead of throwing", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "issue8338-gen-"));
    try {
        const file = join(dir, "log.jsonl");
        fs.writeFileSync(file, '{"a":1}\n' + "x".repeat(100) + "\n" + '{"b":2}\n');
        assert.deepEqual([...readArchiveLogLines(file, 10)], ['{"a":1}', null, '{"b":2}']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("readArchiveLogLines reassembles multibyte characters split across chunk boundaries", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "issue8338-gen-"));
    try {
        const file = join(dir, "log.jsonl");
        fs.writeFileSync(file, "你好🌍\nsecond line\n");
        assert.deepEqual([...readArchiveLogLines(file, Number.MAX_SAFE_INTEGER, 4)], ["你好🌍", "second line"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("readArchiveLogLines yields a trailing fragment without a newline", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "issue8338-gen-"));
    try {
        const file = join(dir, "log.jsonl");
        fs.writeFileSync(file, "a\nb");
        assert.deepEqual([...readArchiveLogLines(file)], ["a", "b"]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("a multi-megabyte multibyte session round-trips through the streaming restore (#8338)", () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "issue8338-scale-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        // ~3 MiB of CJK + emoji so the archive line straddles the 1 MiB read
        // chunks many times over; a broken decoder would corrupt it and the
        // byte-compare below would catch it.
        const big = "你好 🌍 context compression ".repeat(100_000);
        store.ingestSession(session("huge", big));
        assert.equal(store.archiveSession("huge", { archiveDir }).ok, true);
        assert.equal(store.restoreArchived("huge", { archiveDir }).ok, true);
        const msgs = store.getMessages("huge");
        assert.equal(msgs.length, 1);
        // The CAS content of a message row is the serialized message; the big
        // text rides inside its `text` field. A decoder corruption at a chunk
        // boundary would surface here as a mismatch (or a parse failure).
        const parsed = JSON.parse(msgs[0].content) as { text: string };
        assert.equal(parsed.text, big);
    } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});