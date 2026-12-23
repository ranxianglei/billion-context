/**
 * #9151: egress-on kstate retirement — the block tables are pure history.
 *
 * Covers the storage-layer guarantees the review (M1/M2 + test-gap) asked for:
 *  - serializeKstateResidual emits the EMPTY sidecar "{}" and never throws:
 *    emergencyTruncateLatch and sweptOrphanCallIds are both retired but NOT
 *    fused — each is redundant with a durable flow op (clip -> U op via the
 *    preserved message id; swept carrier -> D op). The in-memory fields are
 *    transient, so a throw would fault healthy egress-on turns (review M1 /
 *    MINOR-2).
 *  - rebuildEgressKstateOverlay CLEARS every retired growth set on cold load
 *    (a retired field can never resurrect) while restoring the bounded
 *    constants from a pre-#9151 sidecar (backward compat).
 *  - serializeKstateConstants / parseKstateConstants round-trip the constants
 *    that ride session_ext, and parse fails loud on a corrupt value.
 *
 * Pure-function tests (no DB), mirroring egress-corrupt-input-9072.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CompressionState } from "acp-kernel";
import {
    serializeKstateResidual,
    serializeKstateConstants,
    parseKstateConstants,
    rebuildEgressKstateOverlay,
    KSTATE_RETIRED_FIELDS,
    KSTATE_SESSION_CONSTANTS,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";

const stateOf = (partial: Record<string, unknown>): CompressionState =>
    partial as unknown as CompressionState;

const emptyReplay = (kstate: string | null): { blocks: Map<string, EgressBlockSnapshot>; kstate: string | null } => ({
    blocks: new Map<string, EgressBlockSnapshot>(),
    kstate,
});

// ---- serializeKstateResidual: the block sidecar is pure history ----

test("serializeKstateResidual: clean state -> EMPTY sidecar {}", () => {
    assert.equal(serializeKstateResidual(stateOf({})), "{}");
});

test("serializeKstateResidual: emergencyTruncateLatch populated -> NO throw (U op is the durable record)", () => {
    // The emergency-truncation clip preserves the message id (truncate-tools.ts),
    // so the clipped text binds to the same rid and diffEgressView emits a U op
    // (egress-state.ts:852). The U op is the durable record of "clipped to this
    // text" — the in-memory latch is transient, so a throw here would fault
    // healthy egress-on turns (MINOR-2 wedge). Field stays retired.
    assert.equal(serializeKstateResidual(stateOf({ emergencyTruncateLatch: [1, 2] })), "{}");
});

test("serializeKstateResidual: emergencyTruncateLatch empty -> no throw", () => {
    assert.equal(serializeKstateResidual(stateOf({ emergencyTruncateLatch: [] })), "{}");
});

test("serializeKstateResidual: sweptOrphanCallIds populated -> NO throw (M1: retired but not fused)", () => {
    // The kernel orphan-sweep (hide-consumed.ts) populates this on legitimate
    // egress-on behavior; a throw here would permanently fault healthy
    // sessions. The field stays retired (not persisted, cleared on cold load),
    // so its in-memory presence is harmless.
    assert.equal(serializeKstateResidual(stateOf({ sweptOrphanCallIds: ["call-1"] })), "{}");
});

// ---- rebuildEgressKstateOverlay: retired fields cleared, constants restored ----

test("overlay: every retired growth set is CLEARED even when a stale sidecar carried it", () => {
    const stale: Record<string, unknown> = {};
    for (const field of KSTATE_RETIRED_FIELDS) stale[field] = { stale: field };
    const out = rebuildEgressKstateOverlay(emptyReplay(JSON.stringify(stale)), []) as Record<string, unknown>;
    for (const field of KSTATE_RETIRED_FIELDS) {
        assert.equal(out[field], undefined, `retired field ${field} must be cleared on cold load`);
    }
});

test("overlay: empty sidecar -> retired fields still cleared (never resurrect from a frozen column)", () => {
    const out = rebuildEgressKstateOverlay(emptyReplay("{}"), []) as Record<string, unknown>;
    for (const field of KSTATE_RETIRED_FIELDS) {
        assert.equal(out[field], undefined, `retired field ${field} must be cleared even with no sidecar`);
    }
});

test("overlay: pre-#9151 sidecar -> bounded constants restored (backward compat)", () => {
    const sidecar: Record<string, unknown> = {};
    for (const field of KSTATE_SESSION_CONSTANTS) sidecar[field] = `v:${field}`;
    const out = rebuildEgressKstateOverlay(emptyReplay(JSON.stringify(sidecar)), []) as Record<string, unknown>;
    for (const field of KSTATE_SESSION_CONSTANTS) {
        assert.equal(out[field], `v:${field}`, `constant ${field} must be restored from a pre-#9151 sidecar`);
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
        // non-constant noise must NOT ride along
        absorbed: ["abs-1"],
        rules: [{ id: "r1" }],
    });
    const constants = serializeKstateConstants(state);
    assert.equal(constants.nudge, "x");
    assert.deepEqual(constants.stats, { folds: 3 });
    assert.equal(constants.terminalStreak, 2);
    assert.equal(constants.nextRuleId, 7);
    assert.equal(constants.timestampsHighWaterRefSeq, 42);
    assert.equal(constants.refLedgerAligned, true);
    assert.equal((constants as Record<string, unknown>).absorbed, undefined);
    assert.equal((constants as Record<string, unknown>).rules, undefined);

    // session_ext stores JSON; getSessionExt parses it back before parseKstateConstants.
    const parsed = parseKstateConstants(JSON.parse(JSON.stringify(constants)));
    assert.deepEqual(parsed, constants);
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
            `expected throw for session_ext value=${JSON.stringify(bad)}`,
        );
    }
});
