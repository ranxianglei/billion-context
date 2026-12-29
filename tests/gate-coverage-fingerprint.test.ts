import { test } from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { coverageEntryHash, coverageFingerprint } from "../scripts/gate/coverage-fingerprint.mjs";

// coverage-fingerprint.mjs is the bounded replacement for the coverage
// fingerprint egress-db-assert.mjs used to materialize as one giant join
// string. Contract as of #9361: the hash covers ONLY the retirement proof —
// a block's coveredRanges (sorted "start-end" coord list), or the retired
// startSeq/endSeq pair for legacy payloads.
// effectiveMessageIds are deliberately NOT hashed: summary references grow
// with every distill/recompress (carried blocks keep coveredRanges frozen at
// birth, #8242), so hashing ids made each distill U row open a new coverage
// group and [5] part 2 demanded a D batch that no fold had created — the
// permanent false red of issue #9327. The fold TARGET inside
// egress-db-assert.mjs part 1 still uses effectiveMessageIds; only the
// change-detection component dropped.
// #9361 extended the same criterion: active is NOT hashed either —
// decompress (#5765) and syncBlocks (#3844/#3845) flip it out-of-band with
// no fold and no D batch, so hashing it made each flip open a coverage
// group and [5] part 2 demand a D batch that no fold had created (issue
// #9361 category 1). A real fold still opens its group through
// coveredRanges, so the assertion keeps its teeth.

const jp = (x: unknown) => (x === null || x === undefined ? "" : String(x));

// Reference = the retirement-only entry construction (#9327 ids out,
// #9361 active out), mirrored line-for-line including the `${id}:invalid`
// unparseable path.
function refEntry(id: string, payload: string): string {
  let p;
  try { p = JSON.parse(payload); } catch { return `${id}:invalid`; }
  let coord: string;
  if (Array.isArray(p.coveredRanges)) {
    const ranges = [...p.coveredRanges].sort((a, b) =>
      (a?.start ?? 0) - (b?.start ?? 0) || (a?.end ?? 0) - (b?.end ?? 0));
    coord = ranges.map((r) => `${jp(r?.start)}-${jp(r?.end)}`).join(",");
  } else {
    coord = `${p.startSeq ?? ""}:${p.endSeq ?? ""}`;
  }
  return `${id}:${coord}`;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const PAYLOADS: string[] = [
  // legacy shapes (startSeq/endSeq coord); ids ride along but must NOT affect the hash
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
  // #9120 coveredRanges shapes — the coord component
  JSON.stringify({ coveredRanges: [{ start: 3, end: 10 }], effectiveMessageIds: ["m5"], active: true }),
  JSON.stringify({ coveredRanges: [{ start: 12, end: 15 }, { start: 3, end: 10 }], effectiveMessageIds: [], active: true }),
  JSON.stringify({ coveredRanges: [], effectiveMessageIds: ["m1"], active: true }),
  JSON.stringify({ coveredRanges: [{ start: null, end: null }], active: true }),
  JSON.stringify({ coveredRanges: [{ start: 1, end: 77 }], effectiveMessageIds: Array.from({ length: 77 }, (_, i) => `m${i + 1}`), active: true }),
];

test("coverageEntryHash: hashed bytes === sha256 of the retirement-only entry string, for every fixture payload", () => {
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

test("#9327: growing effectiveMessageIds (distill/recompress) do NOT change the hash — coverage is the retirement proof only", () => {
  // The issue's exact shape: b1 born covering rid 1..77; a distill U row
  // grows the summary references to m1..m269 while coveredRanges stays the
  // birth fact. Pre-#9327 the ids component made these hash differently,
  // opening a coverage group with no D batch — the false red.
  const born = JSON.stringify({ coveredRanges: [{ start: 1, end: 77 }], effectiveMessageIds: Array.from({ length: 77 }, (_, i) => `m${i + 1}`), active: true });
  const distilled = JSON.stringify({ coveredRanges: [{ start: 1, end: 77 }], effectiveMessageIds: Array.from({ length: 269 }, (_, i) => `m${i + 1}`), active: true });
  assert.equal(coverageEntryHash("b1", born), coverageEntryHash("b1", distilled), "ids growth with frozen coverage must hash equal");
  // same on the legacy coord shape
  const bornLegacy = JSON.stringify({ startSeq: 1, endSeq: 77, effectiveMessageIds: ["m1"], active: true });
  const distilledLegacy = JSON.stringify({ startSeq: 1, endSeq: 77, effectiveMessageIds: ["m1", "m2", "m3"], active: true });
  assert.equal(coverageEntryHash("b1", bornLegacy), coverageEntryHash("b1", distilledLegacy), "ids growth with legacy coords must hash equal");
  // but a REAL coverage change still hashes differently (the assertion keeps its teeth)
  const retired = JSON.stringify({ coveredRanges: [{ start: 1, end: 78 }], effectiveMessageIds: Array.from({ length: 269 }, (_, i) => `m${i + 1}`), active: true });
  assert.notEqual(coverageEntryHash("b1", distilled), coverageEntryHash("b1", retired), "coveredRanges change must still hash differently");
  // #9361: flipping active does NOT change the hash either — decompress
  // (#5765) and syncBlocks (#3844/#3845) flip active out-of-band with no
  // fold and no D batch; active is not a retirement proof (the pre-#9361
  // "active flip must still hash differently" contract is retired here).
  const inactive = JSON.stringify({ coveredRanges: [{ start: 1, end: 77 }], effectiveMessageIds: Array.from({ length: 77 }, (_, i) => `m${i + 1}`), active: false });
  assert.equal(coverageEntryHash("b1", born), coverageEntryHash("b1", inactive), "active flip with frozen coverage must hash equal");
});

test("#9361: out-of-band active flips (decompress #5765 / syncBlocks #3844/#3845) do NOT open a coverage group — active is not a retirement proof", () => {
  // The issue's exact shape: a block born active; a host-side syncBlocks U
  // row flips it inactive; a decompress U row flips it back — coord frozen
  // throughout, no fold and no D batch behind any flip. Pre-#9361 the hash
  // carried active, so each flip opened a coverage group and [5] part 2
  // demanded a D batch that no fold had created (wide-gate 1225: opencode
  // op 288 b1+b2 active→false together, pi b1 off@45/on@88 + b2 off@76/on@106,
  // dsh op 1766 b3+b5 active→false).
  const born = JSON.stringify({ coveredRanges: [{ start: 1, end: 30 }], effectiveMessageIds: ["m1", "m2", "m30"], active: true });
  const syncInactive = JSON.stringify({ coveredRanges: [{ start: 1, end: 30 }], effectiveMessageIds: ["m1", "m2", "m30"], active: false });
  const deactReactivate = JSON.stringify({ coveredRanges: [{ start: 1, end: 30 }], effectiveMessageIds: ["m1", "m2", "m30"], active: true });
  assert.equal(coverageEntryHash("b1", born), coverageEntryHash("b1", syncInactive), "deactivation without a fold must hash equal");
  assert.equal(coverageEntryHash("b1", syncInactive), coverageEntryHash("b1", deactReactivate), "reactivation without a fold must hash equal");
  const b2born = JSON.stringify({ coveredRanges: [{ start: 31, end: 40 }], effectiveMessageIds: [], active: true });
  const b2inactive = JSON.stringify({ coveredRanges: [{ start: 31, end: 40 }], effectiveMessageIds: [], active: false });
  assert.equal(
    coverageFingerprint([["b1", { payload: born }], ["b2", { payload: b2born }]]),
    coverageFingerprint([["b1", { payload: syncInactive }], ["b2", { payload: b2inactive }]]),
    "fingerprint of out-of-band-flipped blocks must equal the fingerprint before the flips",
  );
  // Periodic survivedCount rows ride along free too: same coord, only the
  // liveness counter changes — they are block events but not coverage.
  const periodic = JSON.stringify({ coveredRanges: [{ start: 1, end: 30 }], effectiveMessageIds: ["m1", "m2", "m30"], active: true, survivedCount: 17 });
  assert.equal(coverageEntryHash("b1", periodic), coverageEntryHash("b1", born), "survivedCount-only U rows must hash equal");
  // and the teeth stay: a REAL coverage change under active:false still
  // hashes differently (a refold behind a decompress is still a fold).
  const refoldWhileInactive = JSON.stringify({ coveredRanges: [{ start: 1, end: 31 }], effectiveMessageIds: ["m1", "m31"], active: false });
  assert.notEqual(coverageEntryHash("b1", syncInactive), coverageEntryHash("b1", refoldWhileInactive), "coord change under active:false must still hash differently");
});

test("coverageEntryHash: unparseable payload hashes the `${id}:invalid` entry", () => {
  assert.equal(coverageEntryHash("b7", "{oops"), sha256("b7:invalid"));
});

test("coverageFingerprint: equal entry multisets ⇒ equal fingerprints (insertion order irrelevant)", () => {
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

test("coverageFingerprint: retirement-proof difference changes the fingerprint; ids-only difference does not", () => {
  const base: Array<[string, { payload: string }]> = [
    ["b1", { payload: JSON.stringify({ startSeq: 1, endSeq: 2, effectiveMessageIds: ["m1", "m2"], active: true }) }],
    ["b2", { payload: JSON.stringify({ startSeq: 3, endSeq: 4, effectiveMessageIds: ["m3"], active: true }) }],
  ];
  const fp = coverageFingerprint(base);
  const withB1 = (payload: string): Array<[string, { payload: string }]> => [["b1", { payload }], base[1]];
  // ids-only growth: EQUAL (#9327 — summary references are not coverage)
  assert.equal(coverageFingerprint(withB1(JSON.stringify({ startSeq: 1, endSeq: 2, effectiveMessageIds: ["m1", "m2", "m3", "m999"], active: true }))), fp, "ids growth alone must not change the fingerprint");
  // retirement proof changes: DIFFERENT
  assert.notEqual(coverageFingerprint(withB1(JSON.stringify({ startSeq: 1, endSeq: 9, effectiveMessageIds: ["m1", "m2"], active: true }))), fp, "endSeq differs");
  // active flip alone: EQUAL (#9361 — out-of-band decompress/syncBlocks flips are not coverage)
  assert.equal(coverageFingerprint(withB1(JSON.stringify({ startSeq: 1, endSeq: 2, effectiveMessageIds: ["m1", "m2"], active: false }))), fp, "active flip alone must not change the fingerprint");
  assert.notEqual(coverageFingerprint(withB1("{corrupt")), fp, "invalid payload differs");
  assert.notEqual(coverageFingerprint([["bX", base[0][1]], base[1]]), fp, "block id differs");
  const covered = JSON.stringify({ coveredRanges: [{ start: 1, end: 2 }], active: true });
  const covered2 = JSON.stringify({ coveredRanges: [{ start: 1, end: 3 }], active: true });
  assert.notEqual(coverageFingerprint(withB1(covered)), coverageFingerprint(withB1(covered2)), "coveredRanges differ");
});

test("coverageFingerprint: numeric-vs-string startSeq stay equal (old template interpolation did too)", () => {
  const n: Array<[string, { payload: string }]> = [["b1", { payload: JSON.stringify({ startSeq: 3, endSeq: 10 }) }]];
  const s: Array<[string, { payload: string }]> = [["b1", { payload: JSON.stringify({ startSeq: "3", endSeq: "10" }) }]];
  assert.equal(coverageFingerprint(n), coverageFingerprint(s));
});

test("coverageFingerprint: bounded size — 50k ids per block still yields 64-char digests, and ids never enter the hash", () => {
  const manyIds = Array.from({ length: 50000 }, (_, i) => `m${String(i).padStart(6, "0")}`);
  const entries: Array<[string, { payload: string }]> = [
    ["b1", { payload: JSON.stringify({ startSeq: 0, endSeq: 50000, effectiveMessageIds: manyIds }) }],
    ["b2", { payload: JSON.stringify({ startSeq: 50000, endSeq: 90000, effectiveMessageIds: [...manyIds].reverse() }) }],
  ];
  const fp = coverageFingerprint(entries);
  assert.equal(fp.length, 64 * 2 + 1); // two digests + one \u0000 separator
  assert.equal(coverageEntryHash("b1", entries[0][1].payload).length, 64);
  // the pre-fix materialized entry strings would have been ~400KB each here;
  // the hash is bounded AND blind to the id corpus
  const noIds = JSON.stringify({ startSeq: 0, endSeq: 50000, effectiveMessageIds: [] });
  assert.equal(coverageEntryHash("b1", entries[0][1].payload), coverageEntryHash("b1", noIds), "50k ids hash identical to zero ids");
});
