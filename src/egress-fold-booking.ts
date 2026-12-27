/**
 * #9501: the egress fold-booking chokepoint — the ONE place a compress fold is
 * retired out of the egress op-log, shared by EVERY compress path.
 *
 * Why this module exists (the #9501 bug): a fold commits session.state
 * (applyCompression / applyRanges), but the egress op-log only retires rows via
 * an explicit D-run (recordEgressFoldDelta). The per-turn record seam never
 * emits D (#9232: "fresh rows → I, bound-and-changed rows → U, unchanged → no
 * op, never D"). So a fold that is never booked leaves its folded rids LIVE in
 * the flow forever — the ledger diverges from the outbound view and the session
 * only ever grows. This booking used to live inline in the plugin HTTP handler
 * (src/plugin.ts), which only the native-agent lanes (pi/opencode) reach; the
 * wire/loop lanes (codex/claude) commit the fold through applyRanges and never
 * booked it, so their folded rids leaked (#9501). Moving the booking into
 * applyRanges' success path (the single chokepoint every compress path funnels
 * through) closes that gap; the plugin handler now delegates here too.
 *
 * Also hosts egressOpLogSource (the rid-keyed flow-replay fold source) and
 * dropRedundantFoldCarriers (#9373), moved here so both the booking and the
 * plugin handler share one implementation with no import cycle.
 */
import { type CompressionCore, type Config, type CoreMessage, highestUsedIndex } from "acp-kernel";
import { EXTERNAL_SUMMARY_CALL_ID_PREFIX } from "./external-summary-marker.js";
import { getStore } from "./persist.js";
import { rebuildCoreFromLog } from "./storage/egress-serve.js";
import { EGRESS_SYSTEM_MSGID, buildFoldDeltaOps, recordEgressFoldDelta } from "./storage/egress-record.js";
import { EgressFullTableLoadError } from "./storage/egress-state.js";
import { isResponsesTurnSeparatorId } from "./turn-separator.js";
import type { CompressResultRecord } from "./compress-result.js";
import {
    egressBlockLedgerFor,
    egressTruncationRids,
    foldReasoningReclaimRids,
    stampFlowNumbers,
} from "./server/egress-lane-io.js";
import { THREADS_REANCHOR_KEY } from "./server/threads-lane.js";
import { RESPONSES_REANCHOR_KEY } from "./server/responses-delta-lane.js";
import { EGRESS_LAST_ANCHOR_KEY } from "./server/egress-incremental.js";
import { renderAnchorTag } from "./server/egress-anchor.js";
import {
    effectiveConfig,
    statusInputBaseline,
    syncCarrierRidsFromLedger,
    type Session,
} from "./session.js";
import { log as loggerLog } from "./logger.js";

/** #1567: legacy callers without a native tool-call id get a synthetic id.
 *  Their resent compress pair is recognized by range as a summary carrier.
 *  Hosted HERE (not plugin.ts) because the #9570 booking guard below needs
 *  it to tell forged ids apart from real wire ids, and plugin.ts imports this
 *  module — the reverse import would be the cycle this module's header rules
 *  out. Re-exported from plugin.ts for the callers that imported it there. */
export const PLUGIN_FOLD_CALLID_PREFIX = "plugin_";
export function isPluginFoldCallId(callId: string | undefined): boolean {
    return typeof callId === "string" && callId.startsWith(PLUGIN_FOLD_CALLID_PREFIX);
}

/** #7658 wiring 2: the egress op-log snapshot source. An egress-on
 *  session's unified leg is frozen, so once the in-memory raw snapshot is
 *  gone (dropOverCap under BILI_PUBLIC_SNAPSHOT_CAP_BYTES, or a cold
 *  process whose reconstruction only sees the frozen-at-arm-point rows)
 *  the flow is the ONLY place that still holds the full history — and it
 *  is the content authority by ruling 7439-5, same source the lane serves
 *  from. Last resort after the raw snapshot and the raw-tail
 *  reconstruction, so sessions where those still work keep today's
 *  behavior. */
export function egressOpLogSource(session: Session): CoreMessage[] | null {
    if (session.metadata.egressAuthority !== true) return null;
    const st = getStore().egressOpLogStore();
    if (!st) return null;
    // The view read is a FLOW REPLAY — it throws EgressStateCorruptError on a
    // damaged log (the same hard-fail the lanes hit every request). This
    // helper runs in the fork route OUTSIDE its structured-error try, so a
    // damaged parent must degrade to "no source" (a clean 409
    // SNAPSHOT_UNAVAILABLE from forkSnapshot) rather than an unhandled 500.
    // The child's own recovery walk decides the copied log's health.
    let view;
    try {
        view = st.egressStateView(session.id);
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        loggerLog("warn", `[plugin] egress op-log fork source unreadable for ${session.id} — fork falls through to the next source: ${String(err)}`);
        return null;
    }
    // #8841: the fork source must be the kernel's DENSE conversation, aligned to
    // the kernel's live ref map — not a direction-filtered subset. The kernel
    // numbers EVERY conversation message by r<rid> (messageRefs: m0000N <-> rN),
    // INCLUDING assistant replies the client echoed back (each occupies its own
    // ref). The flow stores request rows with those stamped r<rid> ids, but
    // capture rows (server replies recorded at generation time, #8452/#8751)
    // store a content-hash id (h_...) instead, and an UN-echoed capture was never
    // presented to the kernel so it has no r<rid> ref at all.
    //
    // The previous attempt dropped every 'res' row to dodge the byRaw 409 -- but
    // an echoed assistant reply IS a kernel conversation message, so dropping it
    // punched a hole in the ref sequence (m00001, m00003, m00005 ...) and every
    // compress range spanning the hole died on "refs no longer back any visible
    // message". Align instead of exclude: keep a flow row iff the kernel knows its
    // r<rid> id, and re-key the row's id to that r<rid>. Un-echoed captures (no
    // r<rid> ref) drop out; echoed replies stay as the dense conversation messages
    // they are, so the ref sequence has no gaps.
    const byRaw = session.state.messageRefs.byRaw;
    // #8887/#9514: a rendered summary carrier (flow type "acp_summary", id
    // acp_summary_bN) is a first-class member of a folded conversation. Its
    // byRaw key is the msgid handle, NOT r<rid> (stampFlowNumbers deliberately
    // keeps the carrier's kernel identity), and #9514 issues its ref AT RECORD
    // TIME (syncCarrierRidsFromLedger) — so the handle lookup below completes
    // the "kernel knows this row" predicate with no type special case. Keep
    // the arm, else a folded parent loses its summary on the fork identity
    // path (the carrier row would be filtered out and the fold invisible).
    // #9121: legacy ledgers may carry acp_turn_sep_* rows (booked before the
    // flow writer refused them). They are OUTBOUND-ONLY artifacts — drop them
    // at the source so every consumer (fold/fork/compress) replays a clean
    // conversation and the fold's full diff force-retires the stale rows.
    const conversation = view.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || byRaw[r.msgid] !== undefined) && !isResponsesTurnSeparatorId(r.msgid));
    if (conversation.length === 0) return null;
    const rebuilt = rebuildCoreFromLog(conversation);
    if (!rebuilt) return null;
    // #9052: bake the flow's STRUCTURED rid (row.rid) onto the rebuilt
    // conversation at source — the record leg binds rows BY RID and the
    // fold's attestation reads message.ledgerSeq. See stampFlowNumbers.
    return stampFlowNumbers(rebuilt, conversation, byRaw, new Set(session.state.deadRefs ?? []));
}

/** #9373: the acp_summary carrier row exists for WIRE visibility — in plugin
 *  mode the summary already rides the client's compress tool-call pair
 *  (reconcile binds the block's compressCallId to the client's toolCallId, and
 *  prune's #4311 exemption keeps the kernel anchor out of every render), so
 *  booking it into the flow as well stores the same summary twice. The model
 *  lane stamps the decided channel into `sessions.metadata.compressChannel`
 *  every turn; ONLY an explicit "plugin" decision drops the carrier. Proxy —
 *  and any session that predates the stamp and never decided — keeps booking
 *  it: in proxy mode the carrier is the summary's ONLY landing point, so this
 *  is the conservative path that never loses a summary. The D-run, U ops, and
 *  the block ledger are booked either way (#8887: the fold must stay visible
 *  to the flow). Structural generic so the caller's FoldDeltaInsertion[] flows
 *  through untouched. */
export function dropRedundantFoldCarriers<T extends { message: { id: string } }>(
    inserted: T[],
    compressChannel: unknown,
): T[] {
    return compressChannel === "plugin"
        ? inserted.filter((ins) => !ins.message.id.startsWith("acp_summary_"))
        : inserted;
}

/**
 * #9501: book a committed compress fold into the egress op-log — retire the
 * folded rids (D-run), land the fresh summary carrier (I), sync the block
 * ledger, and re-mint the client's incremental anchor on the receipt.
 *
 * MUST be called from the compress path's success point (applyRanges' final
 * return) for an egress-authority session whose fold created >= 1 block. The
 * per-turn record seam never emits D (#9232), so without this the fold's rids
 * stay live in the flow forever (ledger/view divergence — #9501).
 *
 * Gating is the CALLER's job (egressAuthority && outcome applied|partial &&
 * blocksCreated > 0); this function re-checks only the store/source availability
 * and returns the receipt unchanged when the fold has nothing to book against
 * (no unified store, or an empty flow — the synthetic/test shape). A booking
 * failure is NOT caught here: it propagates so the caller surfaces a 500
 * (rule 0 — the fold is already committed in session.state, so the error must
 * be loud, never swallowed into a warn).
 */
export function bookEgressCompressFold(args: {
    session: Session;
    /** Base Config; effectiveConfig(session, config) is applied internally (#833). */
    config: Config;
    core: CompressionCore;
    /** The compress receipt text; the fresh anchor tag is appended here (#9076). */
    receiptText: string;
    /** #9570: the fold's machine-readable outcome record — stamped on the
     *  blocks this fold births (EgressBlockSnapshot.compressResult), so
     *  success/failure is a payload read, never a receipt-text match. Absent
     *  on callers that don't track the outcome (the record leg); blocks born
     *  without it simply carry no record. */
    compressResult?: CompressResultRecord;
    /** #9570: the WIRE toolCallId of the compress call — the receipt is booked
     *  as its own ledger row under `bili_compress_receipt_<toolCallId>` so the
     *  anchor block below names the receipt ITSELF. Optional: internal folds
     *  (preflight tier-distill, external summaries without a wire id) carry no
     *  wire call id and keep the pre-#9570 behavior (receipt handed back, not
     *  booked) — never fabricate an identity (rule 0). Synthetic marker ids
     *  (`external-summary-<uuid>`) are NOT wire identities and are also not
     *  booked — see the receiptId guard below. */
    toolCallId?: string;
}): string {
    const { session, core } = args;
    let receiptText = args.receiptText;
    const foldStore = getStore()?.egressOpLogStore();
    const foldSrc = egressOpLogSource(session);
    if (!foldStore || !foldSrc || foldSrc.length === 0) {
        // #9501 review nit: a fold that created blocks but found no flow to book
        // against is abnormal for an egress-authority session (the authority
        // stamp implies a flow). The fold stays committed but UNBOOKED, so make
        // the skip visible instead of silent (rule 0); the receipt returns
        // unchanged.
        loggerLog("warn", `[${session.id}] [egress-fold] compress fold created blocks but the egress flow is empty/unavailable — fold committed but NOT booked into the op-log (#9501). The block plane carries NO verdict for this fold; session_ext["compress:last-result"] still records the attempt — reconcile the two planes if they disagree (#9570)`);
        return receiptText;
    }
    // #9052: foldSrc comes from egressOpLogSource, which bakes the
    // flow's STRUCTURED rid at source (stampFlowNumbers) — the
    // kernel attests the fold block from those stamps, no table
    // and no id parsing.
    // #9121: egressOpLogSource already drops legacy acp_turn_sep_*
    // rows at the source, so foldSrc is a clean replay.
    // #9176: reasoning reclamation rides the fold — enable the kernel's
    // reasoning-blank node for THIS compress-time render so the closed-round
    // oversized reasoning is reclaimed here (the per-turn pass no longer
    // blanks; the incremental arm runs every turn and must not reclaim).
    const foldReasoningBlank = session.metadata.reasoningBlank as
        | { enabled?: boolean; threshold?: number; tail?: boolean }
        | undefined;
    // #9235: declare the egress plane on the fold-time kernel render —
    // SESSION-derived, not the rollout flag: this branch only runs for
    // egressAuthority sessions, and that stamp is set once at first
    // record and never re-evaluated, so a rollout flip-off must not
    // silently un-gate a committed plane session. Without this the fold
    // re-render could still clip (mid-history prefix-cache breaker) and
    // book a latch the #8921 U-gate has to exempt. foldSrc is
    // stampFlowNumbers-stamped (ledgerSeq on every row, legacy rows
    // dropped at source), so the #9029/#8797 tripwires pass by
    // construction — pinned in tests/egress-fold-booking-no-truncate.test.ts.
    const foldConfig = { ...effectiveConfig(session, args.config), egressPlaneOn: true };
    // #9232: the fold's product is a DELTA, not a view.
    // computeFoldDelta runs the same all-phase pipeline the old
    // re-render ran and diffs its output against foldSrc in ID
    // space; the full view never crosses the boundary, so the
    // armed full-duplicate assertion (which inspects a full
    // VIEW) has nothing to reject here — and stays armed for
    // every view-producing path.
    const foldDelta = core.computeFoldDelta({
        messages: foldSrc,
        state: session.state,
        config: foldReasoningBlank !== undefined ? { ...foldConfig, reasoningBlank: foldReasoningBlank } : foldConfig,
        tokenCount: statusInputBaseline(session),
        renderTags: "none",
    });
    session.state = foldDelta.state;
    const systemText = foldStore.egressStateView(session.id).find((r) => r.msgid === EGRESS_SYSTEM_MSGID)?.bytes;
    // #9362: complete the fold's reasoning-reclaim declaration —
    // every reasoning rid the delta carries, not just the ones the
    // kernel's blank node zeroed (the fold re-render also changes
    // other reasoning rows' bytes; see foldReasoningReclaimRids).
    const reasoningReclaimRids = foldReasoningReclaimRids(
        foldDelta.reasoningBlankRefs,
        foldDelta.updated,
    );
    // #9373: the acp_summary carrier row exists for WIRE visibility —
    // in plugin mode the summary already rides the client's compress
    // tool-call pair, so booking an acp_summary row too stores the
    // same summary twice. ONLY an explicit "plugin" decision skips
    // the carrier — any other value (proxy, or a session that predates
    // the stamp) keeps booking it, the conservative path that never
    // loses the summary. The D-run, U ops, and the block ledger are
    // booked either way (#8887).
    const foldInserted = dropRedundantFoldCarriers(
        foldDelta.inserted,
        session.metadata.compressChannel,
    );
    // #9555: the rid frontier the store knows is STALE mid-turn — this
    // turn's fresh rows were stamped by ingressEgressRows (ledgerSeq +
    // r<rid> id, the kernel's byRaw already carries their m<rid> refs)
    // but are only RECORDED at res-done, and a fold turn's deferred req
    // batch is CAS-dropped anyway (#9501 note above). A carrier booked
    // off the bare store frontier re-issues a number the ingress leg
    // already minted this turn → the kernel ref allocator trips
    // (#9029). The kernel's ref map is the record of every rid the
    // ingress leg has issued so far (on-plane, every byRaw value IS a
    // ledgerSeq stamp — client-id-keyed rows included), so its highest
    // index is the true minted frontier; the carrier lands above it.
    // Conservative by construction (rids are never reused — a skipped
    // number costs nothing).
    const inflightRidFloor = highestUsedIndex(session.state.messageRefs);
    // #9570: book the compress RECEIPT — the tool-result the model waits for —
    // as its OWN ledger row, so the anchor block below (which names the LAST
    // LIVE row) names the receipt itself: the receipt carries its own rid, the
    // cut names it, and the next turn's seed sends it back. Without it the
    // receipt is "echoed, never booked": the client cuts AT the receipt element
    // (it carries the fresh anchor tag), the incremental tail starts AFTER the
    // anchor element, and the seed (ledger up to the anchor rid) never held the
    // receipt → the tool-call + result never both reach upstream → the model
    // re-sends compress forever (issue #9570). Booked as a server capture
    // (direction "res") with CLEAN text — the anchor tag is appended only to
    // the RETURNED receiptText (the host echo carries the tag, the ledger stays
    // clean, the model never sees it). Mirrors the loop's tool-result message
    // shape (role "tool", contentType "tool-result", toolName, toolCallId).
    //
    // PROJECTION: the receipt lands AFTER the LAST LIVE pre-fold row — NOT
    // after the carrier. The carrier belongs to the FOLD range (mid-
    // conversation); the compress tool-call row (when captured) is the last
    // live row of the pre-fold ledger. A tool-result must FOLLOW its
    // tool-call, and the anchor block below names the LAST live row — so
    // landing the receipt last is exactly what makes the anchor name the
    // receipt itself. (Anchoring on the carrier instead would project the
    // receipt into the folded range, BEFORE the tool-call — an invalid
    // tool-result-before-call order — and the anchor would name the
    // tool-call, not the receipt.)
    //
    // GUARD (dry-run): the receipt must NEVER anchor to a row this same fold
    // RETIRES. buildFoldDeltaOps retires prev rows the kernel declared folded
    // (deletedIds); when it also retires rows with no foldSrc counterpart
    // (today's absence-D), the un-echoed compress tool-call row is exactly
    // that — and replay applies the D-run BEFORE the I, so anchoring behind a
    // retired row faults "insert anchor rid N missing" → a 500 on every
    // compress. The dry-run replays the fold's OWN op mapper (D-runs never
    // depend on inserted/updated) and checks the anchor row survives. The
    // mapper IS the retirement rule — single source, no predicate copy. When
    // the retirement rule narrows (issue #9583), the un-echoed tool-call
    // survives the dry-run and receipt booking activates with ZERO follow-up
    // edits here.
    // The receipt's identity must be the tool's REAL WIRE toolCallId — that is
    // what the client echoes back and what the echo-dedup binding keys on. The
    // external-summary chain (external-summary-compress.ts:150) and the
    // preflight external-fold path (preflight.ts:2729) OVERWRITE compressCallId
    // with a synthetic display-only marker id (`external-summary-<uuid>` —
    // external-summary-marker.ts: "The kernel never parses compressCallId —
    // this prefix is display-only metadata"). Booking under a synthetic id
    // would put a tool_result in the ledger whose toolCallId matches NO
    // tool_use on the wire (strict upstream pair validation 400s), and the
    // echo dedup (binding by the WIRE id) would silently miss it and birth a
    // duplicate. Such folds keep the pre-#9570 behavior: no receipt booked.
    // Decoupling the wire id from the display marker is a separate change.
    // The SAME family covers the plugin channel's #1567 legacy forge: when
    // the host supplies no native tool-call id, plugin.ts mints
    // `plugin_<ts36>` (PLUGIN_FOLD_CALLID_PREFIX) — also no wire identity
    // (the echo carries the host's real tool_use id), so those folds keep the
    // pre-#9570 behavior too.
    const syntheticCallId = typeof args.toolCallId === "string"
        && (args.toolCallId.startsWith(EXTERNAL_SUMMARY_CALL_ID_PREFIX) || isPluginFoldCallId(args.toolCallId));
    const receiptId = typeof args.toolCallId === "string" && args.toolCallId.length > 0 && !syntheticCallId
        ? `bili_compress_receipt_${args.toolCallId}`
        : undefined;
    const preFoldView = receiptId === undefined ? [] : foldStore.egressStateView(session.id);
    const lastLiveRow = preFoldView.filter((row) => typeof row.rid === "number" && row.rid >= 1).pop();
    let anchorRetired = false;
    if (lastLiveRow !== undefined) {
        const anchorRid = lastLiveRow.rid as number;
        anchorRetired = buildFoldDeltaOps({
            sessionId: session.id,
            prev: preFoldView,
            foldSrc,
            deletedIds: foldDelta.deletedIds,
            inserted: [],
            updated: [],
            ridHighWater: inflightRidFloor,
        }).some((op) => op.type === "D" && anchorRid >= op.start && anchorRid <= op.end);
    }
    // Idempotent per msgid: a retry that re-folds the SAME callId never mints
    // a second receipt row for one tool call.
    const receiptShouldBook = receiptId !== undefined
        && lastLiveRow !== undefined
        && !anchorRetired
        && !preFoldView.some((row) => row.msgid === receiptId);
    const insertedWithReceipt = [
        ...foldInserted,
        ...(receiptShouldBook && lastLiveRow !== undefined
            ? [{
                afterId: `r${lastLiveRow.rid}`,
                message: {
                    id: receiptId,
                    role: "tool",
                    contentType: "tool-result",
                    toolName: "compress",
                    toolCallId: args.toolCallId,
                    text: receiptText,
                    direction: "res" as const,
                },
            }]
            : []),
    ];
    // #9232: the booking lands the delta through the gated
    // append — the armed U-gate runs UNCHANGED; the view-level
    // full-duplicate assertion has no view to inspect and is
    // NOT skipped anywhere. No try/catch here: a booking failure
    // propagates and surfaces as a 500 (rule 0).
    const foldView = recordEgressFoldDelta({
        store: foldStore,
        sessionId: session.id,
        foldSrc,
        deletedIds: foldDelta.deletedIds,
        inserted: insertedWithReceipt,
        updated: foldDelta.updated,
        systemText,
        nowMs: Date.now(),
        blockLedger: egressBlockLedgerFor(session, args.compressResult),
        // #8921: a clipped row's U is server-side rendering,
        // exempt by provenance (the latch's rids), never by
        // bytes.
        truncatedRids: egressTruncationRids(session.state),
        // #9176 + #9362: the kernel's reasoning-blank node
        // declared which reasoning rows it blanked at fold time,
        // PLUS every reasoning rid the delta carries. The armed
        // U-gate exempts exactly those rows' U (fold reclaim
        // provenance), so a reclaimed reasoning's bytes change
        // doesn't trip the freeze.
        reasoningBlankRids: reasoningReclaimRids,
        // #9555: rids the ingress leg minted THIS turn but the store
        // has not recorded yet — the carrier must land above them.
        inflightRidFloor,
    });
    // #9004: persist the booked carrier rid onto the block so the
    // kernel stamps it as ledgerSeq on every re-render — the record
    // leg then binds the carrier by rid, retiring its msgid lookup.
    syncCarrierRidsFromLedger(session, foldView);
    // #9214/#9382/#9270: a fold re-anchors the threads + responses delta
    // lanes — stamp the re-anchor flag so the next continue turn
    // re-CREATEs (re-uploads the folded view) instead of CONTINUEing a
    // stale upstream thread/chain. Guarded: a failed stamp on an instance
    // with no unified sidecar must never die on the fold. Loud log, never
    // silent (rule 0).
    try {
        getStore()?.setSessionExt(session.id, THREADS_REANCHOR_KEY, true);
        getStore()?.setSessionExt(session.id, RESPONSES_REANCHOR_KEY, true);
    } catch (reanchorErr) {
        loggerLog("error", `[${session.id}] [egress-fold] threads/responses re-anchor stamp FAILED (${String(reanchorErr)}) — fold succeeded; the next continue turn decides from the recorded tail instead of a forced re-CREATE`);
    }
    // #9076: the compress fold retires the ledger row the client's
    // incremental anchor points at, and the receipt below is the next
    // thing the client sees — so mint a fresh anchor ON the receipt and
    // persist it as the issued anchor. The anchor rides the receipt text
    // (render-invisible HTML, "echoed never booked"); the client scans
    // tool-result elements for it (envelope-client findLastAnchorIndex).
    //
    // #9076 review: anchor on the LAST LIVE ledger row (any direction),
    // NOT the last RES row. Re-read the view (op_seq ASC) so the anchor is
    // chosen from exactly the rows assembleIncrementalView will scan.
    const postFoldView = foldStore.egressStateView(session.id);
    const liveRows = postFoldView.filter((row) => typeof row.rid === "number" && row.rid >= 1);
    if (liveRows.length > 0) {
        const anchorRid = liveRows[liveRows.length - 1]!.rid as number;
        try {
            getStore().setSessionExt(session.id, EGRESS_LAST_ANCHOR_KEY, anchorRid);
            receiptText = `${receiptText}\n${renderAnchorTag(anchorRid)}`;
        } catch (anchorErr) {
            // Mirror save()'s contract: a failed ext write suppresses THIS
            // turn's anchor instead of half-committing — the client keeps its
            // previous anchor. Never silently best-effort (rule 0); the next
            // fold/save re-mints.
            loggerLog("error", `[${session.id}] [egress-fold] compress receipt anchor suppressed: ext write failed (${String(anchorErr)})`);
        }
    } else {
        // Degenerate fold retired every numbered row — nothing live to
        // anchor. Loud, never silent (rule 0): the client keeps its previous
        // anchor; the next fold/save re-mints.
        loggerLog("error", `[${session.id}] [egress-fold] compress receipt anchor suppressed: fold left no live ledger row to anchor`);
    }
    return receiptText;
}
