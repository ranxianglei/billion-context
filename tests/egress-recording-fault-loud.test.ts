/**
 * #9061 batch-3 (rule 0 — owner ruling "eg mode: failure is failure") — an
 * egress RECORDING failure in eg mode must surface loudly, never degrade to a
 * warn that lets the turn "succeed" with a missing reply row.
 *
 * What this file pins (the handoff-response capture catch, rule 0 batch-3):
 *  - the fault marker round-trips (markEgressRecordingFault /
 *    isEgressRecordingFault) — the convention every landing site keys on;
 *  - a GENERIC (non-EIF, non-CAS, non-corrupt) recording failure raised by the
 *    deferred flush is MARKED and RETHROWN out of save() in eg mode, so the
 *    landing sites (relay JSON → 5xx, plugin pipes → loud) attribute it to
 *    egress recording. A regression deleting the mark/rethrow at the capture
 *    catch (handoff-response.ts eg block) fails here: save() would instead
 *    warn-and-continue and NOT throw.
 *  - the NON-deferred booking path (recordEgressTurn's appendEgressTurnBatch,
 *    re-review nit-3) marks a generic write fault the same way, and that mark is
 *    eg-gated (re-review N1) — non-eg propagates but does NOT mark, preserving
 *    the funnel's invariant that the marker is only ever set inside eg-mode
 *    catches. Deleting nit-3's mark, or its gate, fails one of these two.
 *
 * The benign EgressConcurrentWriteError exception is NOT re-pinned here — it is
 * pinned end-to-end by egress-deferred-booking-8970.test.ts ("CAS loser books
 * neither req nor res"): if the exception were deleted, replyB.save() there
 * would throw and that suite fails.
 *
 * The streaming-pipe / JSON-landing rethrows (relay.ts compress-loop lane,
 * plugin.ts pipes, server.ts/inline-engine.ts funnel branches) key on this same
 * marker but are NOT pinned by a dedicated integration test: driving a marked
 * fault to a landing site with headers still unsent proved fragile in the
 * hermetic stub path (the response commits before the funnel sees the throw),
 * so an end-to-end landing test was dropped rather than ship a flaky one. They
 * are verified by code-trace only; deleting any of those rethrows would NOT
 * fail this suite — a known, accepted coverage gap (re-review N-1).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import {
    recordEgressTurn,
    markEgressRecordingFault,
    isEgressRecordingFault,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import {
    registerEgressPending,
    type EgressPendingTurn,
} from "../src/server/egress-pending.ts";
import type { Session } from "../src/session.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-fault-loud-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const M = (id: string, text: string, role = "user"): EgressSourceMsg =>
    ({ id, role, contentType: "text", text }) as EgressSourceMsg;

function makeSession(sid: string): Session {
    return {
        id: sid,
        stats: { requests: 1 },
        metadata: {},
        blockContents: new Map(),
    } as unknown as Session;
}

/** One prepare-phase turn: recordEgressTurn with deferTo — the batch is
 *  buffered, NOTHING lands in the flow, the projected view is returned. */
function prepareTurn(
    st: EgressOpLogStore,
    sid: string,
    conversation: EgressSourceMsg[],
    tailKey: string,
    nowMs: number,
): { handle: EgressPendingTurn; projected: ReturnType<typeof recordEgressTurn> } {
    let handle: EgressPendingTurn | undefined;
    const projected = recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: undefined,
        conversation,
        systemText: "SYS",
        nowMs,
        deferTo: (batch) => {
            handle = registerEgressPending(sid, batch, tailKey);
        },
    });
    assert.ok(handle !== undefined, "deferTo fired — the batch is buffered as pending");
    return { handle: handle!, projected };
}

test("marker round-trips: mark makes isEgressRecordingFault true; distinct/non-object stay false", () => {
    const e = new Error("x");
    assert.equal(isEgressRecordingFault(e), false, "a fresh Error is not marked");
    markEgressRecordingFault(e);
    assert.equal(isEgressRecordingFault(e), true, "markEgressRecordingFault makes it a recording fault");
    assert.equal(isEgressRecordingFault(new Error("x")), false, "a distinct object is not the same fault");
    assert.equal(isEgressRecordingFault("string"), false, "non-object is never a fault");
    assert.equal(isEgressRecordingFault(null), false, "null is never a fault");
    assert.equal(isEgressRecordingFault(undefined), false, "undefined is never a fault");
});

test("eg mode: a generic recording failure from the deferred flush is MARKED and RETHROWN out of save() (not warn-and-continue)", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s-generic"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const realSt = store.egressOpLogStore();
    assert.ok(realSt, "unified egress op-log store present");
    const sid = "sess-fault-loud-generic";
    const session = makeSession(sid);

    // ===== prepare against the REAL store (the batch computes cleanly) =====
    const { handle } = prepareTurn(realSt, sid, [M("m1", "alpha"), M("m2", "beta")], "tail-generic", 1000);
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.append("0", "text", "alpha plus beta");
    assert.ok(reply.mintEarly("0") !== null, "the res wire tag mints against the real store");

    // ===== swap the op-log store for one whose append throws a GENERIC fault =====
    // (not EgressStateCorruptError, not EgressConcurrentWriteError — a plain
    // write failure, the exact class the old code warn-and-continued on). save()
    // re-reads the store via getStore()?.egressOpLogStore?.(), so overriding the
    // instance method makes the deferred flush hit the throwing append.
    const throwingStub = {
        egressAppendTurn: (): never => {
            throw new Error("injected recording fault (test)");
        },
        egressStateView: () => [],
        egressStateViewAt: () => [],
        egressStateMaxSeq: () => 0,
        egressFlowWalkBack: () => null,
        egressStateTruncateAfter: () => 0,
    } as unknown as NonNullable<ReturnType<SessionStore["egressOpLogStore"]>>;
    store.egressOpLogStore = (() => throwingStub) as typeof store.egressOpLogStore;

    // ===== save() must THROW the marked fault, not swallow it =====
    let threw: unknown = undefined;
    let ret: unknown;
    try {
        ret = reply.save();
    } catch (e) {
        threw = e;
    }
    assert.ok(threw !== undefined, "save() must rethrow the eg-mode recording fault (it did NOT warn-and-continue)");
    assert.ok(
        isEgressRecordingFault(threw),
        "the rethrown fault must be MARKED so landing sites attribute it to egress recording, not upstream/transport",
    );
    assert.match((threw as Error).message, /injected recording fault/);
    assert.equal(ret, undefined, "save() returns nothing when it throws");

    store.closeQuietly();
});

/** A store stub whose append throws a GENERIC Error — the exact shape the
 *  non-deferred booking path hits on a write failure (the class the old code
 *  let become a generic, misattributed 502). Every other REQUIRED method returns
 *  the empty state so recordEgressTurn walks its normal path (empty prev + one
 *  conversation message => one I, no D/U, no chain guard, unarmed) and reaches
 *  the append. Optional methods omitted; recordEgressTurn tolerates undefined. */
function genericAppendStore(): EgressOpLogStore {
    return {
        egressAppendTurn: (): never => {
            throw new Error("injected non-deferred recording fault");
        },
        egressStateView: () => [],
        egressStateViewAt: () => [],
        egressStateMaxSeq: (): number => 0,
        egressFlowWalkBack: () => null,
        egressStateTruncateAfter: (): number => 0,
    };
}

test("rule 0 / re-review N2: a GENERIC fault on the NON-deferred booking path is MARKED (nit-3 pin)", () => {
    // nit-3's try/catch inside recordEgressTurn marks non-CAS faults from the
    // NON-deferred booking path (appendEgressTurnBatch) so the dispatch funnel
    // answers with egress attribution — never a generic, misattributed 502. The
    // deferred path is pinned by the save() test above; THIS pins the other
    // half. Deleting nit-3's try/catch (or its mark) fails here: the fault
    // would propagate unmarked.
    const sid = "sess-nit3-nondeferred";
    let threw: unknown = undefined;
    try {
        recordEgressTurn({
            store: genericAppendStore(),
            sessionId: sid,
            prev: undefined,
            baseSeq: 0,
            conversation: [M("m1", "alpha")],
            systemText: "SYS",
            nowMs: 1000,
        });
    } catch (e) {
        threw = e;
    }
    assert.ok(threw !== undefined, "the non-deferred write fault must propagate out of recordEgressTurn");
    assert.ok(
        isEgressRecordingFault(threw),
        "the fault must be MARKED so the funnel attributes it to egress recording (nit-3), not a generic 502",
    );
    assert.match((threw as Error).message, /injected non-deferred recording fault/);
});

test("rule 0 / re-review N1: the non-deferred mark is eg-gated — NON-eg does NOT mark (funnel invariant)", () => {
    // N1: every mark site is gated by egressPlaneGateOn() (handoff-response.ts
    // save()/fallback catches, egress-lane-io.ts reply-record catch), preserving
    // the funnel's invariant that the marker is only ever set inside eg-mode
    // catches. The non-deferred mark follows the same gate: in NON-eg the fault
    // still propagates (unchanged) but is NOT marked. egressPlaneGateOn() reads
    // the env per call, so flipping it here is safe.
    const sid = "sess-nit3-nongated";
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    let threw: unknown = undefined;
    try {
        recordEgressTurn({
            store: genericAppendStore(),
            sessionId: sid,
            prev: undefined,
            baseSeq: 0,
            conversation: [M("m1", "alpha")],
            systemText: "SYS",
            nowMs: 1000,
        });
    } catch (e) {
        threw = e;
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
    assert.ok(threw !== undefined, "the fault still propagates in non-eg (propagation is unchanged by the gate)");
    assert.equal(
        isEgressRecordingFault(threw),
        false,
        "the mark must NOT be set outside eg mode — the funnel's invariant is that the marker is only set inside eg-mode catches (N1)",
    );
});

// NOTE: the plane-OFF branch (best-effort warn-and-continue, a recording failure
// never breaks the reply path outside eg mode) is the PRE-EXISTING behavior,
// unchanged by batch-3, and is not re-pinned here: the eg-gate is the
// install-global BILI_ROLLOUT_EGRESS_PLANE latch (not flippable mid-process), and
// the plane-on side above is what batch-3 reversed. The benign
// EgressConcurrentWriteError exception is pinned end-to-end by
// egress-deferred-booking-8970.test.ts ("CAS loser books neither req nor res").
