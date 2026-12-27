process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "repro-tc-hermetic-"));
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
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { stampFlowNumbers } from "../src/server/egress-lane-io.ts";
import { assembleIncrementalView, IncrementalResendError, EGRESS_LAST_ANCHOR_KEY } from "../src/server/egress-incremental.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };
type Db = ReturnType<typeof openSqliteDatabase>["db"];
type SessionStoreType = InstanceType<typeof SessionStore>;

// 79 plain msgs (r1..r79) + r80 = the compress tool-call (assistant, contentType
// "tool-call"). The tool-call is the LAST message and sits OUTSIDE the fold range
// (m00010..m00040), so the fold must NOT retire it. The receipt anchor (what
// plugin.ts now writes) names the last live res row = the tool-call row.
const PLAIN = Array.from({ length: 79 }, (_, i) => ({
    id: `r${i + 1}`,
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    text: "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
    ...(i % 2 ? { direction: "res" } : {}),
}));
const TOOLCALL = {
    id: "r80",
    role: "assistant",
    contentType: "tool-call",
    toolCallId: "call_compress",
    toolName: "compress",
    text: JSON.stringify({ content: [{ startId: "m00010", endId: "m00040", summary: "x" }] }),
    direction: "res",
};
const MESSAGES = [...PLAIN, TOOLCALL] as unknown as CoreMessage[];

// #9570: the compress call's id MUST be the tool_use id carried by the TOOLCALL
// row (rid 80, toolCallId "call_compress") — in production the wire lane passes
// the tool_use's id as parseCompressInput's callId, so the booked receipt's
// toolCallId pairs with that tool-call row. A mismatched id here would leave the
// tool-call dangling (no matching tool_result) and Anthropic would 400.
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] }, "call_compress");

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
function closeStore(store: SessionStoreType, dir: string, db: Db | null): void {
    _resetStoreForTest(); store.closeQuietly(); db?.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* EBUSY */ }
}

test("compress tool-call: does the receipt anchor leave a dangling tool_use?", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repro-tc-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "repro-tc";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        const ustore = () => store.egressOpLogStore()!;

        const row1 = recordEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: ctx.messages, systemText: "sys", nowMs: 1_000_000 });
        await store.writeNow(persistable(ctx, ctx.messages));
        const view1 = ustore().egressStateView(sid);
        const tcRow = view1.find((r) => r.rid === 80);
        console.log("[turn1] rows=", row1.length, "tool-call row (rid 80):", JSON.stringify({ type: tcRow?.type, direction: tcRow?.direction, role: tcRow?.role, bytesHead: (tcRow?.bytes ?? "").slice(0, 60) }));

        // ---- the fold ----
        const view0 = ustore().egressStateView(sid);
        const byRaw = ctx.session.state.messageRefs.byRaw;
        const conversation = view0.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary"));
        const rebuilt = rebuildCoreFromLog(conversation);
        assert.ok(rebuilt, "rebuild OK");
        const stamped = stampFlowNumbers(rebuilt, conversation, byRaw, new Set(ctx.session.state.deadRefs ?? [])) as BiliMessage[];
        ctx.messages = stamped as unknown as CoreMessage[];
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", "fold applied: " + ((res as { text?: string }).text ?? "").slice(0, 200));
        const folded = ctx.core.processTurn({ messages: ctx.messages, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" }).messages;
        console.log("[fold] folded messages =", folded.length, "last msg contentType:", folded[folded.length - 1]?.contentType, "toolCallId:", (folded[folded.length - 1] as { toolCallId?: string })?.toolCallId);

        // #9553: applyRanges already booked the fold into the egress op-log (#9501's
        // bookEgressCompressFold chokepoint). The former extra recordEgressTurn(fold:true)
        // double-booked it -> EgressStateCorruptError "delete start rid N missing".
        const view2 = ustore().egressStateView(sid);

        // ---- what plugin.ts names as the receipt anchor: last live res row ----
        const liveRes = view2.filter((r) => r.direction === "res" && typeof r.rid === "number" && r.rid >= 1);
        const receiptAnchorRid = liveRes[liveRes.length - 1]!.rid as number;
        console.log("[receipt-anchor] last live res row rid =", receiptAnchorRid, "(tool-call row was rid 80)");
        const tcAlive = view2.filter((r) => r.rid === 80);
        console.log("[post-fold] tool-call row (rid 80) alive?", tcAlive.length > 0, "type:", tcAlive[0]?.type, "direction:", tcAlive[0]?.direction);
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, receiptAnchorRid);

        // ---- simulate the client sending the receipt (tool_result) as the anchor element ----
        // body = [receipt] (the client cut at the receipt; nothing after it yet).
        const hit = { anchorRid: receiptAnchorRid, anchorIndex: 0, total: 1, arrayKey: "messages", elementSpans: [], body: {} as never, imageProbeHit: true, protocol: "anthropic", bodySystemText: "" } as never;
        const assembled = assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: (_l, _m) => {}, lastAnchorRid: receiptAnchorRid });
        const core = assembled.core as Array<{ contentType?: string; toolCallId?: string; role?: string; text?: string }>;
        console.log("[assemble] core messages =", core.length);
        const toolCalls = core.filter((m) => m.contentType === "tool-call");
        const toolResults = core.filter((m) => m.contentType === "tool-result");
        console.log("[assemble] tool-call msgs =", toolCalls.map((m) => m.toolCallId), " tool-result msgs =", toolResults.map((m) => m.toolCallId));
        const dangling = toolCalls.filter((tc) => !toolResults.some((tr) => tr.toolCallId === tc.toolCallId));
        console.log("[assemble] DANGLING tool-calls (no matching tool-result):", dangling.map((m) => m.toolCallId));
        console.log("");
        if (dangling.length > 0) {
            console.log("=== PAIRING BREAK CONFIRMED ===");
            console.log("the receipt anchor names the tool-call row; the receipt (tool_result) is the anchor");
            console.log("element so assemble excludes it from the tail, and it is not in the ledger either —");
            console.log("the assembled conversation has a tool_use with NO tool_result (Anthropic -> 400).");
        } else {
            console.log("=== NO PAIRING BREAK ===");
            console.log("tool-call/tool-result pairing intact in the assembled conversation.");
        }
        assert.equal(dangling.length, 0, "tool-call/tool-result pairing must stay intact (a dangling tool_use would make Anthropic 400)");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
