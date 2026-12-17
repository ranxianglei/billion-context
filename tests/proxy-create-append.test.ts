// #8821 — proxy mode's full resend is split server-side into the plugin
// mode's create+append record shape. The client protocol is unchanged (the
// proxy client still transparently resends the full context); the SERVER
// decides create-vs-append and records through the plugin interface.
//
// These unit tests pin the split decision (planProxyCreateAppend):
//   - empty ledger            → CREATE (the whole resend is the first branch)
//   - system-rows-only ledger → CREATE (no client rows yet)
//   - non-empty ledger        → APPEND anchored at the current base rid
//     (the rid the x-bili-ack carries — the LAST non-system view row, NOT the
//     max rid; a fold carrier holds the max rid but sits at the front, #8718).

import assert from "node:assert/strict";
import test from "node:test";
import { planProxyCreateAppend } from "../src/server/egress-lane-io.js";
import { _resetStoreForTest, _setStoreForTest } from "../src/persist.js";

const SID = "sess-proxy-create-append";

/** Install a fake EgressOpLogStore whose egressStateView returns `view` for
 *  SID, and return BOTH the fake (to pass as planProxyCreateAppend's `store`)
 *  and the restore closure. Mirrors tests/envelope-unit.test.ts. */
function fakeStore(view: { msgid: string; rid?: number }[]): { fake: { egressStateView: (sid: string) => { msgid: string; rid?: number }[] }; restore: () => void } {
    const fake = {
        egressStateMaxSeq: () => 0,
        egressStateView: (sid: string) => (sid === SID ? view : []),
        getEgressBaseRid: () => null,
        setEgressBaseRid: () => undefined,
        egressFlowRowsUpToRid: () => null,
        closeQuietly: () => undefined,
    };
    _setStoreForTest({
        egressOpLogStore: () => fake,
        closeQuietly: () => undefined,
        setSessionCommitListener: () => undefined,
    } as never);
    return { fake, restore: () => _resetStoreForTest() };
}

test("#8821 planProxyCreateAppend: empty ledger → CREATE", () => {
    const { fake, restore } = fakeStore([]);
    try {
        const plan = planProxyCreateAppend({ store: fake as never, sessionId: SID });
        assert.equal(plan.cmd, "create", "empty ledger: the full resend is the session's first branch");
        assert.equal(plan.anchorRid, 0, "create has no live anchor yet");
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: system-rows-only ledger → CREATE", () => {
    // A latched system row but no client rows = cold start (the system row is
    // not a conversation branch to append to).
    const { fake, restore } = fakeStore([{ msgid: "egress-system", rid: 0 }]);
    try {
        const plan = planProxyCreateAppend({ store: fake as never, sessionId: SID });
        assert.equal(plan.cmd, "create");
        assert.equal(plan.anchorRid, 0);
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: non-empty ledger → APPEND at the last non-system rid", () => {
    const { fake, restore } = fakeStore([
        { msgid: "u1", rid: 1 },
        { msgid: "a1", rid: 2 },
    ]);
    try {
        const plan = planProxyCreateAppend({ store: fake as never, sessionId: SID });
        assert.equal(plan.cmd, "append", "existing client rows: the resend's tail appends");
        assert.equal(plan.anchorRid, 2, "anchor = last non-system view row rid");
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: anchor is the LAST non-system rid, not the max (#8718)", () => {
    // A fold carrier at the FRONT holds a higher rid (50) but sits at the view
    // front; the ack must anchor on the last conversation row (rid 2), never
    // the max — anchoring on the max would truncate the append rebuild prefix.
    const { fake, restore } = fakeStore([
        { msgid: "acp_summary_b1", rid: 50 },
        { msgid: "u1", rid: 1 },
        { msgid: "a1", rid: 2 },
        { msgid: "egress-system", rid: 0 },
    ]);
    try {
        const plan = planProxyCreateAppend({ store: fake as never, sessionId: SID });
        assert.equal(plan.cmd, "append");
        assert.equal(plan.anchorRid, 2, "last conversation row rid, not the fold carrier's max 50");
    } finally { restore(); }
});

test("#8821 planProxyCreateAppend: a different session's rows do not leak in", () => {
    // egressStateView returns [] for non-SID sessions; the plan must read the
    // requested session's view (empty here) → CREATE, not another ledger.
    const { fake, restore } = fakeStore([]);
    try {
        const plan = planProxyCreateAppend({ store: fake as never, sessionId: "other-session" });
        assert.equal(plan.cmd, "create", "other session has no view rows → create");
    } finally { restore(); }
});