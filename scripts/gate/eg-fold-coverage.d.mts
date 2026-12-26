// ---------------------------------------------------------------------------
// Type declarations for eg-fold-coverage.mjs — the "every fold block is retired
// by a D batch" contract. The gate lanes feed in egress_flow / egress_block_flow
// rows; the assertion returns a verdict. The flow-row fields beyond the common
// (op_seq / row_type / payload) are optional because a caller's row stream may
// interleave block-flow rows (which carry block_id / flow_op_seq instead); the
// .mjs reads each field defensively (=== null / ?? guards), so the declaration
// mirrors that tolerance rather than over-constraining the call sites.
// ---------------------------------------------------------------------------

/** A row of the flow stream fed to {@link checkFoldCoverage} (egress_flow shape). */
interface FoldCoverageFlowRow {
    op_seq: number;
    row_type: string;
    payload: string;
    rid?: number | null;
    msgid?: string | null;
    part_num?: number | null;
    bytes?: string | null;
}

/** A row of `egress_block_flow` (session-scoped, ORDER BY op_seq ASC). */
interface FoldCoverageBlockRow {
    op_seq: number;
    flow_op_seq: number | null;
    row_type: string;
    block_id: string;
    payload: string;
}

/** The fold-coverage verdict. */
interface FoldCoverageResult {
    pass: boolean;
    bad: number;
    badIds: string[];
    note: string;
}

/**
 * Check that every fold block's covered rids are retired by a D batch (or fall
 * under a designed-retirement exemption), and that every coverage group is
 * claimed by a D batch. Returns `{ pass, bad, badIds, note }`.
 */
export function checkFoldCoverage(
    flowRows: FoldCoverageFlowRow[],
    blockFlow: FoldCoverageBlockRow[],
): FoldCoverageResult;
