import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { buildCompressibleRanges } from "../src/recommend.js";
import {
  computeIntegrityWithdrawalsWithCompensation,
  computeTurnGroups,
} from "../src/turn-integrity.js";
import { coreToOpenai, openaiToCore } from "../src/wire/openai.js";
import type { CoreMessage } from "../src/types.js";

/**
 * billion-context#10215 方案B — the unified all-or-nothing turn invariant.
 * The directional #684 INV1 withdrawal was removed from the integrity gate;
 * ordinary turns now fold atomically (reasoning run + assistant call burst +
 * paired results) via boundary widening, and the compensation keeps a
 * kept-visible tool-call's whole turn so it NEVER loses its reasoning run
 * (strict-echo DeepSeek rejects a call without its reasoning; KDD#10 forbids
 * blanking signed reasoning_content). These pins lock both directions and the
 * strict-echo wire round-trip.
 */

function user(id: string): CoreMessage {
  return { id, role: "user", contentType: "text", text: `u-${id} ` + "x".repeat(200) };
}
function reasoning(id: string): CoreMessage {
  return { id, role: "assistant", contentType: "reasoning", text: `think-${id} ` + "t".repeat(400) };
}
function toolCall(id: string, callId: string, toolName = "shell"): CoreMessage {
  return { id, role: "assistant", contentType: "tool-call", toolName, toolCallId: callId, text: `call-${callId}` };
}
function toolResult(id: string, callId: string, toolName = "shell"): CoreMessage {
  return { id, role: "user", contentType: "tool-result", toolName, toolCallId: callId, text: `result-${callId} ` + "r".repeat(200) };
}
const config = () => ({
  ...defaultConfig(150000),
  preserveRecentMessages: 0,
  preserveRecentTokens: 0,
  compress: { ...defaultConfig(150000).compress, minCompressRange: 1, minSummaryLength: 1 },
});
const countTokens = (t: string) => Math.ceil(t.length / 4);

/** Every visible assistant tool-call keeps its reasoning run visible; every
 *  folded reasoning's call is folded too. Returns the list of violations. */
function orphanViolations(messages: CoreMessage[], foldedIds: Set<string>): string[] {
  const violations: string[] = [];
  const groups = computeTurnGroups(messages);
  const byId = new Map(messages.map((m) => [m.id, m]));
  for (const group of groups) {
    const reasoningIds = group.filter((id) => byId.get(id)?.contentType === "reasoning");
    const callIds = group.filter((id) => byId.get(id)?.contentType === "tool-call");
    for (const rid of reasoningIds) {
      const reasoningFolded = foldedIds.has(rid);
      for (const cid of callIds) {
        const callFolded = foldedIds.has(cid);
        // reasoning folded while a same-turn call stays visible = orphan
        if (reasoningFolded && !callFolded) violations.push(`reasoning ${rid} folded but call ${cid} kept`);
        // call kept visible while its reasoning folded is the same orphan; the
        // reverse (call folded, reasoning kept) is the allowed #564 split only
        // when the reasoning is genuinely kept — never a blanked signed run.
      }
    }
  }
  return violations;
}

describe("#10215 方案B: ordinary turn reasoning folds WITH its call", () => {
  it("a fully-compressible ordinary turn folds reasoning+call+result atomically", () => {
    const core = createCore();
    const messages = [
      user("u1"), reasoning("r1"), toolCall("c1", "ca"), toolResult("res1", "ca"),
      user("u2"), reasoning("r2"), toolCall("c2", "cb"), toolResult("res2", "cb"),
      user("u3"),
    ];
    const out = core.processTurn({ messages, state: createInitialState(), config: config(), tokenCount: countTokens });
    const state = out.state;
    const byRaw = state.messageRefs.byRaw;
    const ranges = buildCompressibleRanges(messages, state, config());
    const inRange = (raw: string) =>
      ranges.compressible.some((r) => r.startRef <= byRaw[raw]! && byRaw[raw]! <= r.endRef);
    // ordinary reasoning is advertised together with its call (no INV1 withdrawal)
    assert.ok(inRange("r1") && inRange("c1") && inRange("res1"), "turn-1 reasoning+call+result advertised");
    const res = core.applyCompression({
      state, messages, config: config(),
      ranges: [{ startRef: byRaw["u1"]!, endRef: byRaw["res1"]!, summary: "s".repeat(400) }],
    });
    assert.deepEqual(res.result.errors, [], JSON.stringify(res.result.errors));
    const block = res.state.blocks.find((b) => b.active && b.effectiveMessageIds.includes("r1"));
    assert.ok(block, "a block covering the reasoning must exist");
    assert.ok(block!.effectiveMessageIds.includes("c1"), "call folds WITH reasoning");
    assert.ok(block!.effectiveMessageIds.includes("res1"), "result folds WITH reasoning");
    assert.deepEqual(orphanViolations(messages, new Set(block!.effectiveMessageIds)), []);
  });
});

describe("#10215 方案B: protected turn reasoning stays WITH its call", () => {
  it("a protected call keeps its whole turn visible (reasoning never orphans)", () => {
    const core = createCore();
    const messages = [
      user("u1"), reasoning("r1"), toolCall("c1", "ca"), toolCall("c2", "cb"),
      toolResult("res1", "ca"), toolResult("res2", "cb"), user("u2"),
    ];
    const out = core.processTurn({ messages, state: createInitialState(), config: config(), tokenCount: countTokens });
    const state = out.state;
    const byRaw = state.messageRefs.byRaw;
    // protect the second call + its result (recent-zone / protected-tool geometry)
    const protectedRefs = new Set([byRaw["c2"]!, byRaw["res2"]!]);
    const res = core.applyCompression({
      state, messages, config: config(), protectedMessageIds: protectedRefs,
      ranges: [{ startRef: byRaw["u1"]!, endRef: byRaw["res2"]!, summary: "s".repeat(400) }],
    });
    const block = res.state.blocks.find((b) => b.active);
    // the whole turn stays visible: reasoning + both calls + both results
    for (const id of ["r1", "c1", "c2", "res1", "res2"]) {
      assert.ok(!block || !block.effectiveMessageIds.includes(id), `${id} must not fold (turn kept whole)`);
    }
    const view = core.processTurn({ messages, state: res.state, config: config(), tokenCount: countTokens });
    const visibleIds = new Set(view.messages.map((m) => (m as { id?: string }).id).filter(Boolean));
    for (const id of ["r1", "c1", "c2", "res1", "res2"]) {
      assert.ok(visibleIds.has(id), `${id} must stay visible with the protected call`);
    }
  });
});

describe("#10215 方案B: NO orphaned reasoning in a mixed fold", () => {
  it("ordinary turns fold atomically while a protected turn stays whole", () => {
    const core = createCore();
    const messages = [
      user("u1"), reasoning("r1"), toolCall("c1", "ca"), toolResult("res1", "ca"),
      user("u2"), reasoning("r2"), toolCall("c2", "cb"), toolResult("res2", "cb"),
      user("u3"),
    ];
    const out = core.processTurn({ messages, state: createInitialState(), config: config(), tokenCount: countTokens });
    const state = out.state;
    const byRaw = state.messageRefs.byRaw;
    // fold turn-1 (ordinary), protect turn-2's call so it stays whole
    const protectedRefs = new Set([byRaw["c2"]!, byRaw["res2"]!]);
    const res = core.applyCompression({
      state, messages, config: config(), protectedMessageIds: protectedRefs,
      ranges: [{ startRef: byRaw["u1"]!, endRef: byRaw["res2"]!, summary: "s".repeat(400) }],
    });
    const folded = new Set<string>();
    for (const b of res.state.blocks) if (b.active) for (const id of b.effectiveMessageIds) folded.add(id);
    // turn-1 reasoning folds WITH its call; turn-2 reasoning stays WITH its protected call
    assert.ok(folded.has("r1") && folded.has("c1"), "ordinary turn-1 folds atomically");
    assert.ok(!folded.has("r2") && !folded.has("c2"), "protected turn-2 stays whole");
    assert.deepEqual(orphanViolations(messages, folded), [], "no orphaned reasoning either way");
  });
});

describe("#10215 方案B: compensation invariant (direct)", () => {
  it("a kept-visible call keeps its reasoning run (never folds alone)", () => {
    const messages = [user("u1"), reasoning("r1"), toolCall("c1", "ca"), toolResult("res1", "ca"), user("u2")];
    // fold reasoning+user but keep the call visible -> compensation keeps the turn
    const w = computeIntegrityWithdrawalsWithCompensation(messages, new Set(["u1", "r1"])).withdrawn;
    assert.ok(w.has("r1"), "reasoning kept with the visible call");
    assert.ok(w.has("c1") && w.has("res1"), "whole turn kept");
  });
  it("an ordinary fully-compressible turn folds its reasoning freely", () => {
    const messages = [user("u1"), reasoning("r1"), toolCall("c1", "ca"), toolResult("res1", "ca"), user("u2")];
    const w = computeIntegrityWithdrawalsWithCompensation(messages, new Set(["u1", "r1", "c1", "res1"])).withdrawn;
    assert.ok(!w.has("r1") && !w.has("c1"), "no kept call -> reasoning folds");
  });
  it("a covered (invisible) call does not strand its reasoning (#5531)", () => {
    const messages = [user("u1"), reasoning("r1"), toolCall("c1", "ca"), toolResult("res1", "ca"), user("u2")];
    const w = computeIntegrityWithdrawalsWithCompensation(messages, new Set(["r1"]), undefined, new Set(["c1", "res1"])).withdrawn;
    assert.ok(!w.has("r1"), "covered call is not kept-visible -> reasoning stays foldable");
  });
});

describe("#10215 方案B: strict-echo wire round-trip", () => {
  it("a kept tool-call retains its reasoning_content byte-exact after folding", () => {
    const CALL_A = { id: "call_a", type: "function", function: { name: "shell", arguments: '{"cmd":"ls"}' } } as const;
    const CALL_B = { id: "call_b", type: "function", function: { name: "shell", arguments: '{"cmd":"pwd"}' } } as const;
    const thinkA = "think-A-" + "t".repeat(300);
    const thinkB = "think-B-" + "t".repeat(300);
    const core0 = openaiToCore({
      model: "deepseek-v4-flash",
      messages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: ".", reasoning_content: thinkA, tool_calls: [CALL_A] },
        { role: "tool", tool_call_id: CALL_A.id, content: "ok-a" },
        { role: "user", content: "q2" },
        { role: "assistant", content: ".", reasoning_content: thinkB, tool_calls: [CALL_B] },
        { role: "tool", tool_call_id: CALL_B.id, content: "ok-b" },
        { role: "user", content: "q3" },
      ],
    }).msgs;
    const core = createCore();
    const out = core.processTurn({ messages: core0, state: createInitialState(), config: config(), tokenCount: countTokens });
    const state = out.state;
    const byRaw = state.messageRefs.byRaw;
    // locate the raw ids of turn-1 (fold) and turn-2 (keep) by call id
    const idOfCall = (callId: string) => core0.find((m) => m.contentType === "tool-call" && m.toolCallId === callId)!.id;
    const aCall = idOfCall("call_a");
    const aResult = core0.find((m) => m.contentType === "tool-result" && m.toolCallId === "call_a")!.id;
    const firstUser = core0.find((m) => m.role === "user")!.id;
    const res = core.applyCompression({
      state, messages: core0, config: config(),
      ranges: [{ startRef: byRaw[firstUser]!, endRef: byRaw[aResult]!, summary: "s".repeat(400) }],
    });
    assert.deepEqual(res.result.errors, [], JSON.stringify(res.result.errors));
    const view = core.processTurn({ messages: core0, state: res.state, config: config(), tokenCount: countTokens });
    const wire = coreToOpenai(view.messages as CoreMessage[]);
    // every kept assistant tool-call still carries its reasoning_content byte-exact
    const keptCall = wire.find((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "call_b"));
    assert.ok(keptCall, "turn-2 tool-call survives the fold");
    assert.ok("reasoning_content" in keptCall!, "kept call must echo reasoning_content");
    assert.strictEqual(keptCall!.reasoning_content, thinkB, "reasoning_content byte-exact (KDD#10)");
    // no kept assistant tool-call lost its reasoning run
    for (const m of wire) {
      if (m.role === "assistant" && m.tool_calls && m.tool_calls.length > 0) {
        assert.ok("reasoning_content" in m && typeof m.reasoning_content === "string" && m.reasoning_content.length > 0,
          "kept tool-call must not lose its reasoning run (strict-echo)");
      }
    }
    // the folded turn-1 call is gone (replaced by a summary), not orphaned
    assert.ok(!wire.some((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "call_a")),
      "folded turn-1 call is reclaimed, not left reasoning-less");
    void aCall;
  });
});
