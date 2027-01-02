// billion-context#10215 Problems 1 & 2 — truthful compress refusal recovery hints.
// P1 content-not-array: the model wrote a summary body but forgot the
// 'mNNNNN–mNNNNN' header line. The old hint misdiagnosed it as JSON encoding;
// the fix names the ONE missing piece (prepend the header) and re-send.
// P2 fold-input-incomplete: the old receipt promised "the fold re-runs
// automatically" AND "do NOT re-send" — a false promise (there is NO auto
// re-run) that left the span permanently unfolded. The fix tells the truth:
// the rows land by the NEXT turn and the MODEL must re-send then.
import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10215-receipt-recovery-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

import { createCore, defaultConfig, createInitialState, type CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { appendEgressTurnBatch, recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { registerEgressPending, type EgressPendingTurn } from "../src/server/egress-pending.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import type { Session } from "../src/session.ts";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
const kernel = createCore();
const SYSTEM = "SYS-10215";

function makeCtx(): RewriteCtx & { logs: string[] } {
    const logs: string[] = [];
    return {
        core: createCore(),
        config: defaultConfig(200000),
        messages: [] as CoreMessage[],
        session: {
            id: "receipt-recovery-" + ++storeSeq,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        } as unknown as Session,
        log: (m: string) => { logs.push(m); },
        logs,
    };
}

test("#10215 P1: content-not-array receipt names the missing header (prepend + re-send), not JSON encoding", () => {
    const ctx = makeCtx();
    const out = applyRanges(
        parseCompressInput({ content: "Occurred: 2027-01-02. This is a summary body with no range header line at all." }),
        ctx,
    ).text;
    assert.ok(out.startsWith("[Compression FAILED"), out);
    assert.ok(out.includes("kind=content-not-array"), out);
    assert.ok(out.includes("missing its 'mNNNNN–mNNNNN' header line"), "names the real missing piece: " + out);
    assert.ok(out.includes("PREPEND the header line"), "gives the targeted recovery: " + out);
    assert.ok(out.includes("RE-SEND"), out);
    // The old misdiagnosis ("was not plain line-form text") must be gone.
    assert.ok(!out.includes("was not plain line-form text"), "old misdiagnosis removed: " + out);
});

test("#10215 P1 negative: a well-formed header content does NOT get the not-array hint", () => {
    const ctx = makeCtx();
    const out = applyRanges(
        parseCompressInput({ content: "m00001–m00002 topic\n## Summary\nFolded the earlier work." }),
        ctx,
    ).text;
    assert.ok(!out.includes("missing its 'mNNNNN–mNNNNN' header line"), "no false hint on valid input: " + out);
});

function openStore(): { st: EgressOpLogStore } {
    const storeDir = path.join(dir, "sessions-" + ++storeSeq);
    const s = new SessionStore({ dir: storeDir, enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st);
    return { st };
}
test.after(() => { for (const s of stores) s.closeQuietly?.(); fs.rmSync(dir, { recursive: true, force: true }); });

function makeConfig() {
    // Zero recent-zone protection so the fold range actually covers the
    // unrecorded stamped rows (r11..r13) and hits the #10013 backstop instead
    // of being carved away by the protected tail.
    const config = defaultConfig(128000, {
        preserveRecentMessages: 0, preserveRecentTokens: 0,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}

/** #10013 incident shape: r1..r10 recorded; r11..r13 stamped through the real
 *  ingress leg but UNRECORDED (deferred batch pending). A fold over m00001–m00013
 *  hits the fold-input-incomplete backstop. */
function setupIncomplete() {
    const { st } = openStore();
    const sid = "s-10215-" + ++storeSeq;
    const config = makeConfig();
    const msgs0: Array<Record<string, unknown>> = [];
    const push = (role: string, text: string) => msgs0.push({ id: "", role, contentType: "text", text });
    for (let i = 1; i <= 5; i++) { push("user", "u" + i + " " + "A".repeat(400)); push("assistant", "a" + i + " " + "B".repeat(400)); }
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = kernel.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    recordEgressTurn(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: stamped as never, systemText: SYSTEM, nowMs: 1_000, armed: false }));
    const fresh = [
        { id: "", role: "user", contentType: "text", text: "u6 " + "L".repeat(400) },
        { id: "", role: "assistant", contentType: "text", text: "a6 " + "M".repeat(400) },
        { id: "", role: "user", contentType: "text", text: "u7 " + "N".repeat(400) },
    ];
    const turn2 = ingressEgressRows(st as never, sid, [...stamped, ...fresh] as never, SYSTEM, {}) as never;
    const t2 = kernel.processTurn({ messages: turn2 as never, state: t1.state, config, tokenCount: 800 });
    let pending: EgressPendingTurn | undefined;
    const plan2 = planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: turn2 as never, systemText: SYSTEM, nowMs: 2_000, armed: false });
    recordEgressTurn({ ...plan2, deferTo: (batch) => { pending = registerEgressPending(sid, batch, "turn:10215"); } });
    const session = { id: sid, metadata: { egressAuthority: true }, state: t2.state, stats: { lastInputTokensSource: "usage", lastInputTokens: 800 }, blockContents: new Map() } as unknown as Session;
    // FOREIGN concurrent writer moves the seq (rid 14, never stamped by the
    // kernel) → the pending's baseSeq goes stale → the early pre-flush is
    // CAS-refused (designed benign #9061) → r11..r13 stay unrecorded → foldSrc
    // incomplete. (issue10013 backstop incident shape.)
    appendEgressTurnBatch({
        store: st, sessionId: sid,
        ops: [{ type: "I", msgid: "", rid: 14, after: 10, tokens: 1, typeTag: "text", bytes: "concurrent-writer row" }],
        baseSeq: st.egressStateMaxSeq(sid), nowMs: 3_000, prev: st.egressStateView(sid),
        ledger: undefined, nudgeJson: undefined,
    });
    return { config, session, turn2, pending };
}

test("#10215 P2: fold-input-incomplete receipt is truthful — NO auto re-run, model re-sends next turn", () => {
    const { config, session, turn2, pending } = setupIncomplete();
    const logs: string[] = [];
    const ctx: RewriteCtx = {
        core: kernel, config, messages: turn2 as never, compressMessages: turn2 as never,
        session, log: (m) => { logs.push(m); }, egressPendingHandle: pending,
    };
    const out = applyRanges(
        parseCompressInput({ content: "m00001–m00013 topic\n## Summary\nFolded the earlier work; key facts retained." }),
        ctx,
    ).text;
    assert.ok(out.includes("fold source is missing"), "names the race: " + out);
    assert.ok(out.includes("does NOT re-run automatically"), "truthful: no auto re-run: " + out);
    assert.ok(out.includes("RE-SEND this compress call on a later turn"), "truthful recovery: " + out);
    // The false promise must be gone.
    assert.ok(!out.includes("the fold re-runs automatically"), "false auto-rerun promise removed: " + out);
    assert.ok(!out.includes("do NOT re-send this call"), "false do-not-resend removed: " + out);
});
