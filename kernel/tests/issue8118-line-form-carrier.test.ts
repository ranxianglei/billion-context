// #8118: line-form compress carriers of AGED folds retire to recall stubs.
//
// The current compress contract sends each batch as ONE plain string
// ("m00150–m00220 topic" header lines + summary markdown). #336's stub pass
// cannot parse that shape (parseCallText only recovers a JSON-encoded content
// array), so every successful fold left its 1–16 KB full summary in the
// re-sent call args forever — measured 29 stale pairs ≈ 113 KB ≈ 51 K tokens
// (40 % of a 131 K token request) on a stuck production session, and the
// floor never dropped.
//
// These tests pin the retirement contract:
//  - only AGED exchanges retire (newest COMPRESS_EXCHANGE_KEEP_RECENT stay
//    full — the #4348 boundary, byte-identical);
//  - retirement needs an ACTIVE block for the entry's range (fail-safe:
//    no block / consumed block / unparseable entry → full text kept);
//  - the rewrite is deterministic (two independent renders byte-equal) and
//    idempotent (rendering already-retired text is a no-op);
//  - the header line survives verbatim; the body becomes the same 199-char
//    stub the JSON path uses, plus a recall pointer to the block id;
//  - the JSON-object shapes are untouched by the aged gate (#336 owns them);
//  - string arrays (the other line-form transport) retire per element;
//  - a retired carrier still parses through the canonical grammar (the
//    #3769 quote-recognition leg keeps working on retired text);
//  - surrogate-pair summaries never cut mid-pair (clampPrefix contract).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hideConsumedCompressCalls,
  LINE_CARRIER_RETIRE_MARKER,
} from "../src/hide-consumed.js";
import { parseCompressArgs } from "../src/parse-compress-input.js";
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
    ...overrides,
  };
}

const ref = (n: number): string => `m${String(n).padStart(5, "0")}`;

/** Line-form carrier text: the wire shape of the current compress contract. */
function lineCall(
  id: string,
  callId: string,
  content: string,
): CoreMessage {
  return {
    id,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: callId,
    text: JSON.stringify({ content }),
  };
}

/** A >200-char summary that is trivially distinguishable per carrier. */
function body(n: number, ch: string): string {
  return `summary for fold ${n} ` + ch.repeat(220);
}

function lineContent(n: number, ch: string): string {
  return `${ref((n - 1) * 50 + 1)}–${ref(n * 50)} topic ${n}\n${body(n, ch)}`;
}

const RETAIL_TAIL = `\u2026${LINE_CARRIER_RETIRE_MARKER} \u2014 full text in block `;

/** Build 5 line-form carriers + one active block each (ranges 1–50 … 201–250). */
function fiveCarrierFixture(): { state: CompressionState; calls: CoreMessage[] } {
  const state = createInitialState();
  const calls: CoreMessage[] = [];
  for (let i = 1; i <= 5; i++) {
    const callId = `call${i}`;
    calls.push(lineCall(`mc${i}`, callId, lineContent(i, "x")));
    state.blocks.push(
      block({
        blockId: `b${i}`,
        compressCallId: callId,
        startRef: ref((i - 1) * 50 + 1),
        endRef: ref(i * 50),
      }),
    );
  }
  return { state, calls };
}

test("aged line-form carriers retire to recall stubs; newest 3 stay full", () => {
  const { state, calls } = fiveCarrierFixture();

  const { messages } = hideConsumedCompressCalls(state, calls);

  assert.equal(messages.length, 5);
  // Newest 3 (call3–call5): byte-identical — the #4348 boundary holds.
  assert.equal(messages[2]!.text, calls[2]!.text);
  assert.equal(messages[3]!.text, calls[3]!.text);
  assert.equal(messages[4]!.text, calls[4]!.text);

  // Oldest 2 (call1, call2): header verbatim, body → 199-char stub + pointer.
  for (let i = 0; i < 2; i++) {
    const parsed = JSON.parse(messages[i]!.text!) as { content: string };
    assert.equal(typeof parsed.content, "string", "string shape preserved");
    const expected = `${ref(i * 50 + 1)}–${ref((i + 1) * 50)} topic ${i + 1}\n` +
      `${body(i + 1, "x").slice(0, 199)}${RETAIL_TAIL}b${i + 1} \u2014 recall via decompress or search_context)`;
    assert.equal(parsed.content, expected, `carrier ${i + 1}`);
  }
});

test("retirement is idempotent: rendering already-retired text is a no-op", () => {
  const { state, calls } = fiveCarrierFixture();
  const first = hideConsumedCompressCalls(state, calls);
  const second = hideConsumedCompressCalls(state, first.messages);
  for (let i = 0; i < calls.length; i++) {
    assert.equal(second.messages[i]!.text, first.messages[i]!.text);
  }
});

test("retirement is deterministic: independent renders are byte-equal", () => {
  const { state, calls } = fiveCarrierFixture();
  const a = hideConsumedCompressCalls(state, calls);
  const b = hideConsumedCompressCalls(state, calls);
  assert.deepEqual(
    a.messages.map((m) => m.text),
    b.messages.map((m) => m.text),
  );
});

test("carrier with no usable active block keeps its full text (fail-safe)", () => {
  const { state, calls } = fiveCarrierFixture();
  state.blocks.splice(0, 1); // b1 gone: call1 is an orphan now
  // call2 still owns b2 (active, by call id) but its entry cites a range no
  // block covers: nothing to anchor a recall pointer to → keep full.
  calls[1] = lineCall(
    "mc2",
    "call2",
    `${ref(901)}–${ref(950)} topic 2\n${body(2, "x")}`,
  );

  const { messages } = hideConsumedCompressCalls(state, calls);

  assert.equal(messages.length, 5);
  // call1: orphan (no block at all) → full text kept.
  assert.equal(messages[0]!.text, calls[0]!.text);
  // call2: block by call id, range matches nothing → full text kept.
  assert.equal(messages[1]!.text, calls[1]!.text);
  // call3–call5: active blocks → newest-3 exemption keeps them full too.
  for (let i = 2; i < 5; i++) assert.equal(messages[i]!.text, calls[i]!.text);
});

test("multi-range batch call retires each entry with its own block pointer", () => {
  const state = createInitialState();
  // 6 exchanges: the three OLDEST are the ones under test, the three
  // newest are short-body dummies (they hold the exemption window).
  const mk = (id: string, callId: string, content: string): CoreMessage =>
    lineCall(id, callId, content);
  const callA = mk("ma", "callA", `${ref(1)}–${ref(50)} range A\n${body(10, "a")}`);
  const callB = mk("mb", "callB", `${ref(51)}–${ref(100)} range B\n${body(11, "b")}`);
  const callC = mk(
    "mc",
    "callC",
    `${ref(101)}–${ref(150)} batch one\n${body(12, "c")}\n` +
      `${ref(151)}–${ref(200)} batch two\n${body(13, "d")}`,
  );
  const calls: CoreMessage[] = [callA, callB, callC];
  for (let i = 0; i < 3; i++) {
    calls.push(
      mk(`md${i}`, `dummy${i}`, `${ref(300 + i)}–${ref(301 + i)} tiny\nshort`),
    );
  }
  const mkBlock = (
    id: string,
    callId: string,
    s: number,
    e: number,
  ): void => {
    state.blocks.push(
      block({ blockId: id, compressCallId: callId, startRef: ref(s), endRef: ref(e) }),
    );
  };
  mkBlock("b124", "callA", 1, 50);
  mkBlock("b125", "callB", 51, 100);
  mkBlock("b126", "callC", 101, 150);
  mkBlock("b127", "callC", 151, 200);

  const { messages } = hideConsumedCompressCalls(state, calls);

  const a = JSON.parse(messages[0]!.text!) as { content: string };
  assert.ok(a.content.includes(`${RETAIL_TAIL}b124 \u2014`));
  assert.ok(a.content.startsWith(`${ref(1)}–${ref(50)} range A\n`));

  const c = JSON.parse(messages[2]!.text!) as { content: string };
  const entries = c.content.split(`\n${ref(151)}–`);
  assert.equal(entries.length, 2, "both entries survived the split");
  assert.ok(entries[0]!.includes(`${RETAIL_TAIL}b126 \u2014`));
  assert.ok(entries[1]!.includes(`${RETAIL_TAIL}b127 \u2014`));
  // Newest 3 dummies untouched.
  for (let i = 3; i < 6; i++) assert.equal(messages[i]!.text, calls[i]!.text);
});

test("a retired carrier still parses through the canonical grammar (#3769 quote recognition)", () => {
  const { state, calls } = fiveCarrierFixture();
  const { messages } = hideConsumedCompressCalls(state, calls);

  const { ranges } = parseCompressArgs(messages[0]!.text!);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0]!.startRef, ref(1));
  assert.equal(ranges[0]!.endRef, ref(50));
  // The stubbed summary is non-empty, so the entry validates as before.
  assert.ok(ranges[0]!.summary.length > 50);
  assert.ok(ranges[0]!.summary.includes(LINE_CARRIER_RETIRE_MARKER));
});

test("string-array content (the other line-form transport) retires per element", () => {
  const state = createInitialState();
  const calls: CoreMessage[] = [];
  // 4 exchanges: oldest under test, 3 newest hold the window.
  const entry = (n: number, ch: string): string =>
    `${ref((n - 1) * 10 + 1)}–${ref(n * 10)} t${n}\n${body(n, ch)}`;
  calls.push({
    id: "m1",
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: "call1",
    // A REAL JSON array (not a stringified one): the other line-form transport.
    text: JSON.stringify({ content: [entry(1, "a"), entry(2, "b")] }),
  });
  state.blocks.push(
    block({ blockId: "b1", compressCallId: "call1", startRef: ref(1), endRef: ref(10) }),
    block({ blockId: "b2", compressCallId: "call1", startRef: ref(11), endRef: ref(20) }),
  );
  for (let i = 1; i <= 3; i++) {
    calls.push(lineCall(`m${i + 1}`, `d${i}`, `${ref(100 + i)}–${ref(101 + i)} s\nshort`));
  }

  const { messages } = hideConsumedCompressCalls(state, calls);

  const parsed = JSON.parse(messages[0]!.text!) as { content: string[] };
  assert.ok(Array.isArray(parsed.content));
  assert.equal(parsed.content.length, 2);
  assert.ok(parsed.content[0]!.includes(`${RETAIL_TAIL}b1 \u2014`));
  assert.ok(parsed.content[1]!.includes(`${RETAIL_TAIL}b2 \u2014`));
  assert.ok(parsed.content[0]!.startsWith(`${ref(1)}–${ref(10)} t1\n`));
});

test("JSON-object content is NOT retired by the aged gate (#336 path owns it, unchanged)", () => {
  const state = createInitialState();
  const long = "y".repeat(4000);
  const calls: CoreMessage[] = [];
  // 4 exchanges so call1 is aged.
  calls.push({
    id: "m1",
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: "call1",
    // A REAL JSON object array (not a stringified one): the #336 shape.
    text: JSON.stringify({
      content: [{ startId: ref(1), endId: ref(50), summary: long }],
    }),
  });
  state.blocks.push(
    block({ blockId: "b1", compressCallId: "call1", startRef: ref(1), endRef: ref(50) }),
  );
  for (let i = 1; i <= 3; i++) {
    calls.push(lineCall(`m${i + 1}`, `d${i}`, `${ref(100 + i)}–${ref(101 + i)} s\nshort`));
  }

  const { messages } = hideConsumedCompressCalls(state, calls);

  const content = (JSON.parse(messages[0]!.text!) as { content: unknown[] })
    .content;
  assert.equal(content.length, 1);
  const e = content[0]! as { summary?: string };
  assert.equal(e.summary?.length, 200, "existing #336 stub shape");
  assert.ok(e.summary?.endsWith("\u2026"));
  assert.ok(!e.summary?.includes(LINE_CARRIER_RETIRE_MARKER), "no marker");
});

test("headerless prologue is kept verbatim while the entry after it retires", () => {
  const state = createInitialState();
  const calls: CoreMessage[] = [];
  calls.push(
    lineCall(
      "m1",
      "call1",
      `preamble note about this batch\n${ref(1)}–${ref(50)} t1\n${body(1, "p")}`,
    ),
  );
  state.blocks.push(
    block({ blockId: "b1", compressCallId: "call1", startRef: ref(1), endRef: ref(50) }),
  );
  for (let i = 1; i <= 3; i++) {
    calls.push(lineCall(`m${i + 1}`, `d${i}`, `${ref(100 + i)}–${ref(101 + i)} s\nshort`));
  }

  const { messages } = hideConsumedCompressCalls(state, calls);

  const content = (JSON.parse(messages[0]!.text!) as { content: string })
    .content;
  assert.ok(content.startsWith(`preamble note about this batch\n`));
  assert.ok(content.includes(`${RETAIL_TAIL}b1 \u2014`));
});

test("short bodies (≤200 chars) are never retired", () => {
  const { state, calls } = fiveCarrierFixture();
  // call1 gets a short body: even aged with an active block, it stays full.
  calls[0] = lineCall(
    "mc1",
    "call1",
    `${ref(1)}–${ref(50)} topic 1\njust a short summary`,
  );

  const { messages } = hideConsumedCompressCalls(state, calls);

  assert.equal(messages[0]!.text, calls[0]!.text);
  // call2 still retires (its body is long).
  assert.ok(messages[1]!.text!.includes(LINE_CARRIER_RETIRE_MARKER));
});

test("surrogate-pair summaries never cut mid-pair (clampPrefix contract)", () => {
  const state = createInitialState();
  // 🧪 (U+1F9EA) straddles the 199-char cut: chars 198–199 are the pair.
  const summary = "a".repeat(198) + "\u{1F9EA}" + "b".repeat(50);
  const calls: CoreMessage[] = [];
  calls.push(
    lineCall("m1", "call1", `${ref(1)}–${ref(50)} emoji\n${summary}`),
  );
  state.blocks.push(
    block({ blockId: "b1", compressCallId: "call1", startRef: ref(1), endRef: ref(50) }),
  );
  for (let i = 1; i <= 3; i++) {
    calls.push(lineCall(`m${i + 1}`, `d${i}`, `${ref(100 + i)}–${ref(101 + i)} s\nshort`));
  }

  const { messages } = hideConsumedCompressCalls(state, calls);

  const content = (JSON.parse(messages[0]!.text!) as { content: string }).content;
  assert.ok(content.includes(LINE_CARRIER_RETIRE_MARKER));
  const stub = content.slice(content.indexOf("\n") + 1, content.indexOf(RETAIL_TAIL));
  assert.ok(stub.length <= 199, `stub is ${stub.length} chars`);
  // No lone surrogates anywhere in the rewritten text.
  assert.doesNotMatch(
    messages[0]!.text!,
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
  );
});
