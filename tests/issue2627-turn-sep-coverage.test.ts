// #2627 regression: bili-synthesized Responses turn separators
// (repairResponsesAssistantOrdering, src/server/responses-ordering.ts) are OUTBOUND-ONLY ordering
// markers — no client's resent history ever contains them. Historically a separator-bearing
// view reached applyCompression (the plugin lane handed its processed view straight in) and
// their ids were registered into new blocks' coverage lists, permanently "missing" on every
// reconcile pass: false [acp-drift]/fold-reconcile warns against an UNCHANGED history.
// #9062 retired the msgid-list coverage record: a block's coverage IS its rid interval
// [startSeq, endSeq] over ledger positions, and a separator can never hold a ledger position.
// A span containing a separator is therefore UNPROVABLE — the fold records no interval and
// covers NOTHING (no id-list fallback exists). These pin: producer ids share the prefix
// constant, a separator can never enter coverage, the real-history-only caliber still
// filters separator positions out of the unfiltered set, coverage survives persistence,
// genuine drift still fires.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config, CoreMessage, CompressionBlock } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, refForRaw, coveredMessageIds, blockCoveredRawIds } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { RESPONSES_TURN_SEPARATOR_ID_PREFIX, coveredRealHistoryIds, foldCoverage, isResponsesTurnSeparatorId, scrubTurnSeparatorIds } from "../src/session.ts";
import { repairResponsesAssistantOrdering } from "../src/server/responses-ordering.ts";
import { METADATA_FOLD_COVERAGE, reconcileFoldCoverage, type FoldBlockCoverage, type ReconcileOptions } from "../src/fold-reconcile.ts";
import { SessionStore } from "../src/persist.ts";

function msg(id: string, role: "user" | "assistant", text: string, contentType: CoreMessage["contentType"] = "text"): CoreMessage {
    return { id, role, contentType, text };
}

const SEP_TEXT = "[The exchange between these two assistant turns was compressed.]";

function history(n: number): CoreMessage[] {
    return Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, role: i % 3 === 0 ? "user" : "assistant", contentType: "text", text: `message number ${i + 1} with distinct payload ${"x".repeat(680)}` }));
}
const config: Config = { ...defaultConfig(200000), preserveRecentMessages: 0, preserveRecentTokens: 0 };
const SUMMARY = "folded early working session; decisions and tool results summarized".repeat(2);

describe("#2627 primitives (session.ts)", () => {
    test("prefix discrimination: only turn separators match — acp_summary_* and m-refs never do", () => {
        assert.equal(isResponsesTurnSeparatorId("acp_turn_sep_1"), true);
        assert.equal(isResponsesTurnSeparatorId("acp_turn_sep_99"), true);
        assert.equal(isResponsesTurnSeparatorId("acp_summary_abc"), false);
        assert.equal(isResponsesTurnSeparatorId("m00001"), false);
        assert.equal(isResponsesTurnSeparatorId("turn_sep_1"), false);
    });

    test("scrubTurnSeparatorIds is a retired no-op (#9062: coverage is an interval, there is no id list to scrub)", () => {
        // The msgid-list scrubbing concept is GONE: blocks no longer carry
        // coverage id lists, so the hydration/stream seams have nothing to
        // remove. The function is kept as a no-op for its existing callers.
        const blocks = [
            { active: true, blockId: "b1", startSeq: 1, endSeq: 3 },
            { active: true, blockId: "b2", startSeq: 4, endSeq: 4 },
            {},
        ];
        const snapshot = JSON.stringify(blocks);
        assert.equal(scrubTurnSeparatorIds(blocks), 0, "nothing to scrub — the retired no-op removes nothing");
        assert.equal(JSON.stringify(blocks), snapshot, "blocks are untouched");
        assert.equal(scrubTurnSeparatorIds(blocks), 0, "idempotent");
    });

    test("coveredRealHistoryIds: active blocks only, separators excluded", () => {
        // #9062 shape: the block interval spans the separator ref positions
        // (the legacy pollution translated into interval representation);
        // coveredRealHistoryIds must filter the separators out.
        const state = createInitialState();
        const byRaw: Record<string, string> = {};
        const byRef: Record<string, string> = {};
        const ids = ["r1", "acp_turn_sep_1", "r2", "rX", "acp_turn_sep_9", "r3", "acp_summary_zz"];
        ids.forEach((id, i) => {
            const ref = `m${String(i + 1).padStart(5, "0")}`;
            byRaw[id] = ref;
            byRef[ref] = id;
        });
        state.messageRefs = { byRaw, byRef };
        state.blocks = [
            { active: true, blockId: "blk1", startSeq: 1, endSeq: 3 },
            { active: false, blockId: "blk2", startSeq: 4, endSeq: 5 },
            { active: true, blockId: "blk3", startSeq: 6, endSeq: 7 },
        ] as unknown as CompressionBlock[];
        // acp_summary_* keeps passing through — the filter is separator-scoped,
        // never a generic acp_* drop (issue #2627 scope discipline).
        assert.deepEqual([...coveredRealHistoryIds(state)].sort(), ["acp_summary_zz", "r1", "r2", "r3"]);
    });
});

describe("#2627 producer coupling (server.ts)", () => {
    test("inserted separators carry the shared prefix constant and the fixed text", () => {
        const A = msg("a1", "assistant", "first answer");
        const U = msg("u2", "user", "next question");
        const R = msg("r2", "assistant", "thinking about the next question", "reasoning");
        // original: run1=[A], user break, run2=[R]; folded drops U -> A and R
        // become adjacent across runs with a body before reasoning: separator.
        const out = repairResponsesAssistantOrdering([A, R], [A, U, R]).messages;
        assert.equal(out.length, 3);
        assert.equal(out[0], A);
        assert.equal(out[2], R);
        assert.ok(out[1].id.startsWith(RESPONSES_TURN_SEPARATOR_ID_PREFIX), `separator id ${out[1].id}`);
        assert.equal(out[1].id, `${RESPONSES_TURN_SEPARATOR_ID_PREFIX}1`);
        assert.equal(out[1].role, "user");
        assert.equal(out[1].text, SEP_TEXT);
    });

    test("no separator when ordering is already legal", () => {
        const A = msg("a1", "assistant", "answer");
        const out = repairResponsesAssistantOrdering([A], [A]).messages;
        assert.equal(out.length, 1);
        assert.equal(out[0], A);
    });
});

describe("#2627 kernel coverage mechanics", () => {

    test("a separator-bearing view can NEVER pollute coverage: the span is unprovable, the block records no interval", () => {
        // #9062 translation of the old "pollutes coverage" mechanism: the
        // separator sits inside the folded span but carries no ledger position,
        // so the fold's exactness claim fails — NO interval is recorded and the
        // block covers NOTHING. There is no msgid-list for a separator id to
        // enter; coverage is never guessed.
        const raw = history(14);
        raw.forEach((m, i) => { m.ledgerSeq = i + 1; });
        const core = createCore();
        const turn = core.processTurn({ messages: raw, state: createInitialState(), config, tokenCount: 999999, renderTags: "text-only" });
        const sep = msg(`${RESPONSES_TURN_SEPARATOR_ID_PREFIX}1`, "user", SEP_TEXT);
        const view = [...raw.slice(0, 6), sep, ...raw.slice(6)];
        const res = core.applyCompression({ ranges: [{ startRef: refForRaw(turn.state.messageRefs, "t2")!, endRef: refForRaw(turn.state.messageRefs, "t9")!, summary: SUMMARY }], state: turn.state, config, messages: view });
        assert.equal(res.result.errors.length, 0, res.result.errors.join("; "));
        const block = res.state.blocks.at(-1)!;
        assert.equal(block.startSeq, undefined, "the separator has no ledger position — the exactness claim fails");
        assert.equal(block.endSeq, undefined);
        assert.equal(coveredMessageIds(res.state, view).size, 0, "covers NOTHING — no id-list fallback");
        assert.equal(coveredRealHistoryIds(res.state).size, 0, "the real-history caliber sees nothing either");
        assert.ok(![...blockCoveredRawIds(res.state, block)].some(isResponsesTurnSeparatorId), "the separator id never enters coverage");
    });

    test("compressing the RAW view keeps coverage real-history-only", () => {
        const raw = history(14);
        raw.forEach((m, i) => { m.ledgerSeq = i + 1; });
        const core = createCore();
        const turn = core.processTurn({ messages: raw, state: createInitialState(), config, tokenCount: 999999, renderTags: "text-only" });
        const res = core.applyCompression({ ranges: [{ startRef: refForRaw(turn.state.messageRefs, "t2")!, endRef: refForRaw(turn.state.messageRefs, "t9")!, summary: SUMMARY }], state: turn.state, config, messages: raw });
        assert.equal(res.result.errors.length, 0, res.result.errors.join("; "));
        const block = res.state.blocks.at(-1)!;
        assert.equal(block.startSeq, 2, "the proved interval starts at the first folded ledger position");
        assert.equal(block.endSeq, 9, "and ends at the last");
        const covered = coveredMessageIds(res.state, raw);
        assert.ok(covered.has("t5"), "real mid-span message still folded");
        assert.deepEqual([...covered].sort(), ["t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"], "coverage is exactly the folded span");
        for (const id of covered) {
            assert.ok(!isResponsesTurnSeparatorId(id), "no separator in coverage");
        }
    });

    test("higher folds inherit the child's interval by segment merge (the retirement of id-merge inheritance + scrub backstop)", () => {
        // The old mechanism — separators inherited via effective-merge and
        // stripped by a post-commit scrub — is retired (#9062). The replacement
        // guarantee: a parent fold that consumes a bounded child merges the
        // child's interval into its own claim, and an unbounded child poisons
        // the parent the same way (no bounds recorded).
        const raw = history(14);
        raw.forEach((m, i) => { m.ledgerSeq = i + 1; });
        const core = createCore();
        const turn = core.processTurn({ messages: raw, state: createInitialState(), config, tokenCount: 999999, renderTags: "text-only" });
        const child = core.applyCompression({ ranges: [{ startRef: refForRaw(turn.state.messageRefs, "t2")!, endRef: refForRaw(turn.state.messageRefs, "t9")!, summary: SUMMARY }], state: turn.state, config, messages: raw });
        assert.equal(child.result.errors.length, 0, child.result.errors.join("; "));
        const childBlock = child.state.blocks.at(-1)!;
        assert.equal(childBlock.startSeq, 2);
        assert.equal(childBlock.endSeq, 9);
        const parent = core.applyCompression({ ranges: [{ startRef: refForRaw(child.state.messageRefs, "t1")!, endRef: refForRaw(child.state.messageRefs, "t14")!, summary: SUMMARY }], state: child.state, config, messages: raw });
        assert.equal(parent.result.errors.length, 0, parent.result.errors.join("; "));
        const topBlock = parent.state.blocks.at(-1)!;
        assert.equal(topBlock.startSeq, 1, "the parent's interval swallows the consumed child's segment");
        assert.equal(topBlock.endSeq, 14);
        const covered = coveredRealHistoryIds(parent.state);
        assert.deepEqual([...covered].sort(), ["t1", "t10", "t11", "t12", "t13", "t14", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"], "the whole span stays covered through the higher fold");
        for (const id of covered) {
            assert.ok(!isResponsesTurnSeparatorId(id));
        }
    });
});

describe("#2627 drift consumers (fold-reconcile / acp-drift semantics)", () => {
    const REAL = Array.from({ length: 12 }, (_, i) => `r${i + 1}`);
    const SEPS = ["acp_turn_sep_1", "acp_turn_sep_2"];
    const fullPass = (): CoreMessage[] => REAL.map((id) => msg(id, "user", `body of ${id} ${"y".repeat(48)}`));
    const opts = (sessionId: string): ReconcileOptions & { mode?: "off" | "warn" | "repair" } => ({ mode: "warn", sessionId, log: () => {} });
    function pollutedSession(): Session {
        // The legacy pollution translated into #9062 representation: the block's
        // interval spans the separators' ref positions. coveredRealHistoryIds
        // filters them; the unfiltered caliber (blockCoveredRawIds union) would
        // false-alarm forever.
        const state = createInitialState();
        const byRaw: Record<string, string> = {};
        const byRef: Record<string, string> = {};
        [...REAL, ...SEPS].forEach((id, i) => {
            const ref = `m${String(i + 1).padStart(5, "0")}`;
            byRaw[id] = ref;
            byRef[ref] = id;
        });
        state.messageRefs = { byRaw, byRef };
        state.blocks = [{ active: true, blockId: "blk1", summaryMessageId: "sum-blk1", startSeq: 1, endSeq: REAL.length + SEPS.length }] as unknown as CompressionBlock[];
        return { state, metadata: {} } as unknown as Session;
    }
    function unfilteredCovered(state: Session["state"]): Set<string> {
        const out = new Set<string>();
        for (const b of state.blocks) {
            if (!b.active) continue;
            for (const id of blockCoveredRawIds(state, b)) out.add(id);
        }
        return out;
    }

    test("unchanged history: the unfiltered caliber false-alarms, coveredRealHistoryIds is silent", () => {
        const session = pollutedSession();
        const pass = fullPass();
        const passIds = pass.map((m) => m.id);
        const oldGap = foldCoverage(unfilteredCovered(session.state), passIds);
        assert.ok(oldGap !== null, "the unfiltered caliber reproduces the false alarm");
        assert.equal(oldGap!.expected - oldGap!.matched, SEPS.length);
        assert.equal(foldCoverage(coveredRealHistoryIds(session.state), passIds), null, "post-fix: separator-only gap is invisible");
    });

    test("reconcileFoldCoverage reports zero unmatched on a clean pass and records honest ledger evidence", () => {
        const session = pollutedSession();
        const result = reconcileFoldCoverage(session, fullPass(), opts("s2627-clean"));
        assert.equal(result.unmatched, 0, `unmatched=${result.unmatched} kind=${result.kind}`);
        const cov = session.metadata[METADATA_FOLD_COVERAGE] as Record<string, FoldBlockCoverage>;
        const rec = cov["blk1"];
        assert.ok(rec, "per-block coverage evidence recorded");
        assert.equal(rec.t, REAL.length, "evidence total counts real history only");
        assert.equal(rec.p + rec.r, rec.t, "every covered id accounted for (present or reclaimed)");
    });

    test("genuine drift is STILL detected — the filter must not mask real loss", () => {
        const session = pollutedSession();
        const pass = fullPass().filter((m) => m.id !== "r7");
        assert.notEqual(foldCoverage(coveredRealHistoryIds(session.state), pass.map((m) => m.id)), null, "real missing id still gaps");
        const result = reconcileFoldCoverage(session, pass, opts("s2627-real"));
        assert.ok(result.unmatched >= 1, `real loss reported (unmatched=${result.unmatched})`);
    });
});

describe("#2627 persisted-state round-trip (persist.ts hydration)", () => {
    test("the interval IS the coverage record: it, the summary and the ref map survive load; valid blocks survive", () => {
        // The old "polluted blocks heal on load" concept is retired: blocks no
        // longer carry id lists, so there is nothing to heal. What must survive
        // the round-trip is the interval + the ref map that resolves it.
        const raw = history(14);
        raw.forEach((m, i) => { m.ledgerSeq = i + 1; });
        const core = createCore();
        const turn = core.processTurn({ messages: raw, state: createInitialState(), config, tokenCount: 999999, renderTags: "text-only" });
        const res = core.applyCompression({ ranges: [{ startRef: refForRaw(turn.state.messageRefs, "t2")!, endRef: refForRaw(turn.state.messageRefs, "t9")!, summary: "folded early session".repeat(3) }], state: turn.state, config, messages: raw });
        assert.equal(res.result.errors.length, 0, res.result.errors.join("; "));
        const block = res.state.blocks.at(-1)!;
        assert.equal(block.startSeq, 2);
        assert.equal(block.endSeq, 9);

        const dir = mkdtempSync(join(tmpdir(), "bili-2627-"));
        const session: Session = {
            id: "issue2627-persist",
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 100, contextTokens: 100, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            pendingRetrievals: [],
            metadata: {},
            state: res.state,
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        } as unknown as Session;
        const store = new SessionStore({ dir, debounceMs: 0, log: () => {} });
        store.scheduleSave(session);
        assert.ok(store.flushSync(session), "flush wrote the envelope");
        const reloaded = new SessionStore({ dir, debounceMs: 0, log: () => {} }).loadSync(session.id);
        assert.ok(reloaded, "session reloads");
        assert.equal(reloaded!.state.blocks.length, res.state.blocks.length, "no valid block cleared");
        const healed = reloaded!.state.blocks.find((b) => b.blockId === block.blockId)!;
        assert.equal(healed.active, true, "block stays active");
        assert.equal(healed.summary, block.summary, "summary text preserved");
        assert.equal(healed.startSeq, 2, "the interval survives the round-trip");
        assert.equal(healed.endSeq, 9);
        assert.deepEqual([...coveredRealHistoryIds(reloaded!.state)].sort(), ["t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"], "the ref map resolves the same coverage after reload");
    });
});
