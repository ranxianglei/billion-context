// #8153 replay guard: hideConsumedCompressCalls retires an aged successful
// line-form pair by replacing the call args with a kernel-emitted recall
// pointer (staleCallStub). A model can copy that historical pointer back into
// a fresh compress call. Before the guard that arrived as a generic
// "no valid ranges parsed" parse failure — charging the fold-spec failure
// ledger and teaching the model a protocol it had not actually got wrong.
// The call must instead be a logged no-op with an actionable recovery hint.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig } from "acp-kernel";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void; logs: string[] };

function makeCtx(): Ctx {
    const logs: string[] = [];
    return {
        core: createCore(),
        config: defaultConfig(200000),
        messages: [] as CoreMessage[],
        session: {
            id: `stub-replay-${Math.random().toString(36).slice(2)}`,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: (m: string) => { logs.push(m); },
        logs,
    };
}

const STALE_STUB = '[stale compress — summary archived in block(s) b10; restore with decompress({ blockId: "b10" })]';

test("#8153 replayed stale-call pointer is a logged no-op, not a fold parse failure", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const ctx = makeCtx();
    const out = applyRanges(parseCompressInput({ content: STALE_STUB }), ctx);

    assert.equal(out.outcome, "applied", "historical pointer is a clean no-op");
    assert.equal(out.reason, "stale-recall-pointer");
    assert.equal(out.blocksCreated, 0);
    assert.match(out.text, /^\[Compression no-op:/);
    assert.ok(out.text.includes('decompress({ blockId: "b10" })'), "points at the archived block");
    assert.ok(!out.text.includes("Compression FAILED"), "no parse-failure lecture");
    assert.equal(ctx.session.state.blocks.length, 0, "nothing folded");
    assert.ok(
        ctx.logs.some((line) => line.includes("ignored replayed stale compress recall pointer")),
        ctx.logs.join("\n"),
    );
});

test("#8153 a near-miss pointer still follows the ordinary parse-failure path", () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    const ctx = makeCtx();
    const nearMiss = '[stale compress — summary archived in block(s) b10; restore with decompress({ blockId: "bX" })]';
    const out = applyRanges(parseCompressInput({ content: nearMiss }), ctx);

    assert.equal(out.outcome, "refused");
    assert.match(out.text, /^\[Compression FAILED: no valid ranges parsed/);
    assert.ok(!out.reason?.includes("stale-recall-pointer"));
});
