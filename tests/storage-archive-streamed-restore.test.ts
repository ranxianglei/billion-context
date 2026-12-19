import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UnifiedStore, readJsonlLinesSync } from "../src/storage/store.ts";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";

function collect(gen: Generator<string>): string[] {
    const out: string[] = [];
    for (const line of gen) out.push(line);
    return out;
}

function session(id: string, text: string): LegacySessionLike {
    return {
        id, createdAt: 1000, lastSeen: 2000, meta: { protocol: "openai" }, stats: {}, metadata: {},
        state: {
            blocks: [{ blockId: "b1", runId: 1, active: true, createdAt: 1000, tier: 1,
                summary: "retained summary", kind: "fold", reason: "test",
                effectiveMessageIds: [`${id}-message`], directMessageIds: [] }],
            nextBlockId: 2, nextRunId: 2, messageRefs: { byRaw: {}, byRef: {} },
        },
        blockContents: new Map(),
        lastMessages: [{ id: `${id}-message`, role: "user", contentType: "text", text }],
        lastMessagesFolded: false,
    } as unknown as LegacySessionLike;
}

// #8339: the streamed reader must reassemble a multi-byte UTF-8 sequence that
// straddles a chunk boundary. é=2 bytes (C3 A9), €=3 bytes (E2 82 AC),
// 😀=4 bytes (F0 9F 98 80). With chunkBytes as small as 1 every sequence is
// split; StringDecoder must rebuild it. Output must be identical for every
// chunk size — the reader's correctness must not depend on the chunk size.
test("readJsonlLinesSync reassembles multi-byte UTF-8 split across chunk boundaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamed-reader-"));
    try {
        const file = join(dir, "log.jsonl");
        writeFileSync(file, "héllo\nwörld😀\n€uro café\n", "utf8");
        const expected = ["héllo", "wörld😀", "€uro café"];
        for (const chunkBytes of [1, 2, 3, 5, 7, 13, 1024]) {
            assert.deepEqual(collect(readJsonlLinesSync(file, chunkBytes)), expected, `chunkBytes=${chunkBytes}`);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("readJsonlLinesSync handles blank lines, missing trailing newline, empty file, single line", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamed-reader-edge-"));
    try {
        const file = join(dir, "log.jsonl");
        // blank interior line is yielded as "" (consumers skip it)
        writeFileSync(file, "a\n\nb", "utf8");
        assert.deepEqual(collect(readJsonlLinesSync(file, 1)), ["a", "", "b"]);
        // no trailing newline: the final line is still yielded
        writeFileSync(file, "solo", "utf8");
        assert.deepEqual(collect(readJsonlLinesSync(file, 2)), ["solo"]);
        // empty file: no lines
        writeFileSync(file, "", "utf8");
        assert.deepEqual(collect(readJsonlLinesSync(file, 4)), []);
        // a trailing newline does NOT produce a trailing empty element
        // (differs from split("\n") only by that trailing "" — consumers skip blanks)
        writeFileSync(file, "x\ny\n", "utf8");
        assert.deepEqual(collect(readJsonlLinesSync(file, 1)), ["x", "y"]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// #8339: the reader scales to many lines (the reporter's log had 409 lines and
// 1 GiB; the mechanism is size-independent — it reads fixed chunks and never
// holds the whole file in one string).
test("readJsonlLinesSync scales to many lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamed-reader-many-"));
    try {
        const file = join(dir, "log.jsonl");
        const lines: string[] = [];
        for (let i = 0; i < 10000; i++) lines.push(JSON.stringify({ sessionId: `s${i}`, n: i }));
        writeFileSync(file, lines.join("\n") + "\n", "utf8");
        const out = collect(readJsonlLinesSync(file));
        assert.equal(out.length, 10000);
        assert.equal((JSON.parse(out[0]) as { n: number }).n, 0);
        assert.equal((JSON.parse(out[9999]) as { n: number }).n, 9999);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// #8339: a single line LARGER than the chunk size (the reporter's largest line
// was 77 MiB) must still be yielded whole — the carry buffer grows past one
// chunk. Here a ~2 MiB line is read with the default 1 MiB chunk.
test("readJsonlLinesSync yields a single line larger than the chunk size", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamed-reader-bigline-"));
    try {
        const file = join(dir, "log.jsonl");
        const big = "x".repeat(2 * 1024 * 1024);
        const obj = { sessionId: "big", big };
        writeFileSync(file, JSON.stringify(obj) + "\n", "utf8");
        const out = collect(readJsonlLinesSync(file));
        assert.equal(out.length, 1);
        assert.deepEqual(JSON.parse(out[0]), obj);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// #8339 fix 4: a read failure must be reported honestly as `export-unreadable`
// (with the real cause logged), never relabelled `export-corrupt`. A DIRECTORY
// named archive.jsonl makes existsSync pass but the read fail (EISDIR on Linux
// where openSync(dir) succeeds; openSync itself throws on Windows) — either way
// the verdict is export-unreadable.
test("restoreArchived reports export-unreadable when the log cannot be read", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamed-unreadable-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        mkdirSync(archiveDir, { recursive: true });
        mkdirSync(join(archiveDir, UnifiedStore.ARCHIVE_LOG_NAME));
        assert.deepEqual(store.restoreArchived("anything", { archiveDir }), { ok: false, reason: "export-unreadable" });
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("restoreBlock reports export-unreadable when the block log cannot be read", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamed-unreadable-block-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        mkdirSync(archiveDir, { recursive: true });
        mkdirSync(join(archiveDir, UnifiedStore.BLOCK_ARCHIVE_LOG_NAME));
        assert.deepEqual(store.restoreBlock("anything", "b1", { archiveDir }), { ok: false, reason: "export-unreadable" });
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

// #8339: the streamed archive→restore round-trip preserves multi-byte content
// and leaves other sessions' lines intact (the rewrite is streamed too).
test("streamed restore round-trips multi-byte content and leaves other sessions intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "streamed-roundtrip-"));
    const store = UnifiedStore.open(join(dir, "index.db"));
    try {
        const archiveDir = join(dir, "archive");
        store.ingestSession(planIngest(session("alpha", "café 😀 naïve")));
        store.ingestSession(planIngest(session("beta", "plain text")));
        const beforeAlpha = store.getMessages("alpha");
        assert.ok(store.archiveSession("alpha", { archiveDir }).ok);
        assert.ok(store.archiveSession("beta", { archiveDir }).ok);
        const file = join(archiveDir, UnifiedStore.ARCHIVE_LOG_NAME);
        const betaLine = readFileSync(file, "utf8").split("\n").find((l) => l.includes('"sessionId":"beta"'))!;
        assert.deepEqual(store.restoreArchived("alpha", { archiveDir }), { ok: true });
        // multi-byte content survives the streamed archive→restore round-trip
        assert.deepEqual(store.getMessages("alpha"), beforeAlpha);
        // beta's line is untouched by the streamed rewrite
        assert.ok(readFileSync(file, "utf8").split("\n").includes(betaLine));
        assert.deepEqual(store.restoreArchived("beta", { archiveDir }), { ok: true });
        assert.deepEqual(store.restoreArchived("absent", { archiveDir }), { ok: false, reason: "export-missing" });
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
});