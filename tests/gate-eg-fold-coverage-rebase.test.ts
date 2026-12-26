import { test } from "node:test";
import assert from "node:assert";
import { checkFoldCoverage } from "../scripts/gate/eg-fold-coverage.mjs";

// #9414 / rebase-retirement regression for the fold-coverage claim rule.
//
// A later "rebase" D batch retires an EARLIER fold block's covered rids. The
// proximity claim assigns each D to the first coverage group at/after its op,
// so that rebase D is credited to a LATER group, leaving the earlier group
// unclaimed — a false positive ("no D batch") even though the earlier fold's
// messages ARE retired. checkFoldCoverage must credit the earlier group when its
// OWN fold-birth covered rids were all retired by some D at/after the group's op.
//
// Mirrors the compress-health gate shape: fold b19 (coverage group 467) covering
// rids 412/413 — server-issued "r<rid>" effectiveMessageIds with an EMPTY msgid
// column (#9013 identity=rid) — retired by the rebase D at op 471, which
// proximity-claim assigns to group 472 (b20) instead.
//
// Direct unit test of checkFoldCoverage(flowRows, blockFlow) — no DB, isolates
// the coverage-claim logic from the rest of egress-db-assert.

// Flow row builders. msgid is "" (empty) like the real server-issued rows, so the
// "r<rid>" effectiveMessageIds must resolve through the rid path, not the msgid path.
// bytes must be valid JSON (safeJson(null) returns null, not {}, and the
// residue/compress probes read core.contentType off it). "text" keeps the row out
// of the compress-tool residue path.
const iRow = (op, rid, after) => ({ op_seq: op, row_type: "I", rid, msgid: "", part_num: null, payload: JSON.stringify({ after }), bytes: JSON.stringify({ id: "", contentType: "text" }) });
const dRow = (op, start, end) => ({ op_seq: op, row_type: "D", rid: null, msgid: null, part_num: null, payload: JSON.stringify({ start, end }), bytes: null });
const blockI = (op, flowOp, blockId, effIds) => ({ op_seq: op, flow_op_seq: flowOp, row_type: "I", block_id: blockId, payload: JSON.stringify({ effectiveMessageIds: effIds, summaryText: "fold " + blockId, full: "full " + blockId, active: true }) });

test("rebase D retiring an earlier fold's rids claims that coverage group (no false positive)", () => {
  // rid 2 and rid 3 are siblings (both after 1) so live order is 1,3,2 and the
  // D start=3 end=2 resolves (si<ei) with anchor rid 1 (flanked -> D-gate exempt).
  // b2 at group 7 makes proximity send D@5 to group 7, leaving group 4 to the
  // rebase-retirement credit.
  const flowRows = [
    iRow(1, 1, null),
    iRow(2, 2, 1),
    iRow(3, 3, 1),                       // sibling of rid 2 -> live [1,3,2]
    blockI(4, 4, "b1", ["r2", "r3"]),    // coverage group 4 (fold b1 covers rids 2,3)
    dRow(5, 3, 2),                       // rebase D retires rids 3,2 (flanked by anchor 1)
    iRow(6, 4, 1),
    blockI(7, 7, "b2", ["r4"]),          // coverage group 7 (b2)
  ];
  const blockFlow = [blockI(4, 4, "b1", ["r2", "r3"]), blockI(7, 7, "b2", ["r4"])];
  const res = checkFoldCoverage(flowRows, blockFlow);
  // group 4 must be claimed via the rebase D@5 (retired rids 2,3); proximity alone
  // assigns D@5 to group 7. Pre-fix this failed with "block group flow_op_seq 4:
  // no D batch" — the exact compress-health gate false positive.
  assert.equal(res.pass, true, "expected pass, got bad=" + res.bad + ": " + res.note);
  assert.equal(res.bad, 0, "expected bad=0, got: " + res.note);
});

test("a fold whose rids are NEVER retired still fails (the #9414 canary holds)", () => {
  // b1 covers rids 2,3; a D retires only rid 4 (flanked). rids 2,3 are never
  // retired, so group 4 must stay unclaimed -> the assertion still catches the
  // #9414 shape (fold books a summary but never deletes the folded messages).
  const flowRows = [
    iRow(1, 1, null),
    iRow(2, 2, 1),
    iRow(3, 3, 2),
    blockI(4, 4, "b1", ["r2", "r3"]),    // coverage group 4
    iRow(5, 4, 3),
    dRow(6, 4, 4),                       // retires rid 4 only (flanked by anchor 3)
  ];
  const blockFlow = [blockI(4, 4, "b1", ["r2", "r3"])];
  const res = checkFoldCoverage(flowRows, blockFlow);
  assert.equal(res.pass, false, "expected FAIL (rids 2,3 never retired), got pass with note: " + res.note);
  assert.ok(res.bad >= 1, "expected bad>=1");
  assert.match(res.note, /no D batch/, "expected 'no D batch' in note, got: " + res.note);
});
