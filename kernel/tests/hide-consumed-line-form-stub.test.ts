// #8118: the current wire shape for compress calls is a single plain-string
// content ("m00150–m00220 topic\n<summary>"), which the JSON-array parser
// (parseCallText) cannot see — so the #336 stub never applied and every
// successful fold left a full-arg pair on the wire forever (measured ~40% of a
// long session's outbound context). These tests pin the line-form carrier
// retirement: aged exchanges (all but the newest COMPRESS_EXCHANGE_KEEP_RECENT)
// get their summary bodies stubbed to a 200-char prefix plus a recall pointer
// naming the REAL block id; the newest keep their full args; the rewrite is
// idempotent (byte-stable across turns); and the stub stays inside the #2749
// structural band (199/200 chars ending in U+2026) so the host's
// stub-resubmission guard harvests it.
//
// Note on refs: a line-form call's ranges are normalized by the kernel
// (m1 → m00001) before the block is created, so the block's startRef/endRef are
// the NORMALIZED form. The tests mirror that: the call writes short refs
// (m1–m2) and the blocks carry the normalized refs (m00001–m00002) — the range
// keys only line up when both sides use the same form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { createInitialState } from "../src/state.js";
import type {
  CompressionBlock,
  CompressionState,
  CoreMessage,
} from "../src/types.js";

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b0",
    runId: "r0",
    tier: 1,
    summary: "summary",
    directMessageIds: [],
    effectiveMessageIds: [],
    directBlockIds: [],
    createdAt: 1000,
    survivedCount: 0,
    generation: "young",
    active: true,
    compressedTokens: 0,
    ...overrides,
  };
}

/** A compress tool-call whose args are the CURRENT line form: a single plain
 *  string content "mX–mY topic\n<summary>" (short refs, as the model writes). */
function lineCall(
  toolCallId: string,
  startRef: string,
  endRef: string,
  topic: string,
  summary: string,
  id: string,
): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId,
    text: JSON.stringify({ content: `${startRef}\u2013${endRef} ${topic}\n${summary}` }),
  };
}

function contentOf(message: CoreMessage): string {
  return (JSON.parse(message.text ?? "") as { content: string }).content;
}

/** body = the content after the header line (the summary, possibly stubbed). */
function bodyOf(content: string): string {
  return content.slice(content.indexOf("\n") + 1);
}

const LONG = "x".repeat(5000);

// Four active blocks, one per call, carrying the NORMALIZED refs the kernel
// records for a line-form fold. call1..call4 in order ⇒ call1 is the only aged
// exchange (newest 3 = call2..call4).
function fourCallState(): CompressionState {
  return {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", compressCallId: "call1", startRef: "m00001", endRef: "m00002", summary: LONG }),
      block({ blockId: "b2", compressCallId: "call2", startRef: "m00003", endRef: "m00004", summary: LONG }),
      block({ blockId: "b3", compressCallId: "call3", startRef: "m00005", endRef: "m00006", summary: LONG }),
      block({ blockId: "b4", compressCallId: "call4", startRef: "m00007", endRef: "m00008", summary: LONG }),
    ],
  };
}

function fourCalls(): CoreMessage[] {
  return [
    lineCall("call1", "m1", "m2", "T1", LONG, "mc1"),
    lineCall("call2", "m3", "m4", "T2", LONG, "mc2"),
    lineCall("call3", "m5", "m6", "T3", LONG, "mc3"),
    lineCall("call4", "m7", "m8", "T4", LONG, "mc4"),
  ];
}

test("aged line-form call is stubbed with a real block-id pointer; the newest 3 keep full args", () => {
  const { messages: out } = hideConsumedCompressCalls(fourCallState(), fourCalls());

  // call1 is the only aged exchange → stubbed.
  const c1 = out.find((m) => m.toolCallId === "call1")!;
  assert.ok(c1, "aged call kept visible");
  const content1 = contentOf(c1);
  assert.ok(content1.startsWith("m1\u2013m2 T1\n"), content1.slice(0, 40));
  const stub1 = bodyOf(content1);
  assert.ok(
    stub1.length === 199 || stub1.length === 200,
    `stub length ${stub1.length} must sit in the #2749 band`,
  );
  assert.ok(stub1.endsWith("\u2026"), "stub ends in U+2026");
  assert.ok(stub1.startsWith("xxxx"), "stub keeps the summary prefix");
  assert.ok(
    stub1.includes("(full summary in block b1 \u2014 decompress b1)"),
    `pointer must name the real block id: ${stub1}`,
  );

  // call2..call4 are the newest 3 → full args, no pointer.
  for (const [id, topic, start, end] of [
    ["call2", "T2", "m3", "m4"],
    ["call3", "T3", "m5", "m6"],
    ["call4", "T4", "m7", "m8"],
  ] as const) {
    const c = out.find((m) => m.toolCallId === id)!;
    const content = contentOf(c);
    assert.ok(content.startsWith(`${start}\u2013${end} ${topic}\n`), content.slice(0, 40));
    assert.ok(content.endsWith(LONG), `${id} keeps its full summary`);
    assert.ok(!content.includes("full summary in block"), `${id} must not be stubbed`);
  }
});

test("line-form stub is idempotent: byte-stable across turns once aged", () => {
  const state = fourCallState();
  const first = hideConsumedCompressCalls(state, fourCalls()).messages;
  const stubbedOnce = first.find((m) => m.toolCallId === "call1")!.text!;
  // A later turn re-sends the (now stubbed) view; the rewrite must be a no-op.
  const second = hideConsumedCompressCalls(state, first).messages;
  const stubbedTwice = second.find((m) => m.toolCallId === "call1")!.text!;
  assert.equal(stubbedTwice, stubbedOnce, "line-form stub is byte-stable across turns");
});

test("line-form entry whose range maps to no active block gets a bare 200-char stub (no pointer, no phantom ref)", () => {
  // No blocks at all: call1 is an orphan (kept, no fold pending) and aged →
  // stubbed, but with no active block to point at → bare stub, no pointer.
  const state = createInitialState();
  const messages: CoreMessage[] = [
    lineCall("call1", "m1", "m2", "T1", LONG, "mc1"),
    lineCall("callA", "m9", "m10", "TA", "short", "mcA"),
    lineCall("callB", "m11", "m12", "TB", "short", "mcB"),
    lineCall("callC", "m13", "m14", "TC", "short", "mcC"),
  ];

  const { messages: out } = hideConsumedCompressCalls(state, messages);
  const c1 = out.find((m) => m.toolCallId === "call1")!;
  const stub1 = bodyOf(contentOf(c1));
  assert.ok(
    stub1.length === 199 || stub1.length === 200,
    `stub length ${stub1.length}`,
  );
  assert.ok(stub1.endsWith("\u2026"));
  assert.ok(stub1.startsWith("xxxx"));
  assert.ok(
    !stub1.includes("full summary in block"),
    "no pointer when the range maps to no active block (no phantom ref)",
  );
});

test("aged line-form call drops entries whose range is no longer live (consistent with the JSON-array rewrite)", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      // call1 created two blocks; b1 is active, b5 was consumed.
      block({ blockId: "b1", compressCallId: "call1", active: true, startRef: "m00001", endRef: "m00002", summary: LONG }),
      block({ blockId: "b5", compressCallId: "call1", active: false, startRef: "m00008", endRef: "m00009", summary: LONG }),
      block({ blockId: "b2", compressCallId: "call2", startRef: "m00003", endRef: "m00004", summary: LONG }),
      block({ blockId: "b3", compressCallId: "call3", startRef: "m00005", endRef: "m00006", summary: LONG }),
      block({ blockId: "b4", compressCallId: "call4", startRef: "m00007", endRef: "m00008", summary: LONG }),
    ],
  };
  const call1Text = JSON.stringify({
    content: `m1\u2013m2 T1\n${LONG}\nm8\u2013m9 T5\n${LONG}`,
  });
  const messages: CoreMessage[] = [
    { ...lineCall("call1", "m1", "m2", "T1", LONG, "mc1"), text: call1Text },
    lineCall("call2", "m3", "m4", "T2", LONG, "mc2"),
    lineCall("call3", "m5", "m6", "T3", LONG, "mc3"),
    lineCall("call4", "m7", "m8", "T4", LONG, "mc4"),
  ];

  const { messages: out } = hideConsumedCompressCalls(state, messages);
  const c1 = out.find((m) => m.toolCallId === "call1")!;
  const content1 = contentOf(c1);
  // The consumed range (m8–m9) is dropped; only the live range (m1–m2) remains.
  assert.ok(content1.startsWith("m1\u2013m2 T1\n"), content1.slice(0, 40));
  assert.ok(!content1.includes("m8\u2013m9"), "consumed range entry dropped");
  const stub1 = bodyOf(content1);
  assert.ok(stub1.includes("(full summary in block b1 \u2014 decompress b1)"), stub1);
});

test("a non-aged (newest) line-form call is left byte-identical, even with a long summary", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", compressCallId: "call1", startRef: "m00001", endRef: "m00002", summary: LONG }),
    ],
  };
  // A single call is the newest 1 → never aged → full args, byte-identical.
  const call = lineCall("call1", "m1", "m2", "T1", LONG, "mc1");
  const { messages: out } = hideConsumedCompressCalls(state, [call]);
  assert.equal(out[0]!.text, call.text, "newest line-form call is byte-identical");
});

test("the JSON-array form is untouched by the line-form change (still stubs immediately, no age gate)", () => {
  const state: CompressionState = {
    ...createInitialState(),
    blocks: [
      block({ blockId: "b1", compressCallId: "call1", startRef: "m1", endRef: "m2", summary: LONG }),
    ],
  };
  const callText = JSON.stringify({
    content: [{ startId: "m1", endId: "m2", topic: "T", summary: LONG }],
  });
  const { messages } = hideConsumedCompressCalls(state, [
    {
      id: "mc1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "compress",
      toolCallId: "call1",
      text: callText,
    },
  ]);
  const content = JSON.parse(messages[0]!.text ?? "") as {
    content: { summary: string }[];
  };
  assert.equal(content.content[0]!.summary.length, 200);
  assert.ok(content.content[0]!.summary.endsWith("\u2026"));
});
