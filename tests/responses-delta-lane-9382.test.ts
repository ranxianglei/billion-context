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
// wire reference is thread-tracking-style and PERSISTED in session_ext (#9392):
// it survives a bili restart, so a live upstream chain is reused across restarts
// instead of being re-CREATEd; when the chain itself dies upstream, the relay's
// continuation self-heal (isContinuationRejection + continuationRefold) clears
// the tail and re-CREATEs within the request. The CONTENT cut point (the ledger
// rid) persists too.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    resolveResponsesRelay,
    resolveResponsesDelta,
    readResponsesWireTail,
    recordResponsesWireTail,
    resetResponsesWireTail,
    isContinuationRejection,
    RESPONSES_REANCHOR_KEY,
    RESPONSES_WIRE_TAIL_KEY,
} from "../src/server/responses-delta-lane.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { Session } from "../src/session.ts";
import type { SessionStore } from "../src/persist.ts";

// A key-aware store stub. The re-anchor key returns the pending-fold flag
// (undefined = no fold pending); the wire-tail key reads/writes a per-store map
// — persisted, so a NEW session object pointing at the same store still sees
// the tail (which is what "a bili restart keeps the checkpoint" means here).
function testStore(opts: { foldFlag: () => boolean | undefined; ext?: Map<string, unknown> }): SessionStore {
    const ext = opts.ext ?? new Map<string, unknown>();
    return {
        getSessionExt: (_sid: string, key: string) => {
            if (key === RESPONSES_REANCHOR_KEY) return opts.foldFlag();
            return ext.get(key);
        },
        setSessionExt: (_sid: string, key: string, value: unknown) => { ext.set(key, value); },
        deleteSessionExt: (_sid: string, key: string) => { ext.delete(key); return 1; },
        setSessionCommitListener: () => {},
    } as unknown as SessionStore;
}

function defaultStore(): SessionStore {
    return testStore({ foldFlag: () => undefined });
}

// A bare session stub. The wire tail lives in the STORE (#9392), not in
// session.metadata, so seeding a tail goes through the installed store.
function session(): Session {
    return { id: "sess-responses-unit", metadata: {} } as unknown as Session;
}

function sessionWithTail(tail: string | undefined): Session {
    const s = session();
    if (tail !== undefined) recordResponsesWireTail(s, tail);
    return s;
}

test.beforeEach(() => { _setStoreForTest(defaultStore()); });

// --- resolveResponsesRelay: the continue-vs-create decision table -------------

test("resolveResponsesRelay: a recorded wire tail and no pending fold → CONTINUE from the tail", () => {
    _setStoreForTest(defaultStore());
    const d = resolveResponsesRelay(sessionWithTail("resp_tail"));
    assert.deepEqual(d, { mode: "continue", previousResponseId: "resp_tail", reanchored: false });
});

test("resolveResponsesRelay: no recorded wire tail → CREATE (never continue blind)", () => {
    _setStoreForTest(defaultStore());
    const d = resolveResponsesRelay(sessionWithTail(undefined));
    assert.deepEqual(d, { mode: "create", reanchored: false });
});

test("resolveResponsesRelay: a pending fold flag forces CREATE even with a tail, marked re-anchored", () => {
    _setStoreForTest(testStore({ foldFlag: () => true }));
    const d = resolveResponsesRelay(sessionWithTail("resp_tail"));
    assert.deepEqual(d, { mode: "create", reanchored: true });
});

test("resolveResponsesRelay: a pending fold flag with no tail → CREATE, not re-anchored", () => {
    _setStoreForTest(testStore({ foldFlag: () => true }));
    const d = resolveResponsesRelay(sessionWithTail(undefined));
    assert.deepEqual(d, { mode: "create", reanchored: true });
});

test("resolveResponsesRelay: the fold flag it reads is the responses re-anchor key", () => {
    // Pin the key so a rename can't silently disable the fold guard.
    assert.equal(RESPONSES_REANCHOR_KEY, "responses:reanchorPending");
});

test("resolveResponsesRelay: the wire tail key is pinned (persisted namespace)", () => {
    // #9392: the tail moved from session.metadata to session_ext. Pin the key
    // so a rename can't silently orphan persisted tails.
    assert.equal(RESPONSES_WIRE_TAIL_KEY, "responses:wireTail");
});

// --- wire-tail bookkeeping (thread-tracking-style, persisted in session_ext) ---

test("recordResponsesWireTail: first id seeds the tail with an empty consumed set", () => {
    const s = session();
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
    const s = session();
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
    const ext = new Map<string, unknown>([[RESPONSES_WIRE_TAIL_KEY, { tail: 42 }]]);
    _setStoreForTest(testStore({ foldFlag: () => undefined, ext }));
    assert.equal(readResponsesWireTail(session()), undefined);
});

// --- #9392 persistence: the checkpoint survives a restart ----------------------
// The owner's requirement: the wire-tail checkpoint must not be process memory.
// A "restart" here = a fresh session object (fresh process state) reading the
// same store. The tail must still be there, so a live upstream chain is reused
// (CONTINUE) instead of being rebuilt (CREATE) after every restart.

test("#9392: the wire tail survives a restart — a new session object reads the persisted tail", () => {
    _setStoreForTest(defaultStore());
    const s1 = session();
    recordResponsesWireTail(s1, "resp_1");
    // "Restart": fresh process, fresh session object — the store (db) persists.
    const s2 = session();
    assert.deepEqual(readResponsesWireTail(s2), { tail: "resp_1", consumed: [] });
    assert.deepEqual(resolveResponsesRelay(s2), { mode: "continue", previousResponseId: "resp_1", reanchored: false });
});

test("#9392: the self-heal clear (resetResponsesWireTail) is persisted too", () => {
    _setStoreForTest(defaultStore());
    const s1 = session();
    recordResponsesWireTail(s1, "resp_1");
    // The relay's continuation self-heal clears the tail before re-CREATEing;
    // the clear must reach the store, or the next turn chains onto a dead id.
    resetResponsesWireTail(s1);
    const s2 = session();
    assert.equal(readResponsesWireTail(s2), undefined);
    assert.deepEqual(resolveResponsesRelay(s2), { mode: "create", reanchored: false });
});

// --- #9392 continuation-rejection detection ------------------------------------
// The upstream responses chain dies when the upstream process restarts or an id
// expires. The rejection shapes differ per provider; isContinuationRejection
// pins all three so the relay self-heal and the WS transport agree.

test("#9392: isContinuationRejection — OpenAI previous_response_not_found", () => {
    assert.equal(isContinuationRejection('{"error":{"code":"previous_response_not_found","message":"..."}}'), true);
});

test("#9392: isContinuationRejection — sglang 404 response_id shape", () => {
    assert.equal(isContinuationRejection('{"error":{"code":404,"param":"response_id","message":"Response with id \'resp_1\' not found."}}'), true);
});

test("#9392: isContinuationRejection — x.ai gRPC message shape", () => {
    assert.equal(isContinuationRejection('{"error":{"message":"gRPC error: Response with id=resp_1 not found","type":"api_error"}}'), true);
});

test("#9392: isContinuationRejection — unrelated errors do not match", () => {
    assert.equal(isContinuationRejection('{"error":{"code":"rate_limit_exceeded","message":"slow down"}}'), false);
    assert.equal(isContinuationRejection('{"error":{"code":"context_length_exceeded","message":"too many tokens"}}'), false);
    assert.equal(isContinuationRejection("not json at all"), false);
    assert.equal(isContinuationRejection('{"error":null}'), false);
    assert.equal(isContinuationRejection("{}"), false);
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
    _setStoreForTest(testStore({ foldFlag: () => foldFlag }));
    const s = session();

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
