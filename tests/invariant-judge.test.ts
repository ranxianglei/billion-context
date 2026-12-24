// #3842 — I1/I2 outbound-invariant judge: unit-level proof of the decision logic.
// Positive fixtures pin the exemption list at zero false positives; negative
// controls prove the judge goes red on the within-request rewrite/drop/reorder/
// insert shapes (#3676/#3769 family) and on fold-boundary drift (I2).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { judgeInboundOutbound, maybeRunInvariantJudge, maybeJudgeContinuity, _setInvariantJudgeForTest, activeBlockCoveredIds, type JudgeVerdict } from "../src/invariant-judge.js";
import { setLogCapture } from "../src/logger.js";
import { createInitialState, type CompressionBlock } from "acp-kernel";

let n = 0;
function mk(role: CoreMessage["role"], contentType: CoreMessage["contentType"], text?: string, extra: Partial<CoreMessage> = {}): CoreMessage {
  n++;
  return { id: `m${String(n).padStart(5, "0")}`, role, contentType, ...(text !== undefined ? { text } : {}), ...extra };
}
const TAG = "\x3cacp tokens=\"2\" type=\"text\"\x3em00001\x3c/acp\x3e";
function tagged(t: string): string { return `${t}\n${TAG}`; }

test("I1 identity: entry == exit passes", () => {
  const a = [mk("user", "text", "hello"), mk("assistant", "text", "hi there")];
  const v = judgeInboundOutbound(a, a);
  assert.equal(v.ok, true);
  assert.equal(v.matched, 2);
});

test("I1 render tags added on exit are normalized away (no false positive)", () => {
  const entry = [mk("user", "text", "hello"), mk("assistant", "text", "hi there")];
  const exit = [mk("user", "text", "hello"), mk("assistant", "text", tagged("hi there"))];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("I1 tail append (this turn's new message) is allowed", () => {
  const entry = [mk("user", "text", "hello"), mk("assistant", "text", "hi")];
  const exit = [...entry, mk("user", "text", "follow-up question")];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("I1 trailing chain-checkpoint carrier is exempt", () => {
  const entry = [mk("user", "text", "hello"), mk("assistant", "text", "hi")];
  const exit = [...entry, mk("user", "text", "\x3cbili-chain \"abc\"/>\x3c/bili-chain>")];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("I1 policy reasoning drop is exempt", () => {
  const entry = [mk("user", "text", "q"), mk("assistant", "reasoning", "thinking..."), mk("assistant", "text", "a")];
  const exit = [mk("user", "text", "q"), mk("assistant", "text", "a")];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("a __acp_crush tool-result is a rewrite again — crush removed from the kernel", () => {
  const entry = [mk("user", "text", "run"), mk("tool", "tool-result", "[{\"a\":1},{\"a\":2},{\"a\":3}]"), mk("assistant", "text", "done")];
  const crushed = JSON.stringify({ __acp_crush: "rows", rows: 3, const: { a: 1 }, items: [] });
  const exit = [mk("user", "text", "run"), mk("tool", "tool-result", crushed), mk("assistant", "text", "done")];
  // The deterministic-crush exemption was removed with the feature: the
  // envelope no longer decodes to a legal diff, so the judge flags it.
  assert.equal(judgeInboundOutbound(entry, exit).ok, false);
});

test("I1 tool-call id re-mint with identical content does not false-positive (#2821)", () => {
  const entry = [mk("assistant", "tool-call", "{\"cmd\":\"ls\"}", { toolName: "bash", toolCallId: "call_1" })];
  const exit = [mk("assistant", "tool-call", "{\"cmd\":\"ls\"}", { toolName: "bash", toolCallId: "call_REMINTED" })];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("NEG mid-history rewrite (stable assistant text altered) -> red", () => {
  const entry = [mk("user", "text", "hello"), mk("assistant", "text", "the answer is 42"), mk("user", "text", "thanks")];
  const exit = [mk("user", "text", "hello"), mk("assistant", "text", "the answer is 43"), mk("user", "text", "thanks")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"));
});

test("NEG mid-history drop (stable message vanished, no fold) -> red", () => {
  const entry = [mk("user", "text", "one"), mk("assistant", "text", "two"), mk("user", "text", "three")];
  const exit = [mk("user", "text", "one"), mk("user", "text", "three")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-drop" || x.kind === "mid-history-rewrite"));
});

test("NEG reorder (stable messages out of order) -> red", () => {
  const entry = [mk("user", "text", "A"), mk("assistant", "text", "B"), mk("user", "text", "C")];
  const exit = [mk("user", "text", "A"), mk("user", "text", "C"), mk("assistant", "text", "B")];
  assert.equal(judgeInboundOutbound(entry, exit).ok, false);
});

test("NEG mid-insertion (non-carrier element lands before a stable match) -> red", () => {
  const entry = [mk("user", "text", "A"), mk("assistant", "text", "B")];
  const exit = [mk("user", "text", "A"), mk("system", "text", "INJECTED MIDDLE"), mk("assistant", "text", "B")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-insertion"));
});

test("I2 fold: frozen prefix intact, folded region replaced by summary carrier -> green", () => {
  const entry = [
    mk("user", "text", "preamble"),
    mk("assistant", "text", "old-1"),
    mk("user", "text", "old-2"),
    mk("assistant", "text", "old-3"),
  ];
  const exit = [
    mk("user", "text", "preamble"),
    mk("user", "text", "[Compressed conversation section]\nold stuff summarized", { summaryOfBlockId: "b5" }),
    mk("user", "text", "new question"),
  ];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true);
  assert.equal(v.folded, true);
  assert.equal(v.foldStart, 1);
});

test("I2 fold boundary drift: frozen-prefix element altered before the summary -> red", () => {
  const entry = [
    mk("user", "text", "preamble"),
    mk("assistant", "text", "old-1"),
    mk("user", "text", "old-2"),
  ];
  const exit = [
    mk("user", "text", "PREAMBLE MUTATED"),
    mk("user", "text", "[Compressed conversation section]", { summaryOfBlockId: "b5" }),
  ];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.equal(v.folded, true);
});

test("I1 stateful-host echo: inbound acp_summary carrier matches its twin (entry==exit) -> green", () => {
  const a = [
    mk("user", "text", "hello"),
    mk("user", "text", "[Compressed conversation section]\nold stuff", { summaryOfBlockId: "b3" }),
    mk("assistant", "text", "still here"),
  ];
  const v = judgeInboundOutbound(a, a);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
});

test("I1 stateful-host echo: inbound chain-checkpoint carrier matches its twin -> green", () => {
  const a = [
    mk("user", "text", "hello"),
    mk("user", "text", "\x3cbili-chain \"abc\"/>\x3c/bili-chain>"),
    mk("assistant", "text", "hi"),
  ];
  const v = judgeInboundOutbound(a, a);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
});

test("I1 five consecutive injected carriers before the next stable match stay exempt (gap counts non-carriers)", () => {
  const ck = (t: string) => mk("user", "text", t);
  const entry = [mk("user", "text", "A"), mk("assistant", "text", "B")];
  const exit = [
    entry[0]!,
    ck("\x3cbili-chain \"c1\"/>\x3c/bili-chain>"),
    ck("\x3cbili-chain \"c2\"/>\x3c/bili-chain>"),
    ck("\x3cbili-chain \"c3\"/>\x3c/bili-chain>"),
    ck("\x3cbili-chain \"c4\"/>\x3c/bili-chain>"),
    ck("\x3cbili-chain \"c5\"/>\x3c/bili-chain>"),
    entry[1]!,
  ];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
});

test("carrier text drift in place stays green: inbound elements at/after the fold point live in bili's owned render region (host edits to persisted summaries are normalized by the canonical re-render, so they are not attributable to the host)", () => {
  const entry = [
    mk("user", "text", "hello"),
    mk("user", "text", "[Compressed conversation section]\nold stuff", { summaryOfBlockId: "b3" }),
  ];
  const exit = [
    mk("user", "text", "hello"),
    mk("user", "text", "[Compressed conversation section]\nDIFFERENT CONTENT", { summaryOfBlockId: "b3" }),
  ];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.folded, true);
  assert.equal(v.matched, 1);
});

// --- #3938 (PR-A): exemption ledger, default-arm wiring, loop continuity ----

test("exemption ledger rides every verdict (carrier/reasoning/ccr volumes)", () => {
  const entry = [mk("user", "text", "q"), mk("assistant", "reasoning", "thinking..."), mk("assistant", "text", "a")];
  const exit = [entry[0]!, entry[2]!, mk("user", "text", "\x3cbili-chain \"x\"/\x3e/bili-chain\x3e")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true);
  assert.equal(v.exempt?.carrier, 1);
  assert.equal(v.exempt?.reasoning, 0);
  assert.ok(!(v.exempt && "crush" in v.exempt), "no crush bucket left in the ledger");
});

test("exemption-overflow: exempt volume beyond the cap is itself a violation (#3842 count-bounded list)", () => {
  const carriers = Array.from({ length: 130 }, () => mk("user", "text", "\x3cbili-chain \"x\"/\x3e/bili-chain\x3e"));
  const v = judgeInboundOutbound([], carriers);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "exemption-overflow"));
  assert.equal(v.exempt?.carrier, 130);
  const raised = judgeInboundOutbound([], carriers, { maxExempt: 200 });
  assert.equal(raised.ok, true);
});

test("steady folded traffic stays far under the default cap (128)", () => {
  const history = Array.from({ length: 30 }, (_, i) => mk(i % 2 === 0 ? "user" : "assistant", "text", `turn ${i}`));
  const exit = [mk("user", "text", "[Compressed conversation section] folded"), ...history.slice(-4)];
  const v = judgeInboundOutbound(history, exit);
  assert.ok(v.folded);
  assert.ok((v.exempt?.carrier ?? 0) <= 2, JSON.stringify(v.exempt));
});

test("default-armed wiring: violations log at warn via the tee logger; BILI_INVARIANT_JUDGE=0 disarms", () => {
  const lines: Array<[string, string]> = [];
  setLogCapture((level, msg) => lines.push([level, msg]));
  const entry = [mk("user", "text", "hello"), mk("assistant", "text", "hi"), mk("user", "text", "q")];
  const body = JSON.stringify({ model: "m", messages: [
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi REWRITTEN BY DEFECT" },
    { role: "user", content: "q" },
  ] });
  try {
    maybeRunInvariantJudge({ originalMessages: entry, body, protocol: "openai", sessionId: "s-judge" });
    const hit = lines.find(([, m]) => m.includes("[invariant-judge"));
    assert.ok(hit, JSON.stringify(lines.slice(0, 3)));
    assert.equal(hit![0], "warn");
    assert.ok(hit![1].includes("s-judge"));
    assert.ok(hit![1].includes("mid-history-rewrite"));
    lines.length = 0;
    process.env.BILI_INVARIANT_JUDGE = "0";
    maybeRunInvariantJudge({ originalMessages: entry, body, protocol: "openai", sessionId: "s-judge" });
    assert.equal(lines.length, 0);
  } finally {
    delete process.env.BILI_INVARIANT_JUDGE;
    setLogCapture(null);
  }
});

test("loop continuity judge: prev-outbound -> next-outbound append is green, mid edit is red", () => {
  const seen: JudgeVerdict[] = [];
  _setInvariantJudgeForTest(true, (v) => seen.push(v));
  try {
    const prev = JSON.stringify({ model: "m", messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ] });
    const grow = JSON.stringify({ model: "m", messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
      { role: "user", content: "tool result + follow-up" },
    ] });
    maybeJudgeContinuity(prev, grow, "openai", "s-loop");
    assert.equal(seen.at(-1)?.ok, true);
    assert.equal(seen.at(-1)?.lane, "loop");
    const corrupt = JSON.stringify({ model: "m", messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi MUTATED MID-LOOP" },
      { role: "user", content: "tool result + follow-up" },
    ] });
    maybeJudgeContinuity(prev, corrupt, "openai", "s-loop");
    assert.equal(seen.at(-1)?.ok, false);
    assert.ok(seen.at(-1)!.violations.some((x) => x.kind === "mid-history-rewrite"));
  } finally {
    _setInvariantJudgeForTest(false);
  }
});

test("loop continuity judge: absent prev (clipped/oversized forensics) silently skips", () => {
  const seen: JudgeVerdict[] = [];
  _setInvariantJudgeForTest(true, (v) => seen.push(v));
  try {
    maybeJudgeContinuity(null, JSON.stringify({ messages: [] }), "openai", "s-loop");
    maybeJudgeContinuity(undefined, JSON.stringify({ messages: [] }), "openai", "s-loop");
    assert.equal(seen.length, 0);
  } finally {
    _setInvariantJudgeForTest(false);
  }
});

// #3938 PR-D closure (拍板①): the judge's normalization must cover the SAME
// echo-artifact shapes the outbound stream filters strip. Each family below
// appears in the ENTRY text only (the shape a client resent that the pipeline
// legitimately removed on the way out) — none of them may read as a rewrite.
test("PR-D closure: echo family shapes in entry vs filtered exit never flag", () => {
  const prose = "analysis of the cache seam";
  // exit models the REAL filter output per shape (stripAcpTags semantics);
  // e.g. a mangled open drops its tags but leaves the ref behind as residue,
  // and an isolated dead ref-close with no other echo evidence is kept
  // verbatim (#1760) — the judge must agree with the filter either way.
  const echoShapes: Array<[string, string, string]> = [
    ["case-drift (#1731)", `${prose}\n\x3cACP tokens="2" type="text"\x3em00420\x3c/ACP\x3e`, prose],
    ["typo-drift (#673)", `${prose}\n\x3cacip tokens="1"\x3em00420\x3c/acip\x3e`, prose],
    ["bare no-attrs (#1881)", `${prose}\n\x3cacp\x3em00420\x3c/acp\x3e`, prose],
    ["degenerate close (#2190)", `${prose}\n\x3cacp dir="req" tokens="2"\x3em00420\x3c/ap\x3e`, prose],
    ["self-closing (#2348)", `${prose}\n\x3cacp dir="req" tokens="2"/\x3e`, prose],
    ["mangled open (#2066)", `${prose}\n\x3cacp=1\x3em00420\x3c/acp\x3e`, `${prose}\nm00420`],
    ["forged marker line (#717)", `\u{1F52E} [ACP] compressed 3 messages (saved 1200 tokens)\n${prose}`, prose],
    ["chain carrier artifact (#1634)", `${prose}\n\x3cbili-chain "x"/>\x3c/bili-chain\x3e`, `${prose}\n\x3cbili-chain "x"/>\x3c/bili-chain\x3e`],
    ["dead ref-close (#2862)", `${prose} m00420\x3c/acp`, `${prose} m00420\x3c/acp`],
  ];
  for (const [family, entryText, exitText] of echoShapes) {
    const entry = [mk("user", "text", "hello"), mk("assistant", "text", entryText)];
    const exit = [mk("user", "text", "hello"), mk("assistant", "text", exitText)];
    const v = judgeInboundOutbound(entry, exit);
    assert.equal(v.ok, true, `${family} must not read as a rewrite`);
  }
});

test("PR-D closure: prose payload survives the normalization on BOTH sides (paired prose-wearing tags keep content)", () => {
  // A prose-wearing pair keeps its payload when stripped — entry and exit
  // carrying the SAME prose (with/without the tag bytes) must still match.
  const entry = [mk("user", "text", "hello"), mk("assistant", "text", "\x3cACP tokens='2'\x3ereal content\x3c/ACP\x3e")];
  const exit = [mk("user", "text", "hello"), mk("assistant", "text", "real content")];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("PR-D closure: a REAL mid-history rewrite still flags through the echo normalizer", () => {
  // The closure must not blind the judge: arbitrary prose change in the
  // middle of history is still a mid-history-rewrite violation.
  const entry = [mk("user", "text", "hello"), mk("assistant", "text", "original words"), mk("user", "text", "and then?")];
  const exit = [mk("user", "text", "hello"), mk("assistant", "text", "rewritten words \x3cACP tokens='1'\x3em00420\x3c/ACP\x3e"), mk("user", "text", "and then?")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"));
});

// --- #4186 G2/G3: CCR placeholder substitution + emergency-truncation twins --

const ccrPlaceholder = (ref: string, kind: string, tokens: string, title?: string): string =>
  `\u{1F4E6} [acp-stored #${ref} · ${kind} · ${tokens} tok]${title !== undefined ? ` \`${title}\`` : ""}\n   → acp_retrieve("${ref}") returns the full text`;

const truncatedTwin = (orig: string, keepPrefixChars = 40, keepSuffixChars = 40): string =>
  `${orig.slice(0, keepPrefixChars)}\n\n...[truncated for context space] — original ~999 tokens]...\n\n${orig.slice(orig.length - keepSuffixChars)}`;

test("I1 CCR-stored tool result: canonical placeholder on exit matches the client's full-text twin (#4186 G2)", () => {
  const fullText = "total 8\n" + "Fuzz 4-0: pipeline clean, suite green, regions stable, deltas recorded. ".repeat(50);
  const entry = [
    mk("user", "text", "run"),
    mk("tool", "tool-result", fullText, { toolName: "shell", toolCallId: "call_t4" }),
    mk("assistant", "text", "done"),
  ];
  const exit = [
    entry[0]!,
    mk("tool", "tool-result", ccrPlaceholder("m00010", "shell output", "4,581", "ls mod-4"), { toolName: "shell", toolCallId: "call_t4" }),
    entry[2]!,
  ];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.exempt?.ccr, 1);
});

test("NEG CCR: prose merely MENTIONING the placeholder shape is not a sanctioned substitution (#1456 strict-parser gate)", () => {
  const ph = ccrPlaceholder("m00010", "shell output", "4,581", "ls mod-4");
  const entry = [mk("user", "text", "run"), mk("tool", "tool-result", "real shell bytes here", { toolCallId: "call_t4" }), mk("assistant", "text", "done")];
  const exit = [entry[0]!, mk("tool", "tool-result", `example: ${ph}`, { toolCallId: "call_t4" }), entry[2]!];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"));
});

test("NEG CCR: placeholder-shaped body under a changed role/contentType is not exempt", () => {
  const ph = ccrPlaceholder("m00010", "shell output", "4,581");
  const entry = [mk("user", "text", "hello"), mk("tool", "tool-result", "real bytes", { toolCallId: "call_t4" }), mk("assistant", "text", "hi")];
  const exit = [entry[0]!, mk("user", "text", ph), entry[2]!];
  assert.equal(judgeInboundOutbound(entry, exit).ok, false);
});

test("I1 emergency-truncation twin: prefix+marker+suffix clip of the same message passes (#4186 G3)", () => {
  const orig = "Turn 1: analyze module 1. " + "pipeline clean, suite green, regions stable, deltas recorded. ".repeat(80);
  const entry = [mk("user", "text", orig), mk("assistant", "text", "reply one")];
  const exit = [mk("user", "text", truncatedTwin(orig)), mk("assistant", "text", "reply one")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.exempt?.truncate, 1);
});

test("I1 truncated twin directly before a fold carrier keeps carrier pinning green (live fuzz-1592 geometry)", () => {
  const orig = "Turn 1: analyze module 1. " + "pipeline clean, suite green, regions stable, deltas recorded. ".repeat(80);
  const entry = [mk("user", "text", orig), mk("assistant", "text", "old-1"), mk("user", "text", "new question")];
  const exit = [
    mk("user", "text", truncatedTwin(orig)),
    mk("user", "text", "[Compressed conversation section]\nfolded", { summaryOfBlockId: "b9" }),
    mk("user", "text", "new question"),
  ];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.folded, true);
});

test("NEG truncation: marker present but prefix NOT from the inbound message stays red (fabricated clip)", () => {
  const orig = "Turn 1: analyze module 1. " + "alpha beta gamma delta epsilon zeta eta theta. ".repeat(80);
  const fabricated = `Completely different opening words here\n\n...[truncated for context space] — original ~999 tokens]...\n\n${orig.slice(-40)}`;
  const entry = [mk("user", "text", orig), mk("assistant", "text", "a")];
  const exit = [mk("user", "text", fabricated), mk("assistant", "text", "a")];
  assert.equal(judgeInboundOutbound(entry, exit).ok, false);
});

test("NEG truncation: plain shrink WITHOUT the marker stays red (no marker, no sanction)", () => {
  const orig = "long body " + "word ".repeat(300);
  const entry = [mk("user", "text", orig), mk("assistant", "text", "a")];
  const exit = [mk("user", "text", orig.slice(0, 60)), mk("assistant", "text", "a")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite" || x.kind === "mid-history-drop"));
});

test("NEG truncation: INFLATED body carrying the marker stays red (#3935 regression shape)", () => {
  const orig = "short original";
  const inflated = `${orig}\n\n...[truncated for context space] — original ~999 tokens]...\n\n${orig}`;
  const entry = [mk("user", "text", orig), mk("assistant", "text", "a")];
  const exit = [mk("user", "text", inflated), mk("assistant", "text", "a")];
  assert.equal(judgeInboundOutbound(entry, exit).ok, false);
});

// #4241 — snapshot-render lane tail-fidelity. On a turn where prepare's snapshot
// render served the outbound prefix, the raw inbound prefix was INTENTIONALLY
// replaced by server rows + summary anchors; only the client tail (>= renderTailStart)
// is promised byte-intact. The judge validates exactly that suffix; the rendered
// prefix is exempt from the frozen-prefix rule while I2 stays armed on the tail.
const renderCarrier = () => mk("system", "text", "[Compressed conversation section] b5", { summaryOfBlockId: "b5" });

test("#4241 POS bug-repro: covered region replaced by server view + intact tail ⇒ green (was false-positive red)", () => {
  const entry = [mk("user", "text", "old-a"), mk("assistant", "text", "old-b"), mk("user", "text", "old-c"), mk("user", "text", "new question")];
  const exit = [mk("user", "text", "canon-x"), mk("assistant", "text", "canon-y"), renderCarrier(), mk("user", "text", "new question")];
  // Without render-lane awareness this turn reads as a mid-history rewrite — the reported false positive:
  const legacy = judgeInboundOutbound(entry, exit);
  assert.equal(legacy.ok, false);
  assert.ok(legacy.violations.some((x) => x.kind === "mid-history-rewrite"));
  // With renderTailStart=3 (first client index of the live tail) only the tail is validated:
  const v = judgeInboundOutbound(entry, exit, { renderTailStart: 3 });
  assert.equal(v.ok, true);
  assert.equal(v.renderLane, true);
  assert.equal(v.matched, 1);
  assert.equal(v.total, 1);
  assert.equal(v.folded, true);
});

test("#4241 NEG control: a corrupted tail message still goes red on the render lane (teeth remain)", () => {
  const entry = [mk("user", "text", "old"), mk("user", "text", "original words")];
  const exit = [mk("user", "text", "canon"), renderCarrier(), mk("user", "text", "rewritten words")];
  const v = judgeInboundOutbound(entry, exit, { renderTailStart: 1 });
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"));
});

test("#4241 NEG control: a dropped tail message still goes red on the render lane", () => {
  const entry = [mk("user", "text", "old"), mk("user", "text", "keep me"), mk("assistant", "text", "and me")];
  const exit = [mk("user", "text", "canon"), renderCarrier(), mk("user", "text", "keep me")];
  const v = judgeInboundOutbound(entry, exit, { renderTailStart: 1 });
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-drop"));
});

test("#4241 POS: multiple intact tail messages all match in order across the server prefix", () => {
  const entry = [mk("user", "text", "c0"), mk("assistant", "text", "c1"), mk("user", "text", "q"), mk("assistant", "text", "a"), mk("user", "text", "q2")];
  const exit = [mk("user", "text", "canon"), renderCarrier(), mk("user", "text", "q"), mk("assistant", "text", "a"), mk("user", "text", "q2")];
  const v = judgeInboundOutbound(entry, exit, { renderTailStart: 2 });
  assert.equal(v.ok, true);
  assert.equal(v.matched, 3);
  assert.equal(v.total, 3);
  assert.equal(v.renderLane, true);
});

test("#4241 POS edge: fully-covered turn (empty tail) is green with nothing to validate", () => {
  const entry = [mk("user", "text", "covered-0"), mk("assistant", "text", "covered-1")];
  const exit = [mk("user", "text", "canon-0"), renderCarrier()];
  const v = judgeInboundOutbound(entry, exit, { renderTailStart: 2 });
  assert.equal(v.ok, true);
  assert.equal(v.matched, 0);
  assert.equal(v.total, 0);
  assert.equal(v.renderLane, true);
});

test("#4241 wiring: maybeRunInvariantJudge honors renderTailStart (green on rendered shape, red without)", () => {
  const seen: JudgeVerdict[] = [];
  _setInvariantJudgeForTest(true, (v) => seen.push(v));
  try {
    const body = JSON.stringify({ model: "m", messages: [
      { role: "user", content: "canon" },
      { role: "user", content: "new question" },
    ] });
    const entry = [mk("user", "text", "old"), mk("user", "text", "new question")];
    maybeRunInvariantJudge({ originalMessages: entry, body, protocol: "openai", sessionId: "s-r" });
    assert.equal(seen.at(-1)?.ok, false);
    assert.equal(seen.at(-1)?.renderLane, undefined);
    assert.ok(seen.at(-1)!.violations.some((x) => x.kind === "mid-history-rewrite"));
    seen.length = 0;
    maybeRunInvariantJudge({ originalMessages: entry, body, protocol: "openai", sessionId: "s-r", renderTailStart: 1 });
    assert.equal(seen.at(-1)?.ok, true);
    assert.equal(seen.at(-1)?.renderLane, true);
  } finally {
    _setInvariantJudgeForTest(false);
  }
});

// --- #564/#2627 producer-owned separator provenance --------------------
// bili's ordering separators exist only outbound, so the judge used to file a
// mid-insertion finding for each. The producer now names the exact outbound
// indexes it owns; only those are exempt. Client prose with the same text is
// NOT owned, so it still reads as an insertion.

const SEP_TEXT = "[The exchange between these two assistant turns was compressed.]";

test("#2627 POS owned separator between two assistant turns is exempt", () => {
  const entry = [mk("user", "text", "q"), mk("assistant", "text", "A"), mk("assistant", "text", "B")];
  const exit = [mk("user", "text", "q"), mk("assistant", "text", "A"), mk("user", "text", SEP_TEXT), mk("assistant", "text", "B")];
  const legacy = judgeInboundOutbound(entry, exit);
  assert.equal(legacy.ok, false, "without provenance the separator reads as an insertion");
  assert.equal(legacy.violations.some((finding) => finding.kind === "mid-insertion"), true);
  const owned = judgeInboundOutbound(entry, exit, { separatorProvenance: new Set([2]) });
  assert.equal(owned.ok, true, JSON.stringify(owned.violations));
});

test("#2627 NEG identical CLIENT prose at a different index still fires", () => {
  const entry = [mk("user", "text", "q"), mk("assistant", "text", "A"), mk("assistant", "text", "B")];
  const exit = [mk("user", "text", "q"), mk("user", "text", SEP_TEXT), mk("assistant", "text", "A"), mk("user", "text", SEP_TEXT), mk("assistant", "text", "B")];
  const v = judgeInboundOutbound(entry, exit, { separatorProvenance: new Set([3]) });
  assert.equal(v.ok, false, "the unowned separator at index 1 is judged");
  assert.equal(v.violations.some((finding) => finding.kind === "mid-insertion"), true);
});

test("#2627 NEG an empty/absent provenance set never exempts a separator", () => {
  const entry = [mk("user", "text", "q"), mk("assistant", "text", "A"), mk("assistant", "text", "B")];
  const exit = [mk("user", "text", "q"), mk("assistant", "text", "A"), mk("user", "text", SEP_TEXT), mk("assistant", "text", "B")];
  assert.equal(judgeInboundOutbound(entry, exit, { separatorProvenance: new Set() }).ok, false);
  assert.equal(judgeInboundOutbound(entry, exit, {}).ok, false);
});

// --- #4862 compress pairing: complete pair vs vanished result -----------

test("I3 POS a COMPLETE compress pair outbound is valid, not a finding", () => {
  const entry = [
    mk("user", "text", "compress it"),
    mk("assistant", "tool-call", "{}", { toolName: "compress", toolCallId: "c_1" }),
    mk("tool", "tool-result", "done", { toolCallId: "c_1" }),
  ];
  const exit = [
    mk("user", "text", "compress it"),
    mk("assistant", "tool-call", "{}", { toolName: "compress", toolCallId: "c_1" }),
    mk("tool", "tool-result", "done", { toolCallId: "c_1" }),
  ];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("I3 NEG compress call answered in the BASELINE whose result vanished outbound is a finding", () => {
  const entry = [
    mk("user", "text", "compress it"),
    mk("assistant", "tool-call", "{}", { toolName: "compress", toolCallId: "c_1" }),
    mk("tool", "tool-result", "done", { toolCallId: "c_1" }),
    mk("assistant", "text", "summarized"),
  ];
  const exit = [
    mk("user", "text", "compress it"),
    mk("assistant", "tool-call", "{}", { toolName: "compress", toolCallId: "c_1" }),
    mk("assistant", "text", "summarized"),
  ];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false, "a completed compress pair losing its result is bili breaking the pair");
  assert.equal(v.violations.some((finding) => finding.kind === "unpaired-tool-call"), true);
});

test("I3 POS truly PENDING compress call (no baseline answer) stays exempt", () => {
  for (const name of ["compress", "mcp__bili__compress"]) {
    const entry = [mk("user", "text", "compress it"), mk("assistant", "tool-call", "{}", { toolName: name, toolCallId: "c_1" })];
    const exit = [mk("user", "text", "compress it"), mk("assistant", "tool-call", "{}", { toolName: name, toolCallId: "c_1" })];
    assert.equal(judgeInboundOutbound(entry, exit).ok, true, name);
  }
});

test("I3 POS original-host orphan attribution survives for compress ids", () => {
  // The CLIENT sent the compress call orphaned (entry has no result for c_1):
  // bili must not be blamed for a pair the host broke itself.
  const entry = [mk("user", "text", "q"), mk("assistant", "tool-call", "{}", { toolName: "compress", toolCallId: "c_1" })];
  const exit = [mk("user", "text", "q"), mk("assistant", "tool-call", "{}", { toolName: "compress", toolCallId: "c_1" })];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

// --- #4401: plugin carrier regime (KDD#7/#1567 steady state) ----------------
// Long-lived plugin-lane sessions fold repeatedly via the plugin tool API; the
// client re-sends its full history INCLUDING every riding compress pair, and
// stripKernelSummaries removes the kernel anchor while that pair rides — so
// the outbound carries ZERO acp_summary markers. The judge must read that as
// a clean fold (covered cells excused via host state), not a mass drop.

const COMPRESS_ARGS = JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: "folded old stuff" }] });
const COMPRESS_RECEIPT = "[Compressed 2 messages → 1 block(s), ~42 tokens saved.]";
function compressPair(callId: string): CoreMessage[] {
  return [
    mk("assistant", "tool-call", COMPRESS_ARGS, { toolName: "compress", toolCallId: callId }),
    mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId }),
  ];
}

test("#4401 steady-state plugin fold: covered cells absent + pair riding -> green (the 1104-warns-per-day shape)", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const c2 = mk("user", "text", "old-2");
  const k1 = mk("user", "text", "keep-1");
  const k2 = mk("assistant", "text", "keep-2");
  const tail = mk("user", "text", "new question");
  const entry = [head, c1, c2, k1, k2, ...compressPair("call_c1"), tail];
  // anchor stripped (#1567): exit = head + uncovered + riding pair + tail
  const exit = [head, k1, k2, ...compressPair("call_c1"), tail];
  const v = judgeInboundOutbound(entry, exit, { coveredIds: new Set([c1.id, c2.id]) });
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.folded, true);
  assert.equal(v.covered, 2);
  // matched stops where the walk hits the fold point (the receipt twin itself
  // lives inside the free fold region, like everything behind an anchor).
  assert.equal(v.matched, 4);
});

test("#4401 negative control: same shape WITHOUT host coverage state -> red (the verdict rides on real state, not on the receipt alone)", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const c2 = mk("user", "text", "old-2");
  const entry = [head, c1, c2, ...compressPair("call_c1")];
  const exit = [head, ...compressPair("call_c1")];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-drop" || x.kind === "mid-history-rewrite"));
});

test("#4401 teeth: an UNCOVERED drop still fires while receipts ride", () => {
  const head = mk("user", "text", "preamble");
  const covered = mk("assistant", "text", "old-1");
  const victim = mk("user", "text", "the current question");
  const keep = mk("user", "text", "keep");
  const entry = [head, covered, victim, keep, ...compressPair("call_c1")];
  const exit = [head, keep, ...compressPair("call_c1")];
  const v = judgeInboundOutbound(entry, exit, { coveredIds: new Set([covered.id]) });
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-drop" || x.kind === "mid-history-rewrite"));
});

test("#4401 zero-carrier anomaly: covered cells missing AND no anchor AND no pair -> stays red (fold left no evidence)", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const c2 = mk("user", "text", "old-2");
  const keep = mk("user", "text", "keep");
  const entry = [head, c1, c2, keep];
  const exit = [head, keep];
  const v = judgeInboundOutbound(entry, exit, { coveredIds: new Set([c1.id, c2.id]) });
  assert.equal(v.ok, false);
  assert.equal(v.folded, false);
  assert.ok(v.violations.length >= 2);
});

test("#4401 refused compress call does NOT mark the folded regime (it folded nothing)", () => {
  const head = mk("user", "text", "preamble");
  const victim = mk("user", "text", "the current question");
  const q = mk("user", "text", "later question");
  const refused: CoreMessage[] = [
    mk("assistant", "tool-call", COMPRESS_ARGS, { toolName: "compress", toolCallId: "call_r" }),
    mk("tool", "tool-result", "[Compression refused: Range truncated at that boundary — so no summary can land above the question it answers (#3953)]", { toolName: "compress", toolCallId: "call_r" }),
  ];
  const entry = [head, victim, q];
  const exit = [head, ...refused, q];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.folded, false);
  assert.equal(v.ok, false);
  // and the same pair with nothing missing is clean exempt volume, not a defect
  const intact = [head, ...refused, q];
  assert.equal(judgeInboundOutbound(intact, intact).ok, true, JSON.stringify(judgeInboundOutbound(intact, intact).violations));
});

test("#4401 success receipt counts as exempt carrier volume in the ledger", () => {
  const v = judgeInboundOutbound([], compressPair("call_ledger"));
  assert.equal(v.ok, true);
  assert.equal(v.folded, true);
  assert.equal(v.exempt?.carrier, 2);
});

test("#4401 multi-fold steady state: several riding pairs, each span covered -> green", () => {
  const head = mk("user", "text", "preamble");
  const a1 = mk("assistant", "text", "a-old-1");
  const a2 = mk("user", "text", "a-old-2");
  const mid = mk("user", "text", "between folds");
  const b1 = mk("assistant", "text", "b-old-1");
  const b2 = mk("user", "text", "b-old-2");
  const tail = mk("user", "text", "new question");
  const entry = [head, a1, a2, ...compressPair("call_A"), mid, b1, b2, ...compressPair("call_B"), tail];
  const exit = [head, ...compressPair("call_A"), mid, ...compressPair("call_B"), tail];
  const v = judgeInboundOutbound(entry, exit, { coveredIds: new Set([a1.id, a2.id, b1.id, b2.id]) });
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.folded, true);
  // only the cells BEFORE the first fold point are walked; everything behind it
  // (incl. fold B's span) is free I2 territory, so covered counts A's span only.
  assert.equal(v.covered, 2);
});

test("activeBlockCoveredIds: union of ACTIVE blocks only; undefined when nothing covered", () => {
  const blk = (ids: string[], active: boolean): CompressionBlock => ({
    blockId: `b${ids.join("")}`, runId: "r", tier: 1, summary: "s", directMessageIds: [], effectiveMessageIds: ids,
    directBlockIds: [], compressedTokens: 1, createdAt: 0, survivedCount: 0, generation: "young", active,
  });
  assert.equal(activeBlockCoveredIds(undefined), undefined);
  const s0 = createInitialState();
  assert.equal(activeBlockCoveredIds(s0), undefined);
  const s1 = createInitialState();
  s1.blocks = [blk(["x", "y"], true), blk(["z"], false)];
  const set = activeBlockCoveredIds(s1);
  assert.deepEqual([...(set ?? [])].sort(), ["x", "y"]);
});

// --- #4401 review follow-ups: cap bounding + MCP-dialect name parity --------
// The exemption ledger counts every riding pair (2 msgs) as carrier volume; a
// steady session with >64 active blocks legally exceeds the raw cap of 128 and
// must stay green via the host-state ceiling, while unbounded fake-carrier
// volume must still trip it. Name recognition must cover the MCP-dialect form
// (mcp__bili__compress) exactly like I3 does, or that lane keeps the same storm.

test("#4401 follow-up: 86-pair steady state (reporter's session shape) stays green under the cap", () => {
  const head = mk("user", "text", "preamble");
  const tail = mk("user", "text", "new question");
  const entry: CoreMessage[] = [head];
  const exit: CoreMessage[] = [head];
  const coveredIds = new Set<string>();
  for (let k = 0; k < 86; k++) {
    const c1 = mk("assistant", "text", `covered-a ${k} lorem padding`);
    const c2 = mk("user", "text", `covered-b ${k} lorem padding`);
    entry.push(c1, c2, ...compressPair(`call_k${k}`));
    coveredIds.add(c1.id);
    coveredIds.add(c2.id);
    exit.push(...compressPair(`call_k${k}`));
  }
  entry.push(tail);
  exit.push(tail);
  const v = judgeInboundOutbound(entry, exit, { coveredIds });
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.folded, true);
  // 86 pairs x 2 halves ride as carrier volume — far past the old raw cap of
  // 128; only the two cells ahead of the first riding call are walked (both
  // excused), everything behind the first fold point is free I2 territory.
  assert.equal(v.exempt?.carrier, 172);
  assert.equal(v.covered, 2);
});

test("#4401 follow-up teeth: unbounded fake-carrier volume still trips with host state present", () => {
  const head = mk("user", "text", "preamble");
  const tail = mk("user", "text", "new question");
  const entry: CoreMessage[] = [head];
  const exit: CoreMessage[] = [head];
  const coveredIds = new Set<string>();
  for (let k = 0; k < 64; k++) {
    const c1 = mk("assistant", "text", `covered ${k} lorem padding`);
    entry.push(c1, ...compressPair(`call_f${k}`));
    coveredIds.add(c1.id);
    exit.push(...compressPair(`call_f${k}`));
  }
  for (let k = 0; k < 130; k++) {
    exit.push(mk("user", "text", `\x3cbili-chain n=${k}\x3e`));
  }
  entry.push(tail);
  exit.push(tail);
  const v = judgeInboundOutbound(entry, exit, { coveredIds });
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "exemption-overflow"));
});

test("#4401 follow-up teeth: unbounded fake-carrier volume still trips WITHOUT host state (full pair volume counts)", () => {
  // The no-host-state fallback must count the FULL pair volume toward the cap
  // (over-warn direction only) — a ceiling of pairVolume would make pairExcess
  // 0 and let a defect mass-producing fake compress pairs escape the guard.
  const head = mk("user", "text", "preamble");
  const tail = mk("user", "text", "new question");
  const entry: CoreMessage[] = [head];
  const exit: CoreMessage[] = [head];
  for (let k = 0; k < 80; k++) {
    entry.push(...compressPair(`call_n${k}`));
    exit.push(...compressPair(`call_n${k}`));
  }
  entry.push(tail);
  exit.push(tail);
  const v = judgeInboundOutbound(entry, exit); // NO coveredIds
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "exemption-overflow"));
});

test("#4401 follow-up: MCP-dialect pair (mcp__bili__compress) marks the regime like the bare form", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const pair = [
    mk("assistant", "tool-call", COMPRESS_ARGS, { toolName: "mcp__bili__compress", toolCallId: "call_d1" }),
    mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "mcp__bili__compress", toolCallId: "call_d1" }),
  ];
  const v = judgeInboundOutbound([head, c1, ...pair], [head, ...pair], { coveredIds: new Set([c1.id]) });
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.folded, true);
  assert.equal(v.covered, 1);
});

test("#4401 follow-up: refused dialect receipt folds nothing (regime NOT marked)", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const pair = [
    mk("assistant", "tool-call", COMPRESS_ARGS, { toolName: "mcp__bili__compress", toolCallId: "call_r1" }),
    mk("tool", "tool-result", "[Compression FAILED: range outside the compressible window]", { toolName: "mcp__bili__compress", toolCallId: "call_r1" }),
  ];
  const v = judgeInboundOutbound([head, c1, ...pair], [head, ...pair], { coveredIds: new Set([c1.id]) });
  assert.equal(v.ok, false);
  assert.equal(v.folded, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-drop"));
});

// --- #4401/#5866 premise fix: the stubbed call half --------------------------
// While the pair rides, hideConsumedCompressCalls rewrites the OUTBOUND call
// half: every content entry whose summary exceeds 200 chars becomes the exact
// leading stub (kernel/src/hide-consumed.ts compactEntry: clampPrefix(summary,
// 199) + U+2026), and on id-matched lanes entries whose range is no longer live
// are dropped (rewriteCompressText). The inbound twin still carries the full
// text, so plain byte equality never holds for long summaries — without a
// sanctioned-twin proof the stub reads as a mid-history rewrite and #4401's
// storm persists for exactly that population. All fixtures here use >200-char
// summaries on purpose (the earlier ones sit at 15–197 chars, below the stub
// threshold, which is why the asymmetry was never exercised).

const LONG_SUMMARY = "folded old stuff ".repeat(13); // 221 chars > SUMMARY_STUB_CHARS
const LONG_SUMMARY_B = "collapsed older span ".repeat(12); // 252 chars
const STUB_ELLIPSIS = "\u2026";
function stubOf(s: string): string { return `${s.slice(0, 199)}${STUB_ELLIPSIS}`; }

test("#4401/#5866 POS: >200-char summary — outbound call half is the kernel's exact stub while inbound carries the full text -> green", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const c2 = mk("user", "text", "old-2");
  const tail = mk("user", "text", "new question");
  const callId = "call_stub1";
  const fullArgs = JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: LONG_SUMMARY }] });
  const stubArgs = JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: stubOf(LONG_SUMMARY) }] });
  assert.notEqual(stubArgs, fullArgs); // sanity: the asymmetry really exists
  const pairIn = [mk("assistant", "tool-call", fullArgs, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const pairOut = [mk("assistant", "tool-call", stubArgs, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const v = judgeInboundOutbound([head, c1, c2, ...pairIn, tail], [head, ...pairOut, tail], { coveredIds: new Set([c1.id, c2.id]) });
  assert.equal(v.ok, true, JSON.stringify(v.violations));
  assert.equal(v.folded, true);
  assert.equal(v.covered, 2);
});

test("#4401/#5866 POS: multi-range call with a dead range — outbound drops the dead entry and stubs the live one -> green", () => {
  const head = mk("user", "text", "preamble");
  const cells = [mk("assistant", "text", "old-1"), mk("user", "text", "old-2"), mk("assistant", "text", "old-3"), mk("user", "text", "old-4")];
  const tail = mk("user", "text", "new question");
  const callId = "call_stub2";
  const fullArgs = JSON.stringify({ content: [
    { startId: "m00002", endId: "m00003", summary: LONG_SUMMARY },
    { startId: "m00005", endId: "m00006", summary: LONG_SUMMARY_B },
  ] });
  const stubArgs = JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: stubOf(LONG_SUMMARY) }] });
  const pairIn = [mk("assistant", "tool-call", fullArgs, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const pairOut = [mk("assistant", "tool-call", stubArgs, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const v = judgeInboundOutbound([head, ...cells, ...pairIn, tail], [head, ...pairOut, tail], { coveredIds: new Set(cells.map((c) => c.id)) });
  assert.equal(v.ok, true, JSON.stringify(v.violations));
});

test("#4401/#5866 NEG: same-length clip that is NOT the kernel's exact stub form stays red", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const c2 = mk("user", "text", "old-2");
  const tail = mk("user", "text", "new question");
  const callId = "call_stub3";
  const fakeStub = `${LONG_SUMMARY.slice(0, 196)}...`; // ASCII dots, not the kernel's U+2026 form
  const pairIn = [mk("assistant", "tool-call", JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: LONG_SUMMARY }] }), { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const pairOut = [mk("assistant", "tool-call", JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: fakeStub }] }), { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const v = judgeInboundOutbound([head, c1, c2, ...pairIn, tail], [head, ...pairOut, tail], { coveredIds: new Set([c1.id, c2.id]) });
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"), JSON.stringify(v.violations));
});

test("#4401/#5866 NEG: rewritten long summary (different text, similar length class) stays red", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const c2 = mk("user", "text", "old-2");
  const tail = mk("user", "text", "new question");
  const callId = "call_stub4";
  const pairIn = [mk("assistant", "tool-call", JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: LONG_SUMMARY }] }), { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const pairOut = [mk("assistant", "tool-call", JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: "REWRITTEN ".repeat(28) }] }), { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const v = judgeInboundOutbound([head, c1, c2, ...pairIn, tail], [head, ...pairOut, tail], { coveredIds: new Set([c1.id, c2.id]) });
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"), JSON.stringify(v.violations));
});

test("#4401/#5866 NEG: exit call quoting a range the inbound call never had stays red", () => {
  const head = mk("user", "text", "preamble");
  const c1 = mk("assistant", "text", "old-1");
  const c2 = mk("user", "text", "old-2");
  const tail = mk("user", "text", "new question");
  const callId = "call_stub5";
  const pairIn = [mk("assistant", "tool-call", JSON.stringify({ content: [{ startId: "m00002", endId: "m00003", summary: LONG_SUMMARY }] }), { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const pairOut = [mk("assistant", "tool-call", JSON.stringify({ content: [
    { startId: "m00002", endId: "m00003", summary: stubOf(LONG_SUMMARY) },
    { startId: "m00099", endId: "m00100", summary: "planted range" },
  ] }), { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", COMPRESS_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const v = judgeInboundOutbound([head, c1, c2, ...pairIn, tail], [head, ...pairOut, tail], { coveredIds: new Set([c1.id, c2.id]) });
  assert.equal(v.ok, false);
  assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"), JSON.stringify(v.violations));
});

// ── #8153 line-form retirement: sanctioned stub twin ─────────────────────────
// The kernel retires an AGED successful LINE-FORM fold (args = one `content`
// string: "m00150–m0220 topic\n<summary>") to a recall pointer naming the
// block ledger. The first stubbed receipt is the fold carrier, so the stubbed
// CALL sits in the frozen prefix — the judge must read the original→stub byte
// change as identity, or every steady request after a retirement goes red.
const LINEFORM_ORIG_ARGS = JSON.stringify({ content: "m00150–m0220 consumed tool outputs\nfolded the old exchange: ran the build, fixed the flag, verified green." });
const LINEFORM_ORIG_RECEIPT = "[Compressed m00150–m0220 → 1 block(s), ~1200 tokens saved.]\n· b1 full summary 340ch [2026-12-02 21:00:00 – 21:10:00]";
const LINEFORM_STUB = JSON.stringify({ content: '[stale compress — summary archived in block(s) b1; restore with decompress({ blockId: "b1" })]' });
const LINEFORM_STUB_RECEIPT = "[Compressed — stale pair retired to a recall pointer; summary archived in block(s) b1, restore with decompress; see the block ledger above for the full record";

test("#8153 POS: aged line-form pair stubbed in the frozen prefix is sanctioned", () => {
  const head = mk("user", "text", "preamble");
  const m1 = mk("assistant", "text", "old-1");
  const m2 = mk("user", "text", "old-2");
  const tail = mk("user", "text", "new question");
  const callId = "call_lf1";
  const entry = [head, m1, m2, mk("assistant", "tool-call", LINEFORM_ORIG_ARGS, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolName: "compress", toolCallId: callId }), tail];
  const exit = [head, m1, m2, mk("assistant", "tool-call", LINEFORM_STUB, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_STUB_RECEIPT, { toolName: "compress", toolCallId: callId }), tail];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
});

test("#8153 POS: stub naming several blocks / the bare archived form is sanctioned", () => {
  const head = mk("user", "text", "preamble");
  const callId = "call_lf2";
  for (const stubContent of [
    '[stale compress — summary archived in block(s) b3, b4; restore with decompress({ blockId: "b3" })]',
    "[stale compress — summary archived]",
  ]) {
    const exit = [head, mk("assistant", "tool-call", JSON.stringify({ content: stubContent }), { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_STUB_RECEIPT, { toolName: "compress", toolCallId: callId })];
    const entry = [head, mk("assistant", "tool-call", LINEFORM_ORIG_ARGS, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolName: "compress", toolCallId: callId })];
    const v = judgeInboundOutbound(entry, exit);
    assert.equal(v.ok, true, `${stubContent}: ${JSON.stringify(v.violations)}`);
  }
});

test("#8153 POS: single-m-ref header (one-message fold) is a line-form original", () => {
  const head = mk("user", "text", "preamble");
  const callId = "call_lf3";
  const singleOrig = JSON.stringify({ content: "m00150 a lone probe\nonly the probe result, nothing else worth keeping." });
  const entry = [head, mk("assistant", "tool-call", singleOrig, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const exit = [head, mk("assistant", "tool-call", LINEFORM_STUB, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_STUB_RECEIPT, { toolName: "compress", toolCallId: callId })];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("#8153 NEG: exit args outside the stub template stay red (template drift fails closed)", () => {
  const head = mk("user", "text", "preamble");
  const callId = "call_lf4";
  for (const bogus of [
    JSON.stringify({ content: '[stale compress — summary archived in block(s) bX; restore with decompress({ blockId: "bX" })]' }), // block id not bN
    JSON.stringify({ content: "[stale compress — summary archived in block(s) b1 extra]" }), // not the template
    "m00150–m0220 consumed tool outputs\nfolded the old exchange, as raw non-JSON text", // no JSON wrapper at all
  ]) {
    const entry = [head, mk("assistant", "tool-call", LINEFORM_ORIG_ARGS, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolName: "compress", toolCallId: callId })];
    const exit = [head, mk("assistant", "tool-call", bogus, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_STUB_RECEIPT, { toolName: "compress", toolCallId: callId })];
    const v = judgeInboundOutbound(entry, exit);
    assert.equal(v.ok, false, `${bogus} was wrongly sanctioned`);
    assert.ok(v.violations.some((x) => x.kind === "mid-history-rewrite"), JSON.stringify(v.violations));
  }
});

test("#8153 NEG: a b-ref (distill) header is never a sanctioned line-form original", () => {
  const head = mk("user", "text", "preamble");
  const callId = "call_lf5";
  const distillOrig = JSON.stringify({ content: "b1–b3 merge the three summaries\none denser tier-2 summary covering all three." });
  const entry = [head, mk("assistant", "tool-call", distillOrig, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const exit = [head, mk("assistant", "tool-call", LINEFORM_STUB, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_STUB_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false, JSON.stringify(v.violations));
});

test("#8153 NEG: an ARRAY-form original stubbed is not sanctioned (kernel only retires line form)", () => {
  const head = mk("user", "text", "preamble");
  const callId = "call_lf6";
  const arrayOrig = JSON.stringify({ content: [{ startId: "m00150", endId: "m00220", summary: "folded the old exchange" }] });
  const entry = [head, mk("assistant", "tool-call", arrayOrig, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const exit = [head, mk("assistant", "tool-call", LINEFORM_STUB, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_STUB_RECEIPT, { toolName: "compress", toolCallId: callId })];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, false, JSON.stringify(v.violations));
});

// ── #8917: result half of the line-form retirement ──────────────────────────
// staleResultStub is a bare string, so the tool-call stub twin could never
// sanction it. With no backfilled toolName on the result (dsh lane) it is not
// a summary carrier either, so the rewritten receipt was judged in the
// frozen prefix and tripped I2 mid-history-drop on every request.
test("#8917 POS: stubbed result receipt without toolName is sanctioned", () => {
  const head = mk("user", "text", "preamble");
  const tail = mk("user", "text", "new question");
  const callId = "call_lf7";
  const entry = [head, mk("assistant", "tool-call", LINEFORM_ORIG_ARGS, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolCallId: callId }), tail];
  const exit = [head, mk("assistant", "tool-call", LINEFORM_STUB, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_STUB_RECEIPT, { toolCallId: callId }), tail];
  const v = judgeInboundOutbound(entry, exit);
  assert.equal(v.ok, true, JSON.stringify(v.violations));
});

test("#8917 POS: bare result stub (no block ids) is sanctioned", () => {
  const head = mk("user", "text", "preamble");
  const callId = "call_lf8";
  const bareStub = "[Compressed — stale pair retired to a recall pointer; summary archived, restore with decompress; see the block ledger above for the full record";
  const entry = [head, mk("assistant", "tool-call", LINEFORM_ORIG_ARGS, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", LINEFORM_ORIG_RECEIPT, { toolCallId: callId })];
  const exit = [head, mk("assistant", "tool-call", LINEFORM_STUB, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", bareStub, { toolCallId: callId })];
  assert.equal(judgeInboundOutbound(entry, exit).ok, true);
});

test("#8917 NEG: drifted result stub / non-receipt original stays red", () => {
  const head = mk("user", "text", "preamble");
  const callId = "call_lf9";
  for (const [orig, stub] of [
    [LINEFORM_ORIG_RECEIPT, "[Compressed — stale pair retired to a recall pointer; summary archived in block(s) bX, restore with decompress; see the block ledger above for the full record"],
    [LINEFORM_ORIG_RECEIPT, "[Compressed — stale pair retired; summary archived in block(s) b1, restore with decompress; see the block ledger above for the full record"],
    ["plain tool output, nothing folded", LINEFORM_STUB_RECEIPT],
  ] as const) {
    const entry = [head, mk("assistant", "tool-call", LINEFORM_ORIG_ARGS, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", orig, { toolCallId: callId })];
    const exit = [head, mk("assistant", "tool-call", LINEFORM_STUB, { toolName: "compress", toolCallId: callId }), mk("tool", "tool-result", stub, { toolCallId: callId })];
    const v = judgeInboundOutbound(entry, exit);
    assert.equal(v.ok, false, `${stub} was wrongly sanctioned`);
  }
});
