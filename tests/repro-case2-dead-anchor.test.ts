process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "repro-case2-hermetic-"));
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
import { assembleIncrementalView, IncrementalResendError, EGRESS_LAST_ANCHOR_KEY, type IncrAssembledView } from "../src/server/egress-incremental.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };
type Db = ReturnType<typeof openSqliteDatabase>["db"];
type SessionStoreType = InstanceType<typeof SessionStore>;

// 80 msgs r1..r80, user/assistant alternating. Server replies (assistant) carry
// the egress recording hint direction:"res" so their ledger rows are res rows
// (buildEgressViewRows: direction = m.direction ?? ...). The rest are req.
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
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0},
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
    return { ...ctx.session, lastMessages: messages as never, lastMessagesFolded: false, pluginSnapshot: undefined} as never;
}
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

test("case-2 repro: a compress fold retires the anchored res row, then the next incremental request re-anchors to the live view instead of hard-500ing (#9963)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repro-case2-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "repro-case2";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore()!;

        // ---- turn 1: record the conversation (req rows + res rows) ----
        const row1 = recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 }));
        await store.writeNow(persistable(ctx, ctx.messages));
        const view1 = ustore().egressStateView(sid);
        const resRows1 = view1.filter((r) => r.direction === "res");
        console.log("[turn1] rows=", row1.length, "view=", view1.length, "resRows=", resRows1.length);
        console.log("[turn1] res rids:", resRows1.map((r) => r.rid).join(","));
        assert.ok(resRows1.length > 0, "direction:\"res\" hint must produce res rows");

        // ---- pick the anchor: a res row inside the fold range (rids 10..40) ----
        const inFold = resRows1.filter((r) => typeof r.rid === "number" && r.rid >= 10 && r.rid <= 40);
        assert.ok(inFold.length > 0, "need a res row inside the fold range");
        const anchorRid = inFold[0]!.rid as number;
        console.log("[anchor] anchorRid =", anchorRid);

        // ---- save() persists this anchor ----
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, anchorRid);
        const preFold = ustore().egressStateView(sid).filter((r) => r.direction === "res" && r.rid === anchorRid);
        assert.equal(preFold.length, 1, "anchor rid must be exactly one LIVE res row before the fold");
        console.log("[pre-fold] anchor rid", anchorRid, "= live res row: OK");

        // ---- the compress fold, built exactly as egressOpLogSource does ----
        const view0 = ustore().egressStateView(sid);
        const byRaw = ctx.session.state.messageRefs.byRaw;
        const conversation = view0.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary"));
        const rebuilt = rebuildCoreFromLog(conversation);
        assert.ok(rebuilt, "the recorded view rebuilds byte-exactly");
        const stamped = stampFlowNumbers(rebuilt, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
        ctx.messages = stamped as unknown as CoreMessage[];

        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", "real fold expected: " + ((res as { text?: string }).text ?? "").slice(0, 200));
        const folded = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" }).messages;
        console.log("[fold] folded messages =", folded.length);

        // #9553: applyRanges already booked the fold into the egress op-log (#9501's
        // bookEgressCompressFold chokepoint). The former extra recordEgressTurn(fold:true)
        // here double-booked it -> EgressStateCorruptError "delete start rid N missing".
        // Book the fold once, via the production path; read the post-fold view from the ledger.
        const view2 = ustore().egressStateView(sid);
        console.log("[fold] view after =", view2.length);

        // ---- the anchor must now be DEAD (no live res row carries it) ----
        const anchorAlive = view2.filter((r) => r.direction === "res" && r.rid === anchorRid);
        const liveResAfter = view2.filter((r) => r.direction === "res").map((r) => r.rid);
        console.log("[post-fold] anchor rid", anchorRid, "alive res rows =", anchorAlive.length);
        console.log("[post-fold] live res rids now:", liveResAfter.join(",") || "(none)");
        assert.equal(anchorAlive.length, 0, "PRECONDITION: the fold must have retired the anchored res row");

        // ---- #9963/#10137: the next incremental request carries the dead anchor. The
        // anchor was retired by the fold, but it is a LEGITIMATE anchor (its birth
        // I row persists in the append-only egress_flow). Legitimacy has NOTHING to
        // do with liveness, compression, folds, or carriers — it is a plain "was this
        // rid ever issued?" check against the append-only flow. The assembler must
        // keep the anchor AT ITS RID POSITION and continue — NOT hard-500. The old
        // behavior was a permanent deadlock: the client keeps re-citing the dead rid,
        // every retry 500s, the session can never continue. #10137: the anchor's
        // POSITION also comes from the flow — the fold's D-range [10,40] tells the
        // resolver where the anchor sat, so the cut lands at the first live non-carrier
        // row AFTER the D-range (r41) and the seed keeps EVERY live row that preceded
        // the anchor's slot: r1..r9 AND the fold's summary carrier (the carrier is a
        // first-class row of the folded conversation, NOT the dead anchor element —
        // carrying it is not dead-resurrection). The anchor element itself is NOT
        // re-admitted through the tail (tailStartOffset stays 1 — a dead row was folded
        // away on purpose; re-admitting it would be dead-resurrection / duplicate data);
        // only the rows AFTER the anchor re-enter through the client's re-sent tail.
        const hit = {
            anchorRid, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        let result: IncrAssembledView | null = null;
        let caught: unknown = null;
        try {
            result = assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: (_l, _m) => {}, lastAnchorRid: anchorRid });
        } catch (e) { caught = e; }
        console.log("[assemble] caught:", caught instanceof Error ? `${caught.name}: ${caught.message}` : String(caught));
        assert.equal(caught, null, "the folded (dead) anchor must re-anchor to the live view, not hard-500 (#9963)");
        assert.ok(result !== null, "assemble must return a view");
        // #10137: the seed is every live row that PRECEDES the anchor's slot in the
        // flow — the cut lands after the fold's D-range [10,40] (first live
        // non-carrier row r41), so the seed carries the pre-anchor live rows (r1..r9)
        // AND the fold's summary carrier (the anchor's flow-sanctioned survivor —
        // a different row from the dead anchor element, so carrying it is NOT
        // dead-resurrection). The carrier-inclusive cut is what unblocks the
        // defect-3 empty-seed case: when a fold covers everything below the anchor,
        // the carrier IS the seed's content.
        const seedDump = JSON.stringify(result!.seed ?? []);
        const seedHasSummary = /the thirty-one folded messages agree to refactor the cache layer/.test(seedDump);
        console.log("[assemble] seed carries the fold summary (must be true — the carrier precedes the cut):", seedHasSummary);
        assert.ok(seedHasSummary, "the seed MUST carry the fold summary carrier — #10137: the carrier is a first-class live row preceding the anchor's slot, and the cut includes it (this is also the defect-3 unblock: carrier-only seeds are legitimate)");
        assert.ok(/conseq 8/.test(seedDump), "the seed must carry the live rows that PRECEDE the anchor (r1..r9; r9 ends with 'conseq 8') — the cut is at the anchor's slot in the flow, not a position scan that folds drift (#10137)");
        console.log("");
        console.log("=== #9963/#10137 FIX VERIFIED ===");
        console.log("fold retired the anchored res row (rid " + anchorRid + "); the dead-but-legitimate anchor is KEPT AT ITS FLOW POSITION:");
        console.log("  seed = live rows preceding the anchor's slot INCLUDING the fold summary carrier; the anchor element is NOT re-admitted via the tail (offset stays 1 — no dead-resurrection); no IncrementalResendError (no HTTP 500 deadlock).");

        // ---- CONTRAST: what save() would do — issue a FRESH anchor to a LIVE res row ----
        // In the real flow the compress fold happens mid-turn; the turn then completes and
        // save() (handoff-response.ts:697) names a new anchor = the reply's last res row.
        // If that fresh anchor is what the client carries, the next assemble must NOT 500.
        // This isolates the cause: the 500 is about the anchor being DEAD, not the fold per se.
        const liveRes2 = view2.filter((r) => r.direction === "res" && typeof r.rid === "number" && r.rid >= 1);
        const freshAnchor = liveRes2[liveRes2.length - 1]!.rid as number;
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, freshAnchor);
        const hit2 = {
            anchorRid: freshAnchor, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        let caught2: unknown = null;
        try {
            assembleIncrementalView({ hit: hit2, st: ustore(), sessionId: sid, log: (_l, _m) => {}, lastAnchorRid: freshAnchor });
        } catch (e) { caught2 = e; }
        console.log("[contrast] save() would name fresh anchor =", freshAnchor, "(a LIVE res row after the fold)");
        console.log("[contrast] assemble with fresh anchor ->", caught2 instanceof Error ? `${caught2.name}: ${caught2.message}` : "NO THROW (incremental resend succeeds)");
        // #9076 review: strict — the fresh anchor to a LIVE row must not throw AT ALL
        // (the old assertion tolerated any other IncrementalResendError, e.g. stale-anchor).
        assert.equal(caught2, null, "a fresh anchor to a live ledger row must assemble without error");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#9963 cross-session scoping: a rid issued in session A is NOT legitimate in session B — egressFlowHasRid is session-scoped, so B hard-fails (no cross-session re-anchor)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repro-xsession-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sidA = "xsession-A";
        const sidB = "xsession-B";
        const ctx = makeCtx(sidA);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore()!;

        // Session A records a conversation -> issues rids (including res rows).
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sidA, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 }));
        await store.writeNow(persistable(ctx, ctx.messages));
        const resA = ustore().egressStateView(sidA).filter((r) => r.direction === "res" && typeof r.rid === "number");
        assert.ok(resA.length > 0, "session A must have res rows");
        const ridA = resA[resA.length - 1]!.rid as number;

        // Sanity: the rid IS legitimate in session A (its birth I row is there).
        assert.equal(ustore().egressFlowHasRid(sidA, ridA), true, "sanity: ridA is issued in session A");

        // Session B cites session A's rid as its anchor. B's flow has NO birth row
        // for ridA (the flow is session-scoped), so the anchor is illegitimate in B
        // and must hard-fail — never a silent cross-session re-anchor (rule 0).
        const hit = {
            anchorRid: ridA, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        let caught: unknown = null;
        try {
            assembleIncrementalView({ hit, st: ustore(), sessionId: sidB, log: (_l, _m) => {}, lastAnchorRid: ridA });
        } catch (e) { caught = e; }
        assert.ok(caught instanceof IncrementalResendError, "a cross-session rid must hard-fail in session B, got: " + String(caught));
        // And directly: the rid is NOT legitimate in B (session-scoped flow lookup).
        assert.equal(ustore().egressFlowHasRid(sidB, ridA), false, "ridA must not be legitimate in session B");
    } finally {
        closeStore(store, dir, db);
    }
});
