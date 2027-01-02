process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "9963-cont-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import type { BiliMessage } from "acp-kernel/wire";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { stampFlowNumbers } from "../src/server/egress-lane-io.ts";
import { assembleIncrementalView, IncrementalResendError, EGRESS_LAST_ANCHOR_KEY } from "../src/server/egress-incremental.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };
type Db = ReturnType<typeof openSqliteDatabase>["db"];
type SessionStoreType = InstanceType<typeof SessionStore>;

function openStore(dir: string): SessionStoreType {
    const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(s);
    return s;
}
function closeStore(store: SessionStoreType, dir: string, db: Db | null): void {
    _resetStoreForTest();
    store.closeQuietly();
    db?.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* EBUSY */ }
}

// ---- Test A: a dead rid the flow NEVER issued is forged/stale -> loud hard fail
// (rule 0: no silent recovery). Only a flow-ISSUED dead anchor may continue. ----
const TURN1 = [
    { id: "r1", role: "user", text: "hello-1" },
    { id: "r2", role: "assistant", text: "world-2", direction: "res" },
    { id: "r3", role: "user", text: "tool-result-3" },
    { id: "r4", role: "assistant", text: "reply-4", direction: "res" },
] as unknown as CoreMessage[];

test("#9963: a dead anchor rid never issued in the flow hard-fails (no silent recovery)", () => {
    const dir = mkdtempSync(join(tmpdir(), "9963-forged-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "9963-forged";
        const ustore = () => store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: TURN1, systemText: "sys", nowMs: 1_000_000 }));
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 4);
        // rid 999 was never booked (no I birth row in the flow) and is not live.
        const hit = {
            anchorRid: 999, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "openai", bodySystemText: "",
        } as never;
        let caught: unknown = null;
        try {
            assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: () => {}, lastAnchorRid: 4 });
        } catch (e) { caught = e; }
        assert.ok(caught instanceof IncrementalResendError, "a forged dead rid must hard-fail");
        assert.match((caught as Error).message, /is not a live ledger row in the egress ledger/);
        // the flow probe itself: issued for a real rid, not for a forged one.
        assert.equal(ustore().egressFlowRidIssued!(sid, 2), true, "rid2 was issued");
        assert.equal(ustore().egressFlowRidIssued!(sid, 999), false, "rid999 was never issued");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

// ---- Test B: the continuation record leg retires NOTHING — the fold summary
// carrier survives and the client tail appends fresh (no D op). This is the
// #10147 regression guard: a reconcile would D-retire the carrier. ----
const MESSAGES = Array.from({ length: 80 }, (_, i) => ({
    id: `r${i + 1}`,
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    text: "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
    ...(i % 2 ? { direction: "res" } : {}),
})) as unknown as CoreMessage[];
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] });

function makeCtx(sessionId: string, messages: CoreMessage[] = MESSAGES): Ctx {
    const session = {
        id: sessionId,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
        metadata: {} as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
    const ctx = {
        core: createCore(),
        config: defaultConfig(200000, { preserveRecentMessages: 5, preserveRecentTokens: 0 }),
        messages: [...messages],
        session,
        log: (_m: string) => undefined,
    } as Ctx;
    ctx.session.state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    return ctx;
}
function persistable(ctx: Ctx, messages: CoreMessage[]): never {
    return { ...ctx.session, lastMessages: messages as never, lastMessagesFolded: false, pluginSnapshot: undefined } as never;
}

test("#9963: continuation books the tail with NO D op — the fold summary carrier survives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "9963-cont-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "9963-cont";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 }));
        await store.writeNow(persistable(ctx, ctx.messages));
        const view1 = ustore().egressStateView(sid);
        const anchorRid = view1.filter((r) => r.direction === "res" && typeof r.rid === "number" && r.rid >= 10 && r.rid <= 40)[0]!.rid as number;
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, anchorRid);

        // the real fold (books D-run + summary carrier via bookEgressCompressFold)
        const view0 = ustore().egressStateView(sid);
        const byRaw = ctx.session.state.messageRefs.byRaw;
        const conversation = view0.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary"));
        const rebuilt = rebuildCoreFromLog(conversation);
        assert.ok(rebuilt);
        const stamped = stampFlowNumbers(rebuilt, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
        ctx.messages = stamped as unknown as CoreMessage[];
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied");
        ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" });

        const view2 = ustore().egressStateView(sid);
        const carrier = view2.find((r) => r.type === "acp_summary");
        assert.ok(carrier, "the fold booked a summary carrier");
        assert.equal(view2.filter((r) => r.direction === "res" && r.rid === anchorRid).length, 0, "anchor retired by the fold");
        const dBefore = ustore().egressFlowPage(sid, 0, 100000).rows.filter((r) => r.rowType === "D").length;
        const maxSeqBefore = ustore().egressStateMaxSeq(sid);

        // assemble the continuation (dead flow-issued anchor) — must not reconcile
        const hit = {
            anchorRid, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        const v = assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: () => {}, lastAnchorRid: anchorRid });
        assert.notEqual(v.reconcile, true);
        assert.equal(v.reconcileAnchorRid, undefined);

        // Record the client's fresh tail through the same planner dispatch the
        // incremental lane uses (incrementalResend=true, reanchor=false → the
        // upsertEgressRows leg). Production records the kernel output minus the
        // carrier with prev=base (lane-run.ts / core-pipeline.ts #9556); here we
        // isolate the tail to prove the leg itself never D-retires the carrier.
        const tailConv = [
            { id: "u-new", role: "user", text: "the client's new question after the fold" },
            { id: "a-new", role: "assistant", text: "the regenerated reply", direction: "res" },
        ] as unknown as CoreMessage[];
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: tailConv, systemText: "sys", nowMs: 1_005_000, incrementalResend: true, reanchor: false }));

        const view3 = ustore().egressStateView(sid);
        assert.ok(view3.some((r) => r.type === "acp_summary"), "the summary carrier is STILL live after the continuation turn");
        const dAfter = ustore().egressFlowPage(sid, 0, 100000).rows.filter((r) => r.rowType === "D").length;
        assert.equal(dAfter, dBefore, "the continuation turn wrote NO D op (retired nothing — #10147's bug)");
        const newOps = ustore().egressFlowPage(sid, maxSeqBefore, 100000).rows;
        assert.ok(newOps.length > 0 && newOps.every((r) => r.rowType !== "D"), "only I/U ops after the fold, never D");
        assert.ok(view3.some((r) => typeof r.rid === "number" && r.rid > (carrier!.rid as number)), "the tail booked fresh above the carrier");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

// ---- Test C: fail-closed shim — a store WITHOUT the flow probe must hard-fail
// on a dead (fold-retired) anchor, even though the rid WAS issued (no silent
// recovery without flow validation, rule 0). ----
test("#9963: a store shim lacking egressFlowRidIssued fails closed on a dead anchor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "9963-shim-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "9963-shim";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 }));
        await store.writeNow(persistable(ctx, ctx.messages));
        const view1 = ustore().egressStateView(sid);
        const anchorRid = view1.filter((r) => r.direction === "res" && typeof r.rid === "number" && r.rid >= 10 && r.rid <= 40)[0]!.rid as number;
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, anchorRid);
        const view0 = ustore().egressStateView(sid);
        const byRaw = ctx.session.state.messageRefs.byRaw;
        const conversation = view0.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary"));
        const rebuilt = rebuildCoreFromLog(conversation);
        assert.ok(rebuilt);
        const stamped = stampFlowNumbers(rebuilt, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
        ctx.messages = stamped as unknown as CoreMessage[];
        assert.equal(applyRanges(SPEC(), ctx).outcome, "applied");
        ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" });
        const view2 = ustore().egressStateView(sid);
        assert.equal(view2.filter((r) => r.direction === "res" && r.rid === anchorRid).length, 0, "anchor retired by the fold");
        assert.equal(ustore().egressFlowRidIssued!(sid, anchorRid), true, "the dead anchor WAS issued");
        // The shim has egressStateView but NO flow probe → cannot prove issuance →
        // must hard-fail rather than continue (fail closed).
        const real = ustore();
        const shim = { egressStateView: (s: string) => real.egressStateView(s) } as never;
        const hit = {
            anchorRid, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        let caught: unknown = null;
        try {
            assembleIncrementalView({ hit, st: shim, sessionId: sid, log: () => {}, lastAnchorRid: anchorRid });
        } catch (e) { caught = e; }
        assert.ok(caught instanceof IncrementalResendError, "a shim without the flow probe must hard-fail (fail closed)");
        assert.match((caught as Error).message, /is not a live ledger row in the egress ledger/);
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

// ---- Test D: a NON-EMPTY client tail through the assembler — the continuation
// seeds the whole live view (carrier included) AND appends + re-keys the decoded
// tail (exercises parseTailElements/convertTail/rekeyWindowCores, not just the
// record leg). ----
test("#9963: continuation appends a non-empty client tail onto the carrier-bearing seed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "9963-tail-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "9963-tail";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 }));
        await store.writeNow(persistable(ctx, ctx.messages));
        const view1 = ustore().egressStateView(sid);
        const anchorRid = view1.filter((r) => r.direction === "res" && typeof r.rid === "number" && r.rid >= 10 && r.rid <= 40)[0]!.rid as number;
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, anchorRid);
        const view0 = ustore().egressStateView(sid);
        const byRaw = ctx.session.state.messageRefs.byRaw;
        const conversation = view0.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary"));
        const rebuilt = rebuildCoreFromLog(conversation);
        assert.ok(rebuilt);
        const stamped = stampFlowNumbers(rebuilt, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
        ctx.messages = stamped as unknown as CoreMessage[];
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied");
        ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" });
        const view2 = ustore().egressStateView(sid);
        assert.ok(view2.find((r) => r.type === "acp_summary"), "fold booked a carrier");
        assert.equal(view2.filter((r) => r.direction === "res" && r.rid === anchorRid).length, 0, "anchor retired by the fold");

        // Build a real wire body: [anchor element (server reply), tail user, tail assistant].
        const elems = [
            { role: "assistant", content: [{ type: "text", text: "the old reply carrying the dead anchor" }] },
            { role: "user", content: [{ type: "text", text: "the client's new question after the fold" }] },
            { role: "assistant", content: [{ type: "text", text: "the regenerated reply" }] },
        ];
        const elemTexts = elems.map((e) => JSON.stringify(e));
        let bodyText = '{"messages":[';
        const spans: { start: number; end: number }[] = [];
        elemTexts.forEach((t, i) => {
            if (i > 0) bodyText += ",";
            const start = bodyText.length;
            bodyText += t;
            spans.push({ start, end: bodyText.length });
        });
        bodyText += "]}";
        const body = {
            totalBytes: Buffer.byteLength(bodyText, "utf8"),
            sliceText: (s: number, e: number) => bodyText.slice(s, e),
            fullText: async () => bodyText,
            materialize: async () => Buffer.from(bodyText, "utf8"),
            imageReserveText: async () => bodyText,
        } as never;
        const hit = {
            anchorRid, anchorIndex: 0, total: 3, arrayKey: "messages",
            elementSpans: spans, body, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        const v = assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: () => {}, lastAnchorRid: anchorRid });
        assert.notEqual(v.reconcile, true, "continuation must not reconcile");
        assert.equal(v.tailCount, 2, "the two post-anchor elements form the tail");
        assert.ok(JSON.stringify(v.seed).includes("the thirty-one folded messages agree to refactor the cache layer"), "seed keeps the carrier");
        assert.ok(v.core.length > v.seed.length, "the tail was appended onto the seed");
        assert.ok(JSON.stringify(v.core).includes("the client's new question after the fold"), "the decoded tail rides in the served core");
        assert.ok(JSON.stringify(v.core).includes("the regenerated reply"), "both tail elements appended");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
