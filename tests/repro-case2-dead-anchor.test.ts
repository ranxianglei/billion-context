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
import { assembleIncrementalView, IncrementalResendError, EGRESS_LAST_ANCHOR_KEY } from "../src/server/egress-incremental.ts";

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

test("case-2 (#9963): a compress fold retires the anchored res row — the dead anchor resolves through egress_flow to the fold carrier and reconciles instead of hard-500ing", async () => {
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

        // ---- #9963: the dead anchor NO LONGER hard-500s. The APPEND-ONLY
        // ---- egress_flow record knows the rid forever (birth I row, the fold's
        // ---- retirement D op, the carrier I row the fold booked) — the dead rid
        // ---- resolves to the fold's LIVE carrier row, the view cuts at the
        // ---- carrier, and every live row after it (undelivered — the client's
        // ---- last anchor tag predates the fold) is retired + regenerated like
        // ---- #9301. The session continues instead of wedging.
        const hit = {
            anchorRid, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        let caught: unknown = null;
        let v: ReturnType<typeof assembleIncrementalView> | null = null;
        try {
            v = assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: (_l, _m) => {}, lastAnchorRid: anchorRid });
        } catch (e) { caught = e; }
        console.log("[assemble]", caught instanceof Error ? `${caught.name}: ${caught.message}` : "assembled (no throw)");
        assert.equal(caught, null, "the fold-retired anchor must resolve, not 500 (#9963)");
        assert.ok(v !== null, "the view assembles");
        assert.equal(v!.reconcile, true, "the dead anchor cuts at the fold carrier and reconciles");
        const carrier = view2.find((r) => r.type === "acp_summary");
        assert.ok(carrier !== undefined && typeof carrier.rid === "number", "the fold's carrier row is live");
        assert.equal(v!.reconcileAnchorRid, carrier!.rid, "the cut is scoped to the carrier's rid");
        assert.ok(v!.seed.some((m) => m.id === carrier!.msgid), "the seed carries the fold summary");
        console.log("");
        console.log("=== #9963 FIXED ===");
        console.log("fold retired the anchored res row (rid " + anchorRid + "); the dead anchor now resolves to the carrier (rid " + carrier!.rid + ") and reconciles — no HTTP 500, the session continues.");

        // ---- gate discipline (#3617, both directions): an anchor the flow never
        // ---- issued (no birth I row) still hard-fails — the loud fault keeps its
        // ---- identity; resolution is for PROVABLY fold-retired rids only.
        const hitNever = {
            anchorRid: 99999, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "anthropic", bodySystemText: "",
        } as never;
        let caughtNever: unknown = null;
        try {
            assembleIncrementalView({ hit: hitNever, st: ustore(), sessionId: sid, log: (_l, _m) => {}, lastAnchorRid: anchorRid });
        } catch (e) { caughtNever = e; }
        assert.ok(caughtNever instanceof IncrementalResendError, "an unresolvable anchor still hard-fails (no silent full parse)");
        assert.match((caughtNever as Error).message, /is not a live ledger row in the egress ledger/);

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
