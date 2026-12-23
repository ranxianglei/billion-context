/**
 * #9072: corrupt-input guards on the egress block plane. A7
 * (extractKstateConstants) must THROW on corrupt / non-object JSON instead of
 * silently synthesizing "{}" (rule 0: an identity/accounting carrier is never
 * silently downgraded).
 *
 * Pure-function tests (no DB). #9151 moved the corrupt-input guard to
 * extractKstateConstants (the SessionRow kstate-column validator); the old A8
 * sidecar guard (rebuildEgressKstateOverlay parsing a kstate_json column) is
 * GONE — the block tables no longer carry a kstate_json column, so there is no
 * sidecar to parse. The retired-field clearing is covered in
 * egress-kstate-retirement-9151.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    extractKstateConstants,
} from "../src/storage/egress-block.ts";

// ---- A7: extractKstateConstants — the SessionRow kstate-column validator +
//      constant extractor. ----

test("A7: empty/whitespace kstate_json -> {} (legitimate no-kstate, NOT corruption)", () => {
    assert.deepEqual(extractKstateConstants(""), {});
assert.deepEqual(extractKstateConstants("   \n\t "), {});
});

test("A7: valid object -> constants extracted, non-constant fields dropped", () => {
    const out = extractKstateConstants(JSON.stringify({ nudge: "x", stats: { a: 1 }, notConstant: 999 }));
    assert.equal(out.nudge, "x");
    assert.deepEqual(out.stats, { a: 1 });
    assert.equal(out.notConstant, undefined);
});

test("A7: UNPARSEABLE kstate_json -> throw (#9072-A7)", () => {
    assert.throws(() => extractKstateConstants("{bad json"), /corrupt kstate_json[\s\S]*#9072-A7/);
});

test("A7: non-object JSON (null/array/number/string/bool) -> throw (#9072-A7)", () => {
    for (const bad of ["null", "[]", "[1,2]", "123", "3.14", '"a string"', "true", "false"]) {
        assert.throws(
            () => extractKstateConstants(bad),
            /#9072-A7/,
            "expected throw for kstate_json=" + bad,
        );
    }
});
