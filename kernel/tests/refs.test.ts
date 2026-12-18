import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assignRefs,
  BLOCKED_REF,
  emptyRefMap,
  highestUsedIndex,
  indexToRef,
  rawForRef,
  refForRaw,
  refToIndex,
  rebuildRefIndex,
} from "../src/refs.js";
import type { CoreMessage } from "../src/types.js";

function msg(id: string, role: CoreMessage["role"] = "user"): CoreMessage {
  return { id, role, contentType: "text", text: id };
}

test("indexToRef zero-pads to 5 digits", () => {
  assert.equal(indexToRef(1), "m00001");
  assert.equal(indexToRef(42), "m00042");
  assert.equal(indexToRef(99999), "m99999");
});

test("indexToRef widens naturally beyond the old 99,999 cap (#483)", () => {
  // Byte-stable below the cap, natural width above (pad floor of 5).
  assert.equal(indexToRef(100000), "m100000");
  assert.equal(indexToRef(123456), "m123456");
  assert.equal(indexToRef(9_999_999), "m9999999");
});

test("indexToRef rejects out-of-range indices", () => {
  assert.throws(() => indexToRef(0));
  assert.throws(() => indexToRef(10_000_000));
  assert.throws(() => indexToRef(1.5));
});

test("refToIndex parses and normalizes", () => {
  assert.equal(refToIndex("m00001"), 1);
  assert.equal(refToIndex("m1"), 1);
  assert.equal(refToIndex("M0042"), 42);
  assert.equal(refToIndex("BLOCKED"), null);
  assert.equal(refToIndex("b3"), null);
  assert.equal(refToIndex("xyz"), null);
});

test("refToIndex accepts both widths and enforces the widened cap (#483)", () => {
  assert.equal(refToIndex("m100000"), 100000);
  assert.equal(refToIndex("m0000001"), 1); // leading zeros, 7 digits
  assert.equal(refToIndex("m9999999"), 9_999_999);
  assert.equal(refToIndex("m10000000"), null); // over cap
  assert.equal(refToIndex("m12345678"), null); // 8 digits — not a ref
});

test("assignRefs allocates across the 99,999 → 100,000 boundary (#483)", () => {
  const existing = emptyRefMap();
  existing.byRaw["raw-99999"] = "m99999";
  existing.byRef["m99999"] = "raw-99999";
  const { map, nextIndex, newlyAssigned } = assignRefs(
    [msg("raw-new-1"), msg("raw-new-2")],
    { existing, nextIndex: 99999 },
  );
  assert.equal(map.byRaw["raw-new-1"], "m100000");
  assert.equal(refToIndex(map.byRaw["raw-new-2"]!), 100001);
  assert.equal(nextIndex, 100002);
  assert.equal(newlyAssigned, 2);
});

test("assignRefs assigns sequential refs to new messages", () => {
  const messages = [msg("a"), msg("b"), msg("c")];
  const result = assignRefs(messages, {
    existing: emptyRefMap(),
    nextIndex: 1,
  });

  assert.equal(result.newlyAssigned, 3);
  assert.equal(refForRaw(result.map, "a"), "m00001");
  assert.equal(refForRaw(result.map, "b"), "m00002");
  assert.equal(refForRaw(result.map, "c"), "m00003");
  assert.equal(rawForRef(result.map, "m00002"), "b");
});

test("assignRefs preserves existing refs and continues numbering", () => {
  const existing = emptyRefMap();
  existing.byRaw["a"] = "m00001";
  existing.byRef["m00001"] = "a";

  const messages = [msg("a"), msg("b")];
  const result = assignRefs(messages, { existing, nextIndex: 5 });

  assert.equal(result.newlyAssigned, 1);
  assert.equal(refForRaw(result.map, "a"), "m00001");
  assert.equal(refForRaw(result.map, "b"), "m00005");
});

test("assignRefs marks protected messages as BLOCKED without consuming an index", () => {
  const messages = [msg("a"), msg("b"), msg("c")];
  const result = assignRefs(messages, {
    existing: emptyRefMap(),
    nextIndex: 1,
    isProtected: (m) => m.id === "b",
  });

  assert.equal(refForRaw(result.map, "a"), "m00001");
  assert.equal(refForRaw(result.map, "b"), BLOCKED_REF);
  assert.equal(refForRaw(result.map, "c"), "m00002");
  assert.equal(result.newlyAssigned, 2);
});

test("assignRefs skips messages per shouldSkip", () => {
  const messages = [msg("a"), msg("b"), msg("c")];
  const result = assignRefs(messages, {
    existing: emptyRefMap(),
    nextIndex: 1,
    shouldSkip: (m) => m.id === "b",
  });

  assert.equal(refForRaw(result.map, "b"), null);
  assert.equal(refForRaw(result.map, "a"), "m00001");
  assert.equal(refForRaw(result.map, "c"), "m00002");
});

test("assignRefs skips free indices already taken (no collision)", () => {
  const existing = emptyRefMap();
  existing.byRaw["old"] = "m00002";
  existing.byRef["m00002"] = "old";

  const result = assignRefs([msg("x")], { existing, nextIndex: 1 });
  assert.equal(refForRaw(result.map, "x"), "m00001");
  assert.equal(result.nextIndex, 2);
});

// #8878: (session, ledgerSeq) is a PK, so a ledger stamp's registry ref MUST
// equal indexToRef(ledgerSeq). A slot can be squatted by an earlier
// counter-allocated ref — a content-hash row that rode the kernel WITHOUT a
// ledgerSeq took a counter number, and once that row was folded/pruned its ref
// went DEAD while still holding the slot. The live ledger stamp must reclaim
// its number (evict the dead squatter) so ref == ledgerSeq == flow rid.
test("#8878: a ledger stamp reclaims its slot from a DEAD squatter", () => {
  const existing = emptyRefMap();
  // h_deadghost took m00100 via the counter in an earlier pass, then was
  // folded/pruned — its ref is dead but still squats the ledger slot.
  existing.byRaw["h_deadghost"] = "m00100";
  existing.byRef["m00100"] = "h_deadghost";

  // The live message whose ledgerSeq is 100 arrives. h_deadghost is NOT in the
  // visible set → dead → evicted; the ledger stamp reclaims m00100.
  const result = assignRefs([{ ...msg("r100"), ledgerSeq: 100 }], {
    existing,
    nextIndex: 1,
  });
  assert.equal(refForRaw(result.map, "r100"), "m00100");
  assert.equal(rawForRef(result.map, "m00100"), "r100");
  // The dead squatter's bindings are gone (ref number handed back).
  assert.equal(refForRaw(result.map, "h_deadghost"), null);
  assert.equal(rawForRef(result.map, "m00100"), "r100");
});

test("#8878: a ledger stamp never evicts a LIVE occupant", () => {
  const existing = emptyRefMap();
  existing.byRaw["live-other"] = "m00100";
  existing.byRef["m00100"] = "live-other";

  // live-other IS in the visible set (still owns its ref) — the arriving
  // ledger-100 message must NOT steal a ref from under a visible message; it
  // falls through to the counter instead.
  const result = assignRefs([{ ...msg("r100"), ledgerSeq: 100 }, msg("live-other")], {
    existing,
    nextIndex: 1,
  });
  // live-other keeps its existing ref (frozen).
  assert.equal(refForRaw(result.map, "live-other"), "m00100");
  // r100 did NOT reclaim m00100 (live occupant) — it fell to the counter.
  assert.notEqual(refForRaw(result.map, "r100"), "m00100");
});

test("rebuildRefIndex drops stale byRef entries and ignores BLOCKED", () => {
  const map = emptyRefMap();
  map.byRaw["a"] = "m00001";
  map.byRaw["b"] = BLOCKED_REF;
  map.byRef["m00099"] = "ghost";

  const rebuilt = rebuildRefIndex(map);
  assert.equal(rawForRef(rebuilt, "m00001"), "a");
  assert.equal(rawForRef(rebuilt, "m00099"), null);
});

test("highestUsedIndex returns max assigned numeric ref", () => {
  const map = emptyRefMap();
  map.byRaw["a"] = "m00003";
  map.byRaw["b"] = "m00010";
  map.byRaw["c"] = BLOCKED_REF;
  assert.equal(highestUsedIndex(map), 10);
});

test("parseBoundary accepts widened refs and keeps block refs unchanged (#483)", async () => {
  const { parseBoundary } = await import("../src/boundaries.js");
  const wide = parseBoundary("m100000");
  assert.ok(wide);
  assert.equal(wide!.kind, "message");
  assert.equal(wide!.numericId, 100000);
  assert.equal(parseBoundary("m9999999")!.numericId, 9_999_999);
  assert.equal(parseBoundary("m10000000"), null); // over the widened cap
  // Legacy-width strings keep resolving (leading-zero tolerant).
  assert.equal(parseBoundary("m00001")!.numericId, 1);
  assert.equal(parseBoundary("m1")!.numericId, 1);
  // Block refs were never width-coupled to message refs.
  assert.equal(parseBoundary("b3")!.kind, "block");
});

// #8797 tripwire: gated on the egress plane being ON (Config.egressPlaneOn,
// host-injected). Off-plane, ledgerSeq also gets stamped by the incremental
// lane / msgid pin, so h_ + ledgerSeq is the NORMAL state there — the
// tripwire must stay dormant.
test("#8797 tripwire fires on h_ ids only while the egress plane is on", () => {
  const H = "h_a1b2c3d4e5f60718";
  const opts = { existing: emptyRefMap(), nextIndex: 1 };
  // Plane ON: an h_ id is a rid-channel identity violation, with or without
  // a ledgerSeq riding along.
  assert.throws(
    () => assignRefs([msg(H)], { ...opts, egressPlaneOn: true }),
    /rid-channel identity violation.*content hash on the egress plane/,
  );
  assert.throws(
    () => assignRefs([{ ...msg(H), ledgerSeq: 1 }], { ...opts, egressPlaneOn: true }),
    /rid-channel identity violation/,
  );
  assert.throws(
    () => assignRefs([msg(`${H}_2`)], { ...opts, egressPlaneOn: true }),
    /rid-channel identity violation/,
  );
  // Plane ON, non-content-hash ids: unaffected.
  const ok = assignRefs([msg("r1234567890ab"), msg("msg_client_1")], { ...opts, egressPlaneOn: true });
  assert.equal(ok.newlyAssigned, 2);
  // Plane OFF / unset: h_ + ledgerSeq is the normal off-plane state — no throw.
  assignRefs([{ ...msg(H), ledgerSeq: 1 }], { ...opts, egressPlaneOn: false });
  assignRefs([{ ...msg(H), ledgerSeq: 1 }], opts);
});

test("#8797 tripwire never sees skipped messages (retrieved injections)", () => {
  const H = "h_a1b2c3d4e5f60718";
  const res = assignRefs([{ id: `acp_retrieved_${H}`, role: "user", contentType: "text", text: "x" }], {
    existing: emptyRefMap(),
    nextIndex: 1,
    egressPlaneOn: true,
    shouldSkip: (m) => m.id.startsWith("acp_retrieved_"),
  });
  assert.equal(res.newlyAssigned, 0);
});
