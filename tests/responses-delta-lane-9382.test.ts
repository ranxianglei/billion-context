// [#9382] responses delta lane — lane-level decision + wire-tail unit tests.
//
// The egress ledger (egress_flow) is the CONTENT truth source for a responses
// session; the inbound ACP-resend arm (egress-incremental.ts) assembles the
// client delta onto it. resolveResponsesRelay decides the OUTBOUND question —
// render CREATE (full re-upload) or CONTINUE (delta + previous_response_id) —
// from two signals it reads without touching the wire:
//   - the persisted re-anchor flag (RESPONSES_REANCHOR_KEY), stamped by an
//     out-of-band compress fold → the next turn must re-CREATE (re-upload the
//     folded view) instead of CONTINUEing a stale upstream chain;
//   - the recorded upstream wire tail (readResponsesWireTail), the response id
//     observed on the wire last turn → a continue references it; no tail means
//     we never saw an upstream response, so CREATE rather than continue blind.
// These pin that decision table + the wire-tail bookkeeping in isolation. The
// wire reference is thread-tracking-style session.metadata (the ledger carries no
// response_id column); a restart loses it and the next turn falls back to CREATE
// (full re-upload) — the CONTENT cut point (the ledger rid) is what persists.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    resolveResponsesRelay,
    resolveResponsesDelta,
    readResponsesWireTail,
    recordResponsesWireTail,
    resetResponsesWireTail,
    RESPONSES_REANCHOR_KEY,
} from "../src/server/responses-delta-lane.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { Session } from "../src/session.ts";
import type { SessionStore } from "../src/persist.ts";

// A store stub carrying only the one method resolveResponsesRelay reads.
// getSessionExt returns the pending-fold flag (undefined = no fold pending).
function storeWithFoldFlag(foldPending: boolean | undefined): SessionStore {
    return {
        getSessionExt: (_sid: string, _key: string) => foldPending,
        setSessionCommitListener: () => {},
    } as unknown as SessionStore;
}

// A session stub carrying only metadata (readResponsesWireTail reads
// responsesWireTail).
function sessionWithTail(tail: string | undefined): Session {
    const metadata: Record<string, unknown> = {};
    if (tail !== undefined) metadata.responsesWireTail = { tail, consumed: [] };
    return { id: "sess-responses-unit", metadata } as unknown as Session;
}

test.beforeEach(() => { _setStoreForTest(storeWithFoldFlag(undefined)); });

// --- resolveResponsesRelay: the continue-vs-create decision table -------------

test("resolveResponsesRelay: a recorded wire tail and no pending fold → CONTINUE from the tail", () => {
    _setStoreForTest(storeWithFoldFlag(undefined));
    const d = resolveResponsesRelay(sessionWithTail("resp_tail"));
    assert.deepEqual(d, { mode: "continue", previousResponseId: "resp_tail", reanchored: false });
});

test("resolveResponsesRelay: no recorded wire tail → CREATE (never continue blind)", () => {
    _setStoreForTest(storeWithFoldFlag(undefined));
    const d = resolveResponsesRelay(sessionWithTail(undefined));
    assert.deepEqual(d, { mode: "create", reanchored: false });
});

test("resolveResponsesRelay: a pending fold flag forces CREATE even with a tail, marked re-anchored", () => {
    _setStoreForTest(storeWithFoldFlag(true));
    const d = resolveResponsesRelay(sessionWithTail("resp_tail"));
    assert.deepEqual(d, { mode: "create", reanchored: true });
});

test("resolveResponsesRelay: a pending fold flag with no tail → CREATE, not re-anchored", () => {
    _setStoreForTest(storeWithFoldFlag(true));
    const d = resolveResponsesRelay(sessionWithTail(undefined));
    assert.deepEqual(d, { mode: "create", reanchored: true });
});

test("resolveResponsesRelay: the fold flag it reads is the responses re-anchor key", () => {
    // Pin the key so a rename can't silently disable the fold guard.
    assert.equal(RESPONSES_REANCHOR_KEY, "responses:reanchorPending");
});

// --- wire-tail bookkeeping (thread-tracking-style session.metadata) -----------

test("recordResponsesWireTail: first id seeds the tail with an empty consumed set", () => {
    const s = sessionWithTail(undefined);
    recordResponsesWireTail(s, "resp_1");
    assert.deepEqual(readResponsesWireTail(s), { tail: "resp_1", consumed: [] });
});

test("recordResponsesWireTail: a new id rolls the previous tail into consumed", () => {
    const s = sessionWithTail("resp_1");
    recordResponsesWireTail(s, "resp_2");
    assert.deepEqual(readResponsesWireTail(s), { tail: "resp_2", consumed: ["resp_1"] });
});

test("recordResponsesWireTail: re-recording the same tail is a no-op", () => {
    const s = sessionWithTail("resp_1");
    recordResponsesWireTail(s, "resp_1");
    assert.deepEqual(readResponsesWireTail(s), { tail: "resp_1", consumed: [] });
});

test("recordResponsesWireTail: consumed is capped (oldest dropped beyond the cap)", () => {
    const s = sessionWithTail(undefined);
    for (let i = 0; i < 25; i++) recordResponsesWireTail(s, "resp_" + i);
    const t = readResponsesWireTail(s)!;
    assert.equal(t.tail, "resp_24");
    assert.ok(t.consumed.length <= 20, "consumed stays bounded (cap 20)");
    assert.ok(!t.consumed.includes("resp_0"), "oldest ids are dropped");
});

test("resetResponsesWireTail: clears the recorded tail", () => {
    const s = sessionWithTail("resp_1");
    resetResponsesWireTail(s);
    assert.equal(readResponsesWireTail(s), undefined);
});

test("readResponsesWireTail: a malformed record is rejected (not trusted)", () => {
    const s = { id: "x", metadata: { responsesWireTail: { tail: 42 } } } as unknown as Session;
    assert.equal(readResponsesWireTail(s), undefined);
});

// --- fold re-anchor flag lifecycle (stamp → forced CREATE → clear → CONTINUE) --
// #9382 review M1: the flag's WRITE side (plugin.ts fold writer stamps it) and
// CLEAR side (handoff-response.ts clears it at the CREATE's res-done) are wired
// outside this unit; here we pin the relay's read-side contract across the full
// lifecycle so a regression in either direction is caught: while the flag is set
// the relay must force CREATE (re-anchored) even with a tail, and once it is
// cleared the relay resumes CONTINUE from the recorded tail.

test("fold re-anchor lifecycle: stamp forces CREATE, clear resumes CONTINUE from the recorded tail", () => {
    let foldFlag: boolean | undefined = undefined;
    const mutableStore: SessionStore = {
        getSessionExt: () => foldFlag,
        setSessionCommitListener: () => {},
    } as unknown as SessionStore;
    _setStoreForTest(mutableStore);
    const s = sessionWithTail(undefined);

    // Turn 1 (bootstrap): no wire tail yet → CREATE. The turn records the
    // observed upstream response id (core.ts finally → recordResponsesWireTail).
    assert.deepEqual(resolveResponsesRelay(s), { mode: "create", reanchored: false });
    recordResponsesWireTail(s, "resp_1");

    // A compress fold happens: the fold writer stamps the re-anchor flag.
    foldFlag = true;

    // Turn 2: the flag forces CREATE (re-upload the folded view) even though a
    // tail exists — CONTINUEing a stale upstream chain is exactly what the flag
    // prevents. Marked re-anchored so the res-done commit clears the flag.
    assert.deepEqual(resolveResponsesRelay(s), { mode: "create", reanchored: true });
    recordResponsesWireTail(s, "resp_2");

    // The CREATE's res-done lands: the commit seam clears the flag.
    foldFlag = false;

    // Turn 3: flag cleared, tail recorded → CONTINUE from the current tail.
    assert.deepEqual(resolveResponsesRelay(s), { mode: "continue", previousResponseId: "resp_2", reanchored: false });
});

// --- reconcile override (#9382 review C1) ------------------------------------
// A reconcile turn (#9301) means the ledger retired orphan rows the upstream
// chain may still carry. The wire tail was recorded at generation time, so the
// relay can still report CONTINUE on a tail the ledger retired; chaining onto it
// would permanently diverge upstream from the ledger. resolveResponsesDelta
// forces CREATE on a reconcile turn regardless of the relay decision.

test("C1: a reconcile turn forces CREATE even when the relay says CONTINUE on a tail", () => {
    const relay = { mode: "continue" as const, previousResponseId: "resp_lost_reply", reanchored: false };
    const d = resolveResponsesDelta(true, relay, 5);
    assert.equal(d.mode, "create", "reconcile forces CREATE — the chain root is re-anchored to the ledger");
    assert.equal(d.previousResponseId, undefined, "a forced CREATE carries no previous_response_id");
    assert.equal(d.tailFrom, undefined, "a forced CREATE has no delta cut point");
});

test("C1: a non-reconcile turn keeps the relay decision and wires tailFrom = seedCount", () => {
    const relay = { mode: "continue" as const, previousResponseId: "resp_tail", reanchored: false };
    assert.deepEqual(resolveResponsesDelta(false, relay, 5), { mode: "continue", previousResponseId: "resp_tail", tailFrom: 5 });
    assert.deepEqual(resolveResponsesDelta(undefined, relay, 5), { mode: "continue", previousResponseId: "resp_tail", tailFrom: 5 });
});

test("C1: reconcile does not resurrect a relay CREATE (stays CREATE, no tail wiring)", () => {
    const relay = { mode: "create" as const, reanchored: false };
    assert.deepEqual(resolveResponsesDelta(true, relay, 5), { mode: "create", previousResponseId: undefined, tailFrom: undefined });
});
