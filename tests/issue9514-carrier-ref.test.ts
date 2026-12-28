/**
 * #9514 — the summary carrier is a first-class member of the reference space:
 * its ref is issued AT RECORD TIME (syncCarrierRidsFromLedger) under its msgid
 * handle, so byRaw[handle] === m<rid> for every live carrier row — the same
 * ref = rid invariant every flow row holds. These tests pin:
 *   - issuance + bidirectional consistency at record time (with the block
 *     write-back);
 *   - idempotence: re-syncing the same booked rid neither re-issues nor churns
 *     the map object;
 *   - re-fold retirement: the stale binding is tombstoned in deadRefs and the
 *     new rid re-issued;
 *   - guards (rid<1, non-carrier rows, empty view) never issue;
 *   - a live carrier row issues even when its block is not in state — the row,
 *     not the block, is the unit of the reference space;
 *   - a legacy BLOCKED binding retires cleanly (BLOCKED never entered byRef,
 *     so there is nothing to tombstone);
 *   - a rid collision fails loudly through the #9029 channel — no silent
 *     renumber, no fallback (rule 0);
 *   - fork source identity (review-B Finding 1): the fork seed keys a row
 *     by its OWN msgid when byRaw holds that handle — the child kernel's
 *     prev-skip holds (no throw, map untouched); the pre-fix r<rid>-keyed
 *     seed hits the occupied ref slot and fails loudly (#9029).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSession, syncCarrierRidsFromLedger } from "../src/session.ts";
import { BLOCKED_REF, assignRefs, type CompressionBlock, type CoreMessage } from "acp-kernel";
import type { EgressViewRow } from "../src/storage/egress-state.ts";
import { stampFlowNumbers } from "../src/server/egress-lane-io.ts";

function mkBlock(blockId: string, overrides: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId, runId: "9514-carrier-ref", tier: 1, summary: `summary ${blockId}`,
        directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
        compressedTokens: 100, createdAt: Date.parse("2026-12-01T00:00:00Z"), survivedCount: 0,
        generation: "young", active: true, ...overrides,
    };
}

const carrier = (msgid: string, rid: number): EgressViewRow =>
    ({ type: "acp_summary", msgid, rid, tokens: 20, bytes: "{}", role: "system", direction: "req" });

test("#9514: record-time issuance — byRaw[handle] === m<rid>, bidirectionally, with the block write-back", () => {
    const session = createSession("9514-issue");
    session.state.blocks = [mkBlock("b1")];
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 5)]);
    assert.equal(session.state.blocks[0].carrierRid, 5, "the booked rid is written back onto the block");
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], "m00005", "the carrier's ref IS m<rid> — no special case");
    assert.equal(session.state.messageRefs.byRef["m00005"], "acp_summary_b1", "the binding is bidirectional");
});

test("#9514: idempotent — re-syncing the same booked rid neither re-issues nor churns the map", () => {
    const session = createSession("9514-idem");
    session.state.blocks = [mkBlock("b1")];
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 5)]);
    const before = session.state.messageRefs;
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 5)]);
    assert.equal(session.state.messageRefs, before, "the map object is untouched — no churn");
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], "m00005");
    assert.equal(session.state.deadRefs, undefined, "no tombstones on the steady path");
});

test("#9514: re-fold — the stale binding is retired (tombstoned) and the new rid re-issued", () => {
    const session = createSession("9514-rebook");
    session.state.blocks = [mkBlock("b1")];
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 5)]);
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 9)]);
    assert.equal(session.state.blocks[0].carrierRid, 9, "the block follows the new booked rid");
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], "m00009", "the carrier re-issues at the new rid");
    assert.equal(session.state.messageRefs.byRef["m00009"], "acp_summary_b1");
    assert.equal(session.state.messageRefs.byRef["m00005"], undefined, "the stale binding is gone from byRef");
    assert.deepEqual(session.state.deadRefs, ["m00005"], "the stale ref is tombstoned — the deadRef machinery sees what it is");
});

test("#9514: multiple carriers in one view each issue their own m<rid>", () => {
    const session = createSession("9514-multi");
    session.state.blocks = [mkBlock("b1"), mkBlock("b2")];
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 5), carrier("acp_summary_b2", 6)]);
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], "m00005");
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b2"], "m00006");
    assert.equal(session.state.messageRefs.byRef["m00005"], "acp_summary_b1");
    assert.equal(session.state.messageRefs.byRef["m00006"], "acp_summary_b2");
    assert.equal(session.state.blocks[0].carrierRid, 5);
    assert.equal(session.state.blocks[1].carrierRid, 6);
});

test("#9514: guards never issue — rid<1, non-carrier rows, empty view", () => {
    const session = createSession("9514-guards");
    session.state.blocks = [mkBlock("b1")];
    syncCarrierRidsFromLedger(session, [
        { type: "acp_summary", msgid: "acp_summary_b1", rid: 0, tokens: 0, bytes: "{}", role: "system", direction: "req" },
        { type: "acp_summary", msgid: "acp_summary_b1", rid: -3, tokens: 0, bytes: "{}", role: "system", direction: "req" },
        { type: "text", msgid: "", rid: 7, tokens: 0, bytes: "{}", role: "user", direction: "req" },
    ]);
    syncCarrierRidsFromLedger(session, []);
    assert.deepEqual(session.state.messageRefs.byRaw, {}, "no ref was issued");
    assert.equal(session.state.blocks[0].carrierRid, undefined, "no block was touched");
});

test("#9514: a live carrier row issues its ref even when its block is not in state — the row is the unit of the reference space", () => {
    const session = createSession("9514-noblock");
    // No blocks in state; the flow view still carries a live carrier row (its
    // block was compacted away, the row lives until the fold's D-run). The
    // row is live, so it stays citable — the block write-back is simply skipped.
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b9", 8)]);
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b9"], "m00008", "the live carrier row is citable regardless of block presence");
    assert.equal(session.state.messageRefs.byRef["m00008"], "acp_summary_b9");
});

test("#9514: a legacy BLOCKED binding retires cleanly — no deadRefs pollution", () => {
    const session = createSession("9514-blocked");
    session.state.blocks = [mkBlock("b1")];
    // Pre-#9514 fork-shaped residue: the handle held the sentinel (the old
    // null-ref branch wrote byRaw[handle] = BLOCKED_REF). BLOCKED never
    // entered byRef, so retiring it must not tombstone anything.
    session.state.messageRefs.byRaw["acp_summary_b1"] = BLOCKED_REF;
    syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 5)]);
    assert.equal(session.state.messageRefs.byRaw["acp_summary_b1"], "m00005", "the BLOCKED residue is replaced by the real ref");
    assert.equal(session.state.messageRefs.byRef["m00005"], "acp_summary_b1");
    assert.equal(session.state.deadRefs, undefined, "BLOCKED never entered byRef — nothing to tombstone");
});

test("#9514: a rid collision fails loudly — the #9029 channel admits no fallback", () => {
    const session = createSession("9514-collision");
    session.state.blocks = [mkBlock("b1")];
    // rid 5 is already taken by a live conversation row in the ref map. A
    // carrier booking a taken rid must fail loudly, never silently renumber.
    session.state.messageRefs.byRaw["r5"] = "m00005";
    session.state.messageRefs.byRef["m00005"] = "r5";
    assert.throws(
        () => syncCarrierRidsFromLedger(session, [carrier("acp_summary_b1", 5)]),
        /rid-channel identity violation/,
        "a carrier booking a taken rid must fail loudly, never silently renumber",
    );
});

test("#9514 review-B Finding 1: the fork seed keys a row by its OWN msgid — the child kernel hits prev-skip, the pre-fix r<rid> seed throws", () => {
    // stampFlowNumbers keeps any byRaw-keyed identity, so the fork source
    // carries the row's own msgid and the child seed (deriveForkPrefix)
    // keys byRaw/byRef under that SAME handle — exactly what the kernel sees
    // when it replays the ledger bytes. prev-skip holds: no throw, map
    // untouched.
    const seed = { byRaw: { "host-abc": "m00003" }, byRef: { m00003: "host-abc" } };
    const kernelInput = [
        { id: "host-abc", role: "system", contentType: "text", text: "", ledgerSeq: 3 },
    ] as unknown as CoreMessage[];
    const res = assignRefs(kernelInput, { existing: seed, nextIndex: 4, egressPlaneOn: true });
    assert.equal(res.newlyAssigned, 0, "the handle-keyed seed hits prev-skip — no second ref");
    assert.deepEqual(res.map, seed, "the map is untouched");
    // Counterfactual (the pre-fix seed): stampFlowNumbers re-keyed the host
    // row to r<rid>, so the child seeded byRaw["r3"]/byRef["m00003"]="r3".
    // The kernel replays bytes keyed by host-abc with ledgerSeq=3 → the ref
    // slot is occupied → loud #9029 throw, never a silent second identity.
    const badSeed = { byRaw: { r3: "m00003" }, byRef: { m00003: "r3" } };
    assert.throws(
        () => assignRefs(kernelInput, { existing: badSeed, nextIndex: 4, egressPlaneOn: true }),
        /rid-channel identity violation/,
        "the pre-fix r<rid>-keyed seed hard-breaks the forked child",
    );
});

test("#9514 review-A F7: a compaction-tombstoned carrier survives the fork end-to-end — stamp keeps the handle, the child seed keys it, the child kernel prev-skips", () => {
    // Compaction archived the carrier's block: pruneRefsToLiveIds dropped
    // byRaw[handle] and tombstoned m00005 into deadRefs — but the ledger row
    // (bytes id = the handle) is still cited via isCitedRow's deadRef arm
    // (#9355 B1). stampFlowNumbers must KEEP the handle; re-keying it would
    // seed the child under r<rid> while the bytes say handle → the child's
    // first kernel turn hard-throws #9029, every turn forever (review-A
    // probe: seed r5 / bytes acp_summary_b7 → identity violation).
    const rebuilt = [
        { id: "acp_summary_b7", role: "system", contentType: "text", text: "" },
    ] as unknown as Parameters<typeof stampFlowNumbers>[0];
    const rows: EgressViewRow[] = [carrier("acp_summary_b7", 5)];
    const stamped = stampFlowNumbers(rebuilt, rows, {}, new Set(["m00005"]));
    assert.equal(stamped[0]!.id, "acp_summary_b7", "the tombstoned carrier keeps its handle — the kernel keyed it once");
    assert.equal(stamped[0]!.ledgerSeq, 5);
    // The child seed deriveForkPrefix builds for a kept row: rawId=handle,
    // ref=indexToRef(rid) — exactly the shape the bytes replay presents.
    const seed = { byRaw: { acp_summary_b7: "m00005" }, byRef: { m00005: "acp_summary_b7" } };
    const res = assignRefs(stamped as unknown as CoreMessage[], { existing: seed, nextIndex: 6, egressPlaneOn: true });
    assert.equal(res.newlyAssigned, 0, "the child kernel prev-skips — no second ref, no #9029");
    assert.deepEqual(res.map, seed, "the map is untouched");
    // Counterfactual: the re-keyed seed (the pre-F7-fix shape) hard-throws.
    const badSeed = { byRaw: { r5: "m00005" }, byRef: { m00005: "r5" } };
    assert.throws(
        () => assignRefs(stamped as unknown as CoreMessage[], { existing: badSeed, nextIndex: 6, egressPlaneOn: true }),
        /rid-channel identity violation/,
        "the re-keyed seed splits identity from the bytes and breaks the child",
    );
});
