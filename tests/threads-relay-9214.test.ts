// [#9214] anthropic Threads protocol — the lane-level decision unit tests.
//
// The ledger (egress_flow) is the single source of truth for a threads session.
// A continue carries only the turn's delta; resolveThreadsRelay decides what to
// tell upstream from two signals it can read without touching the wire:
//   - the persisted re-anchor flag (THREADS_REANCHOR_KEY), stamped by an
//     out-of-band compress fold → the next continue must re-CREATE (re-upload the
//     folded view) instead of CONTINUEing a stale upstream thread;
//   - the recorded upstream tail (readResponseAnchor reads it from the LEDGER's
//     res-row msgid — #9293), the message_start id of the last threads response
//     → a continue references it; no tail means we never saw the thread, so we
//     CREATE rather than continue blind.
// These pin that decision table in isolation; the e2e file
// (threads-relay-e2e-9214.test.ts) drives the same decisions through the real
// proxy (bootstrap → CONTINUE, fold guard, plane-off passthrough, M1/M2).

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveThreadsRelay, isThreadsBody, THREADS_REANCHOR_KEY } from "../src/server/threads-lane.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { Session } from "../src/session.ts";
import type { SessionStore } from "../src/persist.ts";

// #9293: the tail now lives in the LEDGER (res-row msgid), not session.metadata.
// readResponseAnchor reads it via getStore().egressStateView(sessionId), so the
// store stub serves a single res row whose msgid is the tail under test.
let currentLedgerTail: string | undefined;

// A store stub: getSessionExt returns the pending-fold flag (undefined = no fold
// pending); egressStateView serves the ledger tail for readResponseAnchor.
function storeWithFoldFlag(foldPending: boolean | undefined): SessionStore {
    return {
        getSessionExt: (_sid: string, _key: string) => foldPending,
        setSessionCommitListener: () => {},
        egressOpLogStore: () => ({
            egressStateView: (_sid: string) =>
                currentLedgerTail === undefined
                    ? []
                    : [{ rid: 1, direction: "res", msgid: currentLedgerTail, type: "text", bytes: "{}" }],
        }),
    } as unknown as SessionStore;
}

// A session stub; sessionWithTail sets the ledger tail the store stub serves.
function sessionWithTail(tail: string | undefined): Session {
    currentLedgerTail = tail;
    return { id: "sess-threads-unit", metadata: {} } as unknown as Session;
}

test.beforeEach(() => { _setStoreForTest(storeWithFoldFlag(undefined)); });

// --- isThreadsBody ------------------------------------------------------------

test("isThreadsBody: recognizes create and continue, rejects everything else", () => {
    assert.equal(isThreadsBody({ thread: { type: "create" } }), true);
    assert.equal(isThreadsBody({ thread: { type: "continue", previous_message_id: "msg_1" } }), true);
    assert.equal(isThreadsBody({ thread: { type: "bogus" } }), false);
    assert.equal(isThreadsBody({ messages: [] }), false);
    assert.equal(isThreadsBody(null), false);
    assert.equal(isThreadsBody(undefined), false);
});

// --- resolveThreadsRelay: the continue-vs-create decision table ---------------

test("resolveThreadsRelay: a non-threads body is not a relay turn (undefined)", () => {
    assert.equal(resolveThreadsRelay(sessionWithTail("msg_1"), { messages: [] }), undefined);
});

test("resolveThreadsRelay: a client create always re-uploads the full history", () => {
    const d = resolveThreadsRelay(sessionWithTail("msg_1"), { thread: { type: "create" } });
    assert.deepEqual(d, { mode: "create", reanchored: false });
});

test("resolveThreadsRelay: a continue with a recorded tail and no pending fold → CONTINUE from the tail", () => {
    _setStoreForTest(storeWithFoldFlag(undefined));
    const d = resolveThreadsRelay(sessionWithTail("msg_tail"), { thread: { type: "continue", previous_message_id: "msg_stale" } });
    assert.deepEqual(d, { mode: "continue", previousMessageId: "msg_tail", reanchored: false });
});

test("resolveThreadsRelay: a continue with no recorded tail → CREATE (never continue blind)", () => {
    _setStoreForTest(storeWithFoldFlag(undefined));
    const d = resolveThreadsRelay(sessionWithTail(undefined), { thread: { type: "continue", previous_message_id: "msg_stale" } });
    assert.deepEqual(d, { mode: "create", reanchored: false });
});

test("resolveThreadsRelay: a pending fold flag forces CREATE even with a tail, marked re-anchored", () => {
    _setStoreForTest(storeWithFoldFlag(true));
    const d = resolveThreadsRelay(sessionWithTail("msg_tail"), { thread: { type: "continue", previous_message_id: "msg_stale" } });
    assert.deepEqual(d, { mode: "create", reanchored: true });
});

test("resolveThreadsRelay: the fold flag it reads is the threads re-anchor key", () => {
    // Pin the key so a rename can't silently disable the fold guard.
    assert.equal(THREADS_REANCHOR_KEY, "threads:reanchorPending");
});
