// 2026-11-29 (id-envelope rewrite, owner ruling): the stamped-session
// identity gate. Runs on every egress lane (openai / anthropic / google /
// responses) at the authority seam (right after resolveEgressAuthority,
// BEFORE the kernel) — a reject carries zero kernel side effects: the server
// funnel maps IdReconcileRejectError to a hard 400 (the same shape as the
// FoundationRejectError funnel), and the client recovers by resending its
// full stable id list next turn (x-bili-msgid-mode: full).
//
// PRINCIPLE P1 (AGENTS.md): a stamped session NEVER silently falls back to
// content-hash (h_) ids. The h_ path is THE churn incident: ids the client
// will not send back next turn land in the ledger, renumber the rows, re-tag
// the rendered bytes, and turn a stable conversation into a permanent U
// storm. So:
//
//   * stamped = the ledger already carries a client-native id (a non-h_ msgid
//     on a live row), OR the client has ever sent a branch-id list. An EMPTY
//     ledger is never stamped (turn 1 issues ids fresh).
//   * A stamped session must ARRIVE WITH IDs (body biliMsgIds, the pf-tail-ids
//     header, or the branch-ids header). No ids at all → that is the incident
//     (the client's resolver dropped the list) → strict: 400; escape: loud warn.
//   * With ids, an identity ANOMALY (the same raw text offered under a
//     different NATIVE id — a client-side identity bug) → strict: 400;
//     escape: loud warn. (Placeholder rows still adopt silently — that is the
//     designed heal path, not an anomaly.)
//
//   * strict (DEFAULT): reject. Escape (storage.msgidPolicy="fallback-hash",
//     env BILI_ID_ENVELOPE_STRICT=0): proceed with derived ids + LOUD warn.
//
// Unstamped sessions (ledger all h_ AND no branch list) are the pre-rewrite
// baseline — the h_ derivation keeps working exactly as before.
import type { IncomingMessage } from "node:http";
import type { EgressViewRow } from "../storage/egress-state.js";
import { reconcileEgressIdentity, type EgressSourceMsg } from "../storage/egress-record.js";
import { idEnvelopeStrict } from "../knobs.js";
import { BRANCH_IDS_HEADER, parseBranchIds } from "../msgid-pin.js";

// Re-exported for the lanes / funnel.
export { BRANCH_IDS_HEADER, parseBranchIds };

/** A stamped session arrived without ids the ledger can reconcile. The
 * server funnel maps this to a 400 (x-bili-snapshot: identity,
 * x-bili-msgid-mode: full) — "no pin this turn, resend in full form". The
 * session is untouched (the reject runs before the kernel). */
export class IdReconcileRejectError extends Error {
    readonly sessionId: string;
    readonly reason: "stamped-session-without-ids" | "identity-anomaly";
    constructor(sessionId: string, reason: "stamped-session-without-ids" | "identity-anomaly") {
        super(
            `id-envelope reject (session ${sessionId}): ${reason} — the stamped identity could not be ` +
            `reconciled against the egress ledger and the strict policy refuses the silent content-hash (h_) fallback ` +
            `(the churn incident: unstable id -> renumber -> retag -> permanent U storm). ` +
            `The client must resend its full stable id list (x-bili-branch-ids / biliMsgIds). ` +
            `Operator escape hatch: storage.msgidPolicy="fallback-hash" (env BILI_ID_ENVELOPE_STRICT=0).`,
        );
        this.name = "IdReconcileRejectError";
        this.sessionId = sessionId;
        this.reason = reason;
    }
}

/** The lane seam: call AFTER resolveEgressAuthority (base resolved, before
 * the kernel). `req` is the inbound request (for the branch-ids header);
 * `prev` the ledger base rows (null when there is no flow yet);
 * `conversation` the lane's inbound core messages (the SAME array the lane
 * will record); `clientSentIds` whether the client sent usable ids this turn
 * (body biliMsgIds / the pf-tail-ids header non-empty).
 *
 * RETURNS the parsed branch-id list (undefined when the header is absent or
 * unusable) so the lane can thread it into recordEgressTurn's diff — that
 * list is what re-identifies fresh rows the pin left as h_. Throws
 * IdReconcileRejectError on a strict reject (nothing is returned). */
export function enforceIdEnvelope(args: {
    req: IncomingMessage;
    prev: readonly EgressViewRow[] | null;
    conversation: readonly EgressSourceMsg[];
    clientSentIds: boolean;
    sessionId: string;
    log: (level: string, msg: string) => void;
}): string[] | undefined {
    const { req, prev, conversation, clientSentIds, sessionId, log } = args;
    // The branch-id list header (x-bili-branch-ids): comma-separated, stable,
    // client-generated — the client's whole-branch view (P2: collected + sent,
    // never proven). Absent pre-rollout.
    const rawHeader = req.headers[BRANCH_IDS_HEADER];
    const branchIds =
        rawHeader === undefined ? undefined : typeof rawHeader === "string" ? parseBranchIds(rawHeader) : undefined;
    const rec = reconcileEgressIdentity({
        prev: prev ?? [],
        conversation,
        systemText: undefined, // the system row carries the constant msgid — reconcile skips it; the record pass carries the real text
        branchIds,
        clientSentIds,
    });
    if (rec.reject === undefined) return branchIds;
    if (!idEnvelopeStrict()) {
        // Escape hatch: proceed with derived ids, LOUD log, identity at risk.
        log(
            "warn",
            `[${sessionId}] id-envelope: ${rec.reject} — proceeding with derived content-hash ids ` +
            `(escape hatch storage.msgidPolicy=fallback-hash). THE STAMPED IDENTITY IS AT RISK OF CHURNING; ` +
            `fix the client id stream instead of running here.`,
        );
        // The list (when present) still feeds the diff's assignment pass —
        // the escape only waives the REJECT, not the re-identification.
        return branchIds;
    }
    throw new IdReconcileRejectError(sessionId, rec.reject);
}

