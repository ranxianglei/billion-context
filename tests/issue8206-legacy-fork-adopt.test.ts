import assert from "node:assert";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const XDG = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8206-"));
process.env.XDG_DATA_HOME = path.join(XDG, "data");
process.env.XDG_STATE_HOME = path.join(XDG, "state");
process.env.XDG_CACHE_HOME = path.join(XDG, "cache");
process.env.XDG_CONFIG_HOME = path.join(XDG, "config");
process.env.BILI_PERSIST = "1";
process.env.BILI_STORAGE_UNIFIED = "sqlite";
process.env.NODE_ENV = "test";
// Egress plane defaults ON since #8452 (7-table schema, no legacy `messages`;
// any self-generated h_ id fails the egress_flow write). This legacy-fork-adopt
// suite exercises the legacy storage tier, not the egress plane — pin it OFF.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

const { createInitialState, defaultConfig } = await import("../kernel/src/index.ts");
const { anthropicToCore } = await import("../kernel/src/wire/index.ts");
const { SessionStore, _setStoreForTest } = await import("../src/persist.ts");
const { createSession, zeroStats } = await import("../src/session.ts");
const { startServer } = await import("../src/server.ts");
const { _setForTest: setRegistryForTest } = await import("../src/registry.ts");
const { setLogCapture } = await import("../src/logger.ts");
const {
    buildIncomingIdentityIndex,
    isLegacyForkLaneId,
    laneContinuesBetterThanRaw,
    maybeAdoptLegacyForkLaneForSession,
    scoreTailCoverage,
} = await import("../src/legacy-fork-adopt.ts");

import type { CompressionBlock, CoreMessage } from "../kernel/src/types.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";

function makeAnthropicWireMessages(count: number, prefix: string): { role: "user" | "assistant"; content: string }[] {
    const out: { role: "user" | "assistant"; content: string }[] = [];
    for (let i = 0; i < count; i++) {
        out.push({
            role: i % 2 === 0 ? "user" : "assistant",
            content: `${prefix} turn message #${i + 1}`,
        });
    }
    return out;
}

function makeCoreMessages(count: number, prefix: string): CoreMessage[] {
    return anthropicToCore({
        model: "claude-sonnet-4-5",
        max_tokens: 1024,
        messages: makeAnthropicWireMessages(count, prefix),
    }).msgs;
}

function makeBlock(blockId: string, coverage: { startSeq: number; endSeq: number } | null, createdAt: number): CompressionBlock {
    return {
        blockId,
        runId: "r1",
        tier: 1,
        summary: `Summary for ${blockId}`,
        ...(coverage ? { startSeq: coverage.startSeq, endSeq: coverage.endSeq } : {}),
        directBlockIds: [],
        compressedTokens: 200,
        createdAt,
        survivedCount: 0,
        generation: "young",
        active: true,
        expanded: false,
    };
}

function makePersistedSession(opts: {
    id: string;
    messages: CoreMessage[];
    blockCount: number;
    updatedAt: number;
    requests?: number;
    withCcr?: boolean;
}): Session {
    const s = createSession(opts.id, { protocol: "anthropic", upstreamOrigin: "https://api.example.test", label: opts.id.split("|sub:")[0] });
    s.state = createInitialState();
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    for (let i = 0; i < opts.messages.length; i++) {
        opts.messages[i]!.ledgerSeq = i + 1;
        const ref = `m${String(i + 1).padStart(5, "0")}`;
        byRaw[opts.messages[i]!.id] = ref;
        byRef[ref] = opts.messages[i]!.id;
    }
    s.state.messageRefs = { byRaw, byRef };
    s.state.blocks = [];
    for (let b = 0; b < opts.blockCount; b++) {
        const bid = `b${b + 1}`;
        const covered = opts.messages.slice(b, Math.min(b + 2, opts.messages.length));
        const coverage = covered.length > 0 ? { startSeq: b + 1, endSeq: b + covered.length } : null;
        s.state.blocks.push(makeBlock(bid, coverage, opts.updatedAt - (opts.blockCount - b) * 1000));
        s.blockContents.set(bid, {
            one: null,
            full: { text: `Summary for ${bid}`, count: covered.length },
        });
    }
    s.state.nextBlockId = opts.blockCount + 1;
    s.stats = { ...zeroStats(), requests: opts.requests ?? opts.blockCount + 1, lastInputTokens: 40_000 };
    s.lastMessages = opts.messages;
    s.lastMessagesFolded = false;
    s.createdAt = opts.updatedAt - 60_000;
    s.lastSeen = opts.updatedAt;
    if (opts.id.includes("|sub:")) s.metadata.personaNamespace = true;
    if (opts.withCcr) {
        s.contentStore = {
            version: 1,
            byHash: { h1: "stored-original-payload-for-ccr" },
            byRef: {
                m00001: {
                    hash: "h1",
                    rawId: opts.messages[0]?.id ?? "raw-1",
                    kind: "tool output",
                    tokens: 50,
                    chars: 31,
                    head: "stored-original",
                },
            },
        };
        s.contentStoreDirty = true;
    }
    return s;
}

async function seedSession(store: InstanceType<typeof SessionStore>, session: Session): Promise<number> {
    store.flushSync(session);
    await store.waitForReplicas();
    return (await store.sessionUpdatedAtAsync(session.id)) ?? Date.now();
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeScratchDir(tag: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `bili-8206-${tag}-`));
}

test("isLegacyForkLaneId matches only retired 1- and 2-segment 16-hex shapes", () => {
    const raw = "conv-raw-1";
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:0123456789abcdef`), true);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:0123456789abcdef:fedcba9876543210`), true);

    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:t:abcdef012345`), false);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:0123456789abcdef:t:abcdef012345`), false);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:aux`), false);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:aux:title`), false);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:task:12345678`), false);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:0123456789abcdef:fedcba9876543210:extra`), false);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:0123456789ABCDEF`), false);
    assert.equal(isLegacyForkLaneId(raw, `${raw}|sub:short`), false);
    assert.equal(isLegacyForkLaneId(raw, `other-conv|sub:0123456789abcdef`), false);
    assert.equal(isLegacyForkLaneId(`${raw}|sub:0123456789abcdef`, `${raw}|sub:0123456789abcdef|sub:0123456789abcdef`), false);
});

test("adopts newer continued two-segment legacy lane, preserves legacy row, and is one-shot", async () => {
    const dir = makeScratchDir("adopt-2seg");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-adopt-2seg";
        const laneId = `${rawId}|sub:0123456789abcdef:fedcba9876543210`;
        const allMsgs = makeCoreMessages(12, "main-history");
        const tOld = Date.now() - 120_000;
        const tNew = Date.now() - 30_000;

        await seedSession(store, makePersistedSession({ id: rawId, messages: allMsgs.slice(0, 4), blockCount: 2, updatedAt: tOld, requests: 20 }));
        await sleep(5);
        const laneSavedAt = await seedSession(store, makePersistedSession({ id: laneId, messages: allMsgs.slice(0, 10), blockCount: 5, updatedAt: tNew, requests: 50, withCcr: true }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded, "raw key should cold-load");
        assert.equal(loaded.state.blocks.length, 2);

        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: allMsgs,
            store,
            meta: { protocol: "anthropic", upstreamOrigin: "https://api.example.test" },
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "adopted");
        assert.equal(loaded.id, rawId);
        assert.equal(loaded.state.blocks.length, 5);
        assert.equal(loaded.blockContents.size, 5);
        assert.equal(loaded.metadata.personaNamespace, undefined);
        assert.ok(loaded.contentStore?.byHash.h1 === "stored-original-payload-for-ccr");

        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.level, "warn");
        assert.match(logs[0]!.msg, /^\[persist\] adopted orphaned pre-#7525 fork lane /);
        assert.ok(logs[0]!.msg.includes(laneId));

        store.flushSync(loaded);
        await store.waitForReplicas();

        // Legacy row stays untouched in store for bili export / rollback.
        const legacyAfter = await store.loadReadOnlyAsync(laneId);
        assert.ok(legacyAfter, "legacy lane row must remain in store");
        assert.equal(legacyAfter.id, laneId);
        assert.equal(legacyAfter.state.blocks.length, 5);
        assert.equal(legacyAfter.persistedSavedAt, laneSavedAt);

        // One-shot: next cold-load sees raw key newer than legacy lane -> no re-adoption, no warn.
        const reloaded = await store.loadAsync(rawId);
        assert.ok(reloaded);
        assert.equal(reloaded.state.blocks.length, 5);
        const logs2: { level: string; msg: string }[] = [];
        const second = await maybeAdoptLegacyForkLaneForSession({
            session: reloaded,
            incoming: allMsgs,
            store,
            log: (level, msg) => logs2.push({ level, msg }),
        });
        assert.equal(second.status, "none");
        assert.equal(logs2.length, 0);
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("adopts newer continued one-segment legacy lane even when raw key has no row yet", async () => {
    const dir = makeScratchDir("adopt-1seg");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-adopt-1seg";
        const laneId = `${rawId}|sub:abcdef0123456789`;
        const allMsgs = makeCoreMessages(8, "single-seg-history");
        const tLane = Date.now() - 20_000;

        await seedSession(store, makePersistedSession({ id: laneId, messages: allMsgs.slice(0, 6), blockCount: 3, updatedAt: tLane }));

        const freshRaw = createSession(rawId, { protocol: "anthropic", label: rawId });
        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: freshRaw,
            incoming: allMsgs,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "adopted");
        assert.equal(freshRaw.id, rawId);
        assert.equal(freshRaw.state.blocks.length, 3);
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.level, "warn");
        assert.match(logs[0]!.msg, /^\[persist\] adopted orphaned pre-#7525 fork lane /);
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("does not adopt or warn when legacy lane is older than raw key", async () => {
    const dir = makeScratchDir("older");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-older";
        const laneId = `${rawId}|sub:0123456789abcdef:fedcba9876543210`;
        const allMsgs = makeCoreMessages(10, "older-history");
        const tOld = Date.now() - 120_000;
        const tNew = Date.now() - 10_000;

        await seedSession(store, makePersistedSession({ id: laneId, messages: allMsgs.slice(0, 8), blockCount: 4, updatedAt: tOld }));
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: rawId, messages: allMsgs.slice(0, 4), blockCount: 2, updatedAt: tNew }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);
        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: allMsgs,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "none");
        assert.equal(loaded.state.blocks.length, 2);
        assert.equal(logs.length, 0);
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("does not adopt sub-agent legacy lane whose history does not continue incoming and logs one warn", async () => {
    const dir = makeScratchDir("subagent");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-subagent";
        const subLaneId = `${rawId}|sub:1111222233334444:5555666677778888`;
        const mainMsgs = makeCoreMessages(8, "main-convo");
        const subMsgs = makeCoreMessages(8, "unrelated-subagent-task");
        const tRaw = Date.now() - 90_000;
        const tSub = Date.now() - 15_000;

        await seedSession(store, makePersistedSession({ id: rawId, messages: mainMsgs.slice(0, 6), blockCount: 2, updatedAt: tRaw }));
        await sleep(5);
        const subSavedAt = await seedSession(store, makePersistedSession({ id: subLaneId, messages: subMsgs, blockCount: 4, updatedAt: tSub }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);
        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: mainMsgs,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "warned");
        assert.equal(loaded.state.blocks.length, 2, "must keep raw key state untouched");
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.level, "warn");
        assert.ok(logs[0]!.msg.includes(subLaneId));
        assert.ok(logs[0]!.msg.includes("4 block(s)"));
        assert.ok(logs[0]!.msg.includes(new Date(subSavedAt).toISOString()));
        assert.ok(logs[0]!.msg.includes("bili export"));
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("rejects forked sub-agent lane that shares main prefix but diverges at tail", () => {
    const main = makeCoreMessages(10, "shared-main");
    const reviewTail = makeCoreMessages(4, "review-persona-tail");
    const incomingIdx = buildIncomingIdentityIndex(main);

    const rawScore = scoreTailCoverage(
        main.slice(0, 8).map((m) => ({ msgId: m.id, identity: "" })),
        incomingIdx,
    );
    const forkedSubScore = scoreTailCoverage(
        [...main.slice(0, 8), ...reviewTail].map((m) => ({ msgId: m.id, identity: "" })),
        incomingIdx,
    );

    assert.equal(laneContinuesBetterThanRaw(forkedSubScore, rawScore), false);
});

test("does not adopt when raw tail is empty and sub-agent lane matches only 1 of 2 tail messages (warns instead)", async () => {
    const dir = makeScratchDir("empty-raw-1of2");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-empty-raw-1of2";
        const subLaneId = `${rawId}|sub:9999888877776666:5555444433332222`;
        const sharedBoilerplate = anthropicToCore({
            model: "claude-sonnet-4-5",
            max_tokens: 1024,
            messages: [
                { role: "user", content: "continue" },
                { role: "assistant", content: "sub-agent specific answer never seen in main" },
            ],
        }).msgs;
        const incomingMain = anthropicToCore({
            model: "claude-sonnet-4-5",
            max_tokens: 1024,
            messages: [
                { role: "user", content: "main question one" },
                { role: "assistant", content: "main answer one" },
                { role: "user", content: "continue" },
            ],
        }).msgs;

        const subSavedAt = await seedSession(
            store,
            makePersistedSession({ id: subLaneId, messages: sharedBoilerplate, blockCount: 2, updatedAt: Date.now() - 10_000 }),
        );

        const freshRaw = createSession(rawId, { protocol: "anthropic", label: rawId });
        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: freshRaw,
            incoming: incomingMain,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "warned");
        assert.equal(freshRaw.state.blocks.length, 0, "must not adopt 1-of-2 boilerplate match when raw tail is empty");
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.level, "warn");
        assert.ok(logs[0]!.msg.includes(subLaneId));
        assert.ok(logs[0]!.msg.includes("2 block(s)"));
        assert.ok(logs[0]!.msg.includes(new Date(subSavedAt).toISOString()));
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("adopts continued main legacy lane even when a newer sibling sub-agent lane fails the gate", async () => {
    const dir = makeScratchDir("multi-lane");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-multi";
        const mainLaneId = `${rawId}|sub:aaaa1111aaaa1111:bbbb2222bbbb2222`;
        const subLaneId = `${rawId}|sub:cccc3333cccc3333:dddd4444dddd4444`;
        const mainMsgs = makeCoreMessages(12, "multi-main");
        const subMsgs = makeCoreMessages(8, "multi-subagent");
        const now = Date.now();

        await seedSession(store, makePersistedSession({ id: rawId, messages: mainMsgs.slice(0, 4), blockCount: 1, updatedAt: now - 120_000 }));
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: mainLaneId, messages: mainMsgs.slice(0, 10), blockCount: 5, updatedAt: now - 30_000 }));
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: subLaneId, messages: subMsgs, blockCount: 2, updatedAt: now - 5_000 }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);
        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: mainMsgs,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "adopted");
        if (outcome.status === "adopted") assert.equal(outcome.laneId, mainLaneId);
        assert.equal(loaded.state.blocks.length, 5);
        assert.equal(logs.length, 1);
        assert.ok(logs[0]!.msg.includes(mainLaneId));
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("matches plugin-mode host-pinned msgIds via ingest identity hash", async () => {
    const dir = makeScratchDir("plugin-identity");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-plugin-id";
        const laneId = `${rawId}|sub:1234567890abcdef:fedcba0987654321`;
        const mainMsgs = makeCoreMessages(10, "plugin-history");
        const pinnedMsgs: CoreMessage[] = mainMsgs.slice(0, 8).map((m, i) => ({ ...m, id: `host-uuid-${i + 1}` }));
        const now = Date.now();

        await seedSession(store, makePersistedSession({ id: rawId, messages: pinnedMsgs.slice(0, 3), blockCount: 1, updatedAt: now - 60_000 }));
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: laneId, messages: pinnedMsgs, blockCount: 4, updatedAt: now - 10_000 }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: mainMsgs,
            store,
            log: () => {},
        });

        assert.equal(outcome.status, "adopted");
        assert.equal(loaded.state.blocks.length, 4);
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("refuses adoption when the raw key itself is egress-armed", async () => {
    const dir = makeScratchDir("egress-raw");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-egress-raw";
        const laneId = `${rawId}|sub:0123456789abcdef:fedcba9876543210`;
        const allMsgs = makeCoreMessages(10, "egress-raw-history");
        const now = Date.now();

        const rawSeed = makePersistedSession({ id: rawId, messages: allMsgs.slice(0, 4), blockCount: 2, updatedAt: now - 120_000, requests: 20 });
        rawSeed.metadata.egressAuthority = true;
        await seedSession(store, rawSeed);
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: laneId, messages: allMsgs.slice(0, 8), blockCount: 5, updatedAt: now - 20_000, requests: 50 }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);
        loaded.metadata.egressAuthority = true;

        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: allMsgs,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "warned");
        assert.equal(loaded.state.blocks.length, 2, "raw key blocks must stay untouched");
        assert.equal(loaded.metadata.egressAuthority, true, "egressAuthority latch must survive");
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.level, "warn");
        assert.ok(logs[0]!.msg.includes(laneId));
        assert.ok(logs[0]!.msg.includes("egress-armed"));
        assert.ok(logs[0]!.msg.includes("bili export"));
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("refuses adoption when the raw key is incremental-lane-owned", async () => {
    const dir = makeScratchDir("lane-owned-raw");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-lane-owned-raw";
        const laneId = `${rawId}|sub:0123456789abcdef:fedcba9876543210`;
        const allMsgs = makeCoreMessages(10, "lane-owned-history");
        const now = Date.now();

        await seedSession(store, makePersistedSession({ id: rawId, messages: allMsgs.slice(0, 4), blockCount: 2, updatedAt: now - 120_000, requests: 20 }));
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: laneId, messages: allMsgs.slice(0, 8), blockCount: 5, updatedAt: now - 20_000, requests: 50 }));

        // An "inc:"-prefixed session_ext key is exactly what hasLaneExt probes:
        // it marks a session whose messages table the incremental lane consumes
        // positionally and does not resync on cold-load adoption (#8212).
        store.setSessionExt(rawId, "inc:base-seq", 0);

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);

        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: allMsgs,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "warned");
        assert.equal(loaded.state.blocks.length, 2, "raw key blocks must stay untouched");
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.level, "warn");
        assert.ok(logs[0]!.msg.includes(laneId));
        assert.ok(logs[0]!.msg.includes("incremental-lane-owned"));
        assert.ok(logs[0]!.msg.includes("bili export"));
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("ignores :t: token lanes, |sub:aux, and |sub:task: lanes even when newer and overlapping", async () => {
    const dir = makeScratchDir("ignored-shapes");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-ignored";
        const allMsgs = makeCoreMessages(10, "overlap-history");
        const tRaw = Date.now() - 100_000;
        const tNew = Date.now() - 10_000;

        await seedSession(store, makePersistedSession({ id: rawId, messages: allMsgs.slice(0, 4), blockCount: 1, updatedAt: tRaw }));
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: `${rawId}|sub:0123456789abcdef:t:abcdef012345`, messages: allMsgs.slice(0, 8), blockCount: 4, updatedAt: tNew }));
        await seedSession(store, makePersistedSession({ id: `${rawId}|sub:t:abcdef012345`, messages: allMsgs.slice(0, 8), blockCount: 4, updatedAt: tNew + 1000 }));
        await seedSession(store, makePersistedSession({ id: `${rawId}|sub:aux`, messages: allMsgs.slice(0, 8), blockCount: 4, updatedAt: tNew + 2000 }));
        await seedSession(store, makePersistedSession({ id: `${rawId}|sub:task:12345678`, messages: allMsgs.slice(0, 8), blockCount: 4, updatedAt: tNew + 3000 }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);
        const logs: { level: string; msg: string }[] = [];
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: allMsgs,
            store,
            log: (level, msg) => logs.push({ level, msg }),
        });

        assert.equal(outcome.status, "none");
        assert.equal(loaded.state.blocks.length, 1);
        assert.equal(logs.length, 0);
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("keeps request counter monotonic when adopted lane has fewer requests than stale raw key", async () => {
    const dir = makeScratchDir("monotonic");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    try {
        const rawId = "sess-monotonic";
        const laneId = `${rawId}|sub:aaaa1111bbbb2222:cccc3333dddd4444`;
        const allMsgs = makeCoreMessages(10, "monotonic-history");
        const tOld = Date.now() - 120_000;
        const tNew = Date.now() - 20_000;

        await seedSession(store, makePersistedSession({ id: rawId, messages: allMsgs.slice(0, 4), blockCount: 2, updatedAt: tOld, requests: 500 }));
        await sleep(5);
        await seedSession(store, makePersistedSession({ id: laneId, messages: allMsgs.slice(0, 8), blockCount: 6, updatedAt: tNew, requests: 120 }));

        const loaded = await store.loadAsync(rawId);
        assert.ok(loaded);
        const outcome = await maybeAdoptLegacyForkLaneForSession({
            session: loaded,
            incoming: allMsgs,
            store,
            log: () => {},
        });
        assert.equal(outcome.status, "adopted");
        assert.ok(loaded.stats.requests >= 500);
        assert.equal(loaded.state.blocks.length, 6);

        store.flushSync(loaded);
        await store.waitForReplicas();

        const reloaded = await store.loadAsync(rawId);
        assert.ok(reloaded);
        assert.equal(reloaded.state.blocks.length, 6);
        assert.ok(reloaded.stats.requests >= 500);
    } finally {
        store.closeQuietly();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("request path adopts orphaned legacy lane on cold-load over HTTP without rewriting legacy row", async () => {
    const dir = makeScratchDir("http-e2e");
    const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
    _setStoreForTest(store);
    setRegistryForTest({});

    const upstream = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify({
                id: "msg_test_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-5",
                content: [{ type: "text", text: "ok" }],
                stop_reason: "end_turn",
                usage: { input_tokens: 1200, output_tokens: 12 },
            }),
        );
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

    const rawId = "http-raw-8206";
    const laneId = `${rawId}|sub:0123456789abcdef:fedcba9876543210`;
    const wireMsgs = makeAnthropicWireMessages(11, "e2e-main");
    const coreMsgs = anthropicToCore({
        model: "claude-sonnet-4-5",
        max_tokens: 1024,
        messages: wireMsgs,
    }).msgs;

    const tOld = Date.now() - 120_000;
    const tNew = Date.now() - 20_000;
    await seedSession(store, makePersistedSession({ id: rawId, messages: coreMsgs.slice(0, 4), blockCount: 1, updatedAt: tOld, requests: 10 }));
    await sleep(5);
    const laneSavedAt = await seedSession(store, makePersistedSession({ id: laneId, messages: coreMsgs.slice(0, 9), blockCount: 4, updatedAt: tNew, requests: 40 }));

    const captured: { level: string; msg: string }[] = [];
    setLogCapture((level, msg) => captured.push({ level, msg }));
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: upstreamOrigin,
        routes: { [upstreamOrigin]: { models: { "claude-sonnet-4-5": { context: 200_000 } } } },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    try {
        const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-api-key": "test-key",
                "anthropic-version": "2023-06-01",
                "x-claude-code-session-id": rawId,
            },
            body: JSON.stringify({
                model: "claude-sonnet-4-5",
                max_tokens: 1024,
                messages: wireMsgs,
            }),
        });
        assert.equal(res.status, 200);
        await res.text();

        assert.ok(
            captured.some((l) => l.level === "warn" && l.msg.includes("[persist] adopted orphaned pre-#7525 fork lane") && l.msg.includes(laneId)),
            `expected adoption warn log, got: ${JSON.stringify(captured)}`,
        );

        await store.waitForReplicas();

        const savedRaw = await store.loadReadOnlyAsync(rawId);
        assert.ok(savedRaw);
        assert.equal(savedRaw.state.blocks.length, 4, "raw key should now hold the adopted lane's 4 blocks");

        const savedLegacy = await store.loadReadOnlyAsync(laneId);
        assert.ok(savedLegacy, "legacy row must remain intact in store");
        assert.equal(savedLegacy.state.blocks.length, 4);
        assert.equal(savedLegacy.persistedSavedAt, laneSavedAt);
    } finally {
        setLogCapture(null);
        proxy.closeAllConnections?.();
        upstream.closeAllConnections?.();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        store.closeQuietly();
        _setStoreForTest(new SessionStore({ enabled: false }));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
