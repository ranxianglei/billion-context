/**
 * #9746 — wire-group adjacency for ledger-rebuilt cores.
 *
 * PROBLEM (the fold cache-zero class): the egress plane rebuilds the outbound
 * conversation from the flow ledger (rebuildCoreFromLog, egress-serve.ts), and
 * the ledger bytes deliberately strip `wireIndex` (egress-view.ts: "wireIndex
 * is a volatile wire-element POSITION stamp … persisting it re-mints the row's
 * bytes"). Every codec's run-merge therefore loses the ONE signal that said
 * which adjacent cores belonged to the SAME original wire message and merged
 * by role adjacency alone. A fold changes which cores sit adjacent (deleted
 * ranges pull unrelated rows together), and unchanged leading messages get
 * re-shaped — e.g. two user cores from DIFFERENT wire messages (r1 and r161)
 * merge into ONE array-of-parts wire message where the pre-fold wire had r1
 * as a lone string message. The wire bytes at the conversation head change on
 * every fold, and the upstream prefix cache restarts from zero (observed:
 * 4/4 folds → cached=0 on the next request).
 *
 * FIX: when neither core carries a wireIndex (the ledger-rebuilt leg), the
 * core's OWN id carries stable grouping evidence: egress-plane rows are
 * stamped `r<rid>` at ingress (#8949) and a split multi-part message keeps
 * its element rid with a `#pN` part suffix (elementOfCore, msgid-pin.ts).
 * Adjacent unindexed cores join one wire message only when their element rids
 * are EQUAL (parts of one message) or CONSECUTIVE (r,r+1 — the append-only
 * no-gap case, which keeps today's adjacency merge byte-for-byte); a GAP
 * (r1 → r161) means the ledger deleted rows between them, so they are
 * different wire messages and must emit separately — unchanged leading bytes
 * stay byte-exact.
 *
 * Scope discipline: cores WITH a wireIndex (host-parsed path) keep whatever
 * grouping the codec already applies — this helper returns true for them and
 * changes nothing (the openai user run keeps its own wireIndex-equality
 * split; no codec gains a new split axis on the host path). Ids that are not
 * `r<rid>[#pN]` (kernel-rendered cores, content-hash `h_` ids off the
 * egress plane, client ids) also return true — legacy adjacency, zero
 * behaviour change where the rule has no evidence.
 */

/** `r<rid>` element root with optional `#pN` part suffix — mirrors
 *  EGRESS_R_ROOT_RE (src/storage/egress-state.ts:178) plus elementOfCore's
 *  `#pN` split (src/msgid-pin.ts:83). rid 0 is the system row and never
 *  participates in a run. Cluster suffixes (`_N`) and other shapes do not
 *  match — they carry no rid evidence and fall back to legacy adjacency. */
const WIRE_GROUP_ID_RE = /^r([1-9][0-9]*)(?:#p[0-9]+)?$/;

/** Element rid of a core id, or null when the id carries no rid evidence. */
export function wireGroupKey(id: string | undefined): number | null {
  if (id === undefined) return null;
  const m = WIRE_GROUP_ID_RE.exec(id);
  return m !== null ? Number(m[1]) : null;
}

/**
 * May two ADJACENT cores emit as ONE wire message?
 *
 * - either side carries a wireIndex → true: the codec's own wireIndex logic
 *   (or legacy adjacency) owns the decision; this helper stays out of it;
 * - neither carries one and both ids parse to `r<rid>[#pN]` → true only for
 *   the same element rid (parts of one message) or consecutive rids (no
 *   ledger deletion between them);
 * - anything else → true (legacy adjacency merge).
 */
export function sameWireGroup(
  prev: { id?: string; wireIndex?: number },
  next: { id?: string; wireIndex?: number },
): boolean {
  if (prev.wireIndex !== undefined || next.wireIndex !== undefined) return true;
  const a = wireGroupKey(prev.id);
  const b = wireGroupKey(next.id);
  if (a === null || b === null) return true;
  return a === b || b === a + 1;
}
