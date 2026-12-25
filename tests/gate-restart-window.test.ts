import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { WIDE_WINDOW, smallWindowForAgent } from "../scripts/gate/restart-window.mjs";

// #9328: Lane R gave dsh the same 16384 small window as pi, but dsh's
// post-fold floor sits ABOVE that wall — measured 17583 prompt_tokens on a
// restart-continuation turn while every upstream response was a 200 (~18k
// tok of fixed scaffolding on dsh 0.2.x per plugin-lanes' dshSmallWindow)
// — so the dsh client classified the turn CONTEXT_WINDOW_EXCEEDED and the
// lane went red on a healthy restart. Policy: agents whose unfloorable
// payload reaches the wall get the wide window; everyone else keeps the
// lane default. These tests pin the policy and both sides of the window
// invariant (clears the measured floor, still below the raw fiber so the
// fold fires), plus the lane's call site so a revert to the old hardcoded
// ternary cannot pass silently.
const DEFAULT_WINDOW = 16384;

test("dsh gets the wide small window (#9328)", () => {
  assert.equal(WIDE_WINDOW, 32768);
  assert.equal(smallWindowForAgent("dsh", DEFAULT_WINDOW), WIDE_WINDOW);
});

test("claude keeps the wide small window (Lane P lesson)", () => {
  assert.equal(smallWindowForAgent("claude", DEFAULT_WINDOW), WIDE_WINDOW);
});

test("other agents keep the lane default window", () => {
  assert.equal(smallWindowForAgent("pi", DEFAULT_WINDOW), DEFAULT_WINDOW);
});

test("wide window clears dsh's measured post-fold floor", () => {
  // #9328 evidence: 17583 prompt_tokens at the old 16384 wall; plugin-lanes
  // measures ~18k tok of dsh 0.2.x scaffolding. At or below the floor,
  // every restart-continuation turn is a guaranteed false red.
  assert.ok(WIDE_WINDOW > 18_000, `WIDE_WINDOW ${WIDE_WINDOW} must exceed the ~18k dsh floor`);
});

test("wide window still forces the fold", () => {
  // Below the ~35k-token raw corpus fiber (80k-token corpus), or the t3
  // small-window turn stops folding and the lane loses fold-state coverage.
  assert.ok(WIDE_WINDOW < 35_000, `WIDE_WINDOW ${WIDE_WINDOW} must stay below the raw fiber`);
});

test("the lane call site routes through the policy, not a hardcoded ternary", () => {
  const src = readFileSync(new URL("../scripts/gate/restart-lanes.mjs", import.meta.url), "utf8");
  assert.match(src, /setHostWindow\(smallWindowForAgent\(agent, R_WINDOW\)\)/);
  assert.doesNotMatch(src, /setHostWindow\(agent === "claude" \? 32768 : R_WINDOW\)/);
});
