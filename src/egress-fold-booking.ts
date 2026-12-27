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
import { type CompressionCore, type Config, type CoreMessage, COMPRESS_TOOL_NAME } from "acp-kernel";
import { normalizeToolName } from "./tool-ring.js";
import { getStore } from "./persist.js";
import { rebuildCoreFromLog } from "./storage/egress-serve.js";
import { EGRESS_SYSTEM_MSGID, recordEgressFoldDelta, type EgressSourceMsg } from "./storage/egress-record.js";
import { EgressFullTableLoadError } from "./storage/egress-state.js";
import { isResponsesTurnSeparatorId } from "./turn-separator.js";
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
    // #8887: a rendered summary carrier (flow type "acp_summary", id acp_summary_bN) is a
    // first-class member of a folded conversation, but assignRefs never issues it a ref
    // (kernel assignRefs: "no ref is ever assigned"), so it has NO r<rid> entry in byRaw. Keep it
    // beside the ref-backed rows, else a folded parent loses its summary on the fork
    // identity path (the carrier row would be filtered out and the fold invisible to fork).
    // #9121: legacy ledgers may carry acp_turn_sep_* rows (booked before the
    // flow writer refused them). They are OUTBOUND-ONLY artifacts — drop them
    // at the source so every consumer (fold/fork/compress) replays a clean
    // conversation and the fold's full diff force-retires the stale rows.
    const conversation = view.filter((r) => r.type !== "system" && (byRaw[`r${r.rid}`] !== undefined || r.type === "acp_summary") && !isResponsesTurnSeparatorId(r.msgid));
    if (conversation.length === 0) return null;
    const rebuilt = rebuildCoreFromLog(conversation);
    if (!rebuilt) return null;
    // #9052: bake the flow's STRUCTURED rid (row.rid) onto the rebuilt
    // conversation at source — the record leg binds rows BY RID and the
    // fold's attestation reads message.ledgerSeq. See stampFlowNumbers.
    return stampFlowNumbers(rebuilt, conversation);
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
    /** #9516 (review W1): the tool-call id of THIS fold's trigger, when the
     *  dispatching lane knows it. With it, the receipt pairs EXACTLY with the
     *  ledger row carrying that toolCallId — several compress calls in one
     *  response each get their own receipt (the newest-row scan alone would
     *  pair every fold with the LAST call's row, leaving the others' results
     *  unmatched and the model re-issuing them — the #9516 loop). */
    triggerToolCallId?: string;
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
        loggerLog("warn", `[${session.id}] [egress-fold] compress fold created blocks but the egress flow is empty/unavailable — fold committed but NOT booked into the op-log (#9501)`);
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
    // #9516 directive 3: the compress receipt IS the tool result of the
    // compress call — every tool result is booked like any other message,
    // and the fold is where THIS one is born (host-side, mid-turn). Without
    // booking it the receipt is the #9076 anchor element and the client's
    // cut drops it: the model would see its own tool-call with no result and
    // re-issue compress (the WS leg's 45s loop). Book it right after the
    // tool-call row so the pair [tool-call, tool-result] lands whole.
    const preFoldRows = foldStore.egressStateView(session.id);
    let toolCallRow: { rid?: number; bytes: string } | undefined;
    // #9516 (review W1): when this fold's trigger carries its tool-call id,
    // pair EXACTLY with that row. No scan fallback: a trigger id matching no
    // row means the capture never happened — loud skip below (rule 0: never
    // silent, never guess a different call's row).
    const triggerId =
        typeof args.triggerToolCallId === "string" && args.triggerToolCallId !== ""
            ? args.triggerToolCallId
            : undefined;
    for (let i = preFoldRows.length - 1; i >= 0; i--) {
        const row = preFoldRows[i]!;
        if (typeof row.rid !== "number" || row.rid < 1) continue;
        let parsed: { contentType?: unknown; toolName?: unknown; toolCallId?: unknown };
        try {
            parsed = JSON.parse(row.bytes);
        } catch {
            continue;
        }
        if (parsed.contentType !== "tool-call") continue;
        if (triggerId !== undefined && parsed.toolCallId !== triggerId) continue;
        // #9516 (review C1): pair the receipt with the COMPRESS tool-call row
        // specifically, not just any tool-call row. A multi-tool response (e.g.
        // [compress, bash]) books EACH tool_use as its own tool-call row; a scan
        // that grabs the last tool-call row of ANY tool would anchor the compress
        // receipt after a different tool's row — pairing compress's result text
        // with the WRONG toolCallId. The model then sees an unmatched compress
        // tool_use and re-issues it (the exact #9516 loop). Match the canonical
        // compress name (bare or MCP dialect), the same rule plugin.ts's compress
        // scan uses.
        const rowToolName = typeof parsed.toolName === "string" ? parsed.toolName : "";
        if (normalizeToolName(rowToolName) !== COMPRESS_TOOL_NAME) continue;
        toolCallRow = row;
        break;
    }
    const receiptInserted: Array<{ afterId: string | null; message: EgressSourceMsg }> = [...foldInserted];
    // #9516: the receipt pairs with the compress tool-call row. If THIS fold
    // retires that row — the kernel's deletedIds claims it (e.g. an orphan
    // tool-call stripped during a non-pinned fold's re-render) — there is no
    // live row to pair with, and anchoring the receipt after it would dangle
    // (egressReplay: "insert anchor rid N missing"). The live-flow case (the
    // tool-call survives the fold — verified for the pinned first-user target
    // in e2e-native-opencode) books the receipt; the retired case skips it
    // loudly. Rule 0: never silent.
    const toolCallFlowId =
        toolCallRow !== undefined && typeof toolCallRow.rid === "number" ? `r${toolCallRow.rid}` : undefined;
    const toolCallRetired =
        toolCallFlowId !== undefined && foldDelta.deletedIds.some((id) => id === toolCallFlowId);
    if (toolCallRow !== undefined && typeof toolCallRow.rid === "number" && !toolCallRetired) {
        let toolCallId: string | undefined;
        try {
            toolCallId = JSON.parse(toolCallRow.bytes).toolCallId;
        } catch {
            toolCallId = undefined;
        }
        if (typeof toolCallId !== "string" || toolCallId === "") {
            // #9516 (review N4): the compress tool-call row carries no
            // toolCallId — the booked tool-result cannot pair with its call on
            // the wire. Book anyway (skipping would dangle the #9076 anchor and
            // re-open the #9516 loop), but make the degraded pairing loud
            // (rule 0: never silent). Generation capture always sets it
            // (handoff-response.ts), so this path is near-impossible in
            // practice — the warn is the tripwire if that ever stops being true.
            loggerLog(
                "warn",
                `[${session.id}] [egress-fold] compress tool-call row r${toolCallRow.rid} carries no toolCallId — receipt booked as bili_receipt_${toolCallRow.rid} with UNPAIRED tool result (#9516 review N4)`,
            );
        }
        receiptInserted.push({
            afterId: `r${toolCallRow.rid}`,
            message: {
                id: `bili_receipt_${toolCallId ?? toolCallRow.rid}`,
                role: "tool",
                contentType: "tool-result",
                toolCallId,
                text: receiptText,
                direction: "res",
            } as unknown as EgressSourceMsg,
        });
    } else if (toolCallRow !== undefined) {
        // The tool-call row exists but this fold retired it — no live row to
        // pair the receipt with. Booking would dangle the anchor; skip loudly.
        loggerLog(
            "warn",
            `[${session.id}] [egress-fold] compress fold retired its own tool-call row (r${toolCallRow.rid}) via kernel deletedIds — receipt NOT booked; no live row to pair (#9516)`,
        );
    } else {
        // #9516 rule 0: make the skip visible (never silent). The receipt
        // returns unbooked (prior behavior). In PROXY mode this is the
        // EXPECTED shape, not an anomaly: the compress call is ephemeral
        // (KDD #7 — no tool-call row is booked; the carrier rides the fold),
        // so there is simply nothing to pair — log at info, not warn. In
        // plugin mode a block-creating fold with no compress tool-call row IS
        // abnormal (the pair should exist) — keep the loud warn.
        const proxyMode = session.metadata.compressChannel !== "plugin";
        loggerLog(
            proxyMode ? "info" : "warn",
            triggerId !== undefined
                ? `[${session.id}] [egress-fold] compress fold created blocks but NO ledger row carries trigger toolCallId ${triggerId} — receipt NOT booked; no fallback to a different call's row (#9516 review W1, rule 0: never guess)${proxyMode ? " (proxy mode: ephemeral compress call, expected — KDD #7)" : ""}`
                : `[${session.id}] [egress-fold] compress fold created blocks but no compress tool-call row was found to pair the receipt with — receipt NOT booked (#9516)${proxyMode ? " (proxy mode: ephemeral compress call, expected — KDD #7)" : ""}`,
        );
    }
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
        inserted: receiptInserted,
        updated: foldDelta.updated,
        systemText,
        nowMs: Date.now(),
        blockLedger: egressBlockLedgerFor(session),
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
