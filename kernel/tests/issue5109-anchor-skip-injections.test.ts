// #5109 history: hosts like dsh splice machine reminders (clock readings,
// progress rules) into the user channel AFTER the real request, so the literal
// "last user message" is often an injection. The original fix made the Rule-3
// anchor skip host-declared injection carriers (virtualToolPathOf). #9792
// (owner-directed 2026-12-31) then REMOVED Rule 3 and the whole recent zone —
// computeProtectedRefs yields the empty set (pinned below), so there is no
// zone-refusal role left for the anchor to skip INTO. lastUserAnchor itself is
// unchanged and still skips injections; it now feeds the apply-time receipt
// annotation (unit-projection.ts "Last-user anchor" line, pinned below) and
// the report surface. Live-request safety moved to turn alignment: the
// in-progress turn is never recommended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { defaultConfig } from "../src/config.js";
import { lastUserAnchor } from "../src/protected.js";
import { computeProtectedRefs } from "../src/recommend.js";
import type { CoreMessage } from "../src/types.js";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function setup(messages: CoreMessage[]): {
  core: ReturnType<typeof createCore>;
  state: ReturnType<typeof createInitialState>;
} {
  const core = createCore();
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return { core, state };
}

// The dsh time-context shape (deepseek-ai/deepseek-harness
// packages/context/time-context renderText; classified by the host as
// injected/time-context).
const CLOCK = "Time sampled while preparing turn 3, step 2: 2026-10-29T12:00:00.000Z\nElapsed since the preceding turn: 45s";

test("lastUserAnchor skips host-declared injections, covered ids, and summary carriers", () => {
  const covered = new Set(["p3"]);
  const config = {
    messagePathOf: (m: CoreMessage) =>
      m.id === "p8" || m.id === "p2" ? "injected/time-context" : undefined,
  };
  const messages: CoreMessage[] = [
    msg("p1", "earliest user", "user"),
    msg("p2", "injection before any real ask", "user"), // classified → skipped
    msg("p3", "already folded", "user"), // covered → skipped
    msg("p4", "assistant reply", "assistant"), // wrong role → skipped
    msg("p5", "real human request", "user"),
    msg("p6", "assistant ack", "assistant"),
    msg("p7", "[Compressed conversation section] — stale topic\nbody", "user"), // summary carrier → skipped
    msg("p8", CLOCK, "user"), // classified injection → skipped
  ];
  const anchor = lastUserAnchor(messages, covered, config);
  assert.equal(anchor?.id, "p5", "anchor is the newest HUMAN user request");

  const allInjected = { messagePathOf: () => "injected/time-context" };
  assert.equal(
    lastUserAnchor([msg("i1", CLOCK, "user")], new Set(), allInjected)?.id,
    undefined,
    "all-injection tail yields no anchor",
  );
});

test("computeProtectedRefs yields the EMPTY set even with an injection classifier configured (#9792)", () => {
  // #9792 removed Rule 3 (and the whole recent zone): no message is
  // soft-protected anymore, whatever the messagePathOf classifier says. The
  // fixture keeps the #5109 shape (real request, then a classified injection
  // after it) to pin that the classifier no longer re-arms any protection.
  const messages: CoreMessage[] = [
    msg("p1", "old question", "user"),
    msg("p2", "old answer", "assistant"),
    msg("p3", "current live request: run the migration", "user"),
    msg("p4", CLOCK, "user"), // injection AFTER the real ask — old Rule 3 skipped THIS
    msg("p5", "assistant starts working", "assistant"),
  ];
  const { state } = setup(messages);
  const cfg = defaultConfig(200000, { preserveRecentMessages: 1, preserveRecentTokens: 0 });
  cfg.messagePathOf = (m: CoreMessage) => (m.id === "p4" ? "injected/time-context" : undefined);
  const protectedRefs = computeProtectedRefs(messages, state, cfg);
  assert.equal(protectedRefs.size, 0, "the recent zone is gone — nothing is protected");

  // No classifier configured either: same empty contract (the old
  // byte-compatible "literal last user message" anchor protection is gone).
  const cfgPlain = defaultConfig(200000, { preserveRecentMessages: 1, preserveRecentTokens: 0 });
  assert.equal(computeProtectedRefs(messages, state, cfgPlain).size, 0);
});

test("fold receipt names the anchor when an explicitly protected message brushes the range (#5109 diagnostics + #9792)", () => {
  // p7 = real request, p8 = classified injection, p9 = assistant reply.
  // #9792 removed the automatic Rule-3 zone, so the real request is no longer
  // auto-protected — the carve now fires only for a caller-supplied
  // protectedMessageIds set (the mechanism recommend/report still thread).
  // Range m00002..m00008 with m00007 (p7) explicitly protected → #3953
  // truncation + the Last-user anchor line: p8 folds with the tail (it is NOT
  // protected), p7 survives, and the receipt says which message holds the
  // anchor — lastUserAnchor still skips the classified injection p8.
  const { core, state, messages } = (() => {
    const all: CoreMessage[] = [
      msg("p1", "start user body ".repeat(120), "user"),
      msg("p2", "body two ".repeat(120), "assistant"),
      msg("p3", "body three ".repeat(120), "user"),
      msg("p4", "body four ".repeat(120), "assistant"),
      msg("p5", "body five ".repeat(120), "user"),
      msg("p6", "body six ".repeat(120), "assistant"),
      msg("p7", "current live request: run the migration now", "user"),
      msg("p8", CLOCK, "user"),
      msg("p9", "assistant starts working", "assistant"),
    ];
    const s = setup(all);
    return { ...s, messages: all };
  })();
  const cfg = defaultConfig(200000, { preserveRecentMessages: 1, preserveRecentTokens: 0 });
  cfg.messagePathOf = (m: CoreMessage) => (m.id === "p8" ? "injected/time-context" : undefined);
  const result = core.applyCompression({
    ranges: [{ startRef: "m00002", endRef: "m00008", summary: "A long enough summary body to satisfy the minimum summary length gate of fifty characters." }],
    messages,
    state,
    config: cfg,
    protectedMessageIds: new Set(["m00007"]),
  });
  assert.equal(result.result.blocksCreated, 1);
  const block = result.state.blocks.find((b) => b.active)!;
  assert.ok(!block.effectiveMessageIds.includes("p7"), "explicitly protected request never folds");
  const warn = result.result.warnings.find((w) => w.startsWith("Excluded"));
  assert.ok(warn, `expected an exclusion warning, got: ${JSON.stringify(result.result.warnings)}`);
  assert.match(warn, /Last-user anchor \(historical quote, NOT a new user message\): m00007 "current live request: run the migration "/, "receipt names the anchor ref + first 40 chars");
});
