/**
 * Egress block lifecycle log — the op-log canonical history of the session's
 * compression blocks (#7577; #7439 follow-up, owner rulings
 * 2026-11-23).
 *
 * The blocks table (shipped) is a point-in-time replica: a fork copies it, a
 * reap DELETEs from it, and its content lives in the global content table via
 * hash refs. This log is the BLOCK-side twin of the egress message log
 * (egress-state.ts): an append-only op history where every row carries the
 * block's FULL snapshot (self-contained bytes — D2: zero content-CAS refs),
 * so a fork/restore reconstructs the block set from THIS log alone, at any
 * op_seq, with no blocks/orphan_blocks/checkpoints involvement.
 *
 * TWO TABLES (mirror the egress dual-table ruling, 7773 materialized form):
 *   egress_block_flow   — append-only, NEVER deleted; the record/replay/
 *                         fork authority. PK (session_id, op_seq).
 *   egress_block_state  — MATERIALIZED live view: one row per LIVE block
 *                         (PK (session_id, block_id), pos = its position in
 *                         the current set). I inserts, U edits in place,
 *                         D physically deletes the row. Serving reads are
 *                         `ORDER BY pos` DIRECT reads — no replay.
 *
 * THE ROW ALPHABET (7773): I / U / D — there is no B base row (not written,
 * not read, no DDL CHECK entry) and no compaction: the flow keeps every row
 * forever; growth optimization is a separate, deferred project.
 *
 * DUAL CLOCKS (#7577, owner ruling 2026-11-24 — the original shared-clock
 * design was rejected because it broke egress_flow's density invariant: a
 * fold's block rows were written AFTER the same turn's message rows, so the
 * next message append started two op_seqs past the last flow row and
 * the flow density check (`op_seq === prevSeq + 1`) threw on every subsequent read).
 *   - The block tables number THEMSELVES: egress_block_flow.op_seq is dense
 *     within its own table (1,2,3,…), issued from MAX(egress_block_flow)+1.
 *     What the block table does internally (compress, transform, renumber)
 *     is self-contained — it never touches the flow number pool.
 *   - egress_flow keeps its EXCLUSIVE number pool and its #7574 density
 *     invariant, untouched.
 *   - Every block row carries flow_op_seq — a POINTER to the flow clock:
 *     egress_flow's MAX(op_seq) at the moment the row was written (never
 *     decreases, so the rows with flow_op_seq <= X form a prefix). A point
 *     fork at flow watermark X copies flow rows with op_seq <= X and block
 *     rows with flow_op_seq <= X, aligning the message view with the block
 *     set at that moment.
 *
 * Row types (payload = the block snapshot, the contract):
 *   I  block born       block_id required  snapshot (one fold creates it)
 *   U  state change     block_id required  snapshot (superseded active->false
 *                                          / content revision)
 *   D  reaped           block_id required  snapshot — the TERMINAL full
 *                                          snapshot (reaped=true, full
 *                                          one+full bytes): the reap is a
 *                                          log row carrying the full bytes,
 *                                          not a DELETE + orphan_blocks copy
 *                                          (D6, re-lettered at 7773: the old
 *                                          terminal-U is now a D row, and the
 *                                          state replica deletes its row)
 *
 * Block rows carry NO kstate residual — the block tables are pure history
 * (snapshots only). The bounded kernel constants live in the sessions table's
 * session_ext (key "kstate:constants"), written once at fold time (#9151).
 *
 * Any duplicate I, U with a missing target, or D with a missing target is a
 * HARD ERROR (EgressBlockCorruptError) — the caller propagates it loudly
 * (rule 0, 2026-12-22: no message-plane-only degrade; no fuzzy guessing,
 * same discipline as the message log).
 */

import type { SqliteDatabase } from "./driver.js";
import { EGRESS_SYSTEM_MSGID, EgressStateCorruptError, rebuildEgressStateFromFlow, type EgressViewRow } from "./egress-state.js";
import { renderCoreId } from "../msgid-pin.js";
import { egressUsageForkCopy } from "./egress-usage.js";
import { coveredRangesOf } from "acp-kernel";
import type { CompressionState, CompressionBlock, CoverageRange } from "acp-kernel";

/** #9151: the small, bounded CONSTANTS that survive an egress-on restart.
 *  They ride the `session_ext` KV store (one row per session) instead of the
 *  block-table sidecar, so the block tables stay pure history. refLedgerAligned
 *  is here (not retired) per review M2: it is a one-shot boolean latch that
 *  kernel contract #4797 (refs.ts) requires to survive — clearing it re-arms
 *  restampRefsToLedger on every restart. */
export const KSTATE_CONSTANTS_KEY = "kstate:constants";
export const KSTATE_SESSION_CONSTANTS = [
    "nudge", "stats", "terminalStreak", "nextRuleId", "timestampsHighWaterRefSeq",
    "refLedgerAligned",
] as const;

/** #9151: the retired sets dropped from egress-on persistence. On an egress-on
 *  session these are either force-disabled features (absorbed, rules) or
 *  structurally empty (the rest); the cold rebuild clears any stale value so a
 *  retired field can never resurrect. None is fused (throws if the live kernel
 *  populates it): the persistent flow ops already durably record the underlying
 *  behavior — an emergency-truncation clip becomes a U op on the same rid, an
 *  orphan-sweep becomes a D op — so the in-memory fields are transient and a
 *  throw would only fault healthy egress-on turns. */
export const KSTATE_RETIRED_FIELDS = [
    "viewLatches", "emergencyTruncateLatch", "absorbed", "rules", "deadRefs",
    "sweptOrphanCallIds", "renderDeferredRefs",
] as const;

/** #9151: serialize the bounded constants (from the in-memory kernel state)
 *  for the `session_ext` KV row. Only defined fields are written. */
export function serializeKstateConstants(state: CompressionState): Record<string, unknown> {
    const constants: Record<string, unknown> = {};
    for (const field of KSTATE_SESSION_CONSTANTS) {
        const value = (state as unknown as Record<string, unknown>)[field];
        if (value !== undefined) constants[field] = value;
    }
    return constants;
}

/** #9151 follow-up (owner ruling): the block tables KEEP a `kstate_json`
 *  column as a WRITE-ONLY historical snapshot. serializeKstateResidual
 *  captures the full kernel residual (the bounded constants + the retired
 *  growth sets) at each fold, so a past session state can be reconstructed
 *  from the block log ("还原历史上的一个状态"). The cold rebuild does NOT
 *  read it (constants come from `session_ext`, retired fields stay cleared) —
 *  it is pure history for future inspection / restore tooling. */
const KSTATE_RESIDUAL_FIELDS: readonly string[] = [
    ...KSTATE_SESSION_CONSTANTS,
    ...KSTATE_RETIRED_FIELDS,
];

export function serializeKstateResidual(state: CompressionState): string {
    const residual: Record<string, unknown> = {};
    for (const field of KSTATE_RESIDUAL_FIELDS) {
        const value = (state as unknown as Record<string, unknown>)[field];
        if (value !== undefined) residual[field] = value;
    }
    return JSON.stringify(residual);
}

/** #9151: extract the bounded constants from a persisted `kstateJson` string
 *  (the SessionRow path — the store.ts block recorder there only has the
 *  SessionRow, not the in-memory CompressionState). Corrupt non-empty JSON
 *  fails loud (#9072-A7 discipline). */
export function extractKstateConstants(kstateJson: string): Record<string, unknown> {
    if (kstateJson.trim().length === 0) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(kstateJson);
    } catch (err) {
        throw new Error(
            `[egress-block] corrupt kstate_json: ${err instanceof Error ? err.message : String(err)} (#9072-A7: refusing to silently drop the constants)`,
        );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(
            `[egress-block] corrupt kstate_json: not a JSON object (#9072-A7: refusing to silently drop the constants)`,
        );
    }
    const kstate = parsed as Record<string, unknown>;
    const constants: Record<string, unknown> = {};
    for (const field of KSTATE_SESSION_CONSTANTS) {
        const value = kstate[field];
        if (value !== undefined) constants[field] = value;
    }
    return constants;
}

/** #9151: parse the constants back out of a `session_ext` value at cold load.
 *  A missing/empty value yields {} (the caller falls back to the stored
 *  kstate column / defaults); a present non-object is corruption → fail loud. */
export function parseKstateConstants(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new Error(
            `[egress-block] corrupt session_ext ${KSTATE_CONSTANTS_KEY}: not a JSON object (#9151: refusing to silently ignore the constants)`,
        );
    }
    const parsed = value as Record<string, unknown>;
    const constants: Record<string, unknown> = {};
    for (const field of KSTATE_SESSION_CONSTANTS) {
        const v = parsed[field];
        if (v !== undefined) constants[field] = v;
    }
    return constants;
}


/** The in-memory kernel block set + its contents — the inputs the
 *  egress-on block recorder needs (PR #7664 A). Structurally typed so the
 *  server layer can pass Session fields directly. */
export type EgressBlockLedgerInput = {
    state: CompressionState;
    blockContents: Map<string, { one: unknown | null; full: unknown }>;
};

/** #7664 (PR-A): build the block set for the ledger from the IN-MEMORY
 *  kernel state — the unified-leg recorder's twin (store.ts ingest builds
 *  the same snapshots from its incoming rows). Coordinates are the
 *  kernel's OWN proof of a fold's coverage — CompressionBlock.coveredRanges
 *  (#9120: MULTIPLE rid(seq) intervals per fold — a protected message or a
 *  host-deleted stretch inside the fold range stays a HOLE, never a
 *  swallowed span), recorded ONLY when the fold could prove the claim exact (every
 *  direct folded message carried a ledgerSeq; kernel compress.ts). #9052
 *  reads those structured fields directly: no id parsing, no view index.
 *  The old msgid-keyed index (msgid + bytes-id fallback + pre-turn
 *  retired-view union — #8098/#8242/audit-F8 history) is gone with it. A
 *  block the kernel did NOT prove (no coveredRanges — an unattested fold)
 *  keeps the empty-ranges "unknown coverage" shape (ingest uses it for
 *  unresolvable coverage; the message ids remain the self-contained keys —
 *  ruling 7439-2). Ranges are best-effort evidence on the egress clock.
 *  2026-12-04 (#8242, owner ruling: coords computed ONCE at birth): when
 *  `prev` (the materialized block table) holds the block and it is not
 *  reaped, its coveredRanges are CARRIED FORWARD from storage — the
 *  resolution does not run for it. A block's covered rids are one-shot:
 *  the first turn after a fold they D-retire, and re-deriving every turn
 *  would emit a spurious U per turn and write the collapsed value back —
 *  permanently losing the birth coords. (The carry-forward stays the
 *  owner ruling: coords are a birth fact, so a block whose coverage later
 *  changes (distillation) keeps its birth coords.) Only a brand-new block
 *  (absent from `prev`) resolves; the kernel-owned fields (active,
 *  one/full, …) always flow through. */
export function buildEgressBlockSnapshots(
    ledger: EgressBlockLedgerInput,
    /** #8242: the materialized block table (the stored live view) — the
     *  carry-forward source. Blocks already in it are never re-resolved. */
    prev?: Map<string, EgressBlockSnapshot>,
): Map<string, EgressBlockSnapshot> {
    const out = new Map<string, EgressBlockSnapshot>();
    for (const b of ledger.state.blocks) {
        const c = ledger.blockContents.get(b.blockId);
        const carried = prev?.get(b.blockId);
        // #8312 (phenomenon 1, owner-approved fix): when the live blockContents
        // map is EMPTY for this block — a restart, where blockContents is not
        // persisted for egress sessions — CARRY the stored content (the I/U
        // row's one/full) forward instead of degrading `full` to
        // {text: summary}. The degradation made every block differ from its
        // I row and emit a spurious U after every restart.
        let full: unknown;
        let one: unknown;
        if (c !== undefined) {
            full = c.full;
            one = c.one;
        } else if (carried !== undefined && !carried.reaped) {
            full = parseStoredJson(carried.full, b.summary === undefined ? { count: 0 } : { text: b.summary, count: 0 }, `block ${b.blockId} full`);
            one = carried.one === null ? null : parseStoredJson(carried.one, null, `block ${b.blockId} one`);
        } else {
            full = b.summary === undefined ? { count: 0 } : { text: b.summary, count: 0 };
            one = null;
        }
        // #9120: coverage is the kernel's OWN proof — multiple rid(seq)
        // intervals (coveredRangesOf reads CompressionBlock.coveredRanges and
        // keeps a compat shim for pre-#9120 persisted states). A hole inside
        // the fold range stays a hole: the intervals are exact, never a
        // min/max span. The msgid coords (startMsgid/endMsgid) are retired
        // with them — the rid IS the address on this plane (#9013).
        let coveredRanges: CoverageRange[];
        if (carried !== undefined && !carried.reaped) {
            // #8242: coords are a birth fact — carry the stored ones forward,
            // never re-resolve against the (shrinking) views.
            coveredRanges = carried.coveredRanges;
        } else {
            // #9052/#9120: structured kernel proof, no id parsing, no view.
            // A block the kernel did not prove carries NO ranges (empty =
            // unknown bounds; the effectiveMessageIds remain the self-
            // contained identity — ruling 7439-2).
            coveredRanges = coveredRangesOf(b);
        }
        out.set(b.blockId, {
            tier: b.tier,
            coveredRanges,
            supersedesBlockId: null,
            active: b.active,
            reaped: false,
            one: one === null ? null : JSON.stringify(one),
            full: JSON.stringify(full),
            // #7658 PR-B: the load-rebuild fields (see EgressBlockSnapshot).
            summaryText: typeof b.summary === "string" ? b.summary : null,
            runId: typeof b.runId === "string" ? b.runId : null,
            effectiveMessageIds: Array.isArray(b.effectiveMessageIds) ? [...b.effectiveMessageIds] : null,
            directMessageIds: Array.isArray(b.directMessageIds) ? [...b.directMessageIds] : null,
            directBlockIds: Array.isArray(b.directBlockIds) ? [...b.directBlockIds] : null,
            compressedTokens: typeof b.compressedTokens === "number" ? b.compressedTokens : null,
            createdAt: typeof b.createdAt === "number" ? b.createdAt : null,
            survivedCount: typeof b.survivedCount === "number" ? b.survivedCount : null,
            generation: typeof b.generation === "number" ? b.generation : null,
            expanded: b.expanded === true ? true : null,
            // #8312 (B2, owner-approved): the kernel CompressionBlock VERBATIM —
            // the identity source for the load rebuild. compressCallId /
            // topic / retired / generation ("young"|"old") ride through a
            // restart untouched (the curated-field class dropped all of them).
            block: b,
        });
    }
    return out;
}

/** #7658 PR-B / #9151: the egress-on LOAD REBUILD overlay. Returns the fields
 *  the op log can reconstruct — the caller Object.assigns the result onto the
 *  stored state, so every field NOT covered here keeps its stored value (a
 *  failed REPLAY never reaches here — the caller catches and keeps the stored
 *  state verbatim):
 *  - the retired growth sets (KSTATE_RETIRED_FIELDS) are CLEARED to
 *    undefined (#9151): the block-table sidecar is pure history and is no
 *    longer read, so a retired field can never resurrect from a stale frozen
 *    kstate column / state_fields value;
 *  - state.blocks from the ledger replay (the self-contained snapshots incl.
 *    the PR-B rebuild fields; pre-PR-B rows rebuild with empty coverage —
 *    inert but present, same as the #3573 no-persisted-blocks shape);
 *  - messageRefs derived from the LIVE message-flow rows (row.msgid IS the
 *    kernel raw id, row.ref the padded ref; num 0 = not numbered yet);
 *  - tsStamps is NOT rebuilt (#9332): deriving it from row.ts — the LEDGER
 *    clock (#7577 D3, the append's nowMs), not the kernel's render clock
 *    frozen into the row's bytes — made the kernel's stamp node see stamps
 *    disagree with the bytes and rewrite every row above the persisted
 *    high-water mark (byte drift on frozen rows → the U gate rejected the
 *    cold restart's first fold). The stamp node's carried branch re-fills
 *    every stamp from the message's own frozen bytes.ts (byte-identical), so
 *    the load leaves the field CLEARED and the kernel restores it.
 *  The bounded CONSTANTS (KSTATE_SESSION_CONSTANTS) are NOT touched here —
 *  they ride session_ext and are applied by the caller after this overlay.
 *  lastPassIds is deliberately
 *  NOT rebuilt — it is a self-heal field (one 0.95-semantics pass on restart
 *  rewrites it). The block-table `kstate_json` sidecar is a WRITE-ONLY
 *  historical snapshot (#9151 follow-up owner ruling): this rebuild NEVER
 *  reads it — constants ride session_ext, retired fields stay cleared. */
export function rebuildEgressKstateOverlay(
    blocks: Map<string, EgressBlockSnapshot>,
    view: readonly EgressViewRow[],
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    // #9151 follow-up: the block-table kstate_json column is WRITE-ONLY
    // (a historical snapshot for future restore tooling); this rebuild does
    // NOT read it. The retired growth sets are CLEARED here (never restored;
    // a resurrected growth set is a cache-breaking bug, owner ruling). The
    // bounded CONSTANTS ride session_ext, applied by the caller AFTER this
    // overlay.
    for (const field of KSTATE_RETIRED_FIELDS) {
        out[field] = undefined;
    }
    // #9332: tsStamps is CLEARED here, never rebuilt. The old #7577 (b)
    // derivation keyed stamps by row.ts (the ledger clock), so the kernel's
    // stamp node re-stamped every live row above the persisted high-water
    // mark with a clock that disagrees with the frozen bytes — a byte-changing
    // U on rows the gate freezes, faulting the cold restart's first fold. The
    // stamp node re-fills each stamp from the message's own bytes.ts on the
    // first pass (carried branch, byte-identical), so the load restores the
    // runtime state directly from the frozen tables and leaves stamps to the
    // kernel. Clearing (not omitting) also wipes any stale value from a
    // frozen legacy column — same discipline as the retired fields above.
    out["tsStamps"] = undefined;
    if (blocks.size > 0) {
        out["blocks"] = [...blocks.entries()].map(([blockId, s]) => {
            // #8312 (B2, owner-approved): new rows carry the kernel
            // CompressionBlock VERBATIM — the rebuild is the identity map, so
            // no behavioral field drifts across a restart. compressCallId
            // keeps the #4311 carrier-duplicate skip (prune.ts) working;
            // topic / retired / generation ("young"|"old") survive intact (the
            // legacy curated path hardcoded topic:undefined and fabricated
            // generation:1 — both bugs gone for new rows).
            if (s.block !== null && s.block !== undefined) {
                return { ...s.block, blockId: s.block.blockId || blockId };
            }
            // Pre-#8312 rows (no verbatim block): the legacy curated rebuild.
            // Pre-GA tables are drop-rebuilt, so this is read-tolerance only.
            return {
                blockId,
                runId: s.runId ?? "",
                tier: s.tier,
                topic: undefined,
                // #9120: pre-#8312 rows rebuild their coverage from the
                // payload's ranges (the parseSnapshot shim lifts the retired
                // single startSeq/endSeq interval when present; 0/0 or absent
                // reads as [] — the field is ALWAYS present, [] = unproven).
                coveredRanges: s.coveredRanges,
                summary: s.summaryText ?? "",
                directMessageIds: s.directMessageIds ?? [],
                effectiveMessageIds: s.effectiveMessageIds ?? [],
                directBlockIds: s.directBlockIds ?? [],
                compressedTokens: s.compressedTokens ?? 0,
                createdAt: s.createdAt ?? 0,
                survivedCount: s.survivedCount ?? 0,
                generation: (s.generation ?? 1) as 1,
                active: s.active,
                ...(s.expanded === true ? { expanded: true } : {}),
            };
        });
    }
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    // 2026-12-21 (#9013 follow-up): every "" row — capture-time reply rows
    // (assistant text/reasoning) and tool-continuation rows alike — is keyed by
    // the core id recorded in its BYTES. #8751 used to hold a host session's
    // reply rows OUT of the citation space pending the host echo's msgid; #9013
    // retired msgid as an identity (the rid is the sole address), so the reply's
    // number is its server-issued rid from the start and there is no echo-minted
    // identity left to wait for. See the per-row note below.
    for (const row of view) {
        // 2026-11-28 (discussions/7903): the model-visible ref IS "m" + rid,
        // derived here and never stored; the system row stays outside the
        // citation space (it is the session's standing preamble, not a
        // message a kernel ref could point at).
        // 2026-12-10 (server-issued identity): a "" row (no client id — pure
        // proxy / MCP / idless lanes) is keyed by the core id recorded in its
        // BYTES: the content hash is deterministic for the same content and
        // the rid IS its issued number, so the cold kernel seed lines up with
        // what the live lane stamped. An empty msgid must NOT silently drop
        // the row from the citation space — that is the tag-drift class on an
        // idless session's restart.
        let idKey: string | undefined = row.msgid;
        if (idKey === "") {
            let parsed: { id?: unknown } | null = null;
            try {
                parsed = JSON.parse(row.bytes);
            } catch (err) {
                // #9072-A9: ""-row bytes are ALWAYS core JSON (egress-record.ts
                // writes `bytes: JSON.stringify(record)`). The system row carries
                // raw text but never reaches here — its msgid is the non-empty
                // EGRESS_SYSTEM_MSGID sentinel, so the `idKey === ""` branch
                // condition excludes it (the EGRESS_SYSTEM_MSGID check below is a
                // second layer). Non-JSON bytes here are corruption, not a keyable
                // identity — silently dropping the row loses its identity handle
                // (tag-drift on the next restart). Fail loud.
                throw new Error(
                    `[egress-block] corrupt idless flow row bytes (msgid ""): ${err instanceof Error ? err.message : String(err)} (#9072-A9: refusing to silently drop the row)`,
                );
            }
            // 2026-12-21 (#9013 follow-up — res rows enter the citation space):
            // capture-time reply rows (assistant text/reasoning) now key on their
            // bytes' kernel id like every other "" row. #8751 used to keep them
            // OUT pending the host echo's msgid; #9013 retired msgid as an
            // identity (the rid is the sole address) and a res row's bytes id is
            // canonicalized to `r<rid>` (#8908) — a stable, server-issued
            // identity. Keying them here is what keeps the kernel's stamp pass
            // from treating the echoed row as a new arrival and stamping a ts
            // sidecar that would drift the frozen bytes. Tool-continuation rows
            // keep working exactly as before.
            idKey = parsed != null && typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : undefined;
        }
        if (idKey === undefined || idKey === EGRESS_SYSTEM_MSGID) continue;
        const ref = "m" + String(row.rid).padStart(5, "0");
        const wireId = renderCoreId(idKey, row.partNum ?? 0);
        // 2026-11-29 (owner ruling): the kernel looks its ref map up by the
        // WIRE id — for a #pN-part message that is "<element>#pN", NOT the
        // element msgid. Key the part id too (explicit column, fixed at the
        // I row), or the part-suffixed message misses, the stamped number is
        // treated as a collision, and the counter re-mints it on every
        // restart → every restart turned into a byte-changing U.
        //
        // Multi-part rows share ONE element msgid: the kernel's live map
        // registers the element key when the HEAD part is rendered (refs.ts
        // assignRefs, first-come), so the head wins here too — a later part
        // must not overwrite the element key (that would renumber the head
        // on the very next restart).
        if (!(idKey in byRaw)) byRaw[idKey] = ref;
        byRef[ref] = wireId;
        if (row.partNum !== undefined) {
            byRaw[wireId] = ref;
        }
        // #8781/#8832 follow-up — legacy idless restart re-tag. Since the
        // h_→r<rid> rewrite (#8781), the LIVE kernel id of an idless row is the
        // server-issued r<rid>: stampEgressRids rewrites the content hash, and
        // rows born after the rewrite carry it natively. But a row recorded
        // BEFORE the rewrite still has bytes.id = h_, and this overlay keyed the
        // ref map by bytes.id — so the cold kernel MISSED byRaw for the live
        // r<rid>, fell through assignRefs' ledgerSeq stamp (byRef[m<rid>] was
        // occupied by the h_ wire id) to allocateFreeRef, and RE-TAGGED the row
        // on every restart (m00001 → m00003) — violating the 2026-11-29 owner
        // ruling (live numbering == cold rebuild; "bytes and numbers never
        // move", pinned by egress-rid-restart-e2e). Seed the server-issued key
        // too (the bytes.id seed above stays, so pre-rewrite fingerprints still
        // resolve) and point byRef at the LIVE id, so compress-detect's ref→id
        // lookup (findIndex(cm.id === byRef[ref])) finds the row instead of the
        // dead content hash. A NEW session (bytes.id already r<rid>) is a no-op:
        // serverId === wireId === idKey, byRaw already holds it.
        if (row.msgid === "" && row.rid !== undefined && row.rid >= 1) {
            const serverId = row.partNum !== undefined ? `r${row.rid}#p${row.partNum}` : `r${row.rid}`;
            if (!(serverId in byRaw)) byRaw[serverId] = ref;
            byRef[ref] = serverId;
        }
    }
    if (Object.keys(byRaw).length > 0) out["messageRefs"] = { byRaw, byRef };
    return out;
}

export class EgressBlockCorruptError extends Error {
    constructor(readonly sessionId: string, readonly reason: string) {
        super(`egress-block corrupt (session=${sessionId}): ${reason}`);
        this.name = "EgressBlockCorruptError";
    }
}

/** One block's full snapshot — the self-contained payload of an I/U row, a
 *  state-replica row, and a B-row entry. `one` is the one-line summary (JSON
 *  or null), `full` is the full block content (JSON). The coordinates
 *  (seq/msgid) describe the block's coverage; the content is self-contained
 *  (D2: zero content-CAS refs — replay/fork need nothing but this log). */
export interface EgressBlockSnapshot {
    tier: number;
    /** #9120: the block's coverage as MULTIPLE rid(seq) intervals — one
     *  compression call can cover several disjoint segments (a protected or
     *  host-deleted stretch inside the fold range is a HOLE, never swallowed
     *  by a min/max span). Canonical form: sorted, adjacent/overlapping
     *  merged. Empty = the kernel proved nothing (unknown bounds). Retired
     *  with the msgid coords: startMsgid/endMsgid/startSeq/endSeq are gone
     *  (#9120, msgid retired as identity by #9013). */
    coveredRanges: CoverageRange[];
    supersedesBlockId: string | null;
    active: boolean;
    reaped: boolean;
    one: string | null;
    full: string;
    /** #7658 PR-B: the kernel fields a LOAD REBUILD of state.blocks needs —
     *  carried in the JSON payload (probe-first: old rows and legacy-leg
     *  writers simply omit them, and parseSnapshot keeps null/empty
     *  defaults). The msgid coverage is the self-contained identity;
     *  everything else is display/behavior state. */
    summaryText?: string | null | undefined;
    runId?: string | null | undefined;
    effectiveMessageIds?: string[] | null | undefined;
    directMessageIds?: string[] | null | undefined;
    directBlockIds?: string[] | null | undefined;
    compressedTokens?: number | null | undefined;
    createdAt?: number | null | undefined;
    survivedCount?: number | null | undefined;
    generation?: number | null | undefined;
    /** Host-set decompress flag (CompressionBlock.expanded) — the ledger is
     *  its only durable home (it is not in the kstate residual sidecar). */
    expanded?: boolean | null | undefined;
    /** #8312 (B2, owner-approved): the kernel CompressionBlock VERBATIM. New
     *  rows persist this; the load rebuild ({@link rebuildEgressKstateOverlay})
     *  is then an identity map, so no behavioral field (compressCallId /
     *  topic / retired / generation) can silently drop out of the snapshot
     *  again — the curated-field bug class that broke the #4311 carrier-
     *  duplicate skip and corrupted generation across a restart. The curated
     *  fields above stay for pre-#8312 rows only (probe-first read tolerance;
     *  pre-GA tables are drop-rebuilt, so no migration is owed). */
    block?: CompressionBlock | null | undefined;
}

interface EgressBlockInsertOp {
    type: "I";
    blockId: string;
    snapshot: EgressBlockSnapshot;
}
interface EgressBlockUpdateOp {
    type: "U";
    blockId: string;
    snapshot: EgressBlockSnapshot;
}
interface EgressBlockDeleteOp {
    type: "D";
    blockId: string;
    /** The TERMINAL full snapshot (reaped=true) — the D row is self-
     * contained: replay needs nothing but the flow. */
    snapshot: EgressBlockSnapshot;
}
export type EgressBlockOp = EgressBlockInsertOp | EgressBlockUpdateOp | EgressBlockDeleteOp;

interface EgressBlockStateRow {
    pos: number;
    op_seq: number;
    flow_op_seq: number;
    block_id: string;
    payload: string;
}

const INSERT_BLOCK_STATE = `INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, kstate_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
const UPDATE_BLOCK_STATE = `UPDATE egress_block_state SET op_seq = ?, flow_op_seq = ?, payload = ?, kstate_json = ?, created_at = ? WHERE session_id = ? AND block_id = ?`;
const DELETE_BLOCK_STATE = `DELETE FROM egress_block_state WHERE session_id = ? AND block_id = ?`;
const INSERT_BLOCK_FLOW = `INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;


/** The block table's OWN next op_seq: dense within egress_block_flow
 *  (dual-clock ruling — the flow number pool is NOT consulted). Must be read
 *  INSIDE the write transaction (#7574 discipline). */
function blockNextSeq(db: SqliteDatabase, sessionId: string): number {
    const block = db
        .prepare("SELECT COALESCE(MAX(op_seq), 0) AS o FROM egress_block_flow WHERE session_id = ?")
        .get(sessionId) as { o: number } | undefined;
    return (Number(block?.o) || 0) + 1;
}

/** The flow watermark: egress_flow's MAX(op_seq) at write time — the pointer
 *  recorded on every block row. Read INSIDE the write transaction (after any
 *  flow rows the current turn just appended), so it reflects "what the flow
 *  clock said at the moment this block state landed". */
function flowWatermark(db: SqliteDatabase, sessionId: string): number {
    const flow = db
        .prepare("SELECT COALESCE(MAX(op_seq), 0) AS o FROM egress_flow WHERE session_id = ?")
        .get(sessionId) as { o: number } | undefined;
    return Number(flow?.o) || 0;
}

function sameJson(a: unknown, b: unknown): boolean {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function snapshotEqual(a: EgressBlockSnapshot, b: EgressBlockSnapshot): boolean {
    return a.tier === b.tier
        && sameJson(a.coveredRanges, b.coveredRanges)
        && a.supersedesBlockId === b.supersedesBlockId
        && a.active === b.active
        && a.reaped === b.reaped
        && a.one === b.one
        && a.full === b.full
        && a.summaryText === b.summaryText
        && a.runId === b.runId
        && sameJson(a.effectiveMessageIds, b.effectiveMessageIds)
        && sameJson(a.directMessageIds, b.directMessageIds)
        && sameJson(a.directBlockIds, b.directBlockIds)
        && a.compressedTokens === b.compressedTokens
        && a.createdAt === b.createdAt
        && a.survivedCount === b.survivedCount
        && sameJson(a.generation, b.generation)
        && a.expanded === b.expanded
        && sameJson(a.block ?? null, b.block ?? null);
}

/** #8312: parse a stored JSON-string payload. The carry-forward path reads
 *  strings back out of the materialized block table; the live path reads
 *  objects off the blockContents map. An ABSENT payload (null/undefined) is a
 *  legitimate "no content" and falls back; an UNPARSEABLE payload is
 *  corruption and throws (#9072-A4 — synthesizing the fallback silently
 *  fabricates an empty block snapshot, a spurious U on the next restart). */
function parseStoredJson(s: string | null | undefined, fallback: unknown, context?: string): unknown {
    if (s === null || s === undefined) return fallback;
    try {
        return JSON.parse(s);
    } catch (err) {
        throw new Error(
            `[egress-block] corrupt stored snapshot${context ? ` (${context})` : ""}: ` +
            `${err instanceof Error ? err.message : String(err)} (#9072-A4: refusing to synthesize a fallback)`,
        );
    }
}

function parseSnapshot(sessionId: string, opSeq: number, payload: string): EgressBlockSnapshot {
    let p: Record<string, unknown>;
    try {
        p = JSON.parse(payload) as Record<string, unknown>;
    } catch {
        throw new EgressBlockCorruptError(sessionId, `payload at op_seq=${opSeq} is not an object`);
    }
    if (typeof p.tier !== "number" || typeof p.active !== "boolean" || typeof p.reaped !== "boolean" || typeof p.full !== "string") {
        throw new EgressBlockCorruptError(sessionId, `malformed snapshot at op_seq=${opSeq}`);
    }
    // #9120: coverage reads as multiple rid(seq) intervals. Pre-#9120 rows
    // carry the retired single startSeq/endSeq interval (or the 0/0 unknown
    // shape) — the shim lifts them to a one-element ranges array; a 0/0 row
    // reads as [] (unknown bounds, same meaning as before). The msgid coords
    // (startMsgid/endMsgid) are ignored on read — retired, not migrated
    // (pre-GA tables are drop-rebuilt).
    let coveredRanges: CoverageRange[] = [];
    if (Array.isArray(p.coveredRanges)) {
        coveredRanges = (p.coveredRanges as unknown[])
            .filter((r): r is CoverageRange =>
                typeof r === "object" && r !== null
                && typeof (r as CoverageRange).start === "number"
                && typeof (r as CoverageRange).end === "number"
                && (r as CoverageRange).start >= 0
                && (r as CoverageRange).end >= (r as CoverageRange).start)
            .map((r) => ({ start: r.start, end: r.end }));
    } else if (typeof p.startSeq === "number" && typeof p.endSeq === "number"
        && p.startSeq >= 1 && p.endSeq >= p.startSeq) {
        coveredRanges = [{ start: p.startSeq, end: p.endSeq }];
    }
    return {
        tier: p.tier,
        coveredRanges,
        supersedesBlockId: typeof p.supersedesBlockId === "string" ? p.supersedesBlockId : null,
        active: p.active,
        reaped: p.reaped,
        one: typeof p.one === "string" ? p.one : null,
        full: p.full,
        // #7658 PR-B rebuild fields — probe-first: pre-PR-B rows lack them.
        summaryText: typeof p.summaryText === "string" ? p.summaryText : null,
        runId: typeof p.runId === "string" ? p.runId : null,
        effectiveMessageIds: Array.isArray(p.effectiveMessageIds) ? (p.effectiveMessageIds as string[]) : null,
        directMessageIds: Array.isArray(p.directMessageIds) ? (p.directMessageIds as string[]) : null,
        directBlockIds: Array.isArray(p.directBlockIds) ? (p.directBlockIds as string[]) : null,
        compressedTokens: typeof p.compressedTokens === "number" ? p.compressedTokens : null,
        createdAt: typeof p.createdAt === "number" ? p.createdAt : null,
        survivedCount: typeof p.survivedCount === "number" ? p.survivedCount : null,
        generation: typeof p.generation === "number" ? p.generation : null,
        expanded: typeof p.expanded === "boolean" ? p.expanded : null,
        // #8312 (B2): the verbatim kernel block (new rows). Probe-first:
        // pre-#8312 rows lack it (null → the legacy curated rebuild).
        block: typeof p.block === "object" && p.block !== null && !Array.isArray(p.block)
            ? (p.block as CompressionBlock)
            : null,
    };
}

/** Deterministic diff between the previous LIVE set (the materialized state
 *  view — reaped blocks are physically gone from it) and the current LIVE
 *  set. New blocks emit I; changed blocks emit U; a block that was live but
 *  left the set emits a D carrying the TERMINAL snapshot (reaped=true — D6,
 *  re-lettered at 7773: the reap is a self-contained log row carrying the
 *  full bytes, and the state deletes its row). Order is irrelevant to
 *  correctness (blocks key on block_id, not position) but is deterministic:
 *  next-set order, then prev-only order. */
export function diffBlockSet(
    prev: Map<string, EgressBlockSnapshot>,
    next: Map<string, EgressBlockSnapshot>,
): EgressBlockOp[] {
    const ops: EgressBlockOp[] = [];
    for (const [blockId, snap] of next) {
        const old = prev.get(blockId);
        if (old === undefined) {
            ops.push({ type: "I", blockId, snapshot: snap });
        } else if (!snapshotEqual(old, snap)) {
            ops.push({ type: "U", blockId, snapshot: snap });
        }
    }
    for (const [blockId, old] of prev) {
        if (!next.has(blockId)) {
            ops.push({ type: "D", blockId, snapshot: { ...old, reaped: true } });
        }
    }
    return ops;
}

/** Append a batch of I/U/D ops to BOTH tables (flow + state) in ONE
 *  transaction (single source of truth, 7773). Every row gets the next
 *  op_seq from the block table's OWN number pool (dual clocks) plus the flow
 *  watermark pointer and the kstate sidecar; the state takes the same ops in
 *  place: I inserts at the next pos, U edits the row in place, D deletes it.
 *  After the apply, the state's row count is asserted against the live count
 *  implied by the ops (7773 §6 invariant 2, enforced at every write).
 *  Returns the assigned op_seqs in input order. */
export function egressBlockAppend(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressBlockOp[],
    kstateJson: string | null,
    nowMs: number,
): number[] {
    if (ops.length === 0) return [];
    const firstOpSeq = db.transaction(() => egressBlockAppendBody(db, sessionId, ops, kstateJson, nowMs));
    return Array.from({ length: ops.length }, (_, i) => firstOpSeq + i);
}

/** The block-plane half of egressBlockAppend WITHOUT its own transaction —
 *  for the fold write (egressAppendFoldTurn, discussions/8312) which needs
 *  the message-plane batch and the block-plane batch in ONE transaction.
 *  Callers hold the transaction; `ops` must be non-empty. Returns the first
 *  assigned op_seq (the block table's own pool — dual clocks, #7577). */
export function egressBlockAppendBody(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressBlockOp[],
    kstateJson: string | null,
    nowMs: number,
): number {
    // #7577 (b-fix): the state replica read (validation) and the next op_seq
    // are read INSIDE the write transaction — the same discipline the message
    // log established in #7574: never read before the transaction.
    // Validate against the current materialized live view: duplicate I
    // and U/D on a missing target are corrupt (the block log is
    // append-only; a block is born exactly once and dies exactly once).
    const current = egressBlockView(db, sessionId);
    let live = current.size;
    for (const op of ops) {
        const existing = current.get(op.blockId);
        if (op.type === "I") {
            if (existing !== undefined) throw new EgressBlockCorruptError(sessionId, `duplicate I for block ${op.blockId}`);
            live++;
        } else {
            if (existing === undefined) throw new EgressBlockCorruptError(sessionId, `${op.type} for missing block ${op.blockId}`);
            if (op.type === "D") live--;
        }
    }
    const firstOpSeq = blockNextSeq(db, sessionId);
    const wm = flowWatermark(db, sessionId);
    for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const opSeq = firstOpSeq + i;
        const payload = JSON.stringify(op.snapshot);
        db.prepare(INSERT_BLOCK_FLOW).run(sessionId, opSeq, wm, op.type, op.blockId, payload, kstateJson, nowMs);
        if (op.type === "I") {
            const pos = (db.prepare("SELECT COALESCE(MAX(pos), -1) AS p FROM egress_block_state WHERE session_id = ?").get(sessionId) as { p: number }).p + 1;
            db.prepare(INSERT_BLOCK_STATE).run(sessionId, op.blockId, pos, opSeq, wm, payload, kstateJson, nowMs);
        } else if (op.type === "U") {
            db.prepare(UPDATE_BLOCK_STATE).run(opSeq, wm, payload, kstateJson, nowMs, sessionId, op.blockId);
        } else {
            const p = db
                .prepare("SELECT pos FROM egress_block_state WHERE session_id = ? AND block_id = ?")
                .get(sessionId, op.blockId) as { pos: number } | undefined;
            if (p === undefined) throw new EgressBlockCorruptError(sessionId, `state apply: delete target ${op.blockId} missing`);
            db.prepare(DELETE_BLOCK_STATE).run(sessionId, op.blockId);
            // close the pos gap: the rows behind the deleted one shift up
            // by one (the state view is dense by construction)
            db.prepare("UPDATE egress_block_state SET pos = pos - 1 WHERE session_id = ? AND pos > ?").run(sessionId, p.pos);
        }
    }
    const n = db.prepare("SELECT COUNT(*) AS c FROM egress_block_state WHERE session_id = ?").get(sessionId) as { c: number };
    if (Number(n.c) !== live) {
        throw new EgressBlockCorruptError(sessionId, `state apply diverged: ${Number(n.c)} rows but the batch implies ${live} live blocks`);
    }
    return firstOpSeq;
}

/** Direct read of the MATERIALIZED live view (the serving fast path — ORDER
 *  BY pos, no replay; 7773). LIVE blocks only: a reaped block's row was
 *  physically deleted by its D op. Throws EgressBlockCorruptError on a shape
 *  violation (a gap or negative in the pos sequence, a malformed snapshot,
 *  or a state row with no I twin in the flow). */
/** The view is a PURE function of the state table's
 *  (row count, max op_seq) pair — op_seq is monotonic per session, so any
 *  append changes the pair. Parsing it costs one JSON.parse per live block
 *  (118 MB of summary text on a 1.4k-block session ≈ 700 ms per save, and
 *  the save path asks for it every turn even when nothing changed).
 *  Memoize per session and revalidate with the cheap pair read. The Map is
 *  shared: callers must treat it as READ-ONLY. */
const blockViewCache = new Map<string, { count: number; opSeq: number; view: Map<string, EgressBlockSnapshot> }>();
const BLOCK_VIEW_CACHE_MAX = 64;

export function egressBlockView(db: SqliteDatabase, sessionId: string): Map<string, EgressBlockSnapshot> {
    const stamp = db
        .prepare("SELECT COUNT(*) AS c, COALESCE(MAX(op_seq), -1) AS m FROM egress_block_state WHERE session_id = ?")
        .get(sessionId) as { c: number; m: number };
    const stampCount = Number(stamp.c);
    const stampOpSeq = Number(stamp.m);
    const hit = blockViewCache.get(sessionId);
    if (hit !== undefined && hit.count === stampCount && hit.opSeq === stampOpSeq) return hit.view;
    const rows = db
        .prepare("SELECT pos, op_seq, flow_op_seq, block_id, payload FROM egress_block_state WHERE session_id = ? ORDER BY pos ASC")
        .all(sessionId) as unknown as EgressBlockStateRow[];
    const blocks = new Map<string, EgressBlockSnapshot>();
    for (const row of rows) {
        if (row.pos !== blocks.size) throw new EgressBlockCorruptError(sessionId, `state pos jumps from ${blocks.size} to ${row.pos} (block ${String(row.block_id)})`);
        if (typeof row.block_id !== "string") throw new EgressBlockCorruptError(sessionId, `state row at op_seq=${row.op_seq} has no block_id`);
        blocks.set(row.block_id, parseSnapshot(sessionId, row.op_seq, row.payload));
    }
    if (blocks.size > 0) {
        const stray = db
            .prepare(
                `SELECT COUNT(*) AS c FROM egress_block_state s
                   LEFT JOIN egress_block_flow f ON f.session_id = s.session_id AND f.block_id = s.block_id AND f.row_type = 'I'
                 WHERE s.session_id = ? AND f.op_seq IS NULL`,
            )
            .get(sessionId) as { c: number };
        if (Number(stray.c) > 0) throw new EgressBlockCorruptError(sessionId, `${Number(stray.c)} state row(s) have no I twin in the block flow`);
    }
    if (blockViewCache.size >= BLOCK_VIEW_CACHE_MAX) {
        const oldest = blockViewCache.keys().next();
        if (!oldest.done) blockViewCache.delete(oldest.value);
    }
    blockViewCache.set(sessionId, { count: stampCount, opSeq: stampOpSeq, view: blocks });
    return blocks;
}

/** Fork copy (#7577 D5, dual-clock ruling; owner ruling 2026-12-23 — a fork is
 *  a pure SQL insert...select): copy the parent's four egress tables
 *  (egress_flow, egress_block_flow, egress_state, egress_block_state) and its
 *  whole usage stream to the child session_id inside ONE transaction. `prefixRids`
 *  is the ledger rid (message number, #9013) of each prefix message the child
 *  inherits (the fork point's orderedMessages, in view order): null → whole-table
 *  copy (fork-to-now — the child inherits the parent's full ledger); an array →
 *  POINT fork (#9302). The prefix is selected MEMBERSHIP-wise by ledger rid (the
 *  system sentinel row rid 0 plus the prefix rids), then the child's egress_flow
 *  is REBUILT in view order
 *  (one fresh I op per prefix row, re-anchored via LAG, op_seq reissued dense) and
 *  egress_state + egress_block_state are REGENERATED by replaying the (block) flow —
 *  the state tables are live snapshots, never cut directly. Membership + rebuild (not
 *  an rid range, a pos-count, or an op_seq watermark) is what makes the fork correct
 *  under U edits, compaction folds, AND interleaved res rows: a fold gives its summary
 *  carrier a fresh high rid at a low view position (rid range drops it — review-B), a
 *  late U edit inflates op_seq past the fork point (op_seq cut drags the tail —
 *  review-B1), and un-echoed res rows sit in the state but not the conversation (a
 *  pos-count includes them and drops real messages). Pre-existing child rows are
 *  replaced (an idempotent re-fork of the same parent pair). Returns the number of
 *  egress_flow rows copied. */
export function egressPointFork(db: SqliteDatabase, fromSessionId: string, toSessionId: string, prefixRids: number[] | null): number {
    if (fromSessionId === toSessionId) throw new Error("egressPointFork: conflicting fork lineage (child equals parent)");
    return db.transaction(() => {
        // #9302 fork standardization: a fork copies the parent's ledger up to the
        // fork point. `prefixRids` is the ledger rid of each prefix message the child
        // inherits. null → whole-table copy (fork-to-now). An array → POINT fork: the
        // prefix is selected by membership and the child's flow/state are regenerated
        // by replay (owner ruling 2026-12-23: pure SQL insert...select, no in-JS
        // materialization of the STATE — the replay is the flow→state materialization
        // the state tables are defined as).
        if (prefixRids !== null && prefixRids.length === 0) {
            // A position-0 fork inherits no prefix messages — refuse loudly rather
            // than silently whole-copying the parent (no-fallback discipline).
            throw new Error("egressPointFork: position-0 fork (empty prefix) has no prefix messages — cannot cut");
        }
        db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(toSessionId);
        db.prepare("DELETE FROM egress_flow WHERE session_id = ?").run(toSessionId);
        db.prepare("DELETE FROM egress_block_state WHERE session_id = ?").run(toSessionId);
        db.prepare("DELETE FROM egress_block_flow WHERE session_id = ?").run(toSessionId);
        // Usage stream (8th egress table): the child inherits the parent's WHOLE
        // usage stream (owner ruling: one usage stream per session).
        egressUsageForkCopy(db, fromSessionId, toSessionId);
        if (prefixRids === null) {
            db.prepare(
                `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at)
                 SELECT ?, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at FROM egress_flow WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
            db.prepare(
                `INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at)
                 SELECT ?, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at FROM egress_block_flow WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
            db.prepare(
                `INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at)
                 SELECT ?, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at FROM egress_state WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
            db.prepare(
                `INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, kstate_json, created_at)
                 SELECT ?, block_id, pos, op_seq, flow_op_seq, payload, kstate_json, created_at FROM egress_block_state WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
        } else {
            // #9302 fork standardization: the FLOW is the single source of truth; the
            // state tables are LIVE SNAPSHOTS of it (ruling 7773), so a point fork never
            // cuts egress_state / egress_block_state directly — it REGENERATES them by
            // replaying the flow (I/U/D). The prefix is identified MEMBERSHIP-wise by
            // ledger rid (#9013: rid IS the message number; msgid is retired) — the
            // system sentinel row (rid 0) plus the prefix rids the client sent and the
            // fork request byte-validates. Membership — not an rid RANGE (drops a fold's
            // high-rid/low-pos summary carrier), not a pos-count (would include
            // interleaved un-echoed res rows and drop real messages), not an op_seq
            // watermark (a late U edit inflates op_seq past the fork point) — selects
            // EXACTLY the prefix conversation rows. The child's egress_flow is then
            // REBUILT in view order (one fresh I op per prefix row, re-anchored via LAG
            // so the anchor chain is clean and replay-safe, op_seq reissued dense), and
            // egress_state is replayed from that flow. Correct under U edits, compaction
            // folds, AND interleaved res rows alike.
            // rid 0 is the system sentinel row (egress-state.ts: "rid 0 IS the system
            // sentinel") — always part of the copied ledger; conversation rids start at 1.
            const memberRidsJson = JSON.stringify([0, ...prefixRids]);
            // #9302 review C / MINOR-1 (rule 0): the membership cut resolves
            // `rid IN (state ∩ requested)` and SILENTLY drops any requested CONVERSATION
            // rid that is not in the parent's egress_state. A silently smaller child
            // ledger is exactly the silent absorption rule 0 forbids — so assert the
            // conversation prefix is COMPLETE before cutting. (The system sentinel rid 0
            // is added by us, not the client, and is legitimately absent on a session that
            // never recorded a system row — the cut has always tolerated that — so it is
            // NOT part of the completeness check.) The main path derives the prefix rids
            // from the parent's own state (egressOpLogSource → egressStateView), so they
            // always resolve; a numeric-but-absent conversation rid means a degenerate/
            // corrupt parent (or a fallback source emitting a phantom ledgerSeq) — refuse
            // loudly, never shrink.
            const prefixRidSet = new Set<number>(prefixRids);
            const resolvedMembership = db.prepare(
                `SELECT COUNT(DISTINCT rid) AS c FROM egress_state WHERE session_id = ? AND rid IN (SELECT value FROM json_each(?))`,
            ).get(fromSessionId, JSON.stringify([...prefixRidSet])) as { c: number };
            if (Number(resolvedMembership.c) !== prefixRidSet.size) {
                throw new EgressStateCorruptError(
                    fromSessionId,
                    `fork membership incomplete: ${prefixRidSet.size} conversation rids requested but only ${resolvedMembership.c} present in egress_state — refusing to silently shrink the child ledger`,
                );
            }
            const cut = db.prepare(
                `SELECT COALESCE(MAX(f.op_seq), 0) AS c
                   FROM egress_flow f
                  WHERE f.session_id = ?
                    AND f.row_type = 'I'
                    AND f.rid IN (
                        SELECT rid FROM egress_state WHERE session_id = ?
                          AND rid IN (SELECT value FROM json_each(?))
                    )`,
            ).get(fromSessionId, fromSessionId, memberRidsJson) as { c: number };
            const forkOpSeq = cut.c;
            // egress_flow: REGENERATE the child's message ledger in VIEW order — one
            // fresh I op per prefix row (the membership set, system row first, then the
            // prefix conversation rows by pos), each re-anchored to the previous row's
            // rid (LAG) so the anchor chain is clean and replay-safe, op_seq reissued
            // dense (ROW_NUMBER). This is what makes the fork correct under U edits,
            // compaction folds AND interleaved res rows: a U edit or fold makes the flow's
            // WRITE order (op_seq) diverge from the conversation VIEW order (pos), and
            // un-echoed res rows sit in the state but not the conversation — so neither an
            // op_seq cut, a pos-count, nor an rid range reproduces the prefix. Rebuilding
            // from the membership set in view order does. The I op's bytes come from the
            // state row (the row's CURRENT content — any U edit is already baked in); the
            // original payload is kept with its `after` rewritten (the re-anchor) and its
            // `role` re-stamped from the typed role column WHEN that column is set: a U edit
            // can change a row's role, and the payload column preserves the BIRTH role while
            // the typed column tracks CURRENT (#8949) — so the rebuilt I op must carry the
            // current role, not the birth one. sys_in gets the same treatment: a U edit on the
            // system row (rid 0) changes the typed sys_in column while the payload keeps the
            // BIRTH sysIn (#9302 review), so the rebuilt I op re-stamps $.sysIn from the typed
            // column — else the child would serve the stale birth system prompt. Both are
            // NULLABLE: when NULL we leave the birth payload untouched (no key to clobber), so
            // this is a no-op for the common case (non-system rows, no edits).
            db.prepare(
                `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at)
                 SELECT t.sid, t.rn, 'I', t.rid, t.msgid, t.part_num, t.type, t.direction,
                        CASE WHEN t.role IS NOT NULL AND t.sys_in IS NOT NULL
                             THEN json_set(t.payload, '$.after', t.prev_rid, '$.role', t.role, '$.sysIn', t.sys_in)
                             WHEN t.role IS NOT NULL
                             THEN json_set(t.payload, '$.after', t.prev_rid, '$.role', t.role)
                             WHEN t.sys_in IS NOT NULL
                             THEN json_set(t.payload, '$.after', t.prev_rid, '$.sysIn', t.sys_in)
                             ELSE json_set(t.payload, '$.after', t.prev_rid) END,
                        t.bytes, t.created_at
                 FROM (
                     SELECT ? AS sid, rid, msgid, part_num, type, direction, role, sys_in, payload, bytes, created_at,
                            ROW_NUMBER() OVER (ORDER BY pos) AS rn,
                            LAG(rid) OVER (ORDER BY pos) AS prev_rid
                     FROM egress_state
                     WHERE session_id = ?
                       AND rid IN (SELECT value FROM json_each(?))
                 ) t`,
            ).run(toSessionId, fromSessionId, memberRidsJson);
            // egress_state: REGENERATE by replaying the copied flow (I/U/D) — the state
            // table is never cut; it is rebuilt from the flow it snapshots.
            rebuildEgressStateFromFlow(db, toSessionId, Date.now());
            // egress_block_flow: block ops whose flow_op_seq pointer is at or before the
            // fork point (dual clocks, #7577). The COPY decision is made in the PARENT's
            // op space (flow_op_seq <= forkOpSeq). But the child's egress_flow was just
            // renumbered DENSE (1..N), so a block row copied verbatim would carry a
            // PARENT-space flow_op_seq pointer that no longer lines up with the child's
            // dense message clock — a SECOND (gen-2) fork of this child would cut at the
            // child's dense MAX and silently drop every block whose parent pointer is
            // above it, even though the block is live in the child (review C / gen-2).
            // FIX: renumber each copied block row's flow_op_seq into the child's dense op
            // space — the dense view position (ROW_NUMBER over pos) of the LAST prefix
            // message that was already born (parent I op_seq <= the block's parent
            // flow_op_seq) when the block was written. That pointer is monotonic in the
            // block's parent watermark and lines up with the child's dense clock, so a
            // gen-2 fork cuts the copied blocks correctly. Blocks with no born prefix
            // message at/below their pointer map to 0 (always inside any cut).
            db.prepare(
                `INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at)
                 SELECT ?, bf.op_seq,
                        COALESCE((
                            SELECT MAX(pm.rn) FROM (
                                SELECT ROW_NUMBER() OVER (ORDER BY s.pos) AS rn,
                                       (SELECT f.op_seq FROM egress_flow f
                                         WHERE f.session_id = s.session_id AND f.rid = s.rid AND f.row_type = 'I') AS iop
                                FROM egress_state s
                                WHERE s.session_id = ? AND s.rid IN (SELECT value FROM json_each(?))
                            ) pm
                            WHERE pm.iop <= bf.flow_op_seq
                        ), 0),
                        bf.row_type, bf.block_id, bf.payload, bf.kstate_json, bf.created_at
                 FROM egress_block_flow bf
                 WHERE bf.session_id = ? AND bf.flow_op_seq <= ?`,
            ).run(toSessionId, fromSessionId, memberRidsJson, fromSessionId, forkOpSeq);
            // egress_block_state: replay the copied block-flow (last I/U per block wins,
            // D drops, pos re-densified in birth order; birth_op_seq = MAX I so a
            // reaped-then-reborn block lands at its live tail — egressBlockAppendBody parity).
            db.prepare(
                `INSERT INTO egress_block_state
                    (session_id, block_id, pos, op_seq, flow_op_seq, payload, kstate_json, created_at)
                 SELECT ranked.session_id, ranked.block_id,
                        ROW_NUMBER() OVER (ORDER BY ranked.birth_op_seq) - 1,
                        ranked.op_seq, ranked.flow_op_seq, ranked.payload, ranked.kstate_json, ranked.created_at
                 FROM (
                     SELECT f.session_id, f.block_id, f.op_seq, f.flow_op_seq, f.payload, f.kstate_json, f.created_at, f.row_type,
                            (SELECT MAX(ib.op_seq) FROM egress_block_flow ib
                              WHERE ib.session_id = f.session_id AND ib.block_id = f.block_id AND ib.row_type = 'I') AS birth_op_seq,
                            ROW_NUMBER() OVER (PARTITION BY f.block_id ORDER BY f.op_seq DESC) AS last_rn
                     FROM egress_block_flow f
                     WHERE f.session_id = ? AND f.flow_op_seq <= ?
                 ) ranked
                 WHERE ranked.last_rn = 1 AND ranked.row_type <> 'D'`,
            ).run(toSessionId, forkOpSeq);
        }
        // Return the number of egress_flow rows copied to the child (the function's
        // contract: rows copied). The point-cut copies a membership subset, so count
        // the child's flow rows after the copy.
        return Number((db.prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(toSessionId) as { c: number }).c);
    });
}
