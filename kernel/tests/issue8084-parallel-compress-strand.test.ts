// #8084: parallel compress + work tool-call in the same assistant turn.
//
// When the model emits `compress` in parallel with a work tool call (bash/read)
// in the same assistant turn, and that compress call is aged (older than the
// newest COMPRESS_EXCHANGE_KEEP_RECENT=3), the projection side (buildProjection
// Shared / filterProtectedToolMessages) already exempts the aged compress
// exchange from the protected set (isExemptFold) — so a range spanning it folds
// cleanly. But the discovery side (buildCompressibleRanges) and the ref-
// assignment side (assignRefsNode) do NOT exempt it:
//
//   1. assignRefsNode's protectedFn uses isMessageProtected (no aged exemption)
//      → the aged compress call/result keep BLOCKED_REF.
//   2. buildCompressibleRanges's collectProtectedToolCallIds includes the aged
//      compress call (no aged exemption) → it is pushed to protectedMsgs.
//   3. `if (!ref || ref === "BLOCKED")` skips the aged compress call as a hard
//      gap, fragmenting the range.
//   4. computeIntegrityWithdrawals sees the BLOCKED compress call in callIds
//      but NOT in remaining (not offered) and NOT in covered (invisibleIds) →
//      keptHasCall triggers → withdraws the turn's reasoning + sibling work
//      tool-call, which in the next pass withdraws the sibling tool-result.
//
// Net effect: the sibling work tool outputs are PERMANENTLY locked out of
// compressibleMsgs, pinning the context baseline above maxContextLimitPct and
// trapping the session in an OVER-LIMIT micro-compression oscillation loop.
//
// The fix: align the discovery and ref-assignment sides with the projection
// side — aged compress exchanges graduate from BLOCKED to numeric refs and are
// offered as compressible (not protected), so the entire aged turn (reasoning +
// compress + work tool) enters compressibleMsgs atomically and no integrity
// withdrawal occurs.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { buildCompressibleRanges } from "../src/recommend.js";
import { collectAgedCompressCallIds } from "../src/protected.js";
import type { Config, CoreMessage } from "../src/types.js";

function reasoning(id: string): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "reasoning",
    text: `think-${id} ` + "t".repeat(400),
  };
}
function compressCall(id: string, callId: string): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: callId,
    text: `{"content":"m00001-m00002 topic"}`,
  };
}
function compressResult(id: string, callId: string): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName: "compress",
    toolCallId: callId,
    text: `[Compressed m00001-m00002 -> 1 block(s), ~100 tokens saved]`,
  };
}
function workCall(id: string, callId: string): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "bash",
    toolCallId: callId,
    text: `call-${callId}`,
  };
}
function workResult(id: string, callId: string): CoreMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName: "bash",
    toolCallId: callId,
    text: `result-${callId} ` + "r".repeat(400),
  };
}
function user(id: string): CoreMessage {
  return {
    id,
    role: "user",
    contentType: "text",
    text: `user-${id} ` + "x".repeat(200),
  };
}

/** One parallel turn: reasoning + compress call + work call + compress result
 *  + work result — the exact production shape from the issue. */
function parallelTurn(n: number): CoreMessage[] {
  return [
    reasoning(`r${n}`),
    compressCall(`cc${n}`, `tc${n}`),
    workCall(`wc${n}`, `wc${n}`),
    compressResult(`cr${n}`, `tc${n}`),
    workResult(`wr${n}`, `wc${n}`),
  ];
}

function buildMessages(): CoreMessage[] {
  const messages: CoreMessage[] = [];
  messages.push(user("u0"));
  // 4 parallel turns: the first is aged (older than the newest 3), the last 3
  // are not. This is the production shape — folds happen all day.
  for (const n of [1, 2, 3, 4]) {
    for (const m of parallelTurn(n)) messages.push(m);
    messages.push(user(`u${n}`));
  }
  return messages;
}

const config = (): Config => ({
  ...defaultConfig(150000),
  // #8084: the bug only manifests when hasProtection is true (the production
  // shape — the ALWAYS_PROTECTED_TOOLS check inside isMessageProtected is
  // gated behind hasProtection in assignRefsNode's protectedFn). A non-empty
  // protectedTools list triggers hasProtection, so compress calls get BLOCKED
  // via ALWAYS_PROTECTED_TOOLS and the stranding mechanism fires.
  protectedTools: ["skill"],
  preserveRecentMessages: 0,
  preserveRecentTokens: 0,
  compress: {
    ...defaultConfig(150000).compress,
    minCompressRange: 1,
    minSummaryLength: 1,
  },
});

const countTokens = (t: string) => Math.ceil(t.length / 4);

function runPipeline(): {
  core: ReturnType<typeof createCore>;
  messages: CoreMessage[];
  state: ReturnType<typeof createInitialState>;
} {
  const core = createCore();
  const messages = buildMessages();
  const out = core.processTurn({
    messages,
    state: createInitialState(),
    config: config(),
    tokenCount: countTokens,
  });
  return { core, messages, state: out.state };
}

describe("#8084: parallel compress + work tool-call, aged compress graduates", () => {
  it("aged compress call/result graduate from BLOCKED to numeric refs", () => {
    const { messages, state } = runPipeline();
    const byRaw = state.messageRefs.byRaw;
    const aged = collectAgedCompressCallIds(messages, config());
    // The first compress call is aged (older than the newest 3).
    assert.ok(aged.has("tc1"), "tc1 must be aged");
    assert.ok(
      !aged.has("tc2") && !aged.has("tc3") && !aged.has("tc4"),
      "tc2-4 must not be aged",
    );
    // The aged compress call must have a numeric ref (not BLOCKED).
    const cc1Ref = byRaw["cc1"];
    assert.ok(
      cc1Ref && cc1Ref !== "BLOCKED",
      `cc1 must graduate from BLOCKED to a numeric ref, got ${cc1Ref}`,
    );
    // The aged compress result must also have a numeric ref.
    const cr1Ref = byRaw["cr1"];
    assert.ok(
      cr1Ref && cr1Ref !== "BLOCKED",
      `cr1 must graduate from BLOCKED to a numeric ref, got ${cr1Ref}`,
    );
    // The newest compress calls keep BLOCKED (working memory).
    for (const n of [2, 3, 4]) {
      const ref = byRaw[`cc${n}`];
      assert.equal(
        ref,
        "BLOCKED",
        `cc${n} must keep BLOCKED (newest 3), got ${ref}`,
      );
    }
  });

  it("buildCompressibleRanges offers the aged turn's work tool outputs", () => {
    const { messages, state } = runPipeline();
    const ranges = buildCompressibleRanges(messages, state, config());
    const byRaw = state.messageRefs.byRaw;
    const inRange = (raw: string) =>
      ranges.compressible.some(
        (r) => r.startRef <= byRaw[raw]! && byRaw[raw]! <= r.endRef,
      );
    // The aged turn's work tool outputs must be offered as compressible —
    // before the fix they were permanently withdrawn by the integrity gate.
    assert.ok(inRange("wc1"), "aged turn's work call must be advertised");
    assert.ok(inRange("wr1"), "aged turn's work result must be advertised");
    assert.ok(inRange("r1"), "aged turn's reasoning must be advertised");
  });

  it("the aged parallel turn folds cleanly (closed loop)", () => {
    const { core, messages, state } = runPipeline();
    const ranges = buildCompressibleRanges(messages, state, config());
    const byRaw = state.messageRefs.byRaw;
    const target = ranges.compressible.find(
      (r) => r.startRef <= byRaw["wc1"]! && byRaw["wc1"]! <= r.endRef,
    );
    assert.ok(target, "recommendation must contain the aged turn's work outputs");
    const res = core.applyCompression({
      state,
      messages,
      config: config(),
      ranges: [
        {
          startRef: target!.startRef,
          endRef: target!.endRef,
          summary:
            "reclaiming the aged parallel turn: reasoning + compress exchange + work tool output fold together",
          topic: "reclaim",
        },
      ],
    });
    assert.deepEqual(
      res.result.errors,
      [],
      `fold must not error: ${JSON.stringify(res.result.errors)}`,
    );
    assert.ok(
      res.result.blocksCreated >= 1,
      "a recovery block must be created",
    );
    const block = res.state.blocks.find(
      (b) => b.active && b.effectiveMessageIds.includes("wc1"),
    );
    assert.ok(block, "a recovery block covering the work call must exist");
    assert.ok(
      block!.effectiveMessageIds.includes("wr1"),
      "the work result must fold with its call",
    );
  });
});
