import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import {
  computeTurnGroups,
  computeIntegrityWithdrawals,
} from "../src/turn-integrity.js";
import { googleToCore } from "../src/wire/google.js";
import type { BiliMessage } from "../src/wire/bili-message.js";

// #7913 — Gemini attaches the turn's thoughtSignature to ONE part of a
// parallel-functionCall burst (the first functionCall, or the preceding
// assistant text part); the sibling functionCall parts carry no signature.
// When a compression range folds the signed half while protected-zone
// carving keeps an unsigned sibling call + result visible, the rebuilt
// request carries only the unsigned functionCall and Gemini rejects it:
//   HTTP 400 INVALID_ARGUMENT
//   "Function call is missing a thought_signature in functionCall parts."
// The turn-integrity gate (INV1) must treat the signed core as a turn
// anchor exactly like a reasoning run, so the turn folds whole or not at
// all. The reverse direction (unsigned half folds, signed anchor stays
// visible) stays allowed (#564 direction).

function user(id: string): BiliMessage {
  return {
    id,
    role: "user",
    contentType: "text",
    text: `${id} ` + "x".repeat(200),
  } as BiliMessage;
}

function signedCall(id: string, callId: string): BiliMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "f",
    toolCallId: callId,
    text: `{"a":1}`,
    googleThoughtSignature: `sig-${id}`,
    rawGoogleParts: [
      {
        functionCall: { name: "f", args: { a: 1 }, id: callId },
        thoughtSignature: `sig-${id}`,
      },
    ],
  } as BiliMessage;
}

function unsignedCall(id: string, callId: string): BiliMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "f",
    toolCallId: callId,
    text: `{"b":2}`,
    rawGoogleParts: [
      { functionCall: { name: "f", args: { b: 2 }, id: callId } },
    ],
  } as BiliMessage;
}

function signedText(id: string): BiliMessage {
  return {
    id,
    role: "assistant",
    contentType: "text",
    text: `text-${id} ` + "t".repeat(200),
    googleThoughtSignature: `sig-${id}`,
    rawGoogleParts: [{ text: `text-${id}`, thoughtSignature: `sig-${id}` }],
  } as BiliMessage;
}

/** A core whose signature lives ONLY in rawGoogleParts (the leftover-core
 *  shape googleToCore emits when opaque parts have no text core to host
 *  them): no googleThoughtSignature field on the core itself. */
function rawOnlySignedText(id: string): BiliMessage {
  return {
    id,
    role: "assistant",
    contentType: "text",
    text: `text-${id} ` + "t".repeat(200),
    rawGoogleParts: [
      { executableCode: { language: "python", code: "x" }, thoughtSignature: `sig-${id}` },
    ],
  } as BiliMessage;
}

function toolResult(id: string, callId: string): BiliMessage {
  return {
    id,
    role: "tool",
    contentType: "tool-result",
    toolName: "f",
    toolCallId: callId,
    text: `result-${callId} ` + "r".repeat(200),
    rawGoogleParts: [
      {
        functionResponse: {
          name: "f",
          response: { output: "ok" },
          id: callId,
        },
      },
    ],
  } as BiliMessage;
}

function burst(): BiliMessage[] {
  return [
    user("m1"),
    signedCall("m2", "c1"),
    unsignedCall("m3", "c2"),
    toolResult("m4", "c1"),
    toolResult("m5", "c2"),
    user("m6"),
    user("m7"),
  ];
}

const config = () => ({
  ...defaultConfig(150000),
  compress: {
    ...defaultConfig(150000).compress,
    minCompressRange: 1,
    minSummaryLength: 1,
  },
});

describe("#7913 computeTurnGroups (unchanged)", () => {
  it("groups signed + unsigned parallel calls with their results as one atomic turn", () => {
    const groups = computeTurnGroups(burst());
    assert.equal(groups.length, 1);
    assert.deepEqual(
      [...groups[0]!].sort(),
      ["m2", "m3", "m4", "m5"],
    );
  });
});

describe("#7913 computeIntegrityWithdrawals: signature anchor (INV1)", () => {
  it("withdraws the whole turn when the signed half folds and the unsigned sibling stays visible", () => {
    const w = computeIntegrityWithdrawals(
      burst(),
      new Set(["m2", "m4"]),
    );
    assert.deepEqual(
      [...w.withdrawn].sort(),
      ["m2", "m3", "m4", "m5"],
      "the signed anchor folding while an unsigned sibling call stays visible must withdraw the entire turn",
    );
  });

  it("allows the reverse direction: unsigned half folds, signed anchor stays visible", () => {
    const w = computeIntegrityWithdrawals(
      burst(),
      new Set(["m3", "m5"]),
    );
    assert.equal(w.withdrawn.size, 0);
  });

  it("anchors on a signed TEXT part preceding an unsigned call", () => {
    const msgs: BiliMessage[] = [
      user("m1"),
      signedText("m2"),
      unsignedCall("m3", "c1"),
      toolResult("m4", "c1"),
      user("m5"),
    ];
    const w = computeIntegrityWithdrawals(msgs, new Set(["m2", "m4"]));
    assert.deepEqual(
      [...w.withdrawn].sort(),
      ["m2", "m3", "m4"],
      "a signed text part is the turn's signature anchor like a reasoning run",
    );
  });

  it("anchors when the signature lives only in rawGoogleParts (leftover-core shape)", () => {
    const msgs: BiliMessage[] = [
      user("m1"),
      rawOnlySignedText("m2"),
      unsignedCall("m3", "c1"),
      toolResult("m4", "c1"),
      user("m5"),
    ];
    const w = computeIntegrityWithdrawals(msgs, new Set(["m2", "m4"]));
    assert.deepEqual(
      [...w.withdrawn].sort(),
      ["m2", "m3", "m4"],
    );
  });

  it("does NOT anchor an unsigned burst (no signature anywhere: status quo)", () => {
    const msgs: BiliMessage[] = [
      user("m1"),
      unsignedCall("m2", "c1"),
      unsignedCall("m3", "c2"),
      toolResult("m4", "c1"),
      toolResult("m5", "c2"),
      user("m6"),
    ];
    const w = computeIntegrityWithdrawals(msgs, new Set(["m2", "m4"]));
    assert.equal(w.withdrawn.size, 0);
  });
});

describe("#7913 end-to-end through the google codec", () => {
  it("googleToCore output feeds the gate: folding the signed call strands the unsigned sibling into a 400 unless the gate fires", () => {
    const { msgs } = googleToCore({
      contents: [
        { role: "user", parts: [{ text: "do it" }] },
        {
          role: "model",
          parts: [
            {
              functionCall: { name: "f", args: { a: 1 }, id: "c1" },
              thoughtSignature: "sig-1",
            },
            { functionCall: { name: "f", args: { b: 2 }, id: "c2" } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "f",
                response: { output: "r1" },
                id: "c1",
              },
            },
            {
              functionResponse: {
                name: "f",
                response: { output: "r2" },
                id: "c2",
              },
            },
          ],
        },
        { role: "user", parts: [{ text: "next" }] },
      ],
    });
    const calls = msgs.filter((m) => m.contentType === "tool-call");
    assert.equal(calls.length, 2);
    const signed = calls.find(
      (m) => (m as BiliMessage).googleThoughtSignature === "sig-1",
    );
    assert.ok(signed, "codec must carry the signature sidecar on the signed call");
    const unsigned = calls.find((m) => m.id !== signed!.id)!;
    const signedRes = msgs.find(
      (m) => m.contentType === "tool-result" && m.toolCallId === "c1",
    )!;
    const unsignedRes = msgs.find(
      (m) => m.contentType === "tool-result" && m.toolCallId === "c2",
    )!;
    const w = computeIntegrityWithdrawals(
      msgs,
      new Set([signed.id, signedRes.id]),
    );
    assert.deepEqual(
      [...w.withdrawn].sort(),
      [signed.id, unsigned.id, signedRes.id, unsignedRes.id].sort(),
      "the whole turn must be withdrawn, not just the unsigned half",
    );
  });
});

describe("#7913 regression: protected carve must not split a signed burst", () => {
  it("folds nothing when the range is exactly the split turn", () => {
    const core = createCore();
    const state = createInitialState();
    const messages = burst();
    const out = core.processTurn({
      messages,
      state,
      config: config(),
      tokenCount: (t) => Math.ceil(t.length / 4),
    });
    const refs = out.state.messageRefs.byRaw;
    const res = core.applyCompression({
      state: out.state,
      messages,
      config: config(),
      protectedMessageIds: new Set([refs["m3"]!, refs["m5"]!]),
      ranges: [
        { startRef: "m2", endRef: "m5", summary: "s".repeat(400) },
      ],
    });
    assert.equal(res.result.blocksCreated, 0);
    // #7596: a split fatal whose withdrawal empties the range is a legal
    // no-op with a warning, not a thrown error.
    assert.equal(res.result.errors.length, 0);
    assert.equal(res.result.noop, true);
    assert.ok(
      res.result.warnings.some((w) => /integrity gate/i.test(w)),
      "warning should point at the integrity gate",
    );
    for (const id of ["m2", "m3", "m4", "m5"]) {
      assert.ok(
        !res.state.blocks.some(
          (b) => b.active && b.effectiveMessageIds.includes(id),
        ),
        `${id} must not fold (turn split by protected zone)`,
      );
    }
  });

  it("withdraws the turn from a wider range so the rebuilt request keeps the signed anchor", () => {
    const core = createCore();
    const state = createInitialState();
    const messages = burst();
    const out = core.processTurn({
      messages,
      state,
      config: config(),
      tokenCount: (t) => Math.ceil(t.length / 4),
    });
    const refs = out.state.messageRefs.byRaw;
    const res = core.applyCompression({
      state: out.state,
      messages,
      config: config(),
      protectedMessageIds: new Set([refs["m3"]!, refs["m5"]!]),
      ranges: [
        { startRef: "m1", endRef: "m5", summary: "s".repeat(400) },
      ],
    });
    const block = res.state.blocks.find((b) => b.active);
    assert.ok(block, "block created for the non-split part");
    assert.ok(block.effectiveMessageIds.includes("m1"));
    for (const id of ["m2", "m3", "m4", "m5"]) {
      assert.ok(
        !block.effectiveMessageIds.includes(id),
        `${id} must not fold (turn split by protected zone)`,
      );
    }
    assert.ok(
      res.result.warnings.some((w) => /turn/.test(w)),
      JSON.stringify(res.result.warnings),
    );
    // the surviving view keeps the WHOLE turn visible: signed call + unsigned sibling + results
    const view = core.processTurn({
      messages,
      state: res.state,
      config: config(),
      tokenCount: (t) => Math.ceil(t.length / 4),
    });
    const visibleIds = new Set(
      view.messages.map((m) => (m as { id?: string }).id).filter(Boolean),
    );
    for (const id of ["m2", "m3", "m4", "m5"]) {
      assert.ok(visibleIds.has(id), `${id} must stay visible`);
    }
  });
});
