// #8362: ONE landing judgment for a dsh checkpoint, shared by the four prepare
// lanes (the #2432 detector plus its #3733 authored variant). The field
// incident: one 19412-ref session had its whole ACP state wiped on every turn —
// the same checkpoint re-triggered the destructive rebase forever, refs were
// re-minted, blocks were re-folded, and the context grew to ~47x the window.
// Framing + decimated fold coverage (the #2432/#2658 dual signal) is necessary
// but NOT sufficient; two independent gates close the loop:
//
//   ① ID-FORM-IMMUNE CONSUMED LEDGER. A checkpoint the session has ALREADY
//      judged must never be judged twice. The existing novelty gate
//      (`knownIds.has(m.id)`, #2621) only holds while host message ids are
//      stable: #8098 made the openai-chat resolver positional, so old sessions
//      start re-sending the same bytes under FRESH ids and the novelty gate
//      re-admits a checkpoint bili already consumed. The fingerprint is
//      content-derived, so it survives id churn, the h_→host-id seam and the
//      cross-build re-mint of #3642.
//   ② REDUCTION GATE. A real landing REPLACES the shadowed region, so the
//      resent history must be SHORTER than what bili already knew. A full
//      re-send of the same messages under new ids produces the same 0/N
//      coverage with intact history — the #2432 rebase then destroys a fold
//      state that was never actually invalidated. Churn falls through to the
//      #1921 order-centric ladder (reconcileFoldCoverage) instead, which is
//      the non-destructive repair.
//
// Both gates are conservative in the same direction: the cost of suppressing a
// landing is a stale block anchor that the next reconcile/re-sync repairs,
// while a false rebase destroys the whole substrate (the #2432 death spiral
// this detector was built to escape).
//
// The ledger rides on session.metadata. On egress-on sessions that bag is not
// persisted (sanitizeEgressIdentityMetadata, #7474/KDD #25 keeps an
// identity-only whitelist), so a restart forgets it — acceptable: after a
// restart the pre-turn ref map is what the novelty gate already reads, and gate
// ② still holds on its own.
import { createHash } from "node:crypto";
import { REF_FLOOR_RAW_ID, markDirty, type Session } from "../session.js";
import { biliSnapshotCheckpointText } from "./dsh-authored-compaction.js";
import { dshLocalCompactionSummaryText, type CheckpointCarrier } from "./dsh-compaction-guard.js";

/** Bounded ring — the ledger is diagnostic memory, not history. */
export const DSH_CONSUMED_CHECKPOINT_MAX = 64;

const CONSUMED_KEY = "dshConsumedCheckpoints";

export interface ConsumedDshCheckpoint {
    readonly fp: string;
    readonly at: number;
}

export type DshCheckpointLanding =
    | { readonly kind: "landing"; readonly fingerprint: string; readonly authored: boolean }
    | { readonly kind: "already-judged"; readonly fingerprint: string };

/** Content-only identity of a checkpoint: stable across id forms, cheap to
 *  store, and collision-free in practice at this ring size. */
export function dshCheckpointFingerprint(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function consumedDshCheckpoints(session: Session): ConsumedDshCheckpoint[] {
    const raw = session.metadata[CONSUMED_KEY];
    if (!Array.isArray(raw)) return [];
    const out: ConsumedDshCheckpoint[] = [];
    for (const entry of raw) {
        if (entry === null || typeof entry !== "object") continue;
        const fp = (entry as { fp?: unknown }).fp;
        const at = (entry as { at?: unknown }).at;
        if (typeof fp === "string" && fp !== "" && typeof at === "number") out.push({ fp, at });
    }
    return out;
}

export function rememberConsumedDshCheckpoint(session: Session, fingerprint: string): void {
    if (fingerprint === "") return;
    const entries = consumedDshCheckpoints(session).filter((e) => e.fp !== fingerprint);
    entries.push({ fp: fingerprint, at: Date.now() });
    while (entries.length > DSH_CONSUMED_CHECKPOINT_MAX) entries.shift();
    session.metadata[CONSUMED_KEY] = entries;
    markDirty(session);
}

/** Known-history size: the byRaw ids minus the ref-floor sentinel, which is a
 *  cursor (reserveRefsThrough) and never a message. */
export function knownRawIdCount(knownIds: ReadonlySet<string>): number {
    return knownIds.has(REF_FLOOR_RAW_ID) ? knownIds.size - 1 : knownIds.size;
}

/** Gate ②: did the resent history get SMALLER than everything bili has
 *  ingested for this session? A landed compaction removes the shadowed region
 *  (>= DSH_LOCAL_COMPACTION_MIN_MISSING messages), so it always lands far
 *  below this line; a re-send under churned ids does not. No known history
 *  means no evidence — the gate stays open and the legacy behavior is kept. */
export function dshHistoryShrank(incomingMessageCount: number, knownIds: ReadonlySet<string> | undefined): boolean {
    if (knownIds === undefined) return true;
    const known = knownRawIdCount(knownIds);
    if (known === 0) return true;
    return incomingMessageCount < known;
}

/** Classifies the resent history: null = no checkpoint framing (or the
 *  framing is not a fresh landing per the #2621 novelty gate), "landing" = a
 *  checkpoint this session has not judged yet, "already-judged" = the same
 *  fingerprint was consumed earlier (#8362 ①). Authored checkpoints
 *  (<bili-snapshot v1 …/>, #3733) are checked first: they also carry dsh's own
 *  framing around them, so the order decides the reported `authored` flag. */
export function dshCheckpointLanding(
    session: Session,
    msgs: readonly CheckpointCarrier[],
    knownIds?: ReadonlySet<string>,
): DshCheckpointLanding | null {
    const judged = new Set(consumedDshCheckpoints(session).map((e) => e.fp));
    const authoredText = biliSnapshotCheckpointText(msgs, knownIds);
    const foreignText = authoredText === "" ? dshLocalCompactionSummaryText(msgs, knownIds) : "";
    const text = authoredText === "" ? foreignText : authoredText;
    if (text === "") return null;
    const fingerprint = dshCheckpointFingerprint(text);
    if (judged.has(fingerprint)) return { kind: "already-judged", fingerprint };
    return { kind: "landing", fingerprint, authored: authoredText !== "" };
}
