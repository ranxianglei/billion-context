import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import {
  buildIntegrityPre,
  computeIntegrityWithdrawals,
} from "../src/turn-integrity.js";
import {
  coreToGoogle,
  googleToCore,
  type GoogleRequestBody,
} from "../src/wire/google.js";
import type { BiliMessage } from "../src/wire/bili-message.js";
import type { Config, CoreMessage } from "../src/types.js";

function user(id: string, text = "u"): CoreMessage {
  return {
    id,
    role: "user",
    contentType: "text",
    text: `${text}-${id} ` + "x".repeat(200),
  };
}

function toolCall(
  id: string,
  callId: string,
  opts: Partial<BiliMessage> = {},
): BiliMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "run_command",
    toolCallId: callId,
    text: `call-${callId}`,
    ...opts,
  };
}

function toolResult(id: string, callId: string): CoreMessage {
  return {
    id,
    role: "user",
    contentType: "tool-result",
    toolName: "run_command",
    toolCallId: callId,
    text: `result-${callId} ` + "r".repeat(200),
  };
}

const config = (): Config => ({
  ...defaultConfig(150000),
  preserveRecentMessages: 0,
  preserveRecentTokens: 0,
  compress: {
    ...defaultConfig(150000).compress,
    minCompressRange: 1,
    minSummaryLength: 1,
  },
});

const countTokens = (t: string) => Math.ceil(t.length / 4);

describe("issue #7913: Gemini thoughtSignature carriers as turn-integrity anchors", () => {
  it("keeps parallel functionCall turn intact across protected-zone carving and coreToGoogle", () => {
    const body: GoogleRequestBody = {
      contents: [
        { role: "user", parts: [{ text: "start " + "a".repeat(200) }] },
        {
          role: "model",
          parts: [{ text: "earlier reply " + "b".repeat(200) }],
        },
        { role: "user", parts: [{ text: "next task " + "c".repeat(200) }] },
        {
          role: "model",
          parts: [
            {
              functionCall: {
                name: "read_file",
                args: { path: "a.ts" },
                id: "call_1",
              },
              thoughtSignature: "sig-turn-1",
            },
            {
              functionCall: {
                name: "run_command",
                args: { cmd: "ls" },
                id: "call_2",
              },
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "read_file",
                response: { content: "x".repeat(300) },
                id: "call_1",
              },
            },
            {
              functionResponse: {
                name: "run_command",
                response: { output: "y".repeat(300) },
                id: "call_2",
              },
            },
          ],
        },
        { role: "user", parts: [{ text: "continue" }] },
      ],
    };

    const { msgs } = googleToCore(body);
    const call1 = msgs.find(
      (m) => m.contentType === "tool-call" && m.toolName === "read_file",
    )!;
    const call2 = msgs.find(
      (m) => m.contentType === "tool-call" && m.toolName === "run_command",
    )!;
    const res1 = msgs.find(
      (m) =>
        m.contentType === "tool-result" && m.toolCallId === call1.toolCallId,
    )!;
    const res2 = msgs.find(
      (m) =>
        m.contentType === "tool-result" && m.toolCallId === call2.toolCallId,
    )!;

    const core = createCore();
    const out = core.processTurn({
      messages: msgs,
      state: createInitialState(),
      config: config(),
      tokenCount: countTokens,
    });
    const refs = out.state.messageRefs.byRaw;
    // Protected zone covers only the unsigned sibling call + its result.
    const protectedRefs = new Set([refs[call2.id!]!, refs[res2.id!]!]);

    const res = core.applyCompression({
      state: out.state,
      messages: msgs,
      config: config(),
      protectedMessageIds: protectedRefs,
      ranges: [
        {
          startRef: refs[msgs[0]!.id!]!,
          endRef: refs[res2.id!]!,
          summary: "s".repeat(400),
        },
      ],
    });

    const block = res.state.blocks.find((b) => b.active);
    assert.ok(
      block,
      "block created for earlier messages before the split turn",
    );
    for (const id of [call1.id!, call2.id!, res1.id!, res2.id!]) {
      assert.ok(
        !block.effectiveMessageIds.includes(id),
        `${id} must not fold when parallel turn is carved by protected zone`,
      );
    }
    assert.ok(
      res.result.warnings.some((w) => /turn/.test(w)),
      JSON.stringify(res.result.warnings),
    );

    const view = core.processTurn({
      messages: msgs,
      state: res.state,
      config: config(),
      tokenCount: countTokens,
    });
    const rebuilt = coreToGoogle(view.messages);
    const modelCalls = rebuilt.flatMap((c) =>
      c.role === "model" ? c.parts.filter((p) => "functionCall" in p) : [],
    );
    assert.equal(modelCalls.length, 2);
    assert.equal(modelCalls[0]!.thoughtSignature, "sig-turn-1");
    assert.equal(
      (modelCalls[1]!.functionCall as { name?: string }).name,
      "run_command",
    );
  });

  it("withdraws split parallel turn when signed first call folds and unsigned sibling stays", () => {
    const msgs: BiliMessage[] = [
      user("u1"),
      toolCall("c1", "call_1", { googleThoughtSignature: "sig-1" }),
      toolCall("c2", "call_2"),
      toolResult("r1", "call_1"),
      toolResult("r2", "call_2"),
      user("u2"),
    ];
    const res = computeIntegrityWithdrawals(msgs, new Set(["c1", "r1"]));
    assert.equal(res.splitTurnCount, 1);
    assert.deepEqual(res.withdrawn, new Set(["c1", "c2", "r1", "r2"]));
  });

  it("allows folding unsigned sibling call+result while keeping signed first call visible", () => {
    const msgs: BiliMessage[] = [
      user("u1"),
      toolCall("c1", "call_1", { googleThoughtSignature: "sig-1" }),
      toolCall("c2", "call_2"),
      toolResult("r1", "call_1"),
      toolResult("r2", "call_2"),
      user("u2"),
    ];
    const res = computeIntegrityWithdrawals(msgs, new Set(["c2", "r2"]));
    assert.equal(res.splitTurnCount, 0);
    assert.equal(res.withdrawn.size, 0);
  });

  it("allows folding the whole parallel turn together", () => {
    const msgs: BiliMessage[] = [
      user("u1"),
      toolCall("c1", "call_1", { googleThoughtSignature: "sig-1" }),
      toolCall("c2", "call_2"),
      toolResult("r1", "call_1"),
      toolResult("r2", "call_2"),
      user("u2"),
    ];
    const res = computeIntegrityWithdrawals(
      msgs,
      new Set(["c1", "c2", "r1", "r2"]),
    );
    assert.equal(res.splitTurnCount, 0);
    assert.equal(res.withdrawn.size, 0);
  });

  it("treats signed assistant text as a turn-integrity anchor for its following unsigned call", () => {
    const signedText: BiliMessage = {
      id: "t1",
      role: "assistant",
      contentType: "text",
      text: "",
      googleThoughtSignature: "sig-standalone",
      rawGoogleParts: [{ thoughtSignature: "sig-standalone" }],
    };
    const msgs: BiliMessage[] = [
      user("u1"),
      signedText,
      toolCall("c1", "call_1"),
      toolResult("r1", "call_1"),
      user("u2"),
    ];

    const split = computeIntegrityWithdrawals(msgs, new Set(["t1"]));
    assert.equal(split.splitTurnCount, 1);
    assert.deepEqual(split.withdrawn, new Set(["t1", "c1", "r1"]));

    const reverse = computeIntegrityWithdrawals(msgs, new Set(["c1", "r1"]));
    assert.equal(reverse.splitTurnCount, 0);
    assert.equal(reverse.withdrawn.size, 0);
  });

  it("falls back to rawGoogleParts[].thoughtSignature when googleThoughtSignature is absent", () => {
    const msgs: BiliMessage[] = [
      user("u1"),
      toolCall("c1", "call_1", {
        rawGoogleParts: [
          {
            functionCall: { name: "read_file", args: {} },
            thoughtSignature: "sig-raw",
          },
        ],
      }),
      toolCall("c2", "call_2"),
      toolResult("r1", "call_1"),
      toolResult("r2", "call_2"),
      user("u2"),
    ];
    const res = computeIntegrityWithdrawals(msgs, new Set(["c1", "r1"]));
    assert.equal(res.splitTurnCount, 1);
    assert.deepEqual(res.withdrawn, new Set(["c1", "c2", "r1", "r2"]));
  });

  it("honors #5531 invisibleIds when unsigned sibling call is already covered by an active block", () => {
    const msgs: BiliMessage[] = [
      user("u1"),
      toolCall("c1", "call_1", { googleThoughtSignature: "sig-1" }),
      toolCall("c2", "call_2"),
      toolResult("r1", "call_1"),
      toolResult("r2", "call_2"),
      user("u2"),
    ];
    const res = computeIntegrityWithdrawals(
      msgs,
      new Set(["c1", "r1"]),
      undefined,
      new Set(["c2", "r2"]),
    );
    assert.equal(res.splitTurnCount, 0);
    assert.equal(res.withdrawn.size, 0);
  });

  it("ignores non-assistant messages carrying a thoughtSignature field", () => {
    const signedUser: BiliMessage = {
      id: "u1",
      role: "user",
      contentType: "text",
      text: "hello",
      googleThoughtSignature: "sig-user",
      rawGoogleParts: [{ text: "hello", thoughtSignature: "sig-user" }],
    };
    const pre = buildIntegrityPre([signedUser]);
    assert.equal(pre.reasoningIds.has("u1"), false);
  });
});
