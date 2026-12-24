// ---------------------------------------------------------------------------
// coverage-fingerprint.mjs — bounded fingerprint of the fold-block coverage
// state (egress-db-assert.mjs "D batch within fold target" grouping).
//
// The old code materialized, per flow op, one string per live block holding
// that block's FULL sorted effectiveMessageIds joined with "," , then sorted
// and joined the entries with "\u0000" — an unbounded diagnostic string that
// grows with the whole id corpus of the session (the drive-by issue's
// proposed hardening: hash instead of materialize, equality-exact).
//
// Equality semantics are preserved EXACTLY for legacy payloads (#9120:
// payloads carrying `coveredRanges` hash the sorted interval list in the
// coord component instead — see coverageEntryHash). The old entry string was
//   `${id}:${p.startSeq ?? ""}:${p.endSeq ?? ""}:${ids}:${p.active !== false}`
// with `ids = Array.isArray(p.effectiveMessageIds) ? [...ids].sort().join(",") : ""`,
// or `${id}:invalid` when the payload did not parse. Here the SAME component
// bytes are fed to sha256 incrementally (one update per component, same
// order, same string conversions — including join()'s null/undefined → ""
// rule), and the fingerprint is the sorted digests joined with "\u0000".
// Two coverage states compare equal iff their entry-string multisets were
// equal (sha256 collision probability ~2^-256 per pair — the tradeoff the
// issue accepted for a bounded fingerprint), and the fingerprint string is
// 64 chars per block regardless of how many ids a block carries.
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
  h.update(":");
  if (Array.isArray(p.effectiveMessageIds)) {
    const ids = [...p.effectiveMessageIds].sort();
    for (let i = 0; i < ids.length; i++) {
      if (i > 0) h.update(",");
      h.update(joinPart(ids[i]));
    }
  }
  h.update(":");
  h.update(String(p.active !== false));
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