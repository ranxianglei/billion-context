/**
 * #9021 (rule 0) — a corrupt-ledger fault during RECORDING must propagate
 * loudly, never be soft-swallowed into the "recording skipped" warn path.
 * The silent swallow is exactly what dropped user turns from the ledger and
 * left the incremental arm replaying a stale prefix (issue #9021).
 *
 * What this file pins: recordEgressTurnSafely — the SHARED record entry the
 * prepare lanes funnel through — propagates EgressStateCorruptError instead of
 * swallowing it, and the class is re-exported from egress-record so the lanes'
 * `instanceof` checks work. A regression deleting THAT rethrow (or the
 * re-export) fails here.
 *
 * NOT unit-pinned here (verified by review + the server.ts landing-point
 * trace instead): the four lanes' OWN outer-catch rethrows and the handoff
 * save()/finalizeStream flush rethrows. Those are defense-in-depth for
 * externally-corrupted ledgers; the #9021 fix prevents the fault from arising
 * in the probes, so P1+P2 stay green even if one is deleted. A lane-/flush-
 * level integration pin (drive a lane with a corrupt-append store stub and
 * assert the throw escapes) is tracked as a test-hardening follow-up — loop-3
 * review (Reviewer A MINOR-2) flagged the gap; this comment no longer claims
 * more than it pins.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { BiliMessage } from "acp-kernel/wire";
import { recordEgressTurnSafely } from "../src/server/egress-lane-io.ts";
import {
    EgressStateCorruptError,
    type EgressOpLogStore,
} from "../src/storage/egress-record.ts";

/**
 * A store stub whose append throws EgressStateCorruptError — the exact fault
 * the real store raises when "the log or the batch does not replay" (a
 * duplicate row id). Every other REQUIRED method returns the empty state so
 * recordEgressTurn walks its normal path and reaches the append with a fresh
 * I op (empty prev + one conversation message => one I, no D/U, no chain
 * guard, unarmed). Optional methods are omitted; recordEgressTurn reaches
 * them through `?.` and tolerates undefined.
 */
function corruptAppendStore(sid: string): EgressOpLogStore {
    return {
        egressAppendTurn: () => {
            throw new EgressStateCorruptError(sid, "duplicate row id 1 (test-injected)");
        },
        egressStateView: () => [],
        egressStateViewAt: () => [],
        egressStateMaxSeq: (): number => 0,
        egressFlowWalkBack: () => null,
        egressStateTruncateAfter: (): number => 0,
    };
}

const quietLog = (): void => {};

test("#9021 recordEgressTurnSafely propagates EgressStateCorruptError (does not swallow)", () => {
    const sid = "s-rethrow-safely";
    const store = corruptAppendStore(sid);
    const conversation = [{ id: "m1", role: "user", contentType: "text", text: "hello" }] as unknown as BiliMessage[];
    let threw: unknown = undefined;
    try {
        recordEgressTurnSafely(store, sid, {
            prev: undefined,
            baseSeq: 0,
            conversation,
            systemText: "sys",
            log: quietLog,
        });
    } catch (e) {
        threw = e;
    }
    assert.ok(
        threw instanceof EgressStateCorruptError,
        `expected EgressStateCorruptError to propagate out of recordEgressTurnSafely, got ${String(threw)}`,
    );
    assert.match((threw as Error).message, /duplicate row id 1/);
});

test("#9021 EgressStateCorruptError is a real Error (lane catches' instanceof works)", () => {
    const e = new EgressStateCorruptError("s-x", "boom");
    assert.ok(e instanceof Error, "EgressStateCorruptError must extend Error so the lanes' Error-branch handles it");
    assert.ok(e instanceof EgressStateCorruptError);
    assert.equal(e.name, "EgressStateCorruptError");
    assert.match(e.message, /egress-state corrupt \(session=s-x\): boom/);
});
