import { test } from "node:test";
import assert from "node:assert/strict";
import { truncateLargeToolOutputs } from "../src/truncate-tools.js";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import type { Config, CoreMessage } from "../src/types.js";

const BIG = (tag: string) => `${tag} ` + "x".repeat(12_000);

function config(protectedTools: string[]): Config {
  return defaultConfig(1000, {
    protectedTools,
    truncate: { threshold: 0.5, terminalEscapeAfter: 3 },
  });
}

function toolPair(id: string, toolName: string, text: string): CoreMessage[] {
  return [
    { id: `${id}-call`, role: "assistant", contentType: "tool-call", toolName, toolCallId: id, text: `{"path":"/${id}"}` },
    { id, role: "tool", contentType: "tool-result", toolName, toolCallId: id, text },
  ];
}

test("#7771 protected candidates are spent AFTER unprotected ones", () => {
  const cfg = config(["read_file"]);
  const messages: CoreMessage[] = [
    ...toolPair("p", "read_file", BIG("protected")),
    ...toolPair("u", "search", BIG("plain")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = truncateLargeToolOutputs(messages, 900, cfg, (text) => Math.ceil(text.length / 4), {
    protectRecentMessages: 3,
    includeTextMessages: true,
    protectedIds: new Set(["p"]),
  });
  assert.deepEqual(result.truncatedIds, ["u"], "unprotected result is clipped first");
  assert.equal(result.truncatedCount, 1);
  assert.ok((result.messages.find((m) => m.id === "p")!.text ?? "").length > 12_000);
});

test("#7771 a sole protected candidate is still clipped rather than overflowing", () => {
  const cfg = config(["read_file"]);
  const messages: CoreMessage[] = [
    ...toolPair("p", "read_file", BIG("protected")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = truncateLargeToolOutputs(messages, 900, cfg, (text) => Math.ceil(text.length / 4), {
    protectRecentMessages: 3,
    includeTextMessages: true,
    protectedIds: new Set(["p"]),
  });
  assert.deepEqual(result.truncatedIds, ["p"]);
  assert.ok(result.savedTokens > 0);
});

test("#7771 emergency-truncate node honors protectedTools end to end", () => {
  const cfg = config(["read_file"]);
  const core = createCore();
  const messages: CoreMessage[] = [
    ...toolPair("p", "read_file", BIG("DURABLE-STATE")),
    ...toolPair("u", "search", BIG("plain-output")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: 900,
    renderTags: "none",
  });
  const protectedText = result.messages.find((m) => m.id === "p")!.text ?? "";
  const plainText = result.messages.find((m) => m.id === "u")!.text ?? "";
  assert.ok(!protectedText.includes("[truncated for context space]"), "protected result untouched");
  assert.ok(plainText.includes("[truncated for context space]"), "plain result clipped");
  assert.ok(protectedText.length > plainText.length);
});

test("#7771 a protected result lacking toolName is still paired via toolCallId", () => {
  const cfg = config(["read_file"]);
  const core = createCore();
  const messages: CoreMessage[] = [
    // Protected call (has toolName) + its result projected WITHOUT a toolName
    // (host keeps only the toolCallId). The fold gate pairs these; the
    // emergency node must too, or the plain predicate misses the result.
    { id: "p-call", role: "assistant", contentType: "tool-call", toolName: "read_file", toolCallId: "cp", text: '{"path":"/durable"}' },
    { id: "p", role: "tool", contentType: "tool-result", toolCallId: "cp", text: BIG("DURABLE-STATE") },
    ...toolPair("u", "search", BIG("plain-output")),
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const result = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: 900,
    renderTags: "none",
  });
  const protectedText = result.messages.find((m) => m.id === "p")!.text ?? "";
  const plainText = result.messages.find((m) => m.id === "u")!.text ?? "";
  assert.ok(!protectedText.includes("[truncated for context space]"), "paired protected result untouched");
  assert.ok(plainText.includes("[truncated for context space]"), "plain result clipped");
});

test("#7771 protectedLatestTools: the newest result queues behind ordinary output", () => {
  // protectedLatestTools is a separate judgement from protectedTools; the fold
  // path consults it on its own. A cumulative-snapshot tool's newest result is
  // the current working set, so it must not be the first thing clipped just
  // because it happens to be the largest.
  const cfg = defaultConfig(28_000, {
    protectedLatestTools: ["read_file"],
    truncate: { threshold: 0.5, terminalEscapeAfter: 3 },
  });
  const messages: CoreMessage[] = [
    ...toolPair("old", "read_file", "OLD " + "o".repeat(19_996)), // older read, smaller
    ...toolPair("new", "read_file", "NEW " + "n".repeat(39_996)), // NEWEST, largest
    { id: "t1", role: "user", contentType: "text", text: "a" },
    { id: "t2", role: "assistant", contentType: "text", text: "b" },
    { id: "t3", role: "user", contentType: "text", text: "c" },
  ];
  const count = (text: string) => Math.ceil(text.length / 4);
  const total = messages.reduce((n, m) => n + count(m.text ?? ""), 0);

  // Negative control: with NO protection set the size sort clips the newest
  // (largest) result first — this is the pre-fix behaviour the guard changes.
  const unguarded = truncateLargeToolOutputs(messages, total, cfg, count, {
    protectRecentMessages: 3,
    includeTextMessages: true,
  });
  assert.deepEqual(unguarded.truncatedIds, ["new"], "without the guard, size order wins");

  // Direct truncation with the set the node builds: latest must be guarded.
  const latest = new Set(["new-call", "new"]);
  const r = truncateLargeToolOutputs(messages, total, cfg, count, {
    protectRecentMessages: 3,
    includeTextMessages: true,
    protectedIds: latest,
  });
  assert.deepEqual(r.truncatedIds, ["old"], "the older (unprotected) read is clipped first");
  assert.ok(!r.truncatedIds?.includes("new"), "the newest read keeps its bytes");

  // And end to end through processTurn: same outcome, no config plumbing missed.
  const turn = createCore().processTurn({
    messages,
    state: createInitialState(),
    config: cfg,
    tokenCount: total,
    renderTags: "none",
  });
  const out = (id: string) => turn.messages.find((m) => m.id === id);
  assert.ok(
    !(out("new")?.text ?? "").includes("[truncated for context space]"),
    "latest result survives the metric threshold",
  );
  assert.ok(
    (out("old")?.text ?? "").includes("[truncated for context space]"),
    "ordinary result absorbed the cut",
  );
});
