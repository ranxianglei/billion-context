/** #9321: a re-arriving message whose ref was pruned must attach its persisted
 *  stamp in the SAME pass — never defer it to a later one.
 *
 *  The host prunes the ref map down to live ids (pruneRefsToLiveIds, #395
 *  archive / #2695 reap) but never prunes tsStamps. A message that re-arrives
 *  under an id whose ref was pruned therefore shows up as (persisted stamp,
 *  NO ref). The stamp-timestamps node used to HOLD that stamp back until the
 *  next pass (once assign-refs had minted a ref), so the time attribute
 *  flipped ∅→T at a shared-prefix position — a mid-history byte rewrite that
 *  collapses the upstream prompt-cache match (the #9321 regression).
 *
 *  Hard invariants pinned here:
 *   - a (stamp, no-ref) message renders its time attribute in the SAME pass it
 *     is processed — the stored stamp is attached immediately, not deferred;
 *   - the attached value is the PERSISTED stamp verbatim, never a freshly
 *     minted Date.now() (rule 0: the render path fabricates no time);
 *   - repeated passes over the same state are byte-identical, so the shared
 *     prefix never drifts (the actual thing #9321 protects).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { formatTagTime } from "../src/render-refs.js";
import { defaultConfig } from "../src/config.js";
import type { CoreMessage } from "../src/types.js";

// Pin the local zone so formatTagTime is deterministic across test hosts
// (each test FILE is its own node process, like issue4313-message-timestamps).
process.env.TZ = "Asia/Shanghai";

const msg = (id: string, text: string): CoreMessage => ({
  id,
  role: "user",
  contentType: "text",
  text,
});

// Reachable post-prune state: the first-sight stamp survived but the ref-map
// entry was pruned. The stamp node then sees seq === null for this id.
function prunedRefState(T: number) {
  const state = createInitialState();
  state.tsStamps = { a: T };
  return state;
}

test("#9321: (stamp, no-ref) re-arrival attaches the stored time in the same pass", () => {
  const core = createCore({ timestamps: true });
  const T = Date.UTC(2026, 8, 28, 7, 59, 9);
  const result = core.processTurn({
    messages: [msg("a", "alpha")],
    state: prunedRefState(T),
    config: defaultConfig(100000),
    tokenCount: 10,
  });
  const text = result.messages[0]!.text!;
  assert.match(
    text,
    new RegExp(`time="${formatTagTime(T)}"`),
    "the persisted stamp is attached in the SAME pass (no ∅→T deferral = #9321)",
  );
  assert.equal(
    result.state.tsStamps?.["a"],
    T,
    "the stored stamp is reused verbatim, not re-minted from the wall clock",
  );
});

test("#9321: repeated passes over a (stamp, no-ref) re-arrival are byte-identical", () => {
  const core = createCore({ timestamps: true });
  const T = Date.UTC(2026, 8, 28, 7, 59, 9);
  const r1 = core.processTurn({
    messages: [msg("a", "alpha")],
    state: prunedRefState(T),
    config: defaultConfig(100000),
    tokenCount: 10,
  });
  const r2 = core.processTurn({
    messages: [msg("a", "alpha")],
    state: r1.state,
    config: defaultConfig(100000),
    tokenCount: 10,
  });
  assert.equal(
    r2.messages[0]!.text,
    r1.messages[0]!.text,
    "the shared prefix never drifts across passes (upstream cache stays warm)",
  );
});
