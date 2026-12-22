/**
 * #9072: corrupt-input guards on the egress block plane. A7
 * (serializeKstateResidualFromKstateJson) and A8 (rebuildEgressKstateOverlay)
 * must THROW on corrupt / non-object JSON instead of silently synthesizing "{}"
 * or keeping a stale kstate (rule 0: an identity/accounting carrier is never
 * silently downgraded).
 *
 * Pure-function tests (no DB): both functions are exported and side-effect-free
 * on these paths. The kstate parse runs FIRST in rebuildEgressKstateOverlay, so
 * an empty view / empty block map is sufficient to exercise the guard.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    serializeKstateResidualFromKstateJson,
    rebuildEgressKstateOverlay,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";

const emptyReplay = (kstate: string | null): { blocks: Map<string, EgressBlockSnapshot>; kstate: string | null } => ({
    blocks: new Map<string, EgressBlockSnapshot>(),
    kstate,
});

// ---- A7: serializeKstateResidualFromKstateJson ----

test("A7: empty/whitespace kstate_json -> \"{}\" (legitimate no-kstate, NOT corruption)", () => {
    assert.equal(serializeKstateResidualFromKstateJson(""), "{}");
    assert.equal(serializeKstateResidualFromKstateJson("   \n\t "), "{}");
});

test("A7: valid object -> residual fields extracted, non-residual fields dropped", () => {
    const out = JSON.parse(
        serializeKstateResidualFromKstateJson(JSON.stringify({ nudge: "x", stats: { a: 1 }, notResidual: 999 })),
    ) as Record<string, unknown>;
    assert.equal(out.nudge, "x");
    assert.deepEqual(out.stats, { a: 1 });
    assert.equal(out.notResidual, undefined);
});

test("A7: UNPARSEABLE kstate_json -> throw (#9072-A7)", () => {
    assert.throws(() => serializeKstateResidualFromKstateJson("{bad json"), /corrupt kstate_json[\s\S]*#9072-A7/);
});

test("A7: non-object JSON (null/array/number/string/bool) -> throw, not a silent \"{}\" (#9072-A7)", () => {
    for (const bad of ["null", "[]", "[1,2]", "123", "3.14", '"a string"', "true", "false"]) {
        assert.throws(
            () => serializeKstateResidualFromKstateJson(bad),
            /#9072-A7/,
            `expected throw for kstate_json=${bad}`,
        );
    }
});

// ---- A8: rebuildEgressKstateOverlay ----

test("A8: kstate null -> no residual restored (legitimate)", () => {
    const out = rebuildEgressKstateOverlay(emptyReplay(null), []) as Record<string, unknown>;
    assert.equal(out.nudge, undefined);
    assert.equal(out.stats, undefined);
});

test("A8: empty/whitespace sidecar -> skip (legitimate no-residual)", () => {
    const out = rebuildEgressKstateOverlay(emptyReplay("   "), []) as Record<string, unknown>;
    assert.equal(out.nudge, undefined);
});

test("A8: valid sidecar -> residual fields restored", () => {
    const out = rebuildEgressKstateOverlay(
        emptyReplay(JSON.stringify({ nudge: "x", stats: { a: 1 } })),
        [],
    ) as Record<string, unknown>;
    assert.equal(out.nudge, "x");
    assert.deepEqual(out.stats, { a: 1 });
});

test("A8: UNPARSEABLE sidecar -> throw (#9072-A8)", () => {
    assert.throws(() => rebuildEgressKstateOverlay(emptyReplay("{bad"), []), /corrupt kstate sidecar[\s\S]*#9072-A8/);
});

test("A8: non-object JSON sidecar (null/array/number/string/bool) -> throw (#9072-A8)", () => {
    for (const bad of ["null", "[]", "123", '"a string"', "true"]) {
        assert.throws(
            () => rebuildEgressKstateOverlay(emptyReplay(bad), []),
            /#9072-A8/,
            `expected throw for sidecar=${bad}`,
        );
    }
});
