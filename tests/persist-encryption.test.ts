import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "../src/persist.ts";
import { createStorageCodec, ENCRYPT_MAGIC } from "../src/encrypt.ts";
import type { Session } from "../src/session.ts";
import { createInitialState } from "acp-kernel";
import { rmrf } from "./tmp-rm.ts";

// #9272: envelope encryption (BILIENC1) is retired together with the legacy
// (pure-JSON) storage mode. The SQLite index is the store of record and has
// never been encrypted. These tests pin the retirement: a key in the
// environment REFUSES the store at construction, old BILIENC1 files are
// detected and rejected loudly on read (never skipped as silent garbage), and
// the compression lane (BILIZSTD1) is untouched.

type LogLine = { level: string; msg: string };

function makeSession(id: string): Session {
    return {
        id,
        meta: { protocol: "openai", upstreamOrigin: "http://upstream" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    } as unknown as Session;
}

interface Harness {
    dir: string;
    logs: LogLine[];
}

async function withTempDir(name: string, fn: (h: Harness) => Promise<void>): Promise<void> {
    await test(name, async () => {
        const dir = mkdtempSync(join(tmpdir(), "bili-encrypt-"));
        const logs: LogLine[] = [];
        const h = { dir, logs };
        try {
            await fn(h);
        } finally {
            delete process.env.BILI_ENCRYPTION_KEY;
            delete process.env.BILI_PERSIST_ZSTD;
            rmrf(dir);
        }
    });
}

function newStore(h: Harness, debounceMs = 0): SessionStore {
    return new SessionStore({
        dir: h.dir,
        debounceMs,
        enabled: true,
        log: (level, msg) => h.logs.push({ level, msg }),
    });
}

function sessionFile(h: Harness, id: string): string {
    const hash = createHash("sha256").update(id, "utf8").digest("hex").slice(0, 24);
    return join(h.dir, "openai", "upstream_" + hash + ".json");
}

test("a key in the environment refuses the store at construction (#9272)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-encrypt-retired-"));
    try {
        // Any value — valid key material, base64, garbage, wrong length — is
        // refused: the encryption lane is gone, there is nothing to parse a
        // key FOR. The refusal names the retirement, not a key-format error.
        for (const key of [randomBytes(32).toString("hex"), randomBytes(32).toString("base64"), "beef", "00".repeat(31)]) {
            process.env.BILI_ENCRYPTION_KEY = key;
            try {
                assert.throws(
                    () => new SessionStore({ dir, debounceMs: 0, enabled: false }),
                    /envelope encryption was retired/,
                    "key shape refused: " + key.slice(0, 6) + "...",
                );
            } finally {
                delete process.env.BILI_ENCRYPTION_KEY;
            }
        }
    } finally {
        rmrf(dir);
    }
});

await withTempDir("an empty or whitespace key does not refuse — the lane is gone, not gated", async (h) => {
    process.env.BILI_ENCRYPTION_KEY = "   ";
    const store = newStore(h);
    store.cancelAll();
    store.closeQuietly();
});

await withTempDir("old BILIENC1 files are detected and rejected loudly on read (#9272)", async (h) => {
    // The retirement cannot decrypt what older releases wrote; it must NOT
    // skip the file silently either — decode throws with migration guidance.
    const readCodec = createStorageCodec({ compress: true })!;
    const fake = Buffer.concat([ENCRYPT_MAGIC, randomBytes(64)]);
    assert.throws(() => readCodec.decode(fake), /BILIENC1-encrypted/);
    void h;
});

await withTempDir("boot leaves foreign and corrupt files alone (no rewrites, no crashes)", async (h) => {
    mkdirSync(join(h.dir, "openai"), { recursive: true });
    const spill = join(h.dir, "openai", "s-spill.fb.json");
    const spillBody = JSON.stringify({ version: 3, savedAt: Date.now(), id: "s-spill", payload: {} });
    writeFileSync(spill, spillBody, "utf8");
    const corrupt = join(h.dir, "openai", "garbage_deadbeef.json");
    writeFileSync(corrupt, "%%% not json %%%", "utf8");

    const store = newStore(h);
    try {
        const loaded = await store.boot();
        assert.equal(loaded.size, 0, "neither fake file is a valid session record");
        assert.equal(readFileSync(spill, "utf8"), spillBody, "foreign spill file byte-identical");
        assert.equal(readFileSync(corrupt, "utf8"), "%%% not json %%%", "unreadable file left in place");
    } finally {
        store.cancelAll();
    }
});

await withTempDir("boot sweeps orphaned temps left by a crashed write", async (h) => {
    // A real session file (zstd opted out = plain JSON), plus a stale temp
    // from a process death between temp write and rename. Boot sweeps it.
    process.env.BILI_PERSIST_ZSTD = "0";
    const writer = newStore(h);
    await writer.writeNow(makeSession("s-crash"));
    writer.cancelAll();
    delete process.env.BILI_PERSIST_ZSTD;

    const file = sessionFile(h, "s-crash");
    const orphan = file + ".tmp-enc-99999-1700000000000";
    writeFileSync(orphan, "stale temp from a crashed write");

    const store = newStore(h);
    try {
        const loaded = await store.boot();
        assert.equal(loaded.size, 1, "session loads");
        assert.equal(existsSync(orphan), false, "orphaned temp swept on next boot");
    } finally {
        store.cancelAll();
    }
});

await withTempDir("without zstd, files stay plaintext", async (h) => {
    process.env.BILI_PERSIST_ZSTD = "0";
    const store = newStore(h);
    try {
        await store.writeNow(makeSession("s-plain"));
        assert.equal(readFileSync(sessionFile(h, "s-plain"), "utf8")[0], "{", "plain JSON on disk");
        const loaded = await store.boot();
        assert.equal(loaded.size, 1);
    } finally {
        store.cancelAll();
    }
});
