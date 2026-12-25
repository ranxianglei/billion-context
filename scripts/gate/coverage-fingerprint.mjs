// ---------------------------------------------------------------------------
// coverage-fingerprint.mjs — bounded fingerprint of the fold-block coverage
// state (egress-db-assert.mjs "D batch within fold target" grouping).
//
// #9327: the hash covers ONLY the retirement proof — a block's
// coveredRanges (the sorted interval list; or the retired startSeq/endSeq
// pair for legacy payloads, #9120). The old shape also
// hashed effectiveMessageIds, which made every distill/recompress U row look
// like a coverage change: summary references GROW as blocks get distilled
// (carried blocks keep coveredRanges frozen at birth, #8242), so [5] part 2
// opened a coverage group per distill and demanded a D batch that no fold
// had created — a permanent false red on any session that distilled (the
// wide-gate dsh/opencode/pi egress lanes). effectiveMessageIds remain the
// fold TARGET inside egress-db-assert.mjs part 1 (what a D batch may
// retire); only the change-detection component dropped.
//
// #9361: the active flag is OUT too — same criterion, applied literally.
// Host-side out-of-band ops flip active without any fold: decompress (#5765)
// re-activates a block, syncBlocks (#3844/#3845) flips it either way. active
// is not a retirement proof, so hashing it opened a coverage group per flip
// and [5] part 2 demanded a D batch no fold had created — the false red of
// issue #9361 category 1 (wide-gate 1225: opencode op 288 b1+b2 active→false
// together, pi b1 off@45/on@88 + b2 off@76/on@106, dsh op 1766 b3+b5
// active→false). A real fold still opens its group through coveredRanges
// (a newborn block adds a fingerprint entry; a refold changes the coord),
// so the assertion keeps its teeth on 换折叠不给 D.
//
// Bounded: sha256 per entry (64 chars per block regardless of corpus size),
// digests sorted and joined with "\u0000" — equality-exact up to the ~2^-256
// collision probability the hardening accepted. Entry bytes: `${id}:invalid`
// when the payload does not parse, otherwise `${id}:${coord}` with
// coord = the coveredRanges list sorted and joined "s-e,..." (join()'s
// null/undefined → "" rule via joinPart) or `${startSeq}:${endSeq}` for
// legacy payloads — the pre-#9120 entry string minus its ids component and
// (since #9361) minus its active component.
// ---------------------------------------------------------------------------
import { createHash } from "node:crypto";

// join(",") converts null/undefined elements to "" (and everything else via
// String()); default .sort() compares String(element) — replicate both so the
// hashed bytes match the old joined string for ANY payload element type.
const joinPart = (x) => (x === null || x === undefined ? "" : String(x));

export function coverageEntryHash(id, payload) {
  const h = createHash("sha256");
  h.update(String(id));
  h.update(":");
  let p;
  try { p = JSON.parse(payload); } catch {
    h.update("invalid");
    return h.digest("hex");
  }
  if (Array.isArray(p.coveredRanges)) {
    // #9120: coverage is a multi-interval proof — the intervals ARE the
    // coord component (the retired startSeq/endSeq pair would hash to the
    // dead "" for every current payload). Sorted by (start,end) so equal
    // coverage states hash equal regardless of array order.
    const ranges = [...p.coveredRanges].sort((a, b) =>
      (a?.start ?? 0) - (b?.start ?? 0) || (a?.end ?? 0) - (b?.end ?? 0));
    for (let i = 0; i < ranges.length; i++) {
      if (i > 0) h.update(",");
      h.update(`${joinPart(ranges[i]?.start)}-${joinPart(ranges[i]?.end)}`);
    }
  } else {
    h.update(String(p.startSeq ?? ""));
    h.update(":");
    h.update(String(p.endSeq ?? ""));
  }
  // #9327: effectiveMessageIds deliberately NOT hashed — summary references
  // grow with every distill/recompress while coveredRanges stays the birth
  // fact (#8242 carried blocks); hashing ids opened a coverage group per
  // distill and made [5] part 2 demand a D batch no fold had created.
  // #9361: active deliberately NOT hashed either — decompress (#5765) and
  // syncBlocks (#3844/#3845) flip it out-of-band with no fold and no D
  // batch; active is not a retirement proof.
  return h.digest("hex");
}

// blockEntries: iterable of [blockId, row] where row carries `payload`
// (the egress_block_flow/block_state JSON payload string).
export function coverageFingerprint(blockEntries) {
  return [...blockEntries]
    .map(([id, row]) => coverageEntryHash(id, row.payload))
    .sort()
    .join("\u0000");
}