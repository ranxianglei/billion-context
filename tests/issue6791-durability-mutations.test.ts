import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/persist.ts";
import { createSession, type Session } from "../src/session.ts";

process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_STORAGE_JSON_WRITER = "off";
// Exercise the raw messages table, as in storage-ingest-watermark.test.ts.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

function setup(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "bili-6791-"));
    const store = new SessionStore({ dir, enabled: true, debounceMs: 60_000 });
    t.after(() => {
        store.closeQuietly();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    });
    const shadow = store["shadow"];
    assert.ok(shadow?.readsUnified);
    const record = t.mock.method(shadow, "record");
    const session = createSession("mutation", { protocol: "anthropic" });
    session.inFlight = 1;
    session.lastMessages = ["first", "middle", "before"].map((text) => ({ id: text, role: "user", contentType: "text", text }));
    session.lastMessagesFolded = false;
    function schedule() {
        store.ingestRowsNow(session);
        assert.equal(record.mock.callCount(), 1);
        session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
        store.scheduleSave(session);
        return store.afterNextFlush(session.id);
    }
    return { store, session, schedule, ingests: () => record.mock.callCount(), read: () => shadow.viewFor(session.id) };
}

test("#6791 unchanged raw tail still skips the second SQLite ingest", async (t) => {
    const { schedule, ingests, read } = setup(t);
    assert.equal(await schedule(), true);
    assert.equal(read()?.lastMessages?.at(-1)?.text, "before");
    assert.equal(ingests(), 1);
});

test("#6791 an unused proof cannot suppress an unrelated later save", async (t) => {
    const { store, session, ingests } = setup(t);
    store.ingestRowsNow(session);
    await new Promise<void>((resolve) => setImmediate(resolve));
    session.revisionEpoch = (session.revisionEpoch ?? 0) + 1;
    store.scheduleSave(session);
    assert.equal(await store.afterNextFlush(session.id), true);
    assert.equal(ingests(), 2);
});

test("#6791 an in-place stats update before the microtask lands in SQLite", async (t) => {
    const { session, schedule, read, ingests } = setup(t);
    const flushed = schedule();
    session.stats.outputTokens = 37;
    assert.equal(await flushed, true);
    assert.equal(read()?.stats.outputTokens, 37);
    assert.equal(ingests(), 2);
});

test("#6791 an in-place raw tail edit before the microtask lands in SQLite", async (t) => {
    const { session, schedule, read, ingests } = setup(t);
    const flushed = schedule();
    session.lastMessages!.at(-1)!.text = "edited";
    assert.equal(await flushed, true);
    assert.equal(read()?.lastMessages?.at(-1)?.text, "edited");
    assert.equal(ingests(), 2);
});

test("#6791 a rewritten interior slot cannot ride the trusted SQLite prefix", async (t) => {
    const { session, schedule, read } = setup(t);
    const flushed = schedule();
    session.lastMessages![1].text = "altered";
    session.stats.outputTokens = 37;
    assert.equal(await flushed, true);
    assert.equal(read()?.lastMessages?.[1].text, "altered");
});

test("#6791 the proof covers the input before commit listeners run", async (t) => {
    const { store, session, schedule, read } = setup(t);
    store.setSessionCommitListener(() => { session.stats.outputTokens = 42; });
    assert.equal(await schedule(), true);
    assert.equal(read()?.stats.outputTokens, 42);
});

test("#6791 an in-place retained plugin snapshot edit forces another ingest", async (t) => {
    const { session, schedule, read } = setup(t);
    session.metadata.publicSnapshotRetained = true;
    session.pluginSnapshot = [{ id: "plugin", role: "user", contentType: "text", text: "before" }];
    const flushed = schedule();
    session.pluginSnapshot[0].text = "edited";
    assert.equal(await flushed, true);
    assert.equal(read()?.pluginSnapshot?.[0].text, "edited");
});

test("#6791 a custom serializer masking a stats change cannot arm a skip", async (t) => {
    const { session, schedule, read } = setup(t);
    Object.defineProperty(session.stats, "toJSON", { value: () => ({}) });
    const flushed = schedule();
    session.stats.outputTokens = 37;
    assert.equal(await flushed, true);
    assert.equal(read()?.stats.outputTokens, 37);
});

// SQLite preserves first-sight timestamps independently of content identity.
const edits: Record<string, (s: Session) => void> = {
    "message ts": (s) => { s.lastMessages![0].ts = 123; },
    "non-enumerable ts": (s) => { Object.defineProperty(s.lastMessages![0], "ts", { value: 123 }); },
    "raw/folded flag": (s) => { s.lastMessagesFolded = true; },
    "state": (s) => { s.state.nextBlockId++; },
    "state identity": (s) => { s.state = { ...s.state }; },
    "raw tail identity": (s) => { s.lastMessages = [...s.lastMessages!]; },
    "tail length": (s) => { s.lastMessages!.pop(); },
    "nested state": (s) => { s.state.messageRefs.byRaw.first = "m0001"; },
    "meta": (s) => { s.meta.label = "edited"; },
    "createdAt": (s) => { s.createdAt--; },
    "metadata": (s) => { s.metadata.probe = 1; },
    "block contents": (s) => { s.blockContents.set("b1", { one: null, full: { text: "block", count: 1 } }); },
};

test("#6791 unserializable metadata cannot escape the microtask or bypass the builder", { timeout: 5000 }, async (t) => {
    const { session, schedule, ingests } = setup(t);
    const flushed = schedule();
    session.metadata.self = session.metadata;
    await flushed; // The sidecar owns the verdict on an invalid record.
    assert.equal(ingests(), 2);
});

for (const [field, edit] of Object.entries(edits)) {
    test(`#6791 changing ${field} forces the coalesced build`, async (t) => {
        const { session, schedule, ingests } = setup(t);
        const flushed = schedule();
        edit(session);
        assert.equal(await flushed, true);
        assert.equal(ingests(), 2);
    });
}
