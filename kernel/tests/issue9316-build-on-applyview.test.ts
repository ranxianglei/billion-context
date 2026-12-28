// #9316: the advisory / status recompute lanes hand the kernel an applyView
// (the already-accounted subset of the view it will compress on). Before this
// fix the recommend node BUILT the compressible ranges on the larger scan
// (io.messages / the full ledger view) while SCREENING on the smaller applyView.
// A unit whose boundary ref fell outside the applyView died at the screen with a
// silent BoundaryNotFoundError; when every unit died that way the funnel read
// "nothing compressible", the host saw no ranges, and the session never folded —
// the #9316 incident: scan=40, applyView=15, usage overflowed to 510% with zero
// folds.
//
// The fix builds on the applyView too (buildArray = applyView ?? scan), so build
// and screen judge the SAME array class applyCompression runs on (#3236's
// invariant, now honored on the build side as well). With no applyView — the
// incremental #9160 pass and the plain full pass — buildArray falls back to scan
// and behavior is byte-identical.
//
// These tests pin the one observable consequence: when the host provides an
// applyView, the recommendation is computed ON it — identical to building
// directly against the applyView. Reverting the fix makes the two diverge (the
// scan-built unit reaches past the applyView) and fails the first test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig, createInitialState, defaultCountTokens } from "../src/index.js";
import type { CoreMessage } from "../src/types.js";

const cjk = (n: number): string => "问".repeat(n);
function mk(parts: [string, CoreMessage["role"], number][]): CoreMessage[] {
  return parts.map(([id, role, len]) => ({ id, role, contentType: "text", text: cjk(len) }));
}
function count(messages: CoreMessage[]): number {
  return defaultCountTokens(messages.map((m) => m.text ?? "").join(""));
}

function recommend(messages: CoreMessage[], applyView?: CoreMessage[]) {
  const core = createCore({ warn: () => {} });
  const out = core.processTurn({
    messages,
    state: createInitialState(),
    config: defaultConfig(200_000),
    tokenCount: count(messages),
    renderTags: "none",
    ...(applyView ? { applyView } : {}),
  });
  return out.nudge?.compressibleRanges ?? [];
}

// 8 long messages so the head prefix carries foldable content past the merge
// gate; applyView = the accounted 4-message prefix.
const SCAN = mk([
  ["u0", "user", 6000], ["a1", "assistant", 6000],
  ["u2", "user", 6000], ["a3", "assistant", 6000],
  ["u4", "user", 6000], ["a5", "assistant", 6000],
  ["u6", "user", 6000], ["a7", "assistant", 6000],
]);
const APPLY_VIEW = SCAN.slice(0, 4);

test("#9316: with an applyView the recommendation is built on it — identical to building against the applyView directly", () => {
  const withApplyView = recommend(SCAN, APPLY_VIEW);
  const builtOnApplyView = recommend(APPLY_VIEW);
  // build must judge the applyView, not the larger scan: the two agree exactly.
  assert.deepEqual(
    withApplyView.map((r) => [r.startRef, r.endRef, r.count]),
    builtOnApplyView.map((r) => [r.startRef, r.endRef, r.count]),
    "the applyView-built recommendation must equal the directly-built one",
  );
  // and the applyView genuinely carries foldable content — not a vacuous empty-equal.
  assert.ok(withApplyView.length > 0, "the applyView has compressible content to advertise");
});

test("#9316: an advertised range never reaches past the applyView (no stranded boundary ref)", () => {
  const withApplyView = recommend(SCAN, APPLY_VIEW);
  // The directly-built recommendation defines exactly which refs the applyView
  // can resolve. Every advertised endpoint from the scan+applyView run must land
  // inside that set — a scan-built unit would carry refs past the applyView that
  // it cannot resolve.
  const resolvable = new Set(
    recommend(APPLY_VIEW).flatMap((r) => [r.startRef, r.endRef]),
  );
  for (const r of withApplyView) {
    assert.ok(
      resolvable.has(r.startRef) && resolvable.has(r.endRef),
      "range " + r.startRef + ".." + r.endRef + " must resolve within the applyView",
    );
  }
});
