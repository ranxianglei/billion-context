/**
 * #9151: egress-on kstate retirement — the block tables are pure history.
 *
 * Covers the storage-layer guarantees:
 *  - rebuildEgressKstateOverlay CLEARS every retired growth set on cold load
 *    (a retired field can never resurrect — a resurrected growth set is a
 *    cache-breaking bug, owner ruling). The bounded constants ride
 *    session_ext (NOT a block-table sidecar — that column is gone; the
 *    feature never shipped, so there is no backward-compat path), applied by
 *    the caller AFTER this overlay.
 *  - serializeKstateConstants / parseKstateConstants round-trip the constants
 *    that ride session_ext, and parse fails loud on a corrupt value.
 *
 * Pure-function tests (no DB), mirroring egress-corrupt-input-9072.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CompressionState } from "acp-kernel";
import {
    serializeKstateConstants,
    parseKstateConstants,
    rebuildEgressKstateOverlay,
    KSTATE_RETIRED_FIELDS,
    KSTATE_SESSION_CONSTANTS,
} from "../src/storage/egress-block.ts";

const stateOf = (partial: Record<string, unknown>): CompressionState =>
    partial as unknown as CompressionState;

// ---- rebuildEgressKstateOverlay: retired fields cleared, no sidecar restore ----

test("overlay: every retired growth set is CLEARED (never resurrects)", () => {
    const out = rebuildEgressKstateOverlay(new Map(), []) as Record<string, unknown>;
    for (const field of KSTATE_RETIRED_FIELDS) {
        assert.equal(out[field], undefined, "retired field " + field + " must be cleared on cold load");
    }
});

test("overlay: retired fields stay cleared across repeated cold loads", () => {
    const a = rebuildEgressKstateOverlay(new Map(), []) as Record<string, unknown>;
    const b = rebuildEgressKstateOverlay(new Map(), []) as Record<string, unknown>;
    for (const field of KSTATE_RETIRED_FIELDS) {
        assert.equal(a[field], undefined);
        assert.equal(b[field], undefined);
    }
});

// ---- serializeKstateConstants / parseKstateConstants: the session_ext round-trip ----

test("constants round-trip: serialize -> session_ext JSON -> parse preserves every defined constant", () => {
    const state = stateOf({
        nudge: "x",
        stats: { folds: 3 },
        terminalStreak: 2,
        nextRuleId: 7,
        timestampsHighWaterRefSeq: 42,
        refLedgerAligned: true,
        absorbed: ["abs-1"],
        rules: [{ id: "r1" }],
        viewLatches: { stale: true },
        sweptOrphanCallIds: ["call-1"],
    });
    const constants = serializeKstateConstants(state);
    // #9689: nudge moved OUT of the constants bundle — it rides its own
    // session_ext key (kstate:nudge) written every turn, not kstate:constants.
    assert.equal((constants as Record<string, unknown>).nudge, undefined, "nudge must NOT ride kstate:constants anymore (#9689)");
    assert.deepEqual(constants.stats, { folds: 3 });
    assert.equal(constants.terminalStreak, 2);
    assert.equal(constants.nextRuleId, 7);
    assert.equal(constants.timestampsHighWaterRefSeq, 42);
    assert.equal(constants.refLedgerAligned, true);
    assert.equal((constants as Record<string, unknown>).absorbed, undefined);
    assert.equal((constants as Record<string, unknown>).rules, undefined);
    assert.equal((constants as Record<string, unknown>).viewLatches, undefined);
    assert.equal((constants as Record<string, unknown>).sweptOrphanCallIds, undefined);

    const parsed = parseKstateConstants(JSON.parse(JSON.stringify(constants)));
    assert.deepEqual(parsed, constants);
});

test("constants: a constant left undefined is omitted (only defined fields ride)", () => {
    const constants = serializeKstateConstants(stateOf({ terminalStreak: 2 }));
    assert.deepEqual(constants, { terminalStreak: 2 });
    assert.equal((constants as Record<string, unknown>).stats, undefined);
    assert.equal((constants as Record<string, unknown>).nextRuleId, undefined);
});

test("parseKstateConstants: missing value -> {} (defaults stand)", () => {
    assert.deepEqual(parseKstateConstants(undefined), {});
    assert.deepEqual(parseKstateConstants(null), {});
});

test("parseKstateConstants: corrupt non-object value -> throw (#9151, no silent ignore)", () => {
    for (const bad of ["not an object", [1, 2], 123, 3.14, true]) {
        assert.throws(
            () => parseKstateConstants(bad),
            /#9151/,
            "expected throw for session_ext value=" + JSON.stringify(bad),
        );
    }
});
