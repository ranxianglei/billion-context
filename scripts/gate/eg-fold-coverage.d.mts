// eg-fold-coverage.mjs — the "every fold block is retired by a D batch"
// contract. Type declaration so the TS regression test importing this gate
// script typechecks under strict mode (same convention as the sibling
// coverage-fingerprint.d.mts / bounded-read.d.mts declarations).

/** One egress_flow row as consumed by checkFoldCoverage (session-scoped, ORDER BY op_seq ASC).
 *  rid/msgid/part_num/bytes are present on real server-issued I/D rows; they are
 *  optional here because a caller may hand the checker a heterogeneous row stream
 *  (the regression test interleaves block-flow rows), and the checker reads each
 *  field defensively. */
interface EgressFlowRow {
  op_seq: number;
  row_type: string;
  payload: string;
  rid?: number | null;
  msgid?: string | null;
  part_num?: number | null;
  bytes?: string | null;
}

/** One egress_block_flow row as consumed by checkFoldCoverage (session-scoped, ORDER BY op_seq ASC). */
interface EgressBlockFlowRow {
  op_seq: number;
  flow_op_seq: number | null;
  row_type: string;
  block_id: string;
  payload: string;
}

interface FoldCoverageResult {
  pass: boolean;
  bad: number;
  badIds: string[];
  note: string;
}

export function checkFoldCoverage(
  flowRows: readonly EgressFlowRow[],
  blockFlow: readonly EgressBlockFlowRow[],
): FoldCoverageResult;
