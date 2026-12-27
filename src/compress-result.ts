// #9570: the machine-readable compress-outcome record — the DB-side answer to
// "compress 成功/失败需要可靠的判断方式——不要靠匹配回复文字". Success/failure is
// now a TABLE READ, never a receipt-text match:
//   - SUCCESS rides the block plane: every block the fold births carries the
//     outcome in its snapshot payload (EgressBlockSnapshot.compressResult),
//     written by the fold booking (bookEgressCompressFold) — "产出了 block 即
//     成功", plus the code detail the issue asks for.
//   - EVERY attempt (including refused folds, which birth NO block and so
//     structurally cannot ride the block plane) rides session_ext under
//     LAST_COMPRESS_RESULT_KEY — the session's last compress attempt, written
//     at every model-driven compress dispatch site: the core dispatch
//     chokepoint (loop + plugin handler) AND the three JSON-rewriter lanes
//     that call applyRanges/applyConfiguredCompression directly (the sync +
//     async Anthropic rewriter in stream.ts, stream-openai.ts,
//     stream-responses.ts, and the non-stream Anthropic loop). System-internal
//     preflight overflow folds are not model compress calls and ride only the
//     block plane.
// The code enum is 1:1 with the compress endpoint's own tri-valued outcome
// (ProxyToolResult.outcome — applied / partial / refused): no new vocabulary,
// no second source of truth. `code` IS the status field the issue asks for;
// success = applied|partial, failure = refused (see compressResultSucceeded).
// Deliberately NOT stored: an `ok` boolean — derivable from `code`, and a
// stored twin of it is a drift surface.
// The read side (compressResultSucceeded, readLastCompressResult) is the
// issue's 读表 API — exported for follow-up consumers (judges, e2e, operators);
// no in-tree caller wires it yet, by design.
//
// This module stays dependency-free on the pure path (build/parse touch no
// store): the block plane parses records through parseCompressResultRecord;
// the async reader and the chokepoint writer below are the only functions
// that touch the store.

import { getStore } from "./persist.js";
import { log } from "./logger.js";
import type { Session } from "./session.js";
import type { ProxyToolResult } from "./proxy-tool-result.js";

/** The session_ext key holding the session's LAST compress attempt record
 *  (#9570). session_ext is the schema's documented host-state escape hatch
 *  (docs/egress-plane.md) — the block plane structurally cannot hold an
 *  attempt that produced no block, and minting a block-shaped row for a
 *  refused fold would be a data-model lie (rule 0). Forks do NOT copy
 *  session_ext (egressForkAtOpSeq copies the four egress tables + the usage
 *  stream) — a child session starts with no last-result; its own compress
 *  attempts record their own. The block plane's compressResult DOES ride a
 *  fork (block-table payload). */
export const LAST_COMPRESS_RESULT_KEY = "compress:last-result";

/** The compress endpoint's tri-valued outcome — identical to the kernel
 *  endpoint's CompressOutcomeKind (src/proxy-tool-result.ts); a compress
 *  call never reports success/failure (those are the binary tool outcomes,
 *  never produced by the compress path). */
export type CompressResultCode = "applied" | "partial" | "refused";

/** One compress attempt's machine-readable outcome. Rides two carriers:
 *  the block snapshot payload (birth blocks only — see the module header)
 *  and session_ext LAST_COMPRESS_RESULT_KEY (every attempt). */
export interface CompressResultRecord {
    /** The outcome code — the status field. applied = fold applied clean,
     *  partial = some ranges not folded (see ProxyToolResult.outcome),
     *  refused = nothing folded (gate / parse / exception / breaker). */
    code: CompressResultCode;
    /** Blocks this attempt birthed (0 for refused). */
    blocksCreated: number;
    /** Tokens the fold saved (kernel r.tokensCompressed; 0 for refused). */
    tokensCompressed: number;
    /** The wire tool-call id the attempt ran under, when known — the block's
     *  compressCallId is the same id on the kernel side. */
    toolCallId?: string;
    /** Short machine-readable cause (#2362 convention: parse:…, gate:…,
     *  exception) when present. */
    reason?: string;
    /** Epoch ms when the attempt was recorded. */
    at: number;
}

/** Success = the fold applied (clean or partial); failure = refused. The
 *  single derivation of the issue's 成功/失败 from `code` — no stored twin. */
export function compressResultSucceeded(record: CompressResultRecord): boolean {
    return record.code === "applied" || record.code === "partial";
}

function isNonNegInt(v: unknown): v is number {
    return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isNonNegFinite(v: unknown): v is number {
    return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** Build a record from a compress outcome. VALIDATION IS LOUD (rule 0): a
 *  bad code or counter is a programming fault at the call sites (the
 *  compress path only ever produces these shapes) and must surface, never be
 *  coerced into a stored guess. */
export function buildCompressResultRecord(args: {
    code: CompressResultCode;
    blocksCreated: number;
    tokensCompressed: number;
    toolCallId?: string;
    reason?: string;
    at?: number;
}): CompressResultRecord {
    if (args.code !== "applied" && args.code !== "partial" && args.code !== "refused") {
        throw new Error(`[compress-result] invalid code: ${String(args.code)} (expected applied|partial|refused)`);
    }
    if (!isNonNegInt(args.blocksCreated)) {
        throw new Error(`[compress-result] blocksCreated must be a non-negative integer, got ${String(args.blocksCreated)}`);
    }
    if (!isNonNegFinite(args.tokensCompressed)) {
        throw new Error(`[compress-result] tokensCompressed must be a finite non-negative number, got ${String(args.tokensCompressed)}`);
    }
    const record: CompressResultRecord = {
        code: args.code,
        blocksCreated: args.blocksCreated,
        tokensCompressed: args.tokensCompressed,
        at: args.at ?? Date.now(),
    };
    if (args.toolCallId !== undefined) record.toolCallId = args.toolCallId;
    if (args.reason !== undefined) record.reason = args.reason;
    return record;
}

/** Probe-first parse of a stored record (block snapshot payload field /
 *  session_ext value). The snapshot's optional-field convention (#7658
 *  PR-B): absent or malformed reads as NULL — the record is additive and
 *  pre-#9570 rows simply lack it; a malformed record on a fresh write is a
 *  writer bug, and the writer side (buildCompressResultRecord) is typed +
 *  loud, so a corrupt read here degrades to "no record" the same way every
 *  other probe-first snapshot field does. */
export function parseCompressResultRecord(value: unknown): CompressResultRecord | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const p = value as Record<string, unknown>;
    if (p.code !== "applied" && p.code !== "partial" && p.code !== "refused") return null;
    if (!isNonNegInt(p.blocksCreated)) return null;
    if (!isNonNegFinite(p.tokensCompressed)) return null;
    if (!isNonNegFinite(p.at)) return null;
    const record: CompressResultRecord = {
        code: p.code,
        blocksCreated: p.blocksCreated,
        tokensCompressed: p.tokensCompressed,
        at: p.at,
    };
    if (typeof p.toolCallId === "string") record.toolCallId = p.toolCallId;
    if (typeof p.reason === "string") record.reason = p.reason;
    return record;
}

/** Read the session's last compress attempt record (#9570). null = never
 *  recorded (or an egress-off session — the chokepoint only records
 *  egress-authority sessions). No fallback chain: absence stays absence. */
export async function readLastCompressResult(sessionId: string): Promise<CompressResultRecord | null> {
    // getStore() never returns null (lazy construction, persist.ts) — no dead
    // guard (rule 0); a construction fault rejects loudly at the caller.
    return parseCompressResultRecord(await getStore().getSessionExt(sessionId, LAST_COMPRESS_RESULT_KEY));
}

/** #9570: write one compress attempt's outcome to session_ext — the
 *  session's LAST attempt, overwritten by every dispatch, refusals included
 *  (that is the point: failure becomes a table read too, never a text match).
 *  Called at the core dispatch chokepoint (loop/core.ts) that the tool-call
 *  lanes pass through — the loop's own dispatch and the plugin handler's
 *  POST /__bili/plugin/tool — so one mechanism covers both. Gated to
 *  egress-authority sessions (the issue names eg mode); other sessions have
 *  no egress plane to read and get no record. Validation is loud (rule 0): a
 *  compress result without a valid outcome code / counters is a programming
 *  fault and surfaces, never degrades into a stored guess. The WRITE itself
 *  is suppressed-but-loud on failure (the re-anchor precedent,
 *  egress-fold-booking.ts): the fold has already happened (or been refused) —
 *  a lost bookkeeping write must not turn a completed compress into an error. */
export function recordCompressAttempt(session: Session, callId: string | undefined, result: ProxyToolResult): void {
    if (session.metadata?.["egressAuthority"] !== true) return;
    const code = result.outcome;
    if (code !== "applied" && code !== "partial" && code !== "refused") {
        throw new Error(`[compress-result] compress result without a valid outcome code: ${String(result.outcome)} (expected applied|partial|refused)`);
    }
    if (!isNonNegInt(result.blocksCreated)) {
        throw new Error(`[compress-result] compress result without a valid blocksCreated: ${String(result.blocksCreated)}`);
    }
    // tokensCompressed rides applied/partial results (the success site
    // carries the kernel's counter); a refused fold saves nothing — the
    // record schema's own convention, materialized here; anything else
    // arriving without it is a writer bug and throws.
    let tokensCompressed = result.tokensCompressed;
    if (tokensCompressed === undefined) {
        if (code !== "refused") {
            throw new Error(`[compress-result] ${code} result without tokensCompressed — writer bug`);
        }
        tokensCompressed = 0;
    } else if (!isNonNegFinite(tokensCompressed)) {
        throw new Error(`[compress-result] invalid tokensCompressed: ${String(tokensCompressed)}`);
    }
    const record = buildCompressResultRecord({
        code,
        blocksCreated: result.blocksCreated,
        tokensCompressed,
        toolCallId: callId,
        reason: result.reason,
    });
    try {
        getStore().setSessionExt(session.id, LAST_COMPRESS_RESULT_KEY, record);
    } catch (err) {
        log("error", `[compress-result] setSessionExt(${LAST_COMPRESS_RESULT_KEY}) FAILED for session ${session.id}: ${String(err)}`);
    }
}
