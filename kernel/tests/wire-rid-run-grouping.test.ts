import { test } from "node:test";
import assert from "node:assert/strict";
import { sameWireGroup, wireGroupKey } from "../src/wire/wire-group.js";
import { coreToOpenai } from "../src/wire/openai.js";
import { coreToAnthropic } from "../src/wire/anthropic.js";
import { coreToGoogle } from "../src/wire/google.js";
import { coreToResponses } from "../src/wire/responses.js";
import type { BiliMessage } from "../src/wire/bili-message.js";

// #9746 — ledger-rebuilt cores (no wireIndex) group by their element rid:
// equal rid (parts of one message) or consecutive rids (no deletion between
// them) merge; a rid GAP (the ledger deleted rows) splits. Host-path cores
// (wireIndex stamped) and id-less/kernel-rendered cores keep legacy behavior.

function core(
  id: string | undefined,
  role: "user" | "assistant" | "tool" | "system",
  text: string,
  extra: Partial<BiliMessage> = {},
): BiliMessage {
  return { id, role, contentType: "text", text, ...extra } as BiliMessage;
}

test("wireGroupKey parses r<rid>[#pN] and rejects everything else", () => {
  assert.equal(wireGroupKey("r1"), 1);
  assert.equal(wireGroupKey("r161"), 161);
  assert.equal(wireGroupKey("r1059#p2"), 1059);
  assert.equal(wireGroupKey("r1059#p13"), 1059);
  assert.equal(wireGroupKey("r0"), null); // rid 0 = the system row
  assert.equal(wireGroupKey("r1_2"), null); // cluster suffix — no evidence
  assert.equal(wireGroupKey("h_abc123"), null); // content hash (off-plane)
  assert.equal(wireGroupKey("acp_summary_b7"), null); // kernel-rendered carrier
  assert.equal(wireGroupKey("msg_u0"), null); // client id
  assert.equal(wireGroupKey(""), null);
  assert.equal(wireGroupKey(undefined), null);
});

test("sameWireGroup: unindexed rid pairs — gap splits, equal/consecutive merge", () => {
  assert.equal(sameWireGroup({ id: "r1" }, { id: "r161" }), false); // the incident pair
  assert.equal(sameWireGroup({ id: "r161" }, { id: "r1" }), false); // backwards gap
  assert.equal(sameWireGroup({ id: "r1" }, { id: "r2" }), true); // consecutive
  assert.equal(sameWireGroup({ id: "r1059" }, { id: "r1059#p2" }), true); // parts
  assert.equal(sameWireGroup({ id: "r1059#p2" }, { id: "r1059#p3" }), true);
  assert.equal(sameWireGroup({ id: "r1" }, { id: "h_x" }), true); // no evidence
  assert.equal(sameWireGroup({}, {}), true);
});

test("sameWireGroup: a wireIndex on either side defers to the codec", () => {
  assert.equal(sameWireGroup({ wireIndex: 1 }, { wireIndex: 1 }), true);
  assert.equal(sameWireGroup({ wireIndex: 1 }, { wireIndex: 2 }), true);
  assert.equal(sameWireGroup({ wireIndex: 1, id: "r1" }, { id: "r161" }), true);
});

test("coreToOpenai: ledger rid gap splits the user run — leading message keeps its string shape", () => {
  const out = coreToOpenai([
    core("r1", "user", "帮我review下这个"),
    core("r161", "user", "<background-result>tail output</background-result>"),
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { role: "user", content: "帮我review下这个" });
  assert.equal((out[1] as { role: string }).role, "user");
  assert.equal(typeof (out[1] as { content: unknown }).content, "string");
});

test("coreToOpenai: consecutive rid cores still merge — append-only shape byte-unchanged", () => {
  const out = coreToOpenai([core("r1", "user", "A"), core("r2", "user", "B")]);
  assert.equal(out.length, 1);
  const content = (out[0] as { content: unknown }).content;
  assert.ok(Array.isArray(content));
  assert.equal(content.length, 2);
});

test("coreToOpenai: part cores sharing an element rid stay in one run", () => {
  const out = coreToOpenai([
    core("r1059", "user", "A"),
    core("r1059#p2", "user", "B"),
  ]);
  assert.equal(out.length, 1);
});

test("coreToOpenai: assistant rid gap splits emissions; consecutive stays merged", () => {
  const split = coreToOpenai([
    core("r1", "assistant", "A"),
    core("r161", "assistant", "B"),
  ]);
  assert.equal(split.length, 2);
  assert.equal((split[0] as { content: unknown }).content, "A");
  assert.equal((split[1] as { content: unknown }).content, "B");
  const merged = coreToOpenai([
    core("r1", "assistant", "A"),
    core("r2", "assistant", "B"),
  ]);
  assert.equal(merged.length, 1);
  assert.equal((merged[0] as { content: unknown }).content, "AB");
});

test("coreToOpenai: indexed cores keep wireIndex grouping — host path unchanged", () => {
  const same = coreToOpenai([
    core("r1", "user", "A", { wireIndex: 1 }),
    core("r161", "user", "B", { wireIndex: 1 }),
  ]);
  assert.equal(same.length, 1); // same wire message even across a rid gap
  const diff = coreToOpenai([
    core("r1", "user", "A", { wireIndex: 1 }),
    core("r2", "user", "B", { wireIndex: 2 }),
  ]);
  assert.equal(diff.length, 2);
});

test("coreToOpenai: no rid evidence → legacy adjacency merge", () => {
  const out = coreToOpenai([core("h_aaa", "user", "A"), core("h_bbb", "user", "B")]);
  assert.equal(out.length, 1);
});

test("coreToOpenai: a user-run gap does not disturb the surrounding assistant emission", () => {
  const out = coreToOpenai([
    core("r1", "user", "A"),
    core("r161", "user", "B"),
    core("r200", "assistant", "C"),
  ]);
  assert.equal(out.length, 3);
  assert.equal((out[0] as { content: unknown }).content, "A");
  assert.equal((out[2] as { role: string }).role, "assistant");
});

test("coreToAnthropic: rid gap splits same-role blocks into separate messages", () => {
  const split = coreToAnthropic([core("r1", "user", "A"), core("r161", "user", "B")]);
  assert.equal(split.length, 2);
  const merged = coreToAnthropic([core("r1", "user", "A"), core("r2", "user", "B")]);
  assert.equal(merged.length, 1);
  assert.equal((merged[0] as { content: unknown[] }).content.length, 2);
});

test("coreToGoogle: a rid gap does NOT split — Gemini requires alternating roles, the same-role merge is mandatory normalization (#3939 pins)", () => {
  // google.ts docstring (:19/:382/:397) + tests/wire-google.test.ts pin the
  // alternation contract: two adjacent user contents would be rejected
  // upstream. A ledger rid gap therefore keeps the legacy merge on this
  // lane — the fold-point cache loss stays, no unreachable shape is emitted.
  const out = coreToGoogle([core("r1", "user", "A"), core("r161", "user", "B")]);
  assert.equal(out.length, 1);
  const merged = coreToGoogle([core("r1", "user", "A"), core("r2", "user", "B")]);
  assert.equal(merged.length, 1);
});

test("coreToResponses: rid gap splits the user run into separate items", () => {
  const userItems = (out: ReturnType<typeof coreToResponses>) =>
    out.filter(
      (i) => (i as { type?: string }).type === "message" && (i as { role?: string }).role === "user",
    );
  assert.equal(userItems(coreToResponses([core("r1", "user", "A"), core("r161", "user", "B")])).length, 2);
  assert.equal(userItems(coreToResponses([core("r1", "user", "A"), core("r2", "user", "B")])).length, 1);
});

test("coreToResponses: rawResponsesItem sidecars survive a rid-gap split verbatim", () => {
  const rawA = { type: "message", role: "user", content: [{ type: "input_text", text: "A" }] };
  const rawB = { type: "message", role: "user", content: [{ type: "input_text", text: "B" }] };
  const out = coreToResponses([
    core("r1", "user", "A", { rawResponsesItem: rawA }),
    core("r161", "user", "B", { rawResponsesItem: rawB }),
  ]);
  const messages = out.filter((i) => (i as { type?: string }).type === "message");
  assert.equal(messages.length, 2);
  // each run is a single core whose display text matches its sidecar → the
  // native item is pushed verbatim (id binding #2929 intact across the split)
  assert.deepEqual(messages[0], rawA);
  assert.deepEqual(messages[1], rawB);
});
