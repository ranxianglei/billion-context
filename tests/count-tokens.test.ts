import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, createInitialState, defaultConfig, coveredMessageIds } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { prepareCountTokens, isCountTokensRequest } from "../src/server.ts";
import { anthropicToCore, type AnthropicRequestBody } from "acp-kernel/wire";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";

// #8843: CI runs every test file under tests/preload-storage-baseline.mjs, which
// pins a storage baseline — with no egress plane armed there, egressOpLogStore() is null, so
// stampEgressRids no-ops and the codec's h_ ids reach the ARMED kernel
// (prepareCountTokens arms egressPlaneOn), tripping the refs.ts:125 tripwire →
// passthrough → no prune. This suite tests prepareCountTokens' prune behavior
// under the egress plane, so it pins unified storage + a real op-log store and
// stamps the fixture state — the production id-space post-#8832 (the shape that
// prunes 40→27). node --test runs each file in its own process, so these env
// pins cannot leak to other suites.
process.env.BILI_PERSIST_ZSTD = "0";
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-count-tokens-"));
process.env.BILI_CONFIG_FILE = path.join(storeDir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
setRegistryForTest({});
_setStoreForTest(new SessionStore({ dir: path.join(storeDir, "sessions"), enabled: true, debounceMs: 15 }));
// Clean the temp session dir on exit (ephemeral CI containers would reap it anyway,
// but dev machines would accumulate one dir per run — NIT-3).
process.on("exit", () => fs.rmSync(storeDir, { recursive: true, force: true }));

function makeSession(): Session {
    return {
        id: `ct-${Math.random().toString(36).slice(2)}`,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0},
        metadata: {},
        state: createInitialState(),

        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
}

// 40 alternating user/assistant messages. Compressing m00001-m00015 lands
// entirely in the "old history" zone (the kernel protects the recent/last-user
// zone), so all 15 are actually covered (no protection exclusion). The fixture
// ids are stamped onto the server-issued r<rid> space (exactly what
// prepareCountTokens does internally), so the session state and the counted
// messages share one id-space and the coverage refs resolve — the production
// shape post-#8832.
function buildSessionWithCoverage(): { session: Session; core: ReturnType<typeof createCore>; body: AnthropicRequestBody } {
    const session = makeSession();
    const core = createCore();
    const config = defaultConfig(200000);
    const body: AnthropicRequestBody = {
        model: "claude-test",
        messages: [],
    };
    for (let i = 0; i < 40; i++) {
        body.messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"y".repeat(2000)}` });
    }
    const { msgs } = anthropicToCore(body);
    const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), session.id, msgs, undefined);
    const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config, tokenCount: 9999, renderTags: "text-only" });
    session.state = turn.state;
    const res = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00015", summary: "early history summary long enough to pass min length check".repeat(3) }],
        state: session.state,
        config,
        messages: turn.messages,
    });
    session.state = res.state;
    assert.equal(res.result.blocksCreated, 1, "compression block should be created");
    assert.equal(coveredMessageIds(session.state).size, 15, "all 15 messages should be covered (no protection)");
    return { session, core, body };
}

test("prepareCountTokens prunes covered messages when a compression block is active", () => {
    const { session, core, body } = buildSessionWithCoverage();
    const config = defaultConfig(200000);
    const logs: string[] = [];
    const log = (_level: string, msg: string) => logs.push(msg);
    const inputCount = body.messages.length;
    const prepared = prepareCountTokens(body, core, config, log, session);
    const out = JSON.parse(prepared.body.toString());
    assert.ok(out.messages.length < inputCount, `pruned output (${out.messages.length}) must be < input (${inputCount})`);
    // The block was created without a compress tool-call (no tool_use in the
    // payload), so the in-place anchor is the sole summary carrier and must
    // survive — stripping it would make the summary unreachable (#247).
    const hasInPlaceSummary = out.messages.some((m: { content: unknown }) => {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        return /\[Compressed conversation section\]/.test(text);
    });
    assert.ok(hasInPlaceSummary, "in-place acp_summary kept (sole carrier: no compress tool-call in payload)");
    assert.ok(logs.some((l) => /count_tokens pruned:/.test(l)), "should log the prune delta");
});

test("prepareCountTokens strips the redundant in-place anchor when the compress tool-call is in the payload", () => {
    const session = makeSession();
    const core = createCore();
    const config = defaultConfig(200000);
    const body: AnthropicRequestBody = {
        model: "claude-test",
        messages: [],
    };
    for (let i = 0; i < 40; i++) {
        body.messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"y".repeat(2000)}` });
    }
    const summary = "early history summary long enough to pass min length check".repeat(3);
    body.messages.push({
        role: "assistant",
        content: [
            { type: "tool_use", id: "call_pf_1", name: "compress", input: { content: [{ startId: "m00001", endId: "m00015", summary }] } },
        ],
    });
    body.messages.push({
        role: "user",
        content: [
            { type: "tool_result", tool_use_id: "call_pf_1", content: "[Compressed m00001-m00015]" },
        ],
    });
    const { msgs } = anthropicToCore(body);
    const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), session.id, msgs, undefined);
    const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config, tokenCount: 9999, renderTags: "text-only" });
    session.state = turn.state;
    const res = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: "m00015", summary, compressCallId: "call_pf_1" }],
        state: session.state,
        config,
        messages: turn.messages,
    });
    session.state = res.state;
    assert.equal(res.result.blocksCreated, 1, "compression block should be created");

    const prepared = prepareCountTokens(body, core, config, () => {}, session);
    const out = JSON.parse(prepared.body.toString());
    const hasAnchor = out.messages.some((m: { content: unknown }) => {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        return /\[Compressed conversation section\]/.test(text);
    });
    assert.ok(!hasAnchor, "redundant in-place anchor stripped (the compress tool-call carries the summary)");
    const hasToolCall = out.messages.some((m: { content: unknown }) => {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
        return text.includes("call_pf_1");
    });
    assert.ok(hasToolCall, "compress tool-call survives (host relies on it to carry the summary)");
});

test("prepareCountTokens is READ-ONLY: session.state + stats unchanged", () => {
    const { session, core, body } = buildSessionWithCoverage();
    const config = defaultConfig(200000);
    const stateBefore = JSON.stringify(session.state);
    const statsBefore = JSON.stringify(session.stats);
    const blockCountBefore = session.state.blocks.length;
    prepareCountTokens(body, core, config, () => {}, session);
    assert.equal(JSON.stringify(session.state), stateBefore, "session.state byte-identical (incl. survivedCount/generation/nudge baselines)");
    assert.equal(JSON.stringify(session.stats), statsBefore, "session.stats unchanged (requests/lastInputTokens)");
    assert.equal(session.state.blocks.length, blockCountBefore, "no new blocks created");
    assert.equal(coveredMessageIds(session.state).size, 15, "coverage unchanged");
});

test("prepareCountTokens leaves messages unchanged when no compression blocks exist", () => {
    const session = makeSession();
    const core = createCore();
    const config = defaultConfig(200000);
    const body: AnthropicRequestBody = {
        model: "claude-test",
        messages: [],
    };
    for (let i = 0; i < 10; i++) {
        body.messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `fresh ${i}` });
    }
    const inputCount = body.messages.length;
    const prepared = prepareCountTokens(body, core, config, () => {}, session);
    const out = JSON.parse(prepared.body.toString());
    assert.equal(out.messages.length, inputCount, "no compression → no pruning");
    assert.equal(session.state.blocks.length, 0, "no blocks created");
});

test("prepareCountTokens forwards unchanged body on prune failure", () => {
    const session = makeSession();
    const core = createCore();
    const config = defaultConfig(200000);
    const parsed: AnthropicRequestBody = {
        model: "claude-test",
        messages: [{ role: "user" as const, content: "hi" }],
    };
    // Force processTurn to throw by passing a bogus state shape: cast to never
    // and inject a non-iterable messages field that makes assignRefs throw.
    const bogus = { ...session, state: { ...session.state, messageRefs: null as unknown } } as Session;
    const logs: string[] = [];
    prepareCountTokens(parsed, core, config, (_l, m) => logs.push(m), bogus);
    assert.ok(logs.some((l) => /count_tokens prune failed/i.test(l)), "should log the fallback warning");
});

test("isCountTokensRequest detects count_tokens URLs across path variants", () => {
    assert.ok(isCountTokensRequest("POST", "/v1/messages/count_tokens", true));
    assert.ok(isCountTokensRequest("POST", "/messages/count_tokens", true));
    assert.ok(isCountTokensRequest("POST", "/some/prefix/messages/count_tokens", true));
});

test("isCountTokensRequest rejects non-count_tokens requests", () => {
    assert.ok(!isCountTokensRequest("POST", "/v1/messages", true), "/v1/messages is a real turn, not count_tokens");
    assert.ok(!isCountTokensRequest("GET", "/v1/messages/count_tokens", true), "GET is not a count body");
    assert.ok(!isCountTokensRequest("POST", "/v1/messages/count_tokens", false), "empty body is not a count body");
    assert.ok(!isCountTokensRequest("POST", "/v1/chat/completions", true), "openai endpoint");
    assert.ok(!isCountTokensRequest("POST", "/v1/responses", true), "responses endpoint");
});

test("isCountTokensRequest honors ACP_COUNT_TOKENS_PASSTHROUGH=1 escape hatch", () => {
    const prev = process.env.ACP_COUNT_TOKENS_PASSTHROUGH;
    process.env.ACP_COUNT_TOKENS_PASSTHROUGH = "1";
    try {
        assert.ok(!isCountTokensRequest("POST", "/v1/messages/count_tokens", true), "passthrough=1 must skip compression");
    } finally {
        if (prev === undefined) delete process.env.ACP_COUNT_TOKENS_PASSTHROUGH;
        else process.env.ACP_COUNT_TOKENS_PASSTHROUGH = prev;
    }
    assert.ok(isCountTokensRequest("POST", "/v1/messages/count_tokens", true), "restored env re-enables compression");
});

// #9434 MINOR-1: the main lane refuses loudly when the egress gate is ON but no
// op-log store is available (lane-run.ts EgressStoreMissingError). count_tokens is
// a READ-ONLY preview, but it must not answer with a number computed over a broken
// identity model for the same session — it refuses the same way instead of silently
// forwarding a wrong count. Pin the guard so a future refactor cannot drop it.
test("prepareCountTokens refuses loudly when the gate is ON and there is no op-log store (#9434)", () => {
    const savedStore = getStore();
    const noStore = new SessionStore({ enabled: false });
    // Instance shadow reproduces "gate ON + no op-log store" regardless of the
    // ambient storage baseline (the same trick egress-store-missing-9434.test.ts uses).
    (noStore as unknown as { egressOpLogStore: () => null }).egressOpLogStore = () => null;
    _setStoreForTest(noStore);
    try {
        const session = makeSession();
        const core = createCore();
        const body: AnthropicRequestBody = { model: "claude-test", messages: [{ role: "user", content: "hello there" }] };
        assert.throws(
            () => prepareCountTokens(body, core, defaultConfig(200000), () => {}, session),
            (err: unknown) => err instanceof Error && err.name === "EgressStoreMissingError",
            "count_tokens must throw EgressStoreMissingError, not forward a preview computed over a broken identity model",
        );
    } finally {
        _setStoreForTest(savedStore);
    }
});
