// #5874 2×2 stage 0 (#6181): identity gate + world cursor for cohort
// (dual-channel DECLARED) plugin traffic. SHARED by the openai and
// responses lanes so both carry the same red gate and the same
// one-round-convergence contract.
//
// Runs BEFORE processTurn in the lane, so a thrown FoundationRejectError
// (R3) carries ZERO kernel side effects. Every other fault → the legacy
// full path (degrade, never guess — one-round convergence).
//
// Contract (#7064 slimming, owner ruling 2026-11-17):
//  - armed = pluginMode + dual-channel DECLARED (msgids present) + the
//    pluginLaneServerHistory rollout (M1: the red gate must be unreachable
//    wherever the pin is unreachable). D3: the arm no longer excludes
//    watermark-HIT turns — the cursor refreshes on hit turns too (the hit
//    view is the same canonical id space; the tail anchor stays live).
//  - R3: a FULL-LENGTH declared array that fails entry validation
//    (bad-entry / reserved / control / duplicate) → checkR3Identity is the single arbiter
//    (M2: it is CALLED here, in both lanes); an unlatched fault throws
//    FoundationRejectError → the server maps it to 400 (B1); 3 faults in a
//    10-minute window latch the sid to the legacy path and the latch
//    PERSISTS across proxy restarts (snapR3Latch). D2: the fault path
//    NEVER fires for conversation-bound sids — the host conversation
//    identity IS the identity, the cursor is bookkeeping there.
//    #7064 §8 phase 2 (owner ruling 2026-11-18): a SHORT declared array
//    is now a LEGAL tail form (steady-state incremental — the channel
//    carries anchor + new cores), so "declared but short" is a drift class
//    that degrades to the full signal and NEVER 400s; a genuinely broken
//    host re-converges (full form) and is caught there if its full list
//    is also wrong (D1: never reject drift).
//  - D1 永不判分叉: the stage-0 verdict NEVER rejects or resets — the
//    strongest move is `reanchor` (re-issue the world cursor from the
//    incoming array, one cheap UPDATE). The pre-slimming diverge/envelope
//    reset path is gone: a structural disagreement re-anchors in the same
//    turn and the NEXT same-array turn echoes (one-round convergence, now
//    a property of the cursor, not a lane reset).

import type { BiliMessage } from "acp-kernel/wire";
import { getStore } from "../persist.js";
import { featureEnabled } from "../rollout.js";
import { applyMsgIdPin, applyWireMsgIdPin, hasIdRuns, pinElementRoot, renderCoreId, runsOfIds, SIBMARK, elementOfCore, validateMsgIds, validateWireMsgIds, wireElementIds, wirePinGroups, type LedgerCoreIds } from "../msgid-pin.js";
import { egressPlaneGateOn } from "../knobs.js";
import { EGRESS_SYSTEM_MSGID } from "../storage/egress-state.js";
import { checkR3Identity, FoundationRejectError, r3FaultTracker } from "./plane.js";

// #7981: the kernel's content-hash mint shape (deriveMessageId: "h_" + 16
// lowercase hex, optional within-pass cluster suffix "_k" — the ledger row
// for a reminted cluster; fastpath.ts carries the same pattern). Used ONLY
// for the namespace-jump fingerprint in tryIncrementalPin below: a drifted
// overlap row whose LEDGER side is server-minted content is a namespace
// jump, not a shared-namespace drift.
const MINTED_ROW_RE = /^h_[0-9a-f]{16}(?:_\d+)?$/;
// #7981: bounded once-per-session warn guard for the namespace-jump notice
// (a session on hit-turn-only flow can fire the jump branch every turn —
// the warn stays once, the debug line lands per turn). Cleared whole when
// the cap is exceeded: the set only gates log noise, never pin semantics.
const jumpWarnedSids = new Set<string>();

export interface Stage0Input {
    sessionId: string;
    /** Lane name for log prefixes only ("openai" | "responses"). */
    lane: string;
    /** The converted array for this turn (seq-stamped by the lane). */
    msgs: BiliMessage[];
    /** The raw declared biliMsgIds field value (whatever shape it had). */
    incomingMsgIds: unknown;
    /** Validated ledger seqs (null when absent/mismatched — the lane
     *  already applied them to msgs when non-null). */
    incomingSeqs: number[] | null;
    /** #7064 §8: the decoded x-bili-pf-tail-ids value — three-state, exactly
     *  like the fastpath's parsedTailIds (undefined = header absent, null =
     *  malformed, array = valid, possibly containing "?" slots). The lane
     *  parses it; this path only pins from it when the FULL form is absent.
     *  Positioning contract: element 0 ⇔ the turn's LAST prefix core (the
     *  anchor), the rest are the NEW cores — the same shape the client's
     *  tail-ids arithmetic produces (core-aligned id list sliced at the
     *  last measured T, openai wire). */
    incomingTailIds?: string[] | null;
    pluginMode: boolean;
    /** #8276 mode-2 provenance: the declared ids were lifted off the
     *  responses WIRE (input[].id) by the lane's wire-native harvester, not
     *  pushed on a plugin channel. Proxy-mode codex never stamps headers —
     *  the lift IS its identity channel, so the pin consumes these ids
     *  exactly like the plugin-mode declared array (without this, the lifted
     *  ids died here and the egress recorder wrote content-hash h_ rows →
     *  the #8452 identity hard gate 400'd every proxy-mode codex turn).
     *  The R3 fault path stays plugin-gated (armed0 below): a broken lift
     *  degrades to content-derived ids, never a 400. */
    wireNative?: boolean;
    /** Identity consolidation (discussions/7591): the lane's IN-MEMORY
     *  conversation-bound verdict for an egress-on session
     *  (metadata.pluginAgent set → bound). When provided it REPLACES the
     *  store's conversations-row lookup — egress-on sessions never grow a
     *  conversations row and the metadata field is the row's source of
     *  truth anyway. Legacy sessions pass nothing: the store lookup keeps
     *  running (its sticky-namespace semantics, #1426, can legitimately
     *  differ from the in-memory value). */
    convBound?: boolean;
    /** The openai fast-path watermark hit; the responses lane has none.
     *  (D3: a hit turn still refreshes the cursor — this field is now
     *  informational for logs only.) */
    wpHit?: unknown;
    log: (level: string, msg: string) => void;
}

export interface Stage0Result {
    /** Pinned msg array when the pin applied — the lane adopts it
     *  (`msgs = pinned; originalMessages = msgs`). null otherwise. */
    pinned: BiliMessage[] | null;
    /** True when the cohort armed and RAN (gate passed) — the lane keeps
     *  its per-turn guards keyed on it. */
    cohortRan: boolean;
    /** True when the world cursor MOVED this turn (extend/reanchor/
     *  shrink/issue/resync/anchor — anything but a plain echo). The lane
     *  bumps the session's revisionEpoch so the per-turn snapshot flush
     *  (snapFlush epoch proof) observes the stage-0 advance — a fork
     *  taken between the cursor write and the flush otherwise reads a
     *  STALE parent revision (plugin-fork lane regression, #6785 WIP). */
    anchorAdvanced: boolean;
    /** #7064 §8: what the client may send NEXT turn (stamped on the
     *  response as x-bili-msgid-mode, only when the flag is on): "full"
     *  — send the full id list (bootstrap / reanchor / this turn degraded
     *  / the flag is off and only the full pin runs); "incremental" — the
     *  ledger pins the prefix, ride only x-bili-pf-tail-ids. null = neither
     *  form was attempted (no field, no valid tail-ids) — no signal. */
    pinMode: "full" | "incremental" | null;
}

export function runStage0(opts: Stage0Input): Stage0Result {
    const { sessionId, lane, msgs, incomingMsgIds, incomingSeqs, incomingTailIds, pluginMode, wireNative, wpHit, log } = opts;
    // Identity consolidation (discussions/7591): the lane-supplied
    // conversation-bound verdict (egress-on sessions — no conversations row
    // exists or will ever exist for them) wins; otherwise the legacy store
    // lookup runs (a store fault must not OPEN the fault path).
    const convBound: () => boolean = () => {
        if (opts.convBound !== undefined) return opts.convBound;
        try {
            return getStore()?.snapConvBound(sessionId) ?? false;
        } catch {
            return false;
        }
    };
    void wpHit; // D3: the arm no longer keys on the hit state (logs only)
    const rollout = featureEnabled("pluginLaneServerHistory");
    const declared = Array.isArray(incomingMsgIds) && incomingMsgIds.length > 0;
    // #7064 §8 phase 2 (owner 2026-11-18): TWO-FORM rule on the declared
    // channel — the SAME field carries either shape and the length
    // discriminates: len === view = FULL list (bootstrap / reanchor),
    // len !== view = TAIL form (anchor + new cores, steady state). No
    // per-lane splitting: the handle.ts funnel puts body, header and
    // harvest sources into this one field on every wire, so responses /
    // anthropic clients go incremental with NO new server channel — they
    // just stop sending the full list in steady state (the client derives
    // the tail from its own previous full list, pfIdTailForm).
    // RETIRE (#8279 §8.4, deferred): the length-discriminated two-form hack
    // is the interim transport. Once the envelope is the id protocol (eg-on
    // GA), this collapses to EXPLICIT incomingMsgIds (full) / incomingTailIds
    // (tail) fields — no length guessing. Removal is deferred because the
    // legacy biliMsgIds carriers (eg-on-off installs) still rely on the
    // length form; see docs/proposals/msgid-protocol-convergence.zh-CN.md §8.4.
    const declaredIds = Array.isArray(incomingMsgIds) ? (incomingMsgIds as string[]) : null;
    // #7439 follow-up (cross-lane switching): WIRE-granularity form — the
    // host stamps one id per wire ELEMENT even when the kernel splits an
    // element into N cores (agentic text+tool_calls). The dual-mode is
    // unambiguous by construction: every host that CAN'T prove the split
    // only ever emits the per-core length, so a declared length that
    // matches the group count (not the core count) IS the wire form.
    const wireG = (() => {
        const g = wirePinGroups(msgs);
        if (g === null) return null;
        // #8732: a RUN (adjacent equal ids — the responses lane's fan-out
        // signal) needs the wire grouping even when no single element is
        // split: runs span MULTIPLE groups and the run-aware pin allocates
        // part ordinals continuously across them.
        return g.split || (declaredIds !== null && hasIdRuns(declaredIds)) ? g : null;
    })();
    const fullForm = declaredIds !== null && (declaredIds.length === msgs.length || (wireG !== null && declaredIds.length === wireG.size));
    const bodyTail = declaredIds !== null && !fullForm && declaredIds.length > 0 ? declaredIds : null;
    // #7064 §8: the incremental pin is its OWN rollout on top of the lane's
    // (the full-list pin below is untouched). Off = byte-identical to
    // pre-§8 behavior.
    const incrementalOn = rollout && pluginMode && featureEnabled("pluginMsgIdIncremental");
    // M1: the arm rides the SAME rollout as the pin — under the default
    // (rollout off) the whole 2×2 path is unreachable, so R3 is not dead
    // code waiting for a rollout that never arms it. #7064 D3: the
    // wpHit === undefined exclusion is GONE — the cursor refreshes on
    // hit turns too (尾锚常活: the hit view is the same canonical id
    // space, so the tail anchor stays live across hit runs).
    const armed0 = rollout && pluginMode && declared;
    const persistedLatch = (() => {
        try {
            return getStore()?.snapR3Latched(sessionId) ?? false;
        } catch {
            return false; // a store fault must not change the arming verdict
        }
    })();
    let armed = armed0 && !r3FaultTracker.isLatched(sessionId) && !persistedLatch;
    if (armed0 && !armed) {
        log("debug", `[${sessionId}] [2x2:${lane}] sid is R3-latched — legacy path this turn`);
    }
    let pinned: BiliMessage[] | null = null;
    // #7064 §8: the pin-mode signal (see Stage0Result.pinMode). Set wherever
    // EITHER declared form arrives; the full form ALWAYS wins when present
    // (bootstrap / reanchor must be able to run regardless of mode).
    let pinMode: Stage0Result["pinMode"] = null;
    // #6785 owner ruling (2026-11-17): the pin runs on watermark-hit turns TOO.
    // The fork lane matches by host msgid against the ledger's rawIds — a
    // hit turn that skipped the pin wrote h_ rows the child's host ids can
    // never equal, and such parents are un-forkable by identity. The stamped
    // array is captured pre-watermark (prepare-openai:83) and aligns to the
    // FULL view length on hit exactly as on miss, so validation and the pin
    // are unchanged; only the R3 consequences stay behind the `armed` gate.
    if ((pluginMode || wireNative) && declaredIds !== null) {
        // wireNative rides the LIFT's own gate (responsesWireIds), not the
        // plugin-lane rollout: proxy-mode codex has no other identity channel,
        // and stripping its wire ids here would send every egress-on turn
        // back to h_ → 400. R3 stays plugin-gated (armed0 below).
        if (rollout || wireNative) {
            if (fullForm) {
            // Wire form when the declared length is the GROUP count (a split
            // group guarantees group count < core count, so the two modes
            // never overlap); per-core form byte-identical to before.
            // #8732: runs join the wire form even at length === core count —
            // a no-split fan-out turn ([reasoning, message] both ids A) has
            // equal lengths, and the per-core form cannot express one element
            // over several items (it would pin the same id twice at ordinal 0
            // and the run's part sequence would never materialize).
            const hasRuns = declaredIds !== null && hasIdRuns(declaredIds);
            const wireHit = wireG !== null && (declaredIds.length !== msgs.length || hasRuns);
            // §14: the envelope lane lets an entry ride as "" (opencode V2
            // tool-result has no host id; the server records it under its
            // dispatched rid). The legacy stamp lanes reject "" upstream
            // (incomingMsgIdsHeader/incomingMsgIdsOf), so they never arrive
            // here with an empty entry — allowEmpty is envelope-only in
            // practice. Without it the whole turn degrades to content-derived
            // h_ ids and the egress gate 400s on non-tool h_ rows. BOTH pin
            // forms opt in: the wire form missed it in f93c3ad94 and hit
            // exactly that degradation on split elements (2026-12-15).
            const v = wireHit
                ? validateWireMsgIds(declaredIds, wireG!, true, { runs: lane === "responses" })
                : validateMsgIds(declaredIds, msgs.length, true);
            if (v.ok) {
                // Cross-wire-shape convergence (#8098, field repro 2026-12-16):
                // the same assistant message reads as two cores on the responses
                // wire (`<id>-rsN` + `<id>`) and as ONE element on the chat wire
                // (`<id>`), so a create re-pin after a host model switch must
                // reuse the ledger's core ids — minting `<id>` onto the reasoning
                // core 400s the identity gate on every later request.
                pinned = wireHit
                    ? applyWireMsgIdPin(msgs, wireG!, v.ids, ledgerCoreIdsOf(sessionId))
                    : applyMsgIdPin(msgs, v.ids);
            } else if (armed) {
                // #7064 D2: conversation-bound sids never take the R3 fault
                // path — the host conversation identity IS the identity and
                // the cursor is bookkeeping; a short/missing msgid array
                // degrades to content-derived ids (the log below) instead of
                // 400/latch.
                if (convBound()) {
                    log("warn", `[${sessionId}] [msgid] ${lane}-wire pin rejected (${v.reason}) — conversation-bound sid skips the R3 fault, content-derived ids this turn`);
                } else if (!checkR3Identity(true, msgs.length, Array.isArray(incomingMsgIds) ? (incomingMsgIds as string[]) : null)) {
                    // R3: a cohort host that DECLARED the dual-channel but
                    // did not collect every element → hard 400 BEFORE any
                    // kernel side effect; the fault feeds the breaker
                    // (10-minute window, 3 strikes → the sid latches to the
                    // legacy path, PERSISTED across restarts (M3), instead
                    // of bricking the session on a misbehaving host).
                    const { latched } = r3FaultTracker.recordFault(sessionId);
                    if (latched) {
                        armed = false;
                        try {
                            getStore()?.snapR3Latch(sessionId);
                        } catch { /* the in-memory latch already fires; persistence is best-effort */ }
                        log("error", `[${sessionId}] [2x2:${lane}] R3 identity fault ×3 in window (${v.reason}) — sid latched to the legacy path (persisted)`);
                    } else {
                        // The pre-latch strikes are otherwise SILENT — the
                        // 400 funnel (server.ts) does not log — so surface
                        // the progress toward the latch with the identity
                        // verdict: an operator needs to see a miscounting
                        // host BEFORE its sid latches to the legacy path
                        // for good (persisted across restarts).
                        const strike = r3FaultTracker.strikes(sessionId);
                        log("warn", `[${sessionId}] [2x2:${lane}] R3 identity fault — strike ${strike}/${r3FaultTracker.strikeCap} in window (${v.reason}) — 400 sent; the sid latches to the legacy path after ${r3FaultTracker.strikeCap - strike} more`);
                        throw new FoundationRejectError(`inbound msgid envelope failed validation (${v.reason})`);
                    }
                } else {
                    log("warn", `[${sessionId}] [msgid] ${lane}-wire pin rejected (${v.reason}) — falling back to content-derived ids (#4491/#5825)`);
                }
            } else {
                log("warn", `[${sessionId}] [msgid] ${lane}-wire pin rejected (${v.reason}) — falling back to content-derived ids (#4491/#5825)`);
            }
            } else {
                // TAIL form on the declared channel (responses / anthropic
                // steady state, or the openai body field carrying the tail):
                // anchor + new cores, the ledger pins the prefix. Same
                // drift-class contract as the pf-tail-ids branch — ANY
                // mismatch degrades to the full signal, never rejects.
                // Read the ledger ONCE here: it decides the gate below AND
                // feeds the pin (single source of truth for C); a store
                // fault reads empty (conservative: takes the FAULT side).
                let liveIds: string[] = [];
                try {
                    liveIds = getStore()?.snapPinLiveIds(sessionId) ?? [];
                } catch {
                    liveIds = [];
                }
                // EXCEPTION: a BROKEN short array on an EMPTY ledger is a
                // collection fault (B1/D2 semantics: 400 for a non-bound sid).
                // #7574: a WELL-FORMED short array on an empty ledger is not.
                // With the incremental form on by default it is what an
                // incremental client sends on its first turn after the
                // server lost the ledger (restored or recreated database,
                // session removed while the host kept its conversation) —
                // and it used to cost that client a failed turn (400, three
                // of them latched the session to the unpinned path for
                // good). There is nothing to anchor against, so the turn
                // runs without the pin (content-derived ids) and the
                // response asks for the full list, which rebuilds the ledger
                // on the next turn exactly like a new session. Only entries
                // that are broken themselves (empty, too long, reserved
                // prefix, whitespace/control characters, duplicates) stay a
                // fault — a real client's tail never contains those.
                if (liveIds.length === 0 && bodyTail !== null) {
                    const v = validateMsgIds(bodyTail, bodyTail.length);
                    if (v.ok) {
                        log("warn", `[${sessionId}] [msgid] ${lane}-wire tail form on an empty ledger — nothing to anchor against: the turn runs without the pin, the response asks for the full list (#7574)`);
                    } else if (armed) {
                        if (convBound()) {
                            log("warn", `[${sessionId}] [msgid] ${lane}-wire pin rejected (${v.reason}) — conversation-bound sid skips the R3 fault, content-derived ids this turn`);
                        } else if (!checkR3Identity(true, msgs.length, bodyTail)) {
                            const { latched } = r3FaultTracker.recordFault(sessionId);
                            if (latched) {
                                armed = false;
                                try {
                                    getStore()?.snapR3Latch(sessionId);
                                } catch { /* best-effort */ }
                                log("error", `[${sessionId}] [2x2:${lane}] R3 identity fault ×3 in window (${v.reason}) — sid latched to the legacy path (persisted)`);
                            } else {
                                const strike = r3FaultTracker.strikes(sessionId);
                                log("warn", `[${sessionId}] [2x2:${lane}] R3 identity fault — strike ${strike}/${r3FaultTracker.strikeCap} in window (${v.reason}) — 400 sent; the sid latches to the legacy path after ${r3FaultTracker.strikeCap - strike} more`);
                                throw new FoundationRejectError(`inbound msgid envelope failed validation (${v.reason})`);
                            }
                        } else {
                            log("warn", `[${sessionId}] [msgid] ${lane}-wire pin rejected (${v.reason}) — falling back to content-derived ids (#4491/#5825)`);
                        }
                    }
                } else {
                    const inc = incrementalOn && bodyTail !== null ? tryIncrementalPin(sessionId, lane, msgs, bodyTail, log, liveIds) : null;
                    if (inc !== null) pinned = inc;
                }
            }
        } else {
            log("info", `[${sessionId}] [msgid] ${lane}-wire biliMsgIds present but pluginLaneServerHistory rollout is off for this install — field stripped, ids not pinned (#5825)`);
        }
        // #7064 §8: the signal is what the client may send NEXT turn — a
        // SUCCESSFUL pin (bootstrap / reanchor included) means the ledger
        // holds the prefix, so the next turn may go incremental. This is
        // what upgrades the client out of full-list mode: a hard "full"
        // here would deadlock the ladder (the full form always wins while
        // it is sent, so the incremental branch would never be reached).
        pinMode = pinned !== null ? "incremental" : "full";
    } else if (pluginMode && Array.isArray(incomingTailIds) && incomingTailIds.length > 0) {
        // #7064 §8 steady state: no full list, only the bounded tail (anchor
        // + new cores). The prefix is pinned from the LEDGER's live rows,
        // the new cores from the tail. ANY mismatch degrades to the full
        // signal — D1: this path NEVER rejects (it is a drift class, not an
        // R3 identity fault) — and the next turn re-converges with a full
        // list (one-round convergence by construction).
        if (incrementalOn) {
            const inc = tryIncrementalPin(sessionId, lane, msgs, incomingTailIds, log);
            if (inc !== null) {
                pinned = inc;
                pinMode = "incremental";
            } else {
                pinMode = "full";
            }
        } else {
            // Flag off (or the lane rollout off): only the full-list pin
            // runs server-side — tell the client to go back to the full
            // form so a rollback self-heals instead of leaving the session
            // pin-less until a 4xx relearns the mode.
            pinMode = "full";
        }
    }
    let anchorAdvanced = false;
    // D3: the cursor (world anchor) refreshes whenever the host declared +
    // the pin APPLIED — hit or miss turns alike. A rejected pin leaves
    // content-derived ids on the array and must NOT touch the host-id
    // cursor. The verdict is PURE bookkeeping (D1): it can only re-issue,
    // never reject.
    if (pinned !== null) {
        try {
            const store = getStore();
            const stage0 = store?.snapStage0(sessionId, pinned.map((m) => m.id), { seqs: incomingSeqs ?? undefined });
            if (stage0) {
                anchorAdvanced = stage0.decision.mode !== "echo";
                log(anchorAdvanced ? "info" : "debug", `[${sessionId}] [2x2:${lane}] stage-0 ${stage0.decision.mode} (new=${stage0.decision.newIdPos.length}, gone=${stage0.decision.goneIds.length})${stage0.decision.witness ? ` — ${stage0.decision.witness}` : ""}`);
            }
        } catch (err) {
            if (err instanceof FoundationRejectError) {
                // An R3-class fault (l1 ledger conflict — a real mapping
                // under a different ledger sid) rejects the request on
                // EVERY wire: the conflict is a durable ledger state, not a
                // per-request glitch (the M3.2b contract).
                throw err;
            } else {
                const why = err instanceof Error ? err.message : String(err);
                // A stage-0 storage fault (corrupt cursor row / schema edge —
                // R4-shaped): clear the cursor best-effort and take the
                // legacy path this turn (one-round convergence: the next
                // turn re-issues the cursor from the client's array).
                if (why.includes("[snapshot") || why.includes("SQLITE") || why.includes("no such")) {
                    try {
                        getStore()?.snapStage0Reset(sessionId);
                    } catch { /* the reset is best-effort — the legacy path is the floor */ }
                }
                log("warn", `[${sessionId}] [2x2:${lane}] stage-0 failed (${why}) — legacy full path`);
            }
        }
    }
    return { pinned, cohortRan: armed, anchorAdvanced, pinMode };
}

// #7064 §8 (2026-11-19 owner ruling, the ed71f127 deadlock fix): the
// INCREMENTAL pin — the list is a CONTIGUOUS TAIL of the current view,
// [T-L .. T-1]; the overlap with the ledger's live rows ([T-L .. C-1])
// must equal the ledger ROW BY ROW, the cores past the overlap are pinned
// from the list (a "?" slot keeps its content-derived id). Returns null —
// the full signal — on ANY structural disagreement: empty ledger
// (bootstrap), a list too SHORT to reach into the ledger (nothing to
// verify), a non-tail-aligned list (longer than the view), or any overlap
// row drifting from the ledger. The steady-state form (anchor + new cores,
// L = N+1) is the 1-row-overlap special case of the same rule. Over-ceiling
// sessions (> the client's 2048 retention window) send their TRUNCATED
// body list on carrier-off turns: the overlap then spans hundreds–2047
// rows and the pin PROVES MORE, not less — so a degraded "full" turn can
// still pin and re-upgrade the client; the full list is never a
// requirement any client must be able to produce. The ONE tolerated
// exception is the #7981 namespace jump (host-uuid wire space over an
// all-content-hash ledger — see the drift loop below): there the
// row-by-row match deadlocks forever, and the egress ledger already
// answers the identical situation with REANCHOR_NOW (never null).
// Exported: the anthropic
// lane's inline pin reuses it (two-form rule).
export function tryIncrementalPin(
    sessionId: string,
    lane: string,
    msgs: BiliMessage[],
    tailIds: string[],
    log: (level: string, msg: string) => void,
    preReadLiveIds?: string[],
): BiliMessage[] | null {
    let liveIds: string[];
    if (preReadLiveIds !== undefined) {
        liveIds = preReadLiveIds;
    } else {
        try {
            liveIds = getStore()?.snapPinLiveIds(sessionId) ?? [];
        } catch {
            return null; // a store fault degrades — never a 500 on the pin path
        }
    }
    // #B2: egress-on sessions (the op-log ledger, element-granular under Path A)
    // take the ID-anchored, never-null pin instead of the positional tail-align
    // below — the positional model deadlocks post-fold (the client's full list
    // outruns the folded view, L > T, and the fold-summary row sits in the
    // ledger while the client can never echo it, so the overlap drifts on every
    // fold and the pin degrades to null forever → new rows record as h_). See
    // tryEgressPin. Non-egress sessions keep the positional contract below (its
    // null-degrade expectations are pinned by tests/issue5874-2x2-p3 I2/I3).
    if (isEgressPinLedger(sessionId)) {
        return tryEgressPin(sessionId, lane, msgs, tailIds, log, liveIds);
    }
    // #7439 follow-up (Part 2): the ledger is CORE-granular (a multi-core
    // wire element carries derived `#pN` ids on its siblings) while the host
    // tail list is WIRE-ELEMENT-granular — the old per-core math drifted on
    // every split turn and the pin degraded to the full signal. Both sides
    // in element units now: the ledger filters to its element leaders, the
    // client view counts its wire groups. A 1:1 session filters nothing and
    // counts identically — the old math is recovered exactly.
    const ledgerEl = wireElementIds(liveIds);
    const C = ledgerEl.length;
    const T = wirePinGroups(msgs)?.size ?? msgs.length;
    const L = tailIds.length;
    if (C === 0) {
        log("debug", `[${sessionId}] [2x2:${lane}] incremental form on an empty ledger — full signal (bootstrap)`);
        return null;
    }
    const n = T - C; // new cores since the ledger caught up (0 on a pure resend)
    if (L < n + 1) {
        // A list that does not reach into the ledger has NO overlap to
        // verify — it cannot prove the prefix, so it cannot pin. (A host
        // that shrank/rewrote sends the FULL form instead — that path
        // re-anchors by design.)
        log("info", `[${sessionId}] [2x2:${lane}] incremental list too short to overlap the ledger (list=${L}, new cores=${n}, view=${T}, ledger=${C}) — full signal (reanchor next turn)`);
        return null;
    }
    if (L > T) {
        log("info", `[${sessionId}] [2x2:${lane}] incremental list longer than the view (list=${L}, view=${T}) — full signal (reanchor next turn)`);
        return null;
    }
    // TAIL ALIGNMENT: the list covers [T-L .. T-1]; the overlap with the
    // ledger is [T-L .. C-1] = tailIds[0 .. L-n-1]. The steady-state form
    // (anchor + new cores) is exactly the 1-row overlap (tailIds[0] must be
    // the ledger frontier); an over-ceiling truncated list (ed71f127:
    // >2048 sessions can only ever send their retained tail) carries up to
    // the client's window of overlap rows and proves MORE. ANY drift row
    // degrades to the full signal — D1: never a reject.
    //
    // #7981 exception — the NAMESPACE JUMP. When the wire id space moves
    // from content hashes to host ids (the dsh 0.1.217 client upgrade:
    // every message gets a stable host uuid), the ledger — write-once per
    // position (INSERT OR IGNORE) — keeps its h_ rows while EVERY
    // client-declared id is a fresh uuid: every overlap row drifts
    // (uuid vs h_) and the row-by-row match deadlocks the pin forever. Each
    // null turn re-mints the whole prefix as h_, and fold blocks recorded
    // under the churn re-anchor onto "churned bytes" every turn → the
    // double cache cold per fold the issue reports. The egress ledger hits
    // the identical jump and answers it with REANCHOR_NOW (never null);
    // the legacy positional pin gets the same answer under a conservative
    // fingerprint: EVERY drifted row must be a content-hash LEDGER row
    // carrying a VALID client id that is FOREIGN to the whole ledger. A
    // drift row whose ledger side already holds a host id (or whose client
    // id appears somewhere in the ledger) = shared namespace = ordinary
    // drift = the legacy null degrade (I2/I3). A "?" client slot proves no
    // namespace and degrades. Why the tolerant branch is safe: a ledger
    // whose rows are all content mints has NEVER held the client's ids, so
    // no position is being rewritten IN ITS OWN namespace — stamping the
    // declared ids converges in one round (miss turns ingest RAW: the
    // sweep retires the un-presented h_ rows and appends the host ids,
    // #3285/#4390) instead of oscillating forever. The stamped view
    // ({h_ prefix restamped from the ledger, host-uuid tail}) is stable
    // across turns, so fold coverage stops churning after it.
    const overlapEnd = L - n; // first slot that is a NEW core (>= C)
    const ledgerRows = new Set(liveIds);
    let jump = false;
    for (let j = 0; j < overlapEnd; j++) {
        if (tailIds[j] === ledgerEl[T - L + j]) continue;
        const ledgerRow = ledgerEl[T - L + j]!;
        const declared = tailIds[j]!;
        const jumpRow =
            declared !== "?" &&
            MINTED_ROW_RE.test(ledgerRow) &&
            !ledgerRows.has(declared);
        if (!jumpRow) {
            log("info", `[${sessionId}] [2x2:${lane}] incremental tail drift at overlap row ${T - L + j} (got=${declared}, ledger=${ledgerRow}) — full signal (reanchor next turn)`);
            return null;
        }
        if (!jump) {
            jump = true;
            if (!jumpWarnedSids.has(sessionId)) {
                if (jumpWarnedSids.size > 4096) jumpWarnedSids.clear();
                jumpWarnedSids.add(sessionId);
                log("warn", `[${sessionId}] [2x2:${lane}] namespace jump: every drifted overlap row is a content-hash ledger row carrying a client id the ledger has never recorded (host-uuid wire space over an h_ ledger) — pinning onto the declared ids, one round (#7981)`);
            }
        }
    }
    if (jump) {
        log("debug", `[${sessionId}] [2x2:${lane}] namespace-jump pin applied (overlap rows=${overlapEnd}, new cores=${n}, view=${T}, ledger=${C}) — prefix restamps from the ledger, new cores take the declared ids`);
    }
    // Entry screening on the NEW cores (same rules as msgid-pin
    // validateMsgIds — a bad id must never reach the ledger's unique index).
    // The seen-set is SEEDED WITH THE LEDGER PREFIX: a new core reusing an
    // existing id (same id, different content) is the identity-anomaly
    // validateMsgIds rejects on the full form — a legit host mints fresh ids
    // for fresh positions, it never reuses one.
    const seen = new Set<string>(liveIds);
    for (let j = overlapEnd; j < L; j++) {
        const id = tailIds[j];
        if (id === "?") continue;
        if (typeof id !== "string" || id.length === 0 || id.length > 512 || id.startsWith("acp_summary_") || id.startsWith(SIBMARK) || /[\s\p{C}]/u.test(id) || seen.has(id)) {
            log("info", `[${sessionId}] [2x2:${lane}] incremental tail carried an invalid id at slot ${j} — full signal (reanchor next turn)`);
            return null;
        }
        seen.add(id);
    }
    // Overlap proven: the ledger's live row order IS the view order (ingest
    // sweeps the ledger to the authoritative set, #3285/#4390 — the overlap
    // check above is what keeps the two in step; a fold-edge transient
    // degrades one turn and re-converges with the full list).
    // CORE-UNIT APPLICATION: the ledger's live cores (RAW — `#pN` siblings
    // included) restamp the first C0 view cores positionally (the host
    // resends its history in parse order — the pin's invariant); the NEW
    // cores are element-granular — each new element's leader takes its tail
    // id, its siblings the derived `#pN` (same scheme as applyWireMsgIdPin,
    // so next turn's ledger filters back to elements cleanly).
    const C0 = liveIds.length;
    if (C0 > msgs.length) {
        log("info", `[${sessionId}] [2x2:${lane}] incremental view shorter than the ledger cores (view cores=${msgs.length}, ledger cores=${C0}) — full signal (reanchor next turn)`);
        return null;
    }
    // The split path needs the prefix to re-split into the ledger's element
    // shape (same wire structure, same split) — otherwise the positional
    // restamp would cross element boundaries.
    if (C0 > C) {
        const prefix = wirePinGroups(msgs.slice(0, C0));
        if (prefix === null || prefix.size !== C) {
            log("info", `[${sessionId}] [2x2:${lane}] incremental prefix does not re-split into the ledger's element shape (ledger elements=${C}) — full signal (reanchor next turn)`);
            return null;
        }
    }
    const out: BiliMessage[] = new Array(msgs.length);
    // #7836 Path A: the egress ledger stores a message's parts under ONE
    // element msgid ("no #pN in the log") while the kernel keeps per-core
    // uniqueness (compression/CCR need per-core ids). A run of consecutive
    // identical ledger rows is one split element — re-derive the parts' ids
    // with the SAME renderCoreId scheme as applyWireMsgIdPin and the
    // new-core loop below. Legacy ledgers never repeat an id → the restamp
    // is byte-identical to the old positional copy.
    let partRun = 0;
    for (let i = 0; i < C0; i++) {
        const id = liveIds[i]!;
        partRun = i > 0 && liveIds[i - 1] === id ? partRun + 1 : 0;
        out[i]! = { ...msgs[i]!, id: partRun === 0 ? id : renderCoreId(id, partRun) };
    }
    let slot = 0;
    let sibling = 0;
    let leaderId = "";
    let prevWire: number | undefined;
    let havePrev = false;
    for (let i = C0; i < msgs.length; i++) {
        const m = msgs[i]!;
        const w = m.wireIndex;
        if (havePrev && w !== undefined && w === prevWire) {
            sibling += 1;
            out[i]! = { ...m, id: renderCoreId(leaderId, sibling) };
        } else {
            havePrev = true;
            prevWire = w;
            sibling = 0;
            if (slot >= n) {
                log("info", `[${sessionId}] [2x2:${lane}] incremental tail carried more new elements (${slot}) than the view/ledger math allows (${n}) — full signal (reanchor next turn)`);
                return null;
            }
            const t = tailIds[overlapEnd + slot]!;
            slot += 1;
            leaderId = t === "?" ? m.id : renderCoreId(t, 0);
            out[i]! = t === "?" ? { ...m } : { ...m, id: leaderId };
        }
    }
    return out;
}

/** Cross-wire-shape pin input: the ledger's established core ids grouped by
 *  element root, so a re-pin reuses them instead of minting new ones. Returns
 *  undefined when the ledger is empty/unreadable — the pin then behaves
 *  exactly as before. Advisory only: it never rejects, and a sequence whose
 *  length does not match the group's core count is ignored (a different wire
 *  shape mints, as it always did). */
function ledgerCoreIdsOf(sessionId: string): LedgerCoreIds | undefined {
    let live: string[];
    try {
        live = getStore()?.snapPinLiveIds(sessionId) ?? [];
    } catch {
        return undefined;
    }
    if (live.length === 0) return undefined;
    const byRoot = new Map<string, string[]>();
    for (const id of live) {
        if (id === "") continue;
        const root = pinElementRoot(id);
        const seq = byRoot.get(root);
        if (seq !== undefined) seq.push(id);
        else byRoot.set(root, [id]);
    }
    return (elementId, coreCount) => {
        const seq = byRoot.get(pinElementRoot(elementId));
        if (seq === undefined || seq.length !== coreCount) return null;
        // Only the element's OWN family may be reused: the sequence must
        // actually contain the declared element id (chat: `<id>` is the head
        // core of the family; a responses item id names its own single core).
        return seq.includes(elementId) ? seq : null;
    };
}

// #B2: true when this sid's pin ledger is the egress op-log (the plane is on
// for this install AND the materialized live view is populated) — mirrors the
// source pick in store.snapPinLiveIds, so the branch agrees with which ledger
// the caller already read. An empty/corrupt view falls back to the legacy
// (messages) ledger = the positional path above, exactly as pre-#B2.
function isEgressPinLedger(sessionId: string): boolean {
    if (!egressPlaneGateOn()) return false;
    try {
        // Non-empty AFTER dropping the system row — a system-only view means
        // snapPinLiveIds reads the empty (messages) ledger, so stay legacy.
        return (getStore()?.egressOpLogStore()?.egressStateView(sessionId) ?? []).some((r) => r.msgid !== EGRESS_SYSTEM_MSGID);
    } catch {
        return false; // corrupt view → the legacy messages ledger is in play
    }
}

// #B2: the egress-branch pin — ID-anchored, element-granular, and NEVER null.
// egress = server authority, so an unsatisfiable claim re-anchors (the next
// recordEgressTurn diff rebuilds the ledger under the host ids); it is not a
// 400 (the R3 400 stays on the separate full-form validateMsgIds path). Every
// incoming shape is one classification:
//   · ANCHORED — the client's list shares a consistent uniform offset d with
//     the ledger (a matched id at list index j sits at ledger rank p, d = j-p;
//     every matched must agree). View element k ↔ ledger element at rank k-d,
//     restamped with the ledger's canonical host id; ranks past the ledger are
//     fresh increments (the client's id for that view element, 1:1 by index).
//   · REANCHOR_NOW — zero matched (an h_-poisoned ledger, a restart, a
//     rolled-back host): every declared id is a fresh increment stamped 1:1 by
//     view index; the #7851 occurrence-aware flow diff (−old / +new) rebuilds
//     the ledger, so the turn after that anchors for real.
// The fold-summary row OCCUPIES a ledger rank (the client's "?" slot does too —
// that is what keeps the offset uniform) but is excluded from identity
// matching (validateIdEntries rejects the reserved prefix, so the client can
// never echo it); the corresponding view element keeps its content-derived id.
// The id-set reconciliation (snapStage0 egress-on is pure id-set algebra;
// diffEgressView #7851 is occurrence-aware) is what makes the pin's single job
// — "no h_ re-enters the ledger" — sufficient: a residual mis-stamp heals on
// the next turn's diff, it is never a hard failure.
function tryEgressPin(
    sessionId: string,
    lane: string,
    msgs: BiliMessage[],
    tailIds: string[],
    log: (level: string, msg: string) => void,
    liveIds: string[],
): BiliMessage[] {
    // The fold-summary reserved prefix (msgid-pin keeps its own unexported copy).
    const SUMMARY_PREFIX = "acp_summary_";
    const valid = (id: unknown): id is string =>
        typeof id === "string" && id.length > 0 && id.length <= 512 &&
        id !== "?" &&
        !id.startsWith(SUMMARY_PREFIX) && !id.startsWith(SIBMARK) &&
        !/[\s\p{C}]/u.test(id);

    // 1. Ledger element sequence: first-seen, consecutive-deduped (Path A
    //    shares one msgid across a split element's part-rows). A fold-summary
    //    occupies a rank but is out of identity matching.
    const ledgerEls: string[] = [];
    const elRank = new Map<string, number>();
    const elHostId = new Map<string, string>();
    for (const id of liveIds) {
        const { element } = elementOfCore(id);
        // #8208: register each element at the rank of its FIRST live row, whatever
        // ordinal that row is. The old `ordinal !== 0` guard assumed the head row
        // (ordinal 0) is always live — but part-trim retires volatile rows (e.g. a
        // long reasoning head) and may leave ONLY #pN part rows for an element.
        // Skipped, the element vanished from the ledger element sequence, shifting
        // every later rank by one: the anchor offset then mis-stamped the entire
        // downstream view (each core took its NEIGHBOR's ledger id), so a surviving
        // row — e.g. the assistant reply after a compress — appeared to "disappear"
        // and the D-gate correctly hard-faulted (500, retried into a deadlock).
        // Consecutive part rows of one element still collapse to a single rank
        // (parts are contiguous in the ledger), and the element base (no #pN) is
        // the render host, so ordinal-0 heads behave byte-identically to before.
        if (ledgerEls[ledgerEls.length - 1] === element) continue; // consecutive part-row dedupe
        ledgerEls.push(element);
        if (!element.startsWith(SUMMARY_PREFIX)) {
            elRank.set(element, ledgerEls.length - 1);
            if (!elHostId.has(element)) elHostId.set(element, element); // element base (no #pN)
        }
    }

    // 2. Elementize the view: a wire group (shared wireIndex) is one element,
    //    its cores in order (head + #pN siblings); a lone core is its own element.
    const groups = wirePinGroups(msgs);
    const viewEls: { cores: number[]; summary: boolean }[] = [];
    if (groups) {
        const wires = [...groups.groups.keys()].sort((a, b) => a - b);
        for (const w of wires) {
            const cores = groups.groups.get(w)!;
            viewEls.push({ cores, summary: msgs[cores[0]!]!.id.startsWith(SUMMARY_PREFIX) });
        }
    } else {
        for (let i = 0; i < msgs.length; i++) viewEls.push({ cores: [i], summary: msgs[i]!.id.startsWith(SUMMARY_PREFIX) });
    }

    // #8732 (opencode2 native review lane): a RUN-declared tail — adjacent
    // equal ids are ONE host message fanned out across wire items (reasoning
    // + message + function_call×N + function_call_output×M). Item-space
    // matching below cannot express that: every repeated tail id reads as a
    // fresh element, the offset never stays uniform, and the pin spuriously
    // REANCHORs. Runs pin in ELEMENT space instead: the tail run-merges,
    // consecutive view positions that declare the same element merge into one
    // (part ordinals run continuously across the message's items), and
    // matching / idFor / apply operate on merged elements. Prefix positions
    // declare the ledger's canonical element (rebuilt cores carry ledger ids);
    // tail positions declare the client's run ids. Groups are required (the
    // append path restamps prefix+tail to contiguous wireIndex, so the
    // responses lane always has them). Without groups or without runs, the
    // legacy item-space path below runs byte-identically.
    if (groups !== null && hasIdRuns(tailIds)) {
        const tailEls = runsOfIds(tailIds);
        const entryCount = tailIds.length - 1; // [anchor, ...entries]
        const tailStart = viewEls.length - entryCount; // tail = view suffix
        if (tailStart >= 0) {
            // Declared element per view position: prefix → ledger canonical;
            // tail → the client's run ids (each run occupies len positions).
            const declared: string[] = new Array(viewEls.length);
            let pos = tailStart;
            for (const r of runsOfIds(tailIds.slice(1))) {
                for (let q = r.from; q <= r.to; q++) declared[pos++] = r.id;
            }
            for (let k = 0; k < tailStart; k++) {
                declared[k] = elementOfCore(msgs[viewEls[k]!.cores[0]!]!.id).element;
            }
            // Merge consecutive view positions declaring the same element.
            const viewM: { cores: number[]; summary: boolean; declared: string }[] = [];
            for (let k = 0; k < viewEls.length; k++) {
                const ve = viewEls[k]!;
                const last = viewM[viewM.length - 1];
                if (last !== undefined && declared[k] !== "" && declared[k] === last.declared) {
                    last.cores.push(...ve.cores);
                } else {
                    viewM.push({ cores: [...ve.cores], summary: ve.summary, declared: declared[k]! });
                }
            }
            // Match tail elements against the ledger (element space).
            const matched: { j: number; p: number }[] = [];
            for (let j = 0; j < tailEls.length; j++) {
                const id = tailEls[j]!.id;
                if (!valid(id) || id.startsWith(SUMMARY_PREFIX)) continue;
                const p = elRank.get(id);
                if (p !== undefined) matched.push({ j, p });
            }
            let d = 0;
            let anchored = false;
            if (matched.length > 0) {
                d = matched[0]!.j - matched[0]!.p;
                if (matched.every((m) => m.j - m.p === d)) {
                    anchored = true;
                } else {
                    log("info", `[${sessionId}] [2x2:${lane}] egress pin(runs): inconsistent client/ledger offset (matched=${matched.length}) — reanchor now`);
                }
            } else {
                // Zero overlap — align to the END of the view (same contract
                // as the legacy path: the last list id is the client's newest
                // message = the last view element).
                d = tailEls.length - viewM.length;
            }
            const matchedJ = new Set(matched.map((m) => m.j));
            const idFor = (k: number): string | undefined => {
                const el = viewM[k]!;
                if (el.summary) return undefined; // fold summary keeps its content-derived id
                const j = k + d;
                const viewElem = el.declared;
                // #8402 identity-at-rank: a merged view element whose own
                // declared element EQUALS ledgerEls[k] IS that ledger message
                // (ids are never reused) — canonical id, anchored or not,
                // unless the view element is an h_ mint (a poisoned ledger
                // must heal from the client's real ids).
                if (k < ledgerEls.length && viewElem === ledgerEls[k] && !MINTED_ROW_RE.test(viewElem)) {
                    return elHostId.get(ledgerEls[k]!) ?? undefined;
                }
                if (anchored && k < ledgerEls.length && (j < 0 || matchedJ.has(j) || viewElem === ledgerEls[k])) {
                    return elHostId.get(ledgerEls[k]!) ?? undefined; // fold-summary rank → content-derived
                }
                // REANCHOR_NOW (no overlap) or a fresh increment past the ledger.
                const t = j >= 0 ? tailEls[j]!.id : undefined;
                return t !== undefined && valid(t) ? elementOfCore(t).element : undefined;
            };
            const out: BiliMessage[] = new Array(msgs.length);
            for (let k = 0; k < viewM.length; k++) {
                const el = viewM[k]!;
                const id = idFor(k);
                for (let ord = 0; ord < el.cores.length; ord++) {
                    const ci = el.cores[ord]!;
                    out[ci]! = id !== undefined ? { ...msgs[ci]!, id: renderCoreId(id, ord) } : msgs[ci]!;
                }
            }
            return out;
        }
    }

    // 3. Classify the client's list against the ledger.
    const matched: { j: number; p: number }[] = [];
    for (let j = 0; j < tailIds.length; j++) {
        const id = tailIds[j]!;
        if (!valid(id)) continue;
        const { element } = elementOfCore(id);
        if (element.startsWith(SUMMARY_PREFIX)) continue;
        const p = elRank.get(element);
        if (p !== undefined) matched.push({ j, p });
    }

    // 4. The uniform offset d; an inconsistent match set (a rewritten /
    //    rolled-back host) falls through to REANCHOR_NOW — never null.
    let d = 0;
    let anchored = false;
    if (matched.length > 0) {
        d = matched[0]!.j - matched[0]!.p;
        if (matched.every((m) => m.j - m.p === d)) {
            anchored = true;
        } else {
            log("info", `[${sessionId}] [2x2:${lane}] egress pin: inconsistent client/ledger offset (matched=${matched.length}) — reanchor now`);
        }
    } else {
        // Zero overlap (matched=0): the client's incremental tail carries a
        // RETIRED anchor (folded into a summary, gone from the live ledger)
        // plus fresh increments — e.g. dsh-IR-CB: a fold retires the anchor,
        // then the next incremental append anchors on it. matched-based d is
        // unavailable, and d=0 is only correct for the FULL form (L==V). For a
        // short tail (L<V) the fresh increments past the ledger would read
        // tailIds[k] with k>=L → undefined → rows record with empty msgids →
        // the next turn anchors on an empty id → envelope_reanchor 400 bricks
        // the session. Align the list to the END of the view instead: the last
        // list id is the client's newest message, which is also the last view
        // element, so d = L - V (full form L==V keeps d=0, anchored cases are
        // untouched).
        d = tailIds.length - viewEls.length;
    }
    if (!anchored) {
        log("debug", `[${sessionId}] [2x2:${lane}] egress pin: no consistent overlap (list=${tailIds.length}, view=${viewEls.length}, ledger=${ledgerEls.length}) — reanchor now (append-all)`);
    }

    // 5. Pick each view element's id. The view mirrors the ledger's element
    //    sequence (view element k ↔ ledgerEls[k] — a fold keeps its rank, so a
    //    summary view element lands on the summary ledger rank → content-
    //    derived). When the overlap anchors, the aligned prefix takes the
    //    ledger's CANONICAL host id (server authority). The client's list
    //    covers [anchor..end] (tail form, d<0) or [0..end] (full form, d=0),
    //    so the list slot for view element k is k+d — used for fresh
    //    increments past the ledger, and (when nothing anchors) for the whole
    //    view under REANCHOR_NOW, where it REPLACES the ledger's (possibly
    //    h_-poisoned) ids; the #7851 occurrence-aware diff then rebuilds the
    //    ledger under the host ids. L > view surplus trailing ids are simply
    //    unused — the diff prunes them.
    // The list slots the client's own ids matched to a ledger element.
    const matchedJ = new Set(matched.map((m) => m.j));
    const idFor = (k: number): string | undefined => {
        const el = viewEls[k]!;
        if (el.summary) return undefined; // fold summary keeps its content-derived id
        const j = k + d;
        // #8402: take the ledger's canonical id ONLY where the client's own list
        // anchors this element to the ledger — a slot before the anchor (j<0, the
        // prefix the server already knows) or a matched slot (the client re-sent
        // that exact id). A slot carrying a NEW (unmatched) id is a fresh
        // increment and must keep the client's id: the old `k < ledgerEls.length`
        // bound assumed the view and the ledger share one element sequence, but
        // after a restart the ledger can sit AHEAD of the client's anchor, so a
        // tail view element with k < ledgerEls.length was stamped with a
        // PAST-anchor ledger id belonging to a different message (a tool row's id
        // onto an assistant text) — the identity gate then 400'd every retry and
        // bricked the session.
        // Third clause (stale-list guard, c6 test D): a view element that ITSELF
        // carries the ledger element's identity at rank k takes the canonical
        // ledger id even when its list slot is stale (carries a fresh id) — ids
        // are never reused, so a view element whose own id equals ledgerEls[k]
        // IS that message; the ledger cannot be a different one. Without this, a
        // stale list that skips a ledger element (anchor a1 + new u2 while the
        // ledger already grew z1) fell through to the list slot and mis-stamped
        // the view's z1 element with u2.
        const viewElem = elementOfCore(msgs[el.cores[0]!]!.id).element;
        // #8402 identity-at-rank, hoisted out of the `anchored` gate: a view element
        // whose own id EQUALS ledgerEls[k] IS that ledger message (ids are never
        // reused), so it takes the canonical ledger id regardless of whether this turn
        // anchored. After a fold the client's incremental tail carries a retired anchor
        // (folded into a summary) + new messages → zero overlap → matched=0 → d=0 →
        // REANCHOR_NOW; without this guard the client's short tail list is stamped from
        // view index 0, clobbering the healthy post-fold ledger prefix (seq1..N) with the
        // tail ids → the egress-authority probe then fails and the session bricks. The
        // MINTED_ROW_RE guard keeps a genuinely h_-poisoned ledger (viewElem is h_) on the
        // re-anchor path so the client's real ids still heal it.
        if (k < ledgerEls.length && viewElem === ledgerEls[k] && !MINTED_ROW_RE.test(viewElem)) {
            return elHostId.get(ledgerEls[k]!) ?? undefined;
        }
        if (anchored && k < ledgerEls.length && (j < 0 || matchedJ.has(j) || viewElem === ledgerEls[k])) {
            return elHostId.get(ledgerEls[k]!) ?? undefined; // fold-summary rank → content-derived
        }
        // REANCHOR_NOW (no overlap) or a fresh increment past the ledger.
        const t = tailIds[j];
        return t !== undefined && valid(t) ? elementOfCore(t).element : undefined;
    };

    const out: BiliMessage[] = new Array(msgs.length);
    for (let k = 0; k < viewEls.length; k++) {
        const el = viewEls[k]!;
        const id = idFor(k);
        for (let ord = 0; ord < el.cores.length; ord++) {
            const ci = el.cores[ord]!;
            out[ci]! = id !== undefined ? { ...msgs[ci]!, id: renderCoreId(id, ord) } : msgs[ci]!;
        }
    }
    return out;
}
