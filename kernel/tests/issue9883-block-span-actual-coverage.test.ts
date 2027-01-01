import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { resolveBlockSpan, activeBlockSpans } from "../src/block-map.js";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { refToIndex } from "../src/refs.js";
import type { CompressionBlock, Config, CoreMessage } from "../src/types.js";

/**
 * billion-context#9883 — a block's recorded span (startRef/endRef) must be its
 * ACTUAL coverage, not the requested range.
 *
 * When a fold range crosses a still-active block's summary carrier, the carrier
 * call+result are excluded (they stay visible) and the carrier turn's reasoning
 * is withdrawn by the integrity gate (INV1: a visible tool-call keeps its
 * reasoning run). The fold therefore covers LESS than requested — the leading
 * residue stays visible. Persisting the REQUESTED range as the block span made
 * the nudge/receipt block-map claim the residue was "already in the block" while
 * the compressible-ranges list (correctly) still offered it: a self-contradictory
 * nudge that sent the model re-folding the residue in circles until context blew
 * up (ses_d312aaf19ffeGTg08te6vhxQ3J, blocks b4/b5/b6/b7 all overclaimed).
 *
 * Pinned: a trimmed fold records the covered frontier; the requested range is
 * preserved separately for carrier identity (#2970); an untouched fold is
 * unchanged (#8015 control).
 */

function user(id: string): CoreMessage {
  return { id, role: "user", contentType: "text", text: `user-${id} ` + "x".repeat(200) };
}
function reasoning(id: string, n = 400): CoreMessage {
  return { id, role: "assistant", contentType: "reasoning", text: `think-${id} ` + "t".repeat(n) };
}
function toolCall(id: string, callId: string, toolName = "pwsh"): CoreMessage {
  return { id, role: "assistant", contentType: "tool-call", toolName, toolCallId: callId, text: `call-${callId} ` + "a".repeat(300) };
}
function toolResult(id: string, callId: string): CoreMessage {
  return { id, role: "user", contentType: "tool-result", toolName: "pwsh", toolCallId: callId, text: `result-${callId} ` + "r".repeat(200) };
}

const config = (): Config => ({
  ...defaultConfig(150000),
  preserveRecentMessages: 0,
  preserveRecentTokens: 0,
  compress: { ...defaultConfig(150000).compress, minCompressRange: 1, minSummaryLength: 1 },
});
const countTokens = (t: string) => Math.ceil(t.length / 4);

// m1=u0, m2..m4 = a foldable turn, m5=r413(reasoning), m6=c414(CARRIER compress
// call), m7=res415, m8=r416(reasoning), m9=c417, m10=res418, m11..m13 = next turn,
// m14=uEnd. Folding m5..m10 excludes the carrier (m6,m7) and withdraws m5, so the
// actual coverage is m8..m10 — the leading residue m5..m7 stays visible.
function buildMessages(): CoreMessage[] {
  return [
    user("u0"), // m00001
    reasoning("r410"), toolCall("c411", "k411"), toolResult("res412", "k411"), // m00002..m00004
    reasoning("r413", 104), toolCall("c414", "k414", "compress"), toolResult("res415", "k414"), // m00005..m00007
    reasoning("r416"), toolCall("c417", "k417"), toolResult("res418", "k417"), // m00008..m00010
    reasoning("r419"), toolCall("c420", "k420"), toolResult("res421", "k420"), // m00011..m00013
    user("uEnd"), // m00014
  ];
}

function seedWithCarrier() {
  const core = createCore();
  const messages = buildMessages();
  let state = core.processTurn({ messages, state: createInitialState(), config: config(), tokenCount: countTokens }).state;
  const seed = core.applyCompression({
    state, messages, config: config(),
    ranges: [{ startRef: "m00002", endRef: "m00004", summary: "s".repeat(400) }],
  });
  state = seed.state;
  // The compress call that created the seed block is the carrier at m6 (k414).
  state.blocks[state.blocks.length - 1]!.compressCallId = "k414";
  return { core, messages, state };
}

test("a leading carrier withdrawal records the covered frontier, not the request", () => {
  const { core, messages, state } = seedWithCarrier();
  const r = core.applyCompression({
    state, messages, config: config(),
    ranges: [{ startRef: "m00005", endRef: "m00010", summary: "s".repeat(400) }],
  });
  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  assert.ok(
    r.result.warnings.some((w) => /Withdrawn/i.test(w)),
    "expected an integrity withdrawal warning, got: " + JSON.stringify(r.result.warnings),
  );
  const block = r.state.blocks[r.state.blocks.length - 1]!;
  // Actual coverage is m8..m10; the request was m5..m10.
  assert.equal(block.startRef, "m00008", "startRef must be the covered frontier, not the requested m00005");
  assert.equal(block.endRef, "m00010");
  assert.equal(block.requestedStartRef, "m00005", "requested range preserved for carrier identity");
  assert.equal(block.requestedEndRef, "m00010");
  // Every ref inside the recorded span is actually owned by the block (no overclaim).
  const owned = new Set(
    block.effectiveMessageIds.map((id) => r.state.messageRefs.byRaw[id]).filter((x): x is string => !!x),
  );
  const lo = refToIndex(block.startRef!)!;
  const hi = refToIndex(block.endRef!)!;
  for (let n = lo; n <= hi; n++) {
    const refText = `m${String(n).padStart(5, "0")}`;
    assert.ok(owned.has(refText), `recorded span claims ${refText}, which the block does not own`);
  }
  // The withdrawn leading residue is NOT owned and stays visible.
  assert.ok(!block.effectiveMessageIds.includes("r413"), "withdrawn reasoning must not be claimed");
});

test("the nudge block-map no longer claims the withdrawn residue is inside the block", () => {
  const { core, messages, state } = seedWithCarrier();
  const r = core.applyCompression({
    state, messages, config: config(),
    ranges: [{ startRef: "m00005", endRef: "m00010", summary: "s".repeat(400) }],
  });
  const block = r.state.blocks[r.state.blocks.length - 1]!;
  const span = resolveBlockSpan(block, r.state.messageRefs.byRaw)!;
  assert.equal(span.startRef, "m00008");
  assert.equal(span.endRef, "m00010");
  const mapSpan = activeBlockSpans(r.state).find((s) => s.blockId === block.blockId)!;
  assert.ok(mapSpan, "block must appear in the active block-map");
  assert.equal(mapSpan.startRef, "m00008", "block-map must not overclaim the residue m00005..m00007");
  assert.ok(refToIndex(mapSpan.startRef)! > refToIndex("m00005")!);
});

test("an untouched fold keeps the requested refs verbatim (#8015 control)", () => {
  const { core, messages, state } = seedWithCarrier();
  // m8..m13 starts after the carrier region: no exclusion/withdrawal.
  const r = core.applyCompression({
    state, messages, config: config(),
    ranges: [{ startRef: "m00008", endRef: "m00013", summary: "s".repeat(400) }],
  });
  assert.equal(r.result.errors.length, 0, r.result.errors.join("; "));
  assert.equal(r.result.warnings.length, 0, JSON.stringify(r.result.warnings));
  const block = r.state.blocks[r.state.blocks.length - 1]!;
  assert.equal(block.startRef, "m00008");
  assert.equal(block.endRef, "m00013");
  assert.equal(block.requestedStartRef, "m00008");
  assert.equal(block.requestedEndRef, "m00013");
});


// --- #9883 carrier-identity half: hide-consumed keys on the REQUESTED range ---
// startRef/endRef now hold the actual covered frontier (shrunk by integrity
// withdrawal); foreign-name carrier identity (#2970) must still key on the
// range the call REQUESTED, preserved in requestedStartRef/requestedEndRef.

const isMcp = (n: string): boolean => n === "compress" || n === "mcp__bili__compress";

function mcpCarrier(callId: string, startId: string, endId: string): CoreMessage {
  return {
    id: `call-${callId}`, role: "assistant", contentType: "tool-call",
    toolName: "mcp__bili__compress", toolCallId: callId,
    text: JSON.stringify({ content: [{ startId, endId, summary: "s" }] }),
  };
}

function liveBlock(o: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b1", runId: "r0", tier: 1, summary: "s",
    directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
    createdAt: 1000, survivedCount: 0, generation: "young", active: true,
    compressCallId: "plugin_live", ...o,
  };
}

test("foreign-name carrier quoting the REQUESTED range survives the orphan sweep when actual coverage shrank (#9883)", () => {
  const state = createInitialState();
  // Actual coverage m8..m10 was shrunk below the request m5..m10 by a withdrawal.
  state.blocks.push(liveBlock({
    startRef: "m00008", endRef: "m00010",
    requestedStartRef: "m00005", requestedEndRef: "m00010",
  }));
  // A real fold moved the cached breakpoint: orphans at/after ref 1 get swept.
  state.pendingOrphanSweepMinRef = 1;
  const carrier = mcpCarrier("tool_a", "m00005", "m00010");
  state.messageRefs.byRaw["call-tool_a"] = "m00005";
  const r = hideConsumedCompressCalls(state, [carrier], isMcp);
  // Quoting the REQUESTED range marks it the active block's summary carrier
  // (#1567) -> exempt from the sweep. Keying on the actual span (m8..m10) would
  // miss the quote and sweep the live carrier (the pre-fix behavior).
  assert.equal(r.hidden, 0, "active carrier quoting the requested range is not swept");
  assert.ok(r.messages.find((m) => m.toolCallId === "tool_a"), "carrier survives");
  assert.deepEqual(r.newlySweptCallIds, [], "nothing swept");
});

test("legacy block without requested refs falls back to startRef/endRef for carrier identity (#9883)", () => {
  const state = createInitialState();
  // Pre-#9883 persistence: no requestedStartRef/requestedEndRef; startRef/endRef
  // still hold the request, so the fallback must keep identity working.
  state.blocks.push(liveBlock({ startRef: "m00001", endRef: "m00050" }));
  state.pendingOrphanSweepMinRef = 1;
  const carrier = mcpCarrier("tool_a", "m00001", "m00050");
  state.messageRefs.byRaw["call-tool_a"] = "m00001";
  const r = hideConsumedCompressCalls(state, [carrier], isMcp);
  assert.equal(r.hidden, 0, "legacy fallback keeps the carrier active");
  assert.ok(r.messages.find((m) => m.toolCallId === "tool_a"), "carrier survives via fallback");
});

