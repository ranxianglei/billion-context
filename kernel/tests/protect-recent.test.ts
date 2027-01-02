import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { isNeverPreserveRecent, matchToolPattern } from "../src/protected.js";
import { defaultConfig, validateConfig } from "../src/config.js";
import type { Config, CoreMessage } from "../src/types.js";

function msg(
  id: string,
  text: string,
  role: CoreMessage["role"] = "user",
): CoreMessage {
  return { id, role, contentType: "text", text };
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    tiers: { enabled: true, tier2Trigger: 5, tier3Trigger: 10 },
    nudge: {
      maxContextLimitPct: 0.55,
      minContextLimitPct: 0.45,
      frequency: 5,
      iterationThreshold: 15,
      force: "soft",
      growthRatio: 0.05,
      growthFloor: 6000,
      growthCap: 50000,
      minGrowthFloor: 5000,
      minGrowthRatio: 0.45,
      emergencyThresholdPct: 0.98,
    },
    promotionThreshold: 5,
    truncate: { threshold: 1 },
    compress: { minCompressRange: 0, maxSummaryLength: 0, minSummaryLength: 0 },
    protectedTools: [],
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
    modelContextLimit: 100000,
    ...overrides,
  };
}

function seededState(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, {
    existing: state.messageRefs,
    nextIndex: 1,
  }).map;
  return state;
}

// Eight messages m00001..m00008, all long enough to clear minCompressRange when
// several are combined.
const EIGHT = [
  msg("a", "first detailed message body content alpha"),
  msg("b", "second detailed message body content beta"),
  msg("c", "third detailed message body content gamma"),
  msg("d", "fourth detailed message body content delta"),
  msg("e", "fifth detailed message body content epsilon"),
  msg("f", "sixth detailed message body content zeta"),
  msg("g", "seventh detailed message body content eta"),
  msg("h", "eighth detailed message body content theta"),
];

test("applyCompression #4521 no-op class: an explicitly protected range folds nothing", () => {
  const core = createCore();
  const messages = [...EIGHT];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 3 });

  // #9792 removed the automatic recent-zone, so the protected set now only
  // exists when a caller passes it explicitly (recommend/report still thread
  // it through). m00006..m00008 are fully covered by the explicit set → after
  // filtering there is nothing left to compress. #4521: that is the idempotent
  // no-op class — the range was legal to request, so refusing it whole-batch
  // only fed retry livelocks. Zero blocks, zero errors, guidance in warnings[].
  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00006",
        endRef: "m00008",
        summary: "trying to compress the protected tail",
        topic: "bad",
      },
    ],
    messages,
    state,
    config: cfg,
    protectedMessageIds: new Set(["m00006", "m00007", "m00008"]),
  });

  assert.equal(result.result.blocksCreated, 0, "no block created");
  assert.equal(result.result.errors.length, 0, "no failure — nothing was left to fold");
  assert.equal(result.result.noop, true, "flagged as the no-op class");
  assert.match(
    result.result.warnings.join(" "),
    /protected zone/i,
    `warning should mention the protected recent zone, got: ${JSON.stringify(result.result.warnings)}`,
  );
  assert.match(result.result.warnings.join(" "), /do not resend this range/);
});

test("applyCompression excludes an explicitly protected tail and compresses the rest (partial overlap)", () => {
  const core = createCore();
  const messages = [...EIGHT];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 3 });

  // #9792 removed the automatic recent-zone; protection now exists only when
  // the caller passes it explicitly. m00005 is outside the set, m00006..m00007
  // are inside. The unprotected head (m00005) must still be compressed; the
  // protected tail is excluded and surfaced as a warning rather than failing
  // the whole range.
  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00005",
        endRef: "m00007",
        summary: "overlapping the protected tail",
        topic: "partial",
      },
    ],
    messages,
    state,
    config: cfg,
    protectedMessageIds: new Set(["m00006", "m00007"]),
  });

  assert.equal(
    result.result.blocksCreated,
    1,
    "unprotected head still compressed",
  );
  assert.equal(
    result.result.errors.length,
    0,
    "no error — overlap is non-fatal",
  );
  assert.equal(result.result.warnings.length, 1, "a warning is surfaced");
  assert.match(result.result.warnings[0]!, /Excluded.*protected.*m0000[67]/i);
  // The created block must NOT cover the protected messages.
  const block = result.state.blocks[result.state.blocks.length - 1]!;
  assert.ok(
    !block.effectiveMessageIds.includes("f"),
    "m00006 raw id not covered",
  );
  assert.ok(
    !block.effectiveMessageIds.includes("g"),
    "m00007 raw id not covered",
  );
  assert.ok(
    block.directMessageIds.includes("e"),
    "m00005 raw id IS compressed",
  );
});

test("applyCompression folds the most recent user message too — Rule 3 removed (#9792)", () => {
  const core = createCore();
  // #9792 (owner-directed 2026-12-31) removed the recent soft-protection zone,
  // including Rule 3 (last visible user message). Without an explicit
  // protectedMessageIds set, NOTHING is auto-protected: the assistant message
  // m00002 AND the latest user message m00003 both fold.
  const messages = [
    msg("a", "u1 text alpha", "user"),
    msg("b", "assistant reply beta", "assistant"),
    msg("c", "u2 text gamma — the latest user message", "user"),
  ];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 1 });

  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00002",
        endRef: "m00003",
        summary: "folding the last user msg too",
        topic: "partial",
      },
    ],
    messages,
    state,
    config: cfg,
  });

  assert.equal(
    result.result.blocksCreated,
    1,
    "the whole range folds — no recent-zone carve",
  );
  assert.equal(result.result.errors.length, 0);
  assert.equal(
    result.result.warnings.length,
    0,
    "no protected-zone warning — the zone is gone",
  );
  const block = result.state.blocks[result.state.blocks.length - 1]!;
  assert.ok(block.directMessageIds.includes("b"), "m00002 compressed");
  assert.ok(
    block.effectiveMessageIds.includes("c"),
    "m00003 folds too (Rule 3 removed)",
  );
});

test("applyCompression still allows compressing messages strictly before the recent zone", () => {
  const core = createCore();
  const messages = [...EIGHT];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 3 });

  // m00001..m00003 are well before the last 3 (m00006..m00008) → must succeed.
  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00001",
        endRef: "m00003",
        summary: "compressing older messages is allowed",
        topic: "ok",
      },
    ],
    messages,
    state,
    config: cfg,
  });

  assert.equal(
    result.result.blocksCreated,
    1,
    "older range still compressible",
  );
  assert.equal(result.result.errors.length, 0);
  assert.equal(
    result.result.warnings.length,
    0,
    "no warnings for a clean range",
  );
});

test("applyCompression applies NO automatic protection without an explicit set (#9792)", () => {
  // #9792 (owner-directed 2026-12-31): applyCompression no longer computes a
  // soft-protected zone itself — with no explicit protectedMessageIds the
  // requested range folds in full, including the recent tail. The #4521 no-op
  // class only survives for caller-supplied sets (pinned above).
  const core = createCore();
  const messages = [
    msg("a", "old user msg alpha", "user"),
    msg("b", "old assistant beta", "assistant"),
    msg("c", "current user intent gamma", "user"),
  ];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 2 });

  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00002",
        endRef: "m00003",
        summary: "folds in full — no automatic protection",
        topic: "bad",
      },
    ],
    messages,
    state,
    config: cfg,
    // intentionally NO protectedMessageIds
  });

  assert.equal(
    result.result.blocksCreated,
    1,
    "the range folds — no automatic zone to refuse it",
  );
  assert.equal(result.result.errors.length, 0);
  assert.equal(result.result.noop, undefined);
  assert.equal(result.result.warnings.length, 0);
});

// --- decompress results are excluded from the recent-protected zone ---

function toolResult(
  id: string,
  toolName: string,
  text: string,
  toolCallId = "tc-" + id,
): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName,
    toolCallId,
    text,
  };
}

test("computeProtectedRefs yields the EMPTY set for any tail shape (#9792)", async () => {
  // #9792 (owner-directed 2026-12-31): the recent soft-protection zone is
  // REMOVED — computeProtectedRefs now yields the empty set for every caller,
  // regardless of the tail shape (a decompress result, the last user message,
  // preserveRecentMessages/Tokens knobs). This test pins that contract: rule-
  // based protection lives in protected.ts / unit-projection.ts, not here.
  const { computeProtectedRefs } = await import("../src/recommend.js");
  const messages: CoreMessage[] = [
    msg("a", "old alpha", "user"),
    msg("b", "old beta", "assistant"),
    msg("c", "old gamma", "user"),
    toolResult("d", "decompress", "x".repeat(20000)),
  ];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 3 });

  const protectedRefs = computeProtectedRefs(messages, state, cfg);
  assert.equal(
    protectedRefs.size,
    0,
    "the recent zone is gone — nothing is soft-protected",
  );
  assert.ok(!protectedRefs.has("m00004"), "decompress result not protected");
  assert.ok(!protectedRefs.has("m00003"), "last user message not protected");
});

test("applyCompression can compress a decompress tool result in the recent tail", () => {
  // The decompress result is the last message (within preserveRecentMessages=3).
  // It must still be compressible because it is excluded from the protected zone.
  const core = createCore();
  const messages: CoreMessage[] = [
    msg("a", "first message alpha", "user"),
    msg("b", "second message beta", "assistant"),
    msg("c", "third message gamma", "user"),
    toolResult("d", "decompress", "restored content " + "x".repeat(200)),
  ];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 3 });

  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00004",
        endRef: "m00004",
        summary: "compressing the decompress result",
        topic: "reclaim",
      },
    ],
    messages,
    state,
    config: cfg,
  });

  assert.equal(
    result.result.blocksCreated,
    1,
    "decompress result is compressible despite being in the tail",
  );
  assert.equal(result.result.errors.length, 0);
  assert.equal(
    result.result.warnings.length,
    0,
    "no warning — it is genuinely outside the protected zone",
  );
});

test("warnings accumulate across multiple ranges in one batch", () => {
  const core = createCore();
  const messages = [
    ...EIGHT,
    msg("i", "ninth message iota", "user"),
    msg("j", "tenth message kappa", "assistant"),
  ];
  const state = seededState(messages);
  const cfg = config({ preserveRecentMessages: 3 });

  // Two overlapping ranges: the second overlaps the first's span, so the
  // parseRanges overlap gate (earliest wins) skips it with a warning while
  // the first range folds — warn+skip keeps the batch valid while still
  // exercising multi-range warning accumulation. (#9792 removed the automatic
  // recent-zone, so the only warning left in this shape is the overlap skip;
  // the zone-exclusion warnings this batch used to accumulate are gone.)
  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00004",
        endRef: "m00009",
        summary: "first partial range summary",
        topic: "a",
      },
      {
        startRef: "m00008",
        endRef: "m00010",
        summary: "second range overlaps the first",
        topic: "b",
      },
    ],
    messages,
    state,
    config: cfg,
  });

  assert.ok(
    result.result.blocksCreated >= 1,
    "the earlier range compresses in full",
  );
  assert.ok(
    result.result.warnings.length >= 1,
    "the overlap skip is surfaced",
  );
  assert.match(
    result.result.warnings.join(" "),
    /overlaps an earlier range/i,
    `warning should name the overlap skip, got: ${JSON.stringify(result.result.warnings)}`,
  );
});

// --- neverPreserveRecentTools is configurable (billion-context#1277) ---

test("isNeverPreserveRecent defaults to the built-in list when patterns is omitted", () => {
  for (const name of ["decompress", "search_context", "read", "bash"]) {
    assert.equal(
      isNeverPreserveRecent(toolResult("x", name, "body")),
      true,
      `${name} excluded by default`,
    );
  }
  assert.equal(
    isNeverPreserveRecent(toolResult("y", "grep", "hits")),
    false,
    "other tools not excluded by default",
  );
  assert.equal(
    isNeverPreserveRecent(msg("z", "plain text")),
    false,
    "non-tool messages never excluded",
  );
});

test("isNeverPreserveRecent honors an explicit pattern list (glob suffix included)", () => {
  const readResult = toolResult("a", "read", "file body");
  const bashResult = toolResult("b", "bash", "output");
  const readFileResult = toolResult("c", "read_file", "file body");

  // An explicit list replaces the built-in default verbatim.
  assert.equal(isNeverPreserveRecent(bashResult, ["bash"]), true);
  assert.equal(
    isNeverPreserveRecent(readResult, ["bash"]),
    false,
    "read no longer excluded once the list is explicit",
  );
  // The empty list excludes nothing.
  assert.equal(isNeverPreserveRecent(readResult, []), false);
  assert.equal(isNeverPreserveRecent(bashResult, []), false);
  // Glob-suffix matching has the same semantics as protectedTools.
  assert.equal(isNeverPreserveRecent(readFileResult, ["read*"]), true);
  assert.equal(isNeverPreserveRecent(readResult, ["read*"]), true);
});

test("computeProtectedRefs ignores the exclusion-list knobs — empty set under every list (#9792)", async () => {
  // #9792 removed the recent zone, so neverPreserveRecentTools (default /
  // explicit without read / explicit with read / empty) no longer flips any
  // membership: the set is empty under every list. The list semantics that
  // still exist live in isNeverPreserveRecent (pinned above).
  const { computeProtectedRefs } = await import("../src/recommend.js");
  const messages: CoreMessage[] = [
    msg("a", "old alpha", "user"),
    msg("b", "old beta", "assistant"),
    msg("c", "old gamma", "user"),
    toolResult("d", "read", "x".repeat(20000)),
    msg("e", "latest user intent", "user"),
  ];
  const state = seededState(messages);

  for (const neverPreserveRecentTools of [
    undefined,
    ["bash"],
    ["read", "bash"],
    [] as string[],
  ]) {
    const refs = computeProtectedRefs(
      messages,
      state,
      config({
        preserveRecentMessages: 3,
        ...(neverPreserveRecentTools === undefined
          ? {}
          : { neverPreserveRecentTools }),
      }),
    );
    assert.equal(
      refs.size,
      0,
      `empty set under neverPreserveRecentTools=${JSON.stringify(neverPreserveRecentTools)}`,
    );
  }
});

test("a fresh read result folds under ANY exclusion list — the recent zone is gone (#9792/#1198)", () => {
  const core = createCore();
  const messages: CoreMessage[] = [
    msg("a", "first message alpha", "user"),
    msg("b", "second message beta", "assistant"),
    msg("c", "third message gamma", "user"),
    toolResult("d", "read", "freshly read file body " + "x".repeat(200)),
    msg("e", "fourth message epsilon", "assistant"),
    msg("f", "fifth message zeta", "user"),
  ];
  // #9792 (owner-directed 2026-12-31): the recent soft-protection zone is
  // removed, so the neverPreserveRecentTools list no longer decides whether a
  // fresh read result is protectable — it folds in place under any list. The
  // #1198 A/B trade-off this test used to pin is moot; both arms fold.
  for (const neverPreserveRecentTools of [[], ["read"]] as string[][]) {
    const folded = core.applyCompression({
      ranges: [
        {
          startRef: "m00004",
          endRef: "m00004",
          summary: "reclaiming the spent read result",
          topic: "reclaim",
        },
      ],
      messages,
      state: seededState(messages),
      config: config({ preserveRecentMessages: 3, neverPreserveRecentTools }),
    });
    assert.equal(
      folded.result.blocksCreated,
      1,
      `fresh read result folds under neverPreserveRecentTools=${JSON.stringify(neverPreserveRecentTools)}`,
    );
    assert.equal(folded.result.errors.length, 0);
    assert.equal(folded.result.noop, undefined);
    assert.equal(folded.result.warnings.length, 0);
  }
});

test("empty list: a read result ages OUT of the recent zone and becomes compressible again", () => {
  const core = createCore();
  const messages: CoreMessage[] = [
    msg("a", "first message alpha", "user"),
    msg("b", "second message beta", "assistant"),
    msg("c", "third message gamma", "user"),
    toolResult("d", "read", "spent file body " + "x".repeat(200)),
    msg("e", "fourth message epsilon", "assistant"),
    msg("f", "fifth message zeta", "user"),
    msg("g", "sixth message eta", "assistant"),
    msg("h", "seventh message theta", "user"),
  ];
  const state = seededState(messages);
  // visible tail = f,g,h → m00004 has aged out of the last-3 window.
  const result = core.applyCompression({
    ranges: [
      {
        startRef: "m00004",
        endRef: "m00004",
        summary: "aging out of the zone",
        topic: "aged",
      },
    ],
    messages,
    state,
    config: config({ preserveRecentMessages: 3, neverPreserveRecentTools: [] }),
  });
  assert.equal(
    result.result.blocksCreated,
    1,
    "aged-out read result compressible even with empty exclusion list",
  );
  assert.equal(result.result.errors.length, 0);
});

test("validateConfig rejects a non-string-array neverPreserveRecentTools", () => {
  assert.deepEqual(
    validateConfig(
      defaultConfig(200000, {
        neverPreserveRecentTools: [1] as unknown as string[],
      }),
    ),
    ["neverPreserveRecentTools must be a string array"],
  );
  assert.deepEqual(
    validateConfig(
      defaultConfig(200000, { neverPreserveRecentTools: ["read"] }),
    ),
    [],
  );
  assert.deepEqual(
    validateConfig(defaultConfig(200000, { neverPreserveRecentTools: [] })),
    [],
  );
  assert.deepEqual(
    validateConfig(defaultConfig(200000)),
    [],
    "unset stays valid (built-in default applies)",
  );
});

// --- preserveRecentTools: positive-facing subtraction knob (#1198/#1277) ----

test("preserveRecentTools no longer yields zone protection (#9792)", async () => {
  // #9792 removed the recent zone, so the positive-facing subtraction knob
  // (config.preserveRecentTools) no longer produces protection for ANY tool —
  // the set is empty with or without preserveRecentTools:["read"]. The
  // subtraction semantics that survive live in isNeverPreserveRecent (pinned
  // above); this row pins that the knob no longer re-arms the zone.
  const { computeProtectedRefs } = await import("../src/recommend.js");
  const messages = [
    msg("a", "first message alpha"),
    msg("b", "second message beta"),
    msg("c", "third message gamma"),
    toolResult("d", "read", "freshly read file body " + "x".repeat(200)),
    msg("e", "fourth message epsilon"),
    msg("f", "fifth message zeta"),
  ];
  const state = seededState(messages);

  let refs = computeProtectedRefs(
    messages,
    state,
    config({ preserveRecentMessages: 3 }),
  );
  assert.equal(refs.size, 0, "default list: empty set");

  refs = computeProtectedRefs(
    messages,
    state,
    config({ preserveRecentMessages: 3, preserveRecentTools: ["read"] }),
  );
  assert.equal(
    refs.size,
    0,
    'preserveRecentTools:["read"] yields no protection — the zone is gone',
  );
});

test("preserveRecentTools combines with an explicit neverPreserveRecentTools list — still empty (#9792)", async () => {
  // Same contract pin as the row above, different config shape: an explicit
  // neverPreserveRecentTools list plus preserveRecentTools:["read"] yields no
  // protection either — the recent zone is gone (#9792).
  const { computeProtectedRefs } = await import("../src/recommend.js");
  const messages = [
    msg("a", "first message alpha"),
    msg("b", "second message beta"),
    msg("c", "third message gamma"),
    toolResult("d", "read", "freshly read file body " + "x".repeat(200)),
    toolResult("e", "bash", "command output " + "y".repeat(200)),
    msg("f", "fifth message zeta"),
  ];
  const state = seededState(messages);
  const cfg = config({
    preserveRecentMessages: 3,
    neverPreserveRecentTools: ["read", "bash"],
    preserveRecentTools: ["read"],
  });
  const refs = computeProtectedRefs(messages, state, cfg);
  assert.equal(
    refs.size,
    0,
    "combined lists yield no protection — the zone is gone",
  );
});

test("preserveRecentTools glob suffixes / no-match / empty all stay empty (#9792)", async () => {
  // Same contract pin, glob-shaped configs: preserveRecentTools:["bash*"],
  // a no-match pattern, and [] all yield the empty set — the recent zone is
  // gone (#9792). Glob matching itself is pinned by the matchToolPattern and
  // isNeverPreserveRecent rows above.
  const { computeProtectedRefs } = await import("../src/recommend.js");
  const messages = [
    msg("a", "first message alpha"),
    msg("b", "second message beta"),
    msg("c", "third message gamma"),
    toolResult("d", "bash", "command output " + "x".repeat(200)),
    msg("e", "fourth message epsilon"),
    msg("f", "fifth message zeta"),
  ];
  const state = seededState(messages);
  for (const preserveRecentTools of [["bash*"], ["nonexistent_tool"], []]) {
    const refs = computeProtectedRefs(
      messages,
      state,
      config({ preserveRecentMessages: 3, preserveRecentTools }),
    );
    assert.equal(
      refs.size,
      0,
      `preserveRecentTools=${JSON.stringify(preserveRecentTools)} yields no protection`,
    );
  }
});

test('applyCompression: the #1198 subtraction remedy is moot post-#9792 — the fresh read folds anyway', () => {
  const core = createCore();
  const messages: CoreMessage[] = [
    msg("a", "first message alpha"),
    msg("b", "second message beta"),
    msg("c", "third message gamma"),
    toolResult("d", "read", "freshly read file body " + "x".repeat(200)),
    msg("e", "fourth message epsilon"),
    msg("f", "fifth message zeta"),
  ];
  // #9792 (owner-directed 2026-12-31) removed the recent zone, so the #1198
  // one-line remedy (preserveRecentTools:["read"] protecting fresh read
  // results) no longer has anything to protect: the range folds in full, with
  // no no-op warning. This pins that the knob stayed inert rather than
  // re-arming a protection path.
  const folded = core.applyCompression({
    ranges: [
      {
        startRef: "m00004",
        endRef: "m00004",
        summary: "fold the fresh read",
        topic: "read",
      },
    ],
    messages,
    state: seededState(messages),
    config: config({
      preserveRecentMessages: 3,
      preserveRecentTools: ["read"],
    }),
  });
  assert.equal(
    folded.result.blocksCreated,
    1,
    "fresh read result folds — the subtraction knob is inert",
  );
  assert.equal(folded.result.errors.length, 0);
  assert.equal(folded.result.noop, undefined);
  assert.equal(folded.result.warnings.length, 0);
});

test("validateConfig checks preserveRecentTools shape and accepts []", () => {
  const bad = config({ preserveRecentTools: [42] as unknown as string[] });
  assert.ok(
    validateConfig(bad).some((e) => /preserveRecentTools/.test(e)),
    "non-string array rejected",
  );
  const empty = config({ preserveRecentTools: [] });
  assert.ok(
    !validateConfig(empty).some((e) => /preserveRecentTools/.test(e)),
    "empty array is a tolerated no-op",
  );
});

// --- case-insensitive tool-name matching across client casings (billion-context#1725) ---

test("matchToolPattern is case-insensitive for exact names", () => {
  assert.equal(
    matchToolPattern("read", "read"),
    true,
    "exact-case still matches",
  );
  assert.equal(matchToolPattern("Read", "read"), true, "tool casing differs");
  assert.equal(
    matchToolPattern("read", "READ"),
    true,
    "pattern casing differs",
  );
  assert.equal(matchToolPattern("BASH", "bash"), true);
  assert.equal(
    matchToolPattern("Grep", "read"),
    false,
    "different name still no match",
  );
});

test("matchToolPattern is case-insensitive for trailing-* glob prefixes", () => {
  assert.equal(matchToolPattern("ReadFile", "read*"), true);
  assert.equal(matchToolPattern("READ_FILE", "read*"), true);
  assert.equal(matchToolPattern("search_context", "SEARCH*"), true);
  assert.equal(matchToolPattern("write_file", "read*"), false);
});

test("isNeverPreserveRecent excludes capitalized built-in results by default (#1725)", () => {
  // Before the fix these all returned false (results stuck in the protected zone).
  assert.equal(
    isNeverPreserveRecent(toolResult("a", "Read", "body")),
    true,
    "Read excluded by default",
  );
  assert.equal(
    isNeverPreserveRecent(toolResult("b", "Bash", "out")),
    true,
    "Bash excluded by default",
  );
  assert.equal(isNeverPreserveRecent(toolResult("c", "DECOMPRESS", "x")), true);
  assert.equal(
    isNeverPreserveRecent(toolResult("d", "grep", "hits")),
    false,
    "non-listed tool unaffected",
  );
});

test("preserveRecentTools subtraction works regardless of casing (#1725)", () => {
  const readMsg = toolResult("a", "Read", "body");
  assert.equal(
    isNeverPreserveRecent(readMsg),
    true,
    "Read excluded by default",
  );
  // Before the fix this override was a silent no-op for a differently-cased name.
  assert.equal(
    isNeverPreserveRecent(readMsg, undefined, ["READ"]),
    false,
    'preserve ["READ"] re-protects the Read result',
  );
});

test("computeProtectedRefs keeps a fresh capitalized Read result compressible (#1725)", async () => {
  const { computeProtectedRefs } = await import("../src/recommend.js");
  const messages: CoreMessage[] = [
    msg("a", "old alpha", "user"),
    msg("b", "old beta", "assistant"),
    msg("c", "old gamma", "user"),
    toolResult("d", "Read", "x".repeat(20000)),
    msg("e", "latest user intent", "user"),
  ];
  const state = seededState(messages);
  const refs = computeProtectedRefs(
    messages,
    state,
    config({ preserveRecentMessages: 3 }),
  );
  assert.ok(
    !refs.has("m00004"),
    "capitalized Read result stays outside the protected recent zone by default",
  );
});
