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
 * applyOps' `op_seq === prevSeq + 1` check threw on every subsequent read).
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
 * Every I/U/D row ALSO carries kstate_json — the bounded kstate residual
 * snapshot (D4) at write time. Replay takes the last sidecar with
 * op_seq <= wm (else the caller uses a fresh default).
 *
 * Any duplicate I, U with a missing target, or D with a missing target is a
 * HARD ERROR (EgressBlockCorruptError) — the caller degrades per the degrade
 * ladder (no fuzzy guessing, same discipline as the message log).
 */

import type { SqliteDatabase } from "./driver.js";
import { egressMaterializeState, egressStateAt, EGRESS_SYSTEM_MSGID, type EgressViewRow } from "./egress-state.js";
import { elementOfCore, renderCoreId } from "../msgid-pin.js";
import { egressUsageForkCopy, egressUsageForkCopyPrefix } from "./egress-usage.js";
import type { CompressionState, CompressionBlock } from "acp-kernel";

/**
 * The bounded kstate residual (D4): the CompressionState fields that are NOT
 * derivable from the egress message flow + block flow. These ride on every
 * I/U/B row as `kstate_json` so a fork/rollback reconstructs the full kstate
 * from (message flow → messageRefs/tokenSnapshot/tsStamps) + (block flow →
 * blocks) + (this sidecar → the residual). `lastPassIds` is deliberately
 * EXCLUDED — it is a self-heal field (one pass of 0.0.95 semantics on a
 * restart, then rewritten) and was 652.5KB of the measured 674KB kstate_json.
 * The residual is <2KB in practice (latches/records are small and bounded).
 */
export const KSTATE_RESIDUAL_FIELDS = [
    "viewLatches", "emergencyTruncateLatch", "absorbed", "rules", "nudge",
    "stats", "terminalStreak", "nextRuleId", "deadRefs", "sweptOrphanCallIds",
    "renderDeferredRefs", "refLedgerAligned", "timestampsHighWaterRefSeq",
] as const;

export function serializeKstateResidual(state: CompressionState): string {
    const residual: Record<string, unknown> = {};
    for (const field of KSTATE_RESIDUAL_FIELDS) {
        const value = (state as unknown as Record<string, unknown>)[field];
        if (value !== undefined) residual[field] = value;
    }
    return JSON.stringify(residual);
}

/** Serialize the kstate residual from the persisted `kstateJson` (the
 *  SessionRow's serialized kernel-state fields, EXCLUDING
 *  blocks/messageRefs/deadRefs/nextBlockId/nextRunId which come from
 *  dedicated tables). `deadRefs` is not in kstateJson (it has its own table),
 *  so it is skipped here — the sidecar carries the 12 in-kstateJson residual
 *  fields. Used by the block recorder (store.ts ingest) which only has the
 *  SessionRow, not the in-memory CompressionState. */
export function serializeKstateResidualFromKstateJson(kstateJson: string): string {
    let kstate: Record<string, unknown>;
    try {
        kstate = JSON.parse(kstateJson) as Record<string, unknown>;
    } catch {
        return "{}";
    }
    const residual: Record<string, unknown> = {};
    for (const field of KSTATE_RESIDUAL_FIELDS) {
        if (field === "deadRefs") continue; // not in kstateJson (dedicated table)
        const value = kstate[field];
        if (value !== undefined) residual[field] = value;
    }
    return JSON.stringify(residual);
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
 *  the same snapshots from its incoming rows). Coordinates resolve against
 *  the EGRESS flow view instead of unified rows (an egress-on session has
 *  none): a covered msgid still live in the view carries its canonical
 *  rid (the one-shot message number); covered ids already D-retired by THIS turn (the fold shape)
 *  resolve against `retiredView` (the pre-turn live view — their rids are
 *  one-shot and immutable, so the union never disagrees); only coverage
 *  absent from BOTH views keeps the 0/0 "unknown bounds" shape (ingest uses
 *  it for unresolvable coverage). Idless rows resolve through
 *  their citation-space core id (bytes.id) as well — an idless session's
 *  coverage keys ARE those ids (2026-12-16 audit F8/R3b fix; without it the
 *  msgid-keyed index missed every covered id and coords collapsed to 0/0).
 *  The msgid bounds are the
 *  self-contained keys (ruling 7439-2); seqs are best-effort evidence on
 *  the egress clock.
 *  #8098 fix (owner ruling: part ids are INT part numbers, not loose
 *  strings): a covered id resolves three ways — a part-level wire id
 *  (elem#pN) EXACTLY against its part row, a bare element id against the
 *  element's rid RANGE (the head part's rid through the last part's), and
 *  an id retired from the live view against the same tables built over the
 *  pre-turn view. Before this fix only the element id was keyed, so every
 *  #pN id fell through and startSeq/endSeq stayed 0/0 for every block —
 *  the block plane lost its join to the flow clock.
 *  2026-12-04 (#8242, owner ruling: coords computed ONCE at birth): when
 *  `prev` (the materialized block table) holds the block and it is not
 *  reaped, its four coord fields are CARRIED FORWARD from storage — the
 *  resolution loop does not run for it (and when every block is carried,
 *  the view index is never built at all). A block's covered rids are
 *  one-shot: the first turn after a fold they D-retire and leave BOTH
 *  views, so re-resolving every turn collapses the coords to 0/0 (or
 *  regresses them when the pinned head survives), emits a spurious U per
 *  turn, and writes the collapsed value back — permanently losing the
 *  birth coords. Only a brand-new block (absent from `prev`) resolves
 *  against the views; the kernel-owned fields (active, one/full, …)
 *  always flow through. */
export function buildEgressBlockSnapshots(
    ledger: EgressBlockLedgerInput,
    view: readonly EgressViewRow[],
    retiredView?: readonly EgressViewRow[],
    /** #8242: the materialized block table (the stored live view) — the
     *  carry-forward source. Blocks already in it are never re-resolved. */
    prev?: Map<string, EgressBlockSnapshot>,
): Map<string, EgressBlockSnapshot> {
    const out = new Map<string, EgressBlockSnapshot>();
    // #8242: the view index exists ONLY to resolve coordinates — build it
    // lazily, and only when a block actually needs resolving. The steady
    // state carries every block forward: scanning the view there is pure
    // overhead (the 1.4k-block / 100k-row shape).
    let index: { numByKey: Map<string, number>; rangeByElement: Map<string, { lo: number; hi: number }> } | null = null;
    if (ledger.state.blocks.some((b) => { const p = prev?.get(b.blockId); return p === undefined || p.reaped; })) {
        // #8098 (owner ruling: part ids are INT part numbers, not loose
        // strings): rows are keyed by the (element, part ordinal) pair — the
        // same INT pair the schema stores (part_num column). A covered id
        // decodes into that space through elementOfCore; neither side is
        // parsed with a "#" scan (the loose-parse shape the original #pN
        // boundary bug matched against).
        const numByKey = new Map<string, number>(); // `${element}\u0000${ordinal}` → rid (exact row)
        const rangeByElement = new Map<string, { lo: number; hi: number }>(); // element → rid span of every row of it
        // #8098: ids D-retired by THIS turn (the fold shape) still resolve — the
        // pre-turn live view (`retiredView`) carries their rids, and rids are
        // one-shot and immutable, so the two views can never disagree on a rid.
        for (const r of [...(retiredView ?? []), ...view]) {
            if (typeof r.rid !== "number" || r.rid < 1) continue;
            numByKey.set(`${r.msgid}\u0000${r.partNum ?? 0}`, r.rid);
            const agg = rangeByElement.get(r.msgid);
            if (agg === undefined) rangeByElement.set(r.msgid, { lo: r.rid, hi: r.rid });
            else {
                if (r.rid < agg.lo) agg.lo = r.rid;
                if (r.rid > agg.hi) agg.hi = r.rid;
            }
            // Audit F8/R3b (2026-12-16): idless rows ALSO key
            // by their citation-space core id (bytes.id) — an idless session's
            // fold coverage IS those keys (the self-contained msgid bounds of
            // ruling 7439-2), so without this every covered id missed the
            // msgid-keyed index (msgid "" for every row) and the coords
            // collapsed to the 0/0 unknown-bounds shape: the idless
            // variant of the #8098 lost-join class ("the block plane lost its
            // join to the flow clock"). Additive — rows with a client
            // identity channel carry real msgids and never take this path
            // (armed idless proxy rows — full resends post the 2026-12-18
            // #8821 flip — still key by bytes.id exactly like before).
            if (r.msgid === "" && typeof r.bytes === "string" && r.bytes.length > 0) {
                let coreId: unknown;
                try { coreId = (JSON.parse(r.bytes) as { id?: unknown }).id; } catch { coreId = undefined; }
                if (typeof coreId === "string" && coreId.length > 0) {
                    // Review round 2 (agent A, 2026-12-16): key by the DECODED
                    // element — the lookup side decodes coverage ids via
                    // elementOfCore (elem#pN → element + ordinal), so a raw
                    // suffixed key here would miss the exact entry and fall
                    // back to the range (silently resolving to the element's
                    // head part). For bare ids the decode is the identity.
                    const { element } = elementOfCore(coreId);
                    numByKey.set(`${element}\u0000${r.partNum ?? 0}`, r.rid);
                    const cagg = rangeByElement.get(element);
                    if (cagg === undefined) rangeByElement.set(element, { lo: r.rid, hi: r.rid });
                    else {
                        if (r.rid < cagg.lo) cagg.lo = r.rid;
                        if (r.rid > cagg.hi) cagg.hi = r.rid;
                    }
                }
            }
        }
        index = { numByKey, rangeByElement };
    }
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
            full = parseStoredJson(carried.full, b.summary === undefined ? { count: 0 } : { text: b.summary, count: 0 });
            one = carried.one === null ? null : parseStoredJson(carried.one, null);
        } else {
            full = b.summary === undefined ? { count: 0 } : { text: b.summary, count: 0 };
            one = null;
        }
        let startMsgid: string | null = null;
        let endMsgid: string | null = null;
        let startSeq = 0;
        let endSeq = 0;
        if (carried !== undefined && !carried.reaped) {
            // #8242: coords are a birth fact — carry the stored ones forward,
            // never re-resolve against the (shrinking) views.
            startMsgid = carried.startMsgid;
            startSeq = carried.startSeq;
            endMsgid = carried.endMsgid;
            endSeq = carried.endSeq;
        } else if (index !== null) {
            for (const id of b.effectiveMessageIds) {
                // A part-level wire id (elem#pN) decodes to (element, ordinal)
                // and resolves EXACTLY against its part row; a bare element id
                // spans the element's whole rid range (the head part's rid is
                // the element's floor, the last part's its ceiling); an id
                // absent from BOTH views keeps the 0/0 unknown-bounds shape
                // (the msgids remain the self-contained keys — ruling 7439-2).
                const { element, ordinal } = elementOfCore(id);
                const exact = ordinal > 0 ? index.numByKey.get(`${element}\u0000${ordinal}`) : undefined;
                const range = index.rangeByElement.get(element);
                let lo: number | undefined;
                let hi: number | undefined;
                if (exact !== undefined) { lo = exact; hi = exact; }
                else if (range !== undefined) { lo = range.lo; hi = range.hi; }
                if (startMsgid === null) startMsgid = id;
                endMsgid = id;
                if (lo === undefined || lo < 1) continue;
                if (startSeq === 0 || lo < startSeq) startSeq = lo;
                if (hi !== undefined && hi > endSeq) endSeq = hi;
            }
        }
        out.set(b.blockId, {
            tier: b.tier,
            startMsgid,
            startSeq,
            endMsgid,
            endSeq,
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

/** #7658 PR-B: the egress-on LOAD REBUILD overlay. Returns only the fields
 *  the op log can reconstruct — the caller Object.assigns the result onto the
 *  stored state, so every field NOT covered here keeps its stored value (the
 *  stored column remains the fallback of last resort; a failed REPLAY never
 *  reaches here — the caller catches and keeps the stored state verbatim):
 *  - the kstate residual sidecar from the LAST block-ledger row at/before the
 *    watermark (only the fields the sidecar actually carries — a corrupt or
 *    absent sidecar keeps the stored fields);
 *  - state.blocks from the ledger replay (the self-contained snapshots incl.
 *    the PR-B rebuild fields; pre-PR-B rows rebuild with empty coverage —
 *    inert but present, same as the #3573 no-persisted-blocks shape);
 *  - messageRefs derived from the LIVE message-flow rows (row.msgid IS the
 *    kernel raw id, row.ref the padded ref; num 0 = not numbered yet);
 *  - tsStamps from the flow rows' first-observed ts (#7577 D3, the same
 *    derivation as store.egressTsStamps);
 *  - the block/run-id counters at the plane's high-water (#8402 — the replay
 *    tracks every id the plane ever held, reaped included; only when the op
 *    log proves them, an empty plane keeps the stored counters).
 *  lastPassIds is deliberately NOT rebuilt — it is a self-heal field
 *  (excluded from the sidecar by design; one 0.95-semantics pass on restart
 *  rewrites it). */
export function rebuildEgressKstateOverlay(
    blockReplay: { blocks: Map<string, EgressBlockSnapshot>; kstate: string | null; maxBlockNum: number; maxRunNum: number },
    view: readonly EgressViewRow[],
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (blockReplay.kstate !== null) {
        try {
            const sidecar = JSON.parse(blockReplay.kstate) as Record<string, unknown>;
            for (const field of KSTATE_RESIDUAL_FIELDS) {
                if (sidecar[field] !== undefined) out[field] = sidecar[field];
            }
        } catch {
            // corrupt sidecar: keep the stored fields for this turn.
        }
    }
    if (blockReplay.blocks.size > 0) {
        out["blocks"] = [...blockReplay.blocks.entries()].map(([blockId, s]) => {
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
    // #8402: the block/run-id counters. On the unified legs they are
    // table-owned columns — but egress-on sessions freeze those legs (KDD
    // #23), so a restart used to reset both to the kernel default (1) and
    // the next fold RE-MINTED ids the rebuilt blocks already occupied: the
    // block plane logged the collision as a U row instead of an I row, the
    // displaced block was never D-retired, and the egress view lost the
    // fold's retirement entirely (the gate's "no D batch" coverage group).
    // Derive the high-water from EVERY id the plane ever held — the replay
    // tracks I+U+D rows, so reaped ids count too. The overlay only speaks
    // for what the op log proves: an empty plane (or ids outside the bN/rN
    // form) keeps the stored counters — the same discipline as blocks /
    // messageRefs above.
    if (blockReplay.maxBlockNum > 0) out["nextBlockId"] = blockReplay.maxBlockNum + 1;
    if (blockReplay.maxRunNum > 0) out["nextRunId"] = blockReplay.maxRunNum + 1;
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    const tsStamps: Record<string, number> = {};
    // #8751: a host session's "" rows are capture-time reply rows (server
    // replies recorded at generation time, msgid deliberately empty — the
    // client has not minted an id yet). They must NOT pre-seed the citation
    // space: the reply's number is minted once, when the host's echo gives it
    // a real msgid identity. Pre-seeding it under its content hash here would
    // create a phantom citation and — once the echo re-enters under a fresh
    // rid — a second number for the same reply (tag drift). NOT every "" row on
    // a host session is a capture row: tool-continuation rows (tool-call /
    // tool-result, the 2026-12-10 stale-harvest exemption) keep their bytes'
    // kernel id — see the per-row check below. An IDLESS session's "" rows ARE
    // the conversation (no host msgid ever arrives), so all of them stay keyed
    // by their bytes' kernel id (2026-12-10 server-issued identity).
    // Distinguish by the view's contents: any real host msgid row means this
    // is a host session.
    const hostSession = view.some((r) => r.msgid !== "" && r.msgid !== EGRESS_SYSTEM_MSGID && !r.msgid.startsWith("acp_summary_"));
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
            let parsed: { id?: unknown; contentType?: string; role?: string; tool_calls?: unknown[] } | null = null;
            try {
                parsed = JSON.parse(row.bytes);
            } catch {
                parsed = null; // not core JSON — nothing to key on
            }
            // #8751 review MAJOR-2: a host session's "" rows are TWO kinds. (a)
            // capture-time reply rows (assistant text/reasoning): the host's echo
            // re-enters them under a fresh msgid, so pre-seeding a citation here
            // would phantom-cite and tag-drift — they stay OUT. (b) tool-
            // continuation rows (tool-call / tool-result with no client msgid —
            // the 2026-12-10 stale-harvest exemption): the server-issued rid IS
            // their permanent identity and they ARE citable, so they keep their
            // bytes' kernel id (exactly as on an idless session). Distinguish by
            // content shape (the same isToolForm the record path uses).
            const isToolForm =
                parsed != null &&
                (parsed.contentType === "tool-call" ||
                    parsed.contentType === "tool-result" ||
                    parsed.role === "tool" ||
                    (Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0));
            if (hostSession && !isToolForm) continue; // capture reply row — not citable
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
        if (row.ts !== undefined) {
            if (!(idKey in tsStamps)) tsStamps[idKey] = row.ts;
            if (row.partNum !== undefined) tsStamps[wireId] = row.ts;
        }
    }
    if (Object.keys(byRaw).length > 0) out["messageRefs"] = { byRaw, byRef };
    if (Object.keys(tsStamps).length > 0) out["tsStamps"] = tsStamps;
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
    startMsgid: string | null;
    startSeq: number;
    endMsgid: string | null;
    endSeq: number;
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

type EgressBlockRowType = "I" | "U" | "D";

interface EgressBlockRow {
    op_seq: number;
    flow_op_seq: number;
    row_type: EgressBlockRowType;
    block_id: string | null;
    payload: string;
    kstate_json: string | null;
}

interface EgressBlockStateRow {
    pos: number;
    op_seq: number;
    flow_op_seq: number;
    block_id: string;
    payload: string;
}

const INSERT_BLOCK_STATE = `INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`;
const UPDATE_BLOCK_STATE = `UPDATE egress_block_state SET op_seq = ?, flow_op_seq = ?, payload = ?, created_at = ? WHERE session_id = ? AND block_id = ?`;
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
        && a.startMsgid === b.startMsgid
        && a.startSeq === b.startSeq
        && a.endMsgid === b.endMsgid
        && a.endSeq === b.endSeq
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
 *  objects off the blockContents map. Falls back on absent/corrupt content —
 *  never throws inside a fold. */
function parseStoredJson(s: string | null | undefined, fallback: unknown): unknown {
    if (s === null || s === undefined) return fallback;
    try {
        return JSON.parse(s);
    } catch {
        return fallback;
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
    return {
        tier: p.tier,
        startMsgid: typeof p.startMsgid === "string" ? p.startMsgid : null,
        startSeq: typeof p.startSeq === "number" ? p.startSeq : 0,
        endMsgid: typeof p.endMsgid === "string" ? p.endMsgid : null,
        endSeq: typeof p.endSeq === "number" ? p.endSeq : 0,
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
            db.prepare(INSERT_BLOCK_STATE).run(sessionId, op.blockId, pos, opSeq, wm, payload, nowMs);
        } else if (op.type === "U") {
            db.prepare(UPDATE_BLOCK_STATE).run(opSeq, wm, payload, nowMs, sessionId, op.blockId);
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

/** Replay the FLOW table up to (and including) op_seq x — the fork/rollback
 *  reconstruction (full history from 1 — there is no base row to start
 *  from). I/U rows set the block's snapshot; a D row removes it (its payload
 *  is the terminal snapshot, kept in the flow for the record). Returns the
 *  LIVE block set AND the kstate sidecar from the last row (I/U/D) with
 *  op_seq <= x (null = no sidecar yet — the caller uses a fresh default),
 *  plus the id HIGH-WATER over every row walked (#8402): maxBlockNum /
 *  maxRunNum count I+U+D rows alike, so a D-reaped id still counts — the
 *  load rebuild must never re-mint an id the plane has ever held.
 *  Throws like egressBlockView. */
export function egressBlockReplay(
    db: SqliteDatabase,
    sessionId: string,
    x: number,
): { blocks: Map<string, EgressBlockSnapshot>; kstate: string | null; maxBlockNum: number; maxRunNum: number } {
    const rows = db
        .prepare(
            "SELECT op_seq, flow_op_seq, row_type, block_id, payload, kstate_json FROM egress_block_flow WHERE session_id = ? AND op_seq <= ? ORDER BY op_seq ASC",
        )
        .all(sessionId, x) as unknown as EgressBlockRow[];
    const blocks = new Map<string, EgressBlockSnapshot>();
    let kstate: string | null = null;
    let prevSeq = 0;
    let maxBlockNum = 0;
    let maxRunNum = 0;
    // #8402: runId rides the parsed I/U snapshot (buildEgressBlockSnapshots
    // carries it at the top level); a D row's runId always appeared on
    // its earlier I/U row — I precedes D by construction — so skipping the
    // unparsed D payload loses nothing.
    const noteRunId = (snap: EgressBlockSnapshot): void => {
        if (typeof snap.runId !== "string") return;
        const rm = /^r([0-9]+)$/.exec(snap.runId);
        if (rm !== null) maxRunNum = Math.max(maxRunNum, Number(rm[1]));
    };
    for (const row of rows) {
        // Dual clocks: the block table numbers itself — its own op_seq must
        // be dense (1,2,3,…). A gap means a missing row (corruption); unlike
        // the flow table (whose rows can legally be truncated by compaction
        // bases), the block flow is append-only with no row deletion, so the
        // prefix is always complete. A point-forked child inherits a prefix
        // (watermarks are non-decreasing, so flow_op_seq <= X is a prefix),
        // hence dense too.
        if (row.op_seq !== prevSeq + 1) {
            throw new EgressBlockCorruptError(sessionId, `op_seq jumps from ${prevSeq} to ${row.op_seq}`);
        }
        prevSeq = row.op_seq;
        if (row.kstate_json !== null) kstate = row.kstate_json;
        // #8402: the id high-water counts EVERY row walked — a D-reaped id
        // still counts (the state replica deletes its row, but the flow keeps
        // the row forever, and a re-minted id would collide with that
        // historical identity). block_id is a column on I/U/D alike; ids
        // outside the bN form cannot collide with allocateBlockId's output,
        // so they are conservatively not tracked.
        if (typeof row.block_id === "string") {
            const bm = /^b([0-9]+)$/.exec(row.block_id);
            if (bm !== null) maxBlockNum = Math.max(maxBlockNum, Number(bm[1]));
        }
        if (row.row_type === "I") {
            if (typeof row.block_id !== "string") throw new EgressBlockCorruptError(sessionId, `insert at op_seq=${row.op_seq} has no block_id`);
            if (blocks.has(row.block_id)) throw new EgressBlockCorruptError(sessionId, `duplicate block ${row.block_id} at op_seq=${row.op_seq}`);
            const snap = parseSnapshot(sessionId, row.op_seq, row.payload);
            blocks.set(row.block_id, snap);
            noteRunId(snap);
        } else if (row.row_type === "U") {
            if (typeof row.block_id !== "string") throw new EgressBlockCorruptError(sessionId, `update at op_seq=${row.op_seq} has no block_id`);
            if (!blocks.has(row.block_id)) throw new EgressBlockCorruptError(sessionId, `update target ${row.block_id} missing at op_seq=${row.op_seq}`);
            const snap = parseSnapshot(sessionId, row.op_seq, row.payload);
            blocks.set(row.block_id, snap);
            noteRunId(snap);
        } else if (row.row_type === "D") {
            if (typeof row.block_id !== "string") throw new EgressBlockCorruptError(sessionId, `delete at op_seq=${row.op_seq} has no block_id`);
            if (!blocks.has(row.block_id)) throw new EgressBlockCorruptError(sessionId, `delete target ${row.block_id} missing at op_seq=${row.op_seq}`);
            blocks.delete(row.block_id);
        } else {
            throw new EgressBlockCorruptError(sessionId, `unknown row_type ${String(row.row_type)} at op_seq=${row.op_seq}`);
        }
    }
    return { blocks, kstate, maxBlockNum, maxRunNum };
}

/** Point fork (#7577 D5, dual-clock ruling): wm is a FLOW watermark
 *  (egress_flow's op_seq space). Copy the parent's egress op logs with
 *  op_seq <= wm and the block op logs with flow_op_seq <= wm (the pointer
 *  column — block rows carry their own op_seq clock, so filtering them by
 *  their op_seq would align two unrelated clocks) to the child session_id,
 *  inside ONE transaction. op_seq/rid are preserved verbatim, so the
 *  child inherits the parent's number space (nothing re-issued across the
 *  fork). wm >= the parent's flow MAX is the whole-copy special case (the
 *  existing egressFork path). Pre-existing child rows are replaced (an
 *  idempotent re-fork of the same parent pair). Returns the number of
 *  egress_flow rows copied. */
export function egressPointFork(db: SqliteDatabase, fromSessionId: string, toSessionId: string, wm: number): number {
    if (fromSessionId === toSessionId) throw new Error("egressPointFork: conflicting fork lineage (child equals parent)");
    return db.transaction(() => {
        // #7577 (a): fork-to-now fast path. The flow clock is the reference
        // clock: when wm covers the parent's flow high water, every block row
        // (whose flow_op_seq pointer <= flow MAX by construction) is in
        // scope, and BOTH state replicas are already the parent's exact
        // materialized views — copy all four tables straight by SQL. The replay
        // below would instead materialize the child's egress_state as the
        // FULL uncompacted flow (every historical B base row is a whole-view
        // snapshot — ~8MB at 100k messages), making the fork transaction
        // O(total history) and every later turn's prev-read a full-history
        // JS replay until the child's first fold. Only a true point fork
        // (wm < flow high water) needs the replay.
        const parentFlowMax = (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_flow WHERE session_id = ?").get(fromSessionId) as { m: number }).m;
        const forkToNow = wm >= parentFlowMax;
        const n = db
            .prepare(forkToNow
                ? "SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?"
                : "SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND op_seq <= ?")
            .get(...(forkToNow ? [fromSessionId] : [fromSessionId, wm])) as { c: number };
        db.prepare("DELETE FROM egress_state WHERE session_id = ?").run(toSessionId);
        db.prepare("DELETE FROM egress_flow WHERE session_id = ?").run(toSessionId);
        db.prepare("DELETE FROM egress_block_state WHERE session_id = ?").run(toSessionId);
        db.prepare("DELETE FROM egress_block_flow WHERE session_id = ?").run(toSessionId);
        // Usage stream (8th egress table): the child inherits the parent's
        // analytics prefix — fork-to-now copies the WHOLE stream (owner
        // ruling: one usage stream per session), a true point fork copies
        // the at <= watermark prefix. The boundary is the parent flow's
        // MAX(created_at) at op_seq <= wm: the S events of exactly the
        // settlements the child inherited.
        if (forkToNow) {
            egressUsageForkCopy(db, fromSessionId, toSessionId);
        } else {
            const usageWm = (
                db.prepare("SELECT COALESCE(MAX(created_at), 0) AS m FROM egress_flow WHERE session_id = ? AND op_seq <= ?").get(fromSessionId, wm) as { m: number }
            ).m;
            egressUsageForkCopyPrefix(db, fromSessionId, toSessionId, usageWm);
        }
        if (forkToNow) {
            db.prepare(
                `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at)
                 SELECT ?, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at FROM egress_flow WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
            db.prepare(
                `INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at)
                 SELECT ?, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at FROM egress_block_flow WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
            db.prepare(
                `INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, bytes, created_at)
                 SELECT ?, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, bytes, created_at FROM egress_state WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
            db.prepare(
                `INSERT INTO egress_block_state (session_id, block_id, pos, op_seq, flow_op_seq, payload, created_at)
                 SELECT ?, block_id, pos, op_seq, flow_op_seq, payload, created_at FROM egress_block_state WHERE session_id = ?`,
            ).run(toSessionId, fromSessionId);
            return Number(n.c);
        }
        // True point fork: copy the FLOW tables (append-only, op_seq <= wm).
        db.prepare(
            `INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at)
             SELECT ?, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at FROM egress_flow WHERE session_id = ? AND op_seq <= ?`,
        ).run(toSessionId, fromSessionId, wm);
        // Block rows align on the FLOW clock via their pointer column
        // (dual clocks: their own op_seq is unrelated to wm).
        db.prepare(
            `INSERT INTO egress_block_flow (session_id, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at)
             SELECT ?, op_seq, flow_op_seq, row_type, block_id, payload, kstate_json, created_at FROM egress_block_flow WHERE session_id = ? AND flow_op_seq <= ?`,
        ).run(toSessionId, fromSessionId, wm);
        // Materialize the STATE replicas by replaying the flow tables up to
        // wm (a direct copy filtered by op_seq would not be the live view at
        // wm — e.g. a message a later D removed, or a block whose terminal
        // row is past wm).
        const nowMs = Date.now();
        egressMaterializeState(db, toSessionId, egressStateAt(db, toSessionId, wm), nowMs);
        const blockX = (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS m FROM egress_block_flow WHERE session_id = ? AND flow_op_seq <= ?").get(toSessionId, wm) as { m: number }).m;
        const blockReplay = egressBlockReplay(db, toSessionId, blockX);
        let pos = 0;
        for (const [blockId, snapshot] of blockReplay.blocks) {
            const last = db.prepare("SELECT op_seq, flow_op_seq FROM egress_block_flow WHERE session_id = ? AND block_id = ? AND flow_op_seq <= ? ORDER BY op_seq DESC LIMIT 1").get(toSessionId, blockId, wm) as { op_seq: number; flow_op_seq: number } | undefined;
            db.prepare(INSERT_BLOCK_STATE).run(toSessionId, blockId, pos++, last ? last.op_seq : 0, last ? last.flow_op_seq : 0, JSON.stringify(snapshot), nowMs);
        }
        return Number(n.c);
    });
}
