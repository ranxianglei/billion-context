import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
const hermetic = mkdtempSync(join(tmpdir(), "repro-fix-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import type { BiliMessage } from "acp-kernel/wire";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { stampFlowNumbers } from "../src/server/egress-lane-io.ts";
import { assembleIncrementalView, IncrementalResendError, EGRESS_LAST_ANCHOR_KEY } from "../src/server/egress-incremental.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };
type SessionStoreType = InstanceType<typeof SessionStore>;

const PLAIN = Array.from({ length: 78 }, (_, i) => ({
    id: `r${i + 1}`,
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    text: "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
    ...(i % 2 ? { direction: "res" } : {}),
}));
const LAST_USER = { id: "r79", role: "user", text: "please compress the conversation now", direction: "req" };
const MESSAGES = [...PLAIN, LAST_USER] as unknown as CoreMessage[];
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] }, "call-repro-case2-fix-verify");

function makeCtx(sessionId: string): Ctx {
    const session = {
        id: sessionId, meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0},
        metadata: {} as Record<string, unknown>, state: createInitialState(), createdAt: Date.now(), lastSeen: Date.now(),
        blockContents: new Map(), inFlight: 0, persisted: false,
    };
    const ctx = { core: createCore(), config: defaultConfig(200000, { preserveRecentMessages: 5, preserveRecentTokens: 0 }), messages: [...MESSAGES], session, log: (_m: string) => undefined } as Ctx;
    ctx.session.state.messageRefs = assignRefs(MESSAGES, { existing: emptyRefMap(), nextIndex: 0 }).map;
    return ctx;
}
function persistable(ctx: Ctx, messages: CoreMessage[]): never {
    return { ...ctx.session, lastMessages: messages as never, lastMessagesFolded: false, pluginSnapshot: undefined} as never;
}
function openStore(dir: string): SessionStoreType { const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 }); _setStoreForTest(s); return s; }
function closeStore(store: SessionStoreType, dir: string): void {
    _resetStoreForTest(); store.closeQuietly();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* EBUSY */ }
}

test("receipt anchor on the last live row (any direction) keeps the triggering user msg in the seed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repro-fix-"));
    const store = openStore(dir);
    try {
        const sid = "repro-fix";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore()!;

        const row1 = recordEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 });
        await store.writeNow(persistable(ctx, ctx.messages));
        const view1 = ustore().egressStateView(sid);
        const userRow = view1.find((r) => r.rid === 79);
        console.log("[turn1] rows=", row1.length, "user msg (rid 79):", JSON.stringify({ type: userRow?.type, direction: userRow?.direction, role: userRow?.role }));
        assert.ok(userRow, "user msg rid 79 booked");
        assert.equal(userRow?.direction, "req", "last row is a req (user) row");

        const view0 = ustore().egressStateView(sid);
        const byRaw = ctx.session.state.messageRefs.byRaw;
        const conversation = view0.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary"));
        const rebuilt = rebuildCoreFromLog(conversation);
        assert.ok(rebuilt, "rebuild OK");
        const stamped = stampFlowNumbers(rebuilt, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
        ctx.messages = stamped as unknown as CoreMessage[];
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", "fold applied");
        // #9553: applyRanges already booked the fold into the egress op-log (#9501's
        // bookEgressCompressFold chokepoint). The former extra recordEgressTurn(fold:true)
        // double-booked it -> EgressStateCorruptError "delete start rid N missing".
        const view2 = ustore().egressStateView(sid);

        // #9570: the fold now BOOKS the compress receipt — a res row appended at
        // the TOP of the ledger, ABOVE the triggering user row r79. So the last
        // live row is the receipt (not the user row); the pre-#9570 relation
        // "last live row is a req row ABOVE the last res row" no longer holds.
        // What still holds (the namesake purpose): the anchor cut at the receipt
        // rid keeps the triggering user msg r79 in the seed (asserted below).
        const liveRes = view2.filter((r) => r.direction === "res" && typeof r.rid === "number" && r.rid >= 1);
        const lastResRid = liveRes[liveRes.length - 1]!.rid as number;
        const lastLiveRow = view2.filter((r) => typeof r.rid === "number" && r.rid >= 1);
        const lastLiveRid = lastLiveRow[lastLiveRow.length - 1]!.rid as number;
        console.log("[post-fold] last live res row rid =", lastResRid, "| last live row (any dir) rid =", lastLiveRid, "(direction", lastLiveRow[lastLiveRow.length - 1]!.direction + ")");
        // #9570: the booked receipt sits ABOVE the triggering user row — so the
        // seed cut at the receipt rid keeps r79 (asserted post-assemble below).
        assert.ok(lastLiveRid > 79, "the #9570 booked receipt sits ABOVE the triggering user row (rid 79)");
        assert.ok(view2.some((r) => r.rid === 79), "user msg rid 79 still live after fold");

        // (2) anchor the LAST LIVE ROW (now the #9570 booked receipt, a res row).
        //     The widened anchor scan accepts it regardless of direction, and the
        //     seed cut at this rid must keep the triggering user msg (r79).
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, lastLiveRid);
        const hit = { anchorRid: lastLiveRid, anchorIndex: 0, total: 1, arrayKey: "messages", elementSpans: [], body: {} as never, imageProbeHit: true, protocol: "anthropic", bodySystemText: "" } as never;
        let caught: unknown = null;
        let assembled: { core: unknown } | null = null;
        try {
            assembled = assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: (_l, _m) => {}, lastAnchorRid: lastLiveRid }) as { core: unknown };
        } catch (e) {
            caught = e;
        }
        if (caught instanceof IncrementalResendError) {
            console.log("[assemble] CURRENT res-only scan THREW:", caught.message);
            console.log("=== CONFIRMED: the anchor scan is res-only; a req-row anchor is rejected ===");
            console.log("The fix must widen the scan to accept the anchor row regardless of direction");
            console.log("(seed cut only; staleness fallback still uses the last res row).");
        } else if (assembled) {
            const core = assembled.core as Array<{ role?: string; text?: string }>;
            const hasUserMsg = core.some((m) => typeof m.text === "string" && m.text.includes("please compress the conversation now"));
            console.log("[assemble] scan accepted req-row anchor; core messages =", core.length, "| triggering user msg in seed?", hasUserMsg);
            console.log(hasUserMsg ? "=== USER MSG KEPT (fix already effective) ===" : "=== USER MSG DROPPED ===");
        }
        assert.equal(caught, null, "the widened anchor scan must accept a req-row anchor (no IncrementalResendError)");
        const seedCore = (assembled as unknown as { core: Array<{ text?: string }> }).core;
        assert.ok(seedCore.some((m) => typeof m.text === "string" && m.text.includes("please compress the conversation now")), "the triggering user message must be kept in the seed (a req-row anchor must not cut it)");
    } finally {
        closeStore(store, dir);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
