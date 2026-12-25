import { test } from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { coverageEntryHash, coverageFingerprint } from "../scripts/gate/coverage-fingerprint.mjs";

// coverage-fingerprint.mjs is the bounded replacement for the coverage
// fingerprint egress-db-assert.mjs used to materialize as one giant join
// string (every live block's FULL effectiveMessageIds list, joined) — the
// drive-by issue's proposed hardening. The contract pinned here: the hashed
// bytes are EXACTLY the old entry-string bytes, so coverage-group equality
// decisions ("D batch within fold target", coverageGroups) are unchanged,
// while the fingerprint string stays 64 chars per block.

// Reference = the deleted entry construction from egress-db-assert.mjs
// (mirrored line-for-line, including the `${id}:invalid` unparseable path).
function refEntry(id: string, payload: string): string {
  let p;
  try { p = JSON.parse(payload); } catch { return `${id}:invalid`; }
  const ids = Array.isArray(p.effectiveMessageIds) ? [...p.effectiveMessageIds].sort().join(",") : "";
  return `${id}:${p.startSeq ?? ""}:${p.endSeq ?? ""}:${ids}:${p.active !== false}`;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const PAYLOADS: string[] = [
  JSON.stringify({ startSeq: 3, endSeq: 10, effectiveMessageIds: ["m5", "m2", "m9"], active: true }),
  JSON.stringify({ startSeq: 3, endSeq: 10, effectiveMessageIds: ["m9", "m2", "m5", "m2"], active: true }),
  JSON.stringify({ startSeq: 0, endSeq: 0, effectiveMessageIds: [], active: false }),
  JSON.stringify({ effectiveMessageIds: ["m1"] }),
  JSON.stringify({ startSeq: null, endSeq: null, effectiveMessageIds: null, active: null }),
  JSON.stringify({ startSeq: "7", endSeq: "9", effectiveMessageIds: "m1,m2" }),
  JSON.stringify({ effectiveMessageIds: [3, 1, 2, 10] }),
  JSON.stringify({ effectiveMessageIds: [null, "m1", undefined, 5] }),
  JSON.stringify({ effectiveMessageIds: { notAnArray: true } }),
  JSON.stringify({ effectiveMessageIds: ["m1", "m2"], active: 0 }),
  JSON.stringify({ effectiveMessageIds: ["m1", "m2"], active: "false" }),
  JSON.stringify({}),
  "{}",
  "[]",
  "[1,2]",
  '{"eff":{"_nested":true},"startSeq":1,"endSeq":2}',
  JSON.stringify({ startSeq: 1, endSeq: 2, effectiveMessageIds: ["中文m1", "🚀m2", "m10", "m2"] }),
  "{not valid json",
  "",
  "   ",
];

test("coverageEntryHash: hashed bytes === sha256 of the old entry string, for every fixture payload", () => {
  for (const id of ["b0", "b14", "block-ünïcødé", ""]) {
    for (const payload of PAYLOADS) {
      assert.equal(
        coverageEntryHash(id, payload),
        sha256(refEntry(id, payload)),
        `id=${JSON.stringify(id)} payload=${payload.slice(0, 60)}`,
      );
    }
  }
});

test("coverageEntryHash: #9120 payloads hash the sorted coveredRanges (coord component alive)", () => {
  const a = JSON.stringify({ coveredRanges: [{ start: 3, end: 10 }, { start: 12, end: 15 }], effectiveMessageIds: ["m5"], active: true });
  const b = JSON.stringify({ coveredRanges: [{ start: 12, end: 15 }, { start: 3, end: 10 }], effectiveMessageIds: ["m5"], active: true });
  const c = JSON.stringify({ coveredRanges: [{ start: 3, end: 10 }], effectiveMessageIds: ["m5"], active: true });
  assert.equal(coverageEntryHash("b1", a), coverageEntryHash("b1", b), "interval order does not matter");
  assert.notEqual(coverageEntryHash("b1", a), coverageEntryHash("b1", c), "different coverage hashes differently");
  const empty = JSON.stringify({ coveredRanges: [], effectiveMessageIds: [], active: true });
  const legacyUnproven = JSON.stringify({ startSeq: 0, endSeq: 0, effectiveMessageIds: [], active: true });
  assert.notEqual(coverageEntryHash("b1", empty), coverageEntryHash("b1", legacyUnproven), "new-shape [] and legacy 0/0 are different coord components");
});

test("coverageEntryHash: unparseable payload hashes the old `${id}:invalid` entry", () => {
  assert.equal(coverageEntryHash("b7", "{oops"), sha256("b7:invalid"));
});

test("coverageFingerprint: equal old entry multisets ⇒ equal fingerprints (insertion order irrelevant)", () => {
  const a: Array<[string, { payload: string }]> = [
    ["b1", { payload: PAYLOADS[0] }],
    ["b2", { payload: PAYLOADS[1] }],
    ["b3", { payload: PAYLOADS[17] }],
  ];
  const b: Array<[string, { payload: string }]> = [
    ["b3", { payload: PAYLOADS[17] }],
    ["b2", { payload: PAYLOADS[1] }],
    ["b1", { payload: PAYLOADS[0] }],
  ];
  assert.equal(coverageFingerprint(a), coverageFingerprint(b));
  assert.equal(coverageFingerprint(new Map(a)), coverageFingerprint(b));
});

test("coverageFingerprint: any single-component difference changes the fingerprint", () => {
  const base: Array<[string, { payload: string }]> = [
    ["b1", { payload: JSON.stringify({ startSeq: 1, endSeq: 2, effectiveMessageIds: ["m1", "m2"], active: true }) }],
    ["b2", { payload: JSON.stringify({ startSeq: 3, endSeq: 4, effectiveMessageIds: ["m3"], active: true }) }],
  ];
  const fp = coverageFingerprint(base);
  const withB1 = (payload: string): Array<[string, { payload: string }]> => [["b1", { payload }], base[1]];
  assert.notEqual(coverageFingerprint(withB1(JSON.stringify({ startSeq: 1, endSeq: 2, effectiveMessageIds: ["m1", "m3"], active: true }))), fp, "ids differ");
  assert.notEqual(coverageFingerprint(withB1(JSON.stringify({ startSeq: 1, endSeq: 9, effectiveMessageIds: ["m1", "m2"], active: true }))), fp, "endSeq differs");
  assert.notEqual(coverageFingerprint(withB1(JSON.stringify({ startSeq: 1, endSeq: 2, effectiveMessageIds: ["m1", "m2"], active: false }))), fp, "active differs");
  assert.notEqual(coverageFingerprint(withB1("{corrupt")), fp, "invalid payload differs");
  assert.notEqual(coverageFingerprint([["bX", base[0][1]], base[1]]), fp, "block id differs");
});

test("coverageFingerprint: numeric-vs-string startSeq stay equal (old template interpolation did too)", () => {
  const n: Array<[string, { payload: string }]> = [["b1", { payload: JSON.stringify({ startSeq: 3, endSeq: 10 }) }]];
  const s: Array<[string, { payload: string }]> = [["b1", { payload: JSON.stringify({ startSeq: "3", endSeq: "10" }) }]];
  assert.equal(coverageFingerprint(n), coverageFingerprint(s));
});

test("coverageFingerprint: bounded size — 50k ids per block still yields 64-char digests", () => {
  const manyIds = Array.from({ length: 50000 }, (_, i) => `m${String(i).padStart(6, "0")}`);
  const entries: Array<[string, { payload: string }]> = [
    ["b1", { payload: JSON.stringify({ startSeq: 0, endSeq: 50000, effectiveMessageIds: manyIds }) }],
    ["b2", { payload: JSON.stringify({ startSeq: 50000, endSeq: 90000, effectiveMessageIds: [...manyIds].reverse() }) }],
  ];
  const fp = coverageFingerprint(entries);
  assert.equal(fp.length, 64 * 2 + 1); // two digests + one \u0000 separator
  // The old materialized entry strings would have been ~400KB each here.
  assert.ok(refEntry("b1", entries[0][1].payload).length > 300000);
  assert.ok(coverageEntryHash("b1", entries[0][1].payload).length === 64);
});