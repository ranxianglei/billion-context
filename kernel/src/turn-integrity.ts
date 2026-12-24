import { isSummaryMessageId } from "./prune.js";
import type { CoreMessage } from "./types.js";

function isAssistantAct(msg: CoreMessage): boolean {
  return (
    msg.role === "assistant" &&
    (msg.contentType === "text" || msg.contentType === "tool-call")
  );
}

/** Messages that become assistant items on a strict wire: reasoning,
 *  assistant text, assistant tool-call. Everything else — user text, tool
 *  results, system — breaks an assistant run on the wire (#9122). */
function isAssistantWireItem(msg: CoreMessage): boolean {
  return (
    msg.role === "assistant" &&
    (msg.contentType === "text" ||
      msg.contentType === "tool-call" ||
      msg.contentType === "reasoning")
  );
}

/** Phase of an assistant wire item within a Responses run. A run must
 *  follow reasoning* -> message* -> function_call*, so the phase is the
 *  position in that grammar: reasoning=0, text=1, tool-call=2. Merging two
 *  turns is legal only when the phase never regresses across the junction
 *  (#9122): text->reasoning or call->text would put a later grammar stage
 *  before an earlier one inside one assistant run. */
function runPhaseOf(msg: CoreMessage): number {
  if (msg.contentType === "reasoning") return 0;
  if (msg.contentType === "text") return 1;
  return 2;
}
/**
 * Atomic turn groups for compression integrity (#684).
 *
 * A turn is a reasoning run, the assistant text/tool-call burst that follows
 * it, and every tool-result paired (by toolCallId) to the burst's calls.
 * Strict-echo thinking providers (DeepSeek: "The `reasoning_content` in the
 * thinking mode must be passed back to the API") reject a rebuilt request
 * whose assistant tool-call turn survives without its reasoning, and every
 * OpenAI-wire provider rejects a result whose call is gone. Turns are
 * therefore atomic for folding: all members fold together, or none do.
 *
 * Grouping is adjacency-based, mirroring {@link adjustBoundariesForReasoningPairs}:
 * a reasoning run pairs with the assistant burst immediately following it.
 * Bursts without a preceding reasoning run still group with their sibling
 * calls and results. Messages belonging to no turn (user messages, system,
 * orphan reasoning, summaries) get no group — they carry no pairing
 * constraint. Groups are disjoint.
 *
 * @returns disjoint member-id arrays; a message appears in at most one group.
 */
export function computeTurnGroups(messages: CoreMessage[]): string[][] {
  const resultIdByCallId = new Map<string, string>();
  for (const msg of messages) {
    if (
      msg.contentType === "tool-result" &&
      typeof msg.toolCallId === "string" &&
      msg.id
    ) {
      if (!resultIdByCallId.has(msg.toolCallId))
        resultIdByCallId.set(msg.toolCallId, msg.id);
    }
  }

  const grouped = new Set<string>();
  const groups: string[][] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (!msg.id || grouped.has(msg.id)) continue;
    if (!(msg.contentType === "reasoning" || isAssistantAct(msg))) continue;

    let reasoningStart = i;
    if (msg.contentType === "reasoning") {
      while (
        reasoningStart > 0 &&
        messages[reasoningStart - 1]!.contentType === "reasoning"
      ) {
        reasoningStart--;
      }
    } else {
      let s = i;
      while (s > 0 && isAssistantAct(messages[s - 1]!)) s--;
      reasoningStart = s;
      while (
        reasoningStart > 0 &&
        messages[reasoningStart - 1]!.contentType === "reasoning"
      ) {
        reasoningStart--;
      }
    }
    const burstStart = (() => {
      let s = reasoningStart;
      while (s < messages.length && messages[s]!.contentType === "reasoning")
        s++;
      return s;
    })();
    if (
      burstStart >= messages.length ||
      !isAssistantAct(messages[burstStart]!)
    ) {
      // Orphan reasoning run (no companion burst): no pairing constraint.
      continue;
    }
    let burstEnd = burstStart;
    while (
      burstEnd + 1 < messages.length &&
      isAssistantAct(messages[burstEnd + 1]!)
    ) {
      burstEnd++;
    }

    const members = new Set<string>();
    for (let k = reasoningStart; k <= burstEnd; k++) {
      const m = messages[k]!;
      if (!m.id) continue;
      members.add(m.id);
      if (
        m.role === "assistant" &&
        m.contentType === "tool-call" &&
        typeof m.toolCallId === "string"
      ) {
        const rid = resultIdByCallId.get(m.toolCallId);
        if (rid) members.add(rid);
      }
    }
    for (const id of members) grouped.add(id);
    groups.push([...members]);
  }
  return groups;
}

/** Which folded ids the rebuild cannot keep folded, and how many turns,
 *  call/result pairs, and assistant-run junctions that covers. */
export interface IntegrityWithdrawals {
  withdrawn: Set<string>;
  splitTurnCount: number;
  splitPairCount: number;
  /** #9122: assistant-run junctions the gate had to separate — pairs of
   *  visible assistant messages from different turns that the fold's
   *  (strippable) anchors would otherwise join into a single assistant run. */
  splitRunCount: number;
}

/** Precomputed per-MESSAGE inputs of {@link computeIntegrityWithdrawals} (#5337
 *  option A): everything that depends only on `messages`, not on `foldedIds`,
 *  is an O(n) pass repeated for every screened unit — hoisting it to one
 *  build-per-turn cuts the dominant term of the O(n²) recommend screening.
 *  Build via {@link buildIntegrityPre}; omit the parameter to compute inline
 *  (single-call paths keep the legacy behavior). */
export interface IntegrityPre {
  reasoningIds: Set<string>;
  callIds: Set<string>;
  /** The tool-call messages themselves (id present) — the fixed-point pair
   *  loop iterates these instead of re-scanning ALL messages per pass. */
  callMessages: CoreMessage[];
  callIdByMessageId: Map<string, string>;
  resultIdByCallId: Map<string, string>;
  groups: string[][];
  /** #9122: per-message assistant-run key. Grouped members share their group
   *  index; an orphan reasoning run (no companion burst) gets a distinct
   *  negative key per contiguous run, so the members of ONE orphan run never
   *  flag each other while different runs do. Every assistant wire item with
   *  an id has a key. */
  turnKeyById: Map<string, number>;
}

/** One-pass build of {@link IntegrityPre} for a message array. */
export function buildIntegrityPre(messages: CoreMessage[]): IntegrityPre {
  const reasoningIds = new Set<string>();
  const callIds = new Set<string>();
  const callMessages: CoreMessage[] = [];
  const callIdByMessageId = new Map<string, string>();
  const resultIdByCallId = new Map<string, string>();
  for (const m of messages) {
    if (!m.id) continue;
    if (m.contentType === "reasoning") reasoningIds.add(m.id);
    if (m.role === "assistant" && m.contentType === "tool-call") {
      callIds.add(m.id);
      callMessages.push(m);
      if (typeof m.toolCallId === "string") {
        callIdByMessageId.set(m.id, m.toolCallId);
      }
    }
    if (m.contentType === "tool-result" && typeof m.toolCallId === "string") {
      if (!resultIdByCallId.has(m.toolCallId)) {
        resultIdByCallId.set(m.toolCallId, m.id);
      }
    }
  }
  const groups = computeTurnGroups(messages);
  // #9122: assistant-run keys. Grouped members share their group index;
  // ungrouped reasoning messages get one key per contiguous orphan run (they
  // are a single reasoning run on the wire, so their members must never flag
  // each other), with distinct negative keys for distinct runs.
  const turnKeyById = new Map<string, number>();
  groups.forEach((members, groupIndex) => {
    for (const id of members) turnKeyById.set(id, groupIndex);
  });
  let orphanRunKey: number | null = null;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    // A no-id ghost is never folded or covered (no id to key by), so it is
    // always visible on the wire; two reasoning runs it separates therefore
    // share one orphan key, and such a shape pre-dates any fold and is
    // inherited untouched (the server-side repair still patches the wire).
    if (!m.id) continue;
    if (turnKeyById.has(m.id)) {
      orphanRunKey = null;
      continue;
    }
    if (m.role === "assistant" && m.contentType === "reasoning") {
      if (orphanRunKey === null) {
        orphanRunKey = -(i + 1);
        turnKeyById.set(m.id, orphanRunKey);
      } else {
        turnKeyById.set(m.id, orphanRunKey);
      }
    } else {
      orphanRunKey = null;
    }
  }
  return {
    reasoningIds,
    callIds,
    callMessages,
    callIdByMessageId,
    resultIdByCallId,
    groups,
    turnKeyById,
  };
}

/**
 * Fold-integrity gate (#684): given the ids a fold removes from the visible
 * stream, return the ids that must stay visible instead.
 *
 *   - INV1 — a kept assistant tool-call must keep its reasoning run, so a turn
 *     whose reasoning folds while a call of the same turn stays visible is
 *     withdrawn wholesale (all members stay visible).
 *   - INV2 — a tool-call and its tool-result are one exchange: a pair the fold
 *     would split is withdrawn together.
 *   - INV3 — (#9122) when the fold's strippable anchors would leave two
 *     assistant messages from different turns adjacent — merging them into a
 *     single assistant run — one non-assistant separator message is withdrawn
 *     so the two runs stay separated on every wire.
 *
 * The two invariants feed each other. Withdrawing a call for INV2 leaves a turn
 * whose reasoning still folds while its call now stays visible — exactly the
 * INV1 split — and withdrawing a turn for INV1 can strand a result whose call
 * survived outside the turn. One pass in a fixed order misses both, so the gate
 * repeats until nothing changes; a turn or pair is acted on once and reported
 * once.
 *
 * The reverse direction stays allowed (#564): reasoning and text may stay
 * visible while the call and its result fold. INV3 (#9122) is what keeps that
 * promise real on strict wires: the joined stream must never place two
 * assistant turns adjacent without a separator, or the server-side anchor
 * strip merges them into one illegal assistant run.
 *
 * Coverage is not "kept". An id in `invisibleIds` is already hidden by an
 * active block: it neither counts as folding nor as kept-visible. A covered
 * tool-call therefore cannot strand its turn's reasoning — without this, a
 * #564 reverse split (call+result inside an existing block, reasoning+text
 * visible) withdraws the stranded pair wholesale FOREVER: they leave no gap a
 * range can span, so every later fold reclaims only everything else and the
 * residue grows monotonically until nothing left is big enough to fold
 * (billion-context#5531). Omit the parameter for the legacy model where
 * everything not folded reads as visible.
 */
export function computeIntegrityWithdrawals(
  messages: CoreMessage[],
  foldedIds: ReadonlySet<string>,
  pre?: IntegrityPre,
  invisibleIds?: ReadonlySet<string>,
): IntegrityWithdrawals {
  const remaining = new Set(foldedIds);
  const withdrawn = new Set<string>();
  const handledTurns = new Set<number>();
  const handledPairs = new Set<string>();

  const built = pre ?? buildIntegrityPre(messages);
  const reasoningIds = built.reasoningIds;
  const callIds = built.callIds;
  const callIdByMessageId = built.callIdByMessageId;
  const resultIdByCallId = built.resultIdByCallId;
  const groups = built.groups;
  let splitRunCount = 0;
  let changed = true;
  while (changed) {
    changed = false;

    for (let g = 0; g < groups.length; g++) {
      if (handledTurns.has(g)) continue;
      const group = groups[g]!;
      const foldHasReasoning = group.some(
        (id) => remaining.has(id) && reasoningIds.has(id),
      );
      if (!foldHasReasoning) continue;
      const keptHasCall = group.some(
        (id) =>
          !remaining.has(id) &&
          callIds.has(id) &&
          !invisibleIds?.has(id),
      );
      if (!keptHasCall) continue;
      handledTurns.add(g);
      for (const id of group) {
        remaining.delete(id);
        withdrawn.add(id);
      }
      changed = true;
    }

    for (const m of built.callMessages) {
      const callId = callIdByMessageId.get(m.id);
      if (callId === undefined || handledPairs.has(callId)) continue;
      const resultId = resultIdByCallId.get(callId);
      if (resultId === undefined) continue;
      if (remaining.has(m.id) === remaining.has(resultId)) continue;
      handledPairs.add(callId);
      remaining.delete(m.id);
      remaining.delete(resultId);
      withdrawn.add(m.id);
      withdrawn.add(resultId);
      changed = true;
    }

    // INV3 (#9122): assistant-run separation. Runs after INV1/INV2 because a
    // withdrawal there changes what stays visible; it is re-derived from the
    // remaining set on every pass, so the fixed point re-checks it to
    // stability.
    const sep = computeRunSeparationWithdrawals(
      messages,
      remaining,
      invisibleIds,
      built,
    );
    if (sep.withdrawn.size > 0) {
      for (const id of sep.withdrawn) {
        remaining.delete(id);
        withdrawn.add(id);
      }
      splitRunCount += sep.junctionCount;
      changed = true;
    }
    if (sep.needsFullWithdrawal && remaining.size > 0) {
      // The fold removed the only separator between two assistant turns and
      // nothing it owns can take its place: this range cannot be legalized.
      // Withdraw every remaining message so the caller emits the degradable
      // "withdrawn in full instead of split" no-op instead of a merged
      // assistant run. This resolves the junction by withdrawing the WHOLE
      // fold, so it deliberately does not bump splitRunCount: there is no
      // partial split to describe, and the no-op carries its own fixed
      // wording in compress.ts.
      const toWithdraw = Array.from(remaining);
      for (const id of toWithdraw) {
        withdrawn.add(id);
        remaining.delete(id);
      }
      changed = true;
    }
  }

  return {
    withdrawn,
    splitTurnCount: handledTurns.size,
    splitPairCount: handledPairs.size,
    splitRunCount,
  };
}

/**
 * #9122: the assistant-run separation pass. A fold's anchor (acp_summary_*)
 * is stripped server-side whenever the carrier compress pair is present in
 * the re-sent history (stripKernelSummaries), so whatever the anchor
 * separated becomes adjacent. When two assistant messages from DIFFERENT
 * turns end up adjacent — every message between them invisible — they merge
 * into a single assistant run, and a run holding a reasoning after its text
 * (or two reasoning runs) is rejected by strict Responses wires.
 *
 * The walk mirrors the post-strip view exactly: no-id ghosts, strippable
 * anchors, folded (remaining) and covered (invisible) messages are all seen
 * through, because they all vanish from the wire. For each junction of two
 * visible assistant messages from different turns, the pass withdraws ONE
 * non-assistant message the fold owns (preferred: plain user text, then
 * system, then anything else such as tool results) so the two runs stay
 * separated. When the gap holds fold-owned messages but none of them can
 * separate the runs (only assistant items), the range cannot be legalized
 * and needsFullWithdrawal asks the caller to withdraw the whole fold. A gap
 * with no fold-owned content (raw-adjacent or purely covered) pre-dates this
 * fold and is inherited untouched, mirroring the merge path's inherited
 * conflict policy.
 *
 * Scope note (merges): on a merge, `remaining` also carries ids that
 * SURVIVING blocks still cover, and a separator picked from those cannot be
 * unfolded — the surviving block keeps it off the wire — so such a junction
 * was created by the surviving block's anchor strip, not by this merge. This
 * pass therefore guarantees separation for fresh folds and for merge
 * junctions whose separator is genuinely fold-owned; a merge whose only
 * separators are already covered inherits the conflict (unit-projection's
 * #5789 path) and still leans on the server-side repair. That is the correct
 * division of labor: the kernel cures the merges it creates, not pre-existing
 * ones.
 */
function computeRunSeparationWithdrawals(
  messages: CoreMessage[],
  remaining: ReadonlySet<string>,
  invisibleIds: ReadonlySet<string> | undefined,
  built: IntegrityPre,
): { withdrawn: Set<string>; junctionCount: number; needsFullWithdrawal: boolean } {
  const withdrawn = new Set<string>();
  let junctionCount = 0;
  let needsFullWithdrawal = false;
  let prev: CoreMessage | null = null;
  let prevIndex = -1;
  let prevKey: number | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    // No-id ghosts, strippable anchors, folded and covered messages: the walk
    // sees through all of them, exactly like the post-strip view — they
    // vanish from the wire, so whatever they separated becomes adjacent.
    if (!m.id || isSummaryMessageId(m.id)) continue;
    if (remaining.has(m.id)) continue;
    if (invisibleIds !== undefined && invisibleIds.has(m.id)) continue;
    if (isAssistantWireItem(m)) {
      const key = built.turnKeyById.get(m.id);
      if (
        prev &&
        key !== prevKey &&
        (runPhaseOf(m) === 0 || runPhaseOf(m) < runPhaseOf(prev))
      ) {
        const separator = pickRunSeparator(
          messages,
          prevIndex + 1,
          i,
          remaining,
          withdrawn,
        );
        if (separator !== null) {
          withdrawn.add(separator);
          junctionCount++;
        } else if (gapHasFoldOwned(messages, prevIndex + 1, i, remaining)) {
          // The fold removed the only separator and nothing it owns can take
          // its place: this range cannot be legalized.
          needsFullWithdrawal = true;
        }
        // An empty gap (raw-adjacent) or a purely covered gap pre-dates this
        // fold and is inherited untouched.
      }
      prev = m;
      prevIndex = i;
      prevKey = key;
    } else {
      prev = null;
    }
  }
  return { withdrawn, junctionCount, needsFullWithdrawal };
}

/** True when the gap [from, to) holds at least one message the fold still
 *  owns — i.e. this fold (not some earlier strip) is what removed whatever
 *  used to sit there. */
function gapHasFoldOwned(
  messages: CoreMessage[],
  from: number,
  to: number,
  remaining: ReadonlySet<string>,
): boolean {
  for (let j = from; j < to; j++) {
    const cand = messages[j]!;
    if (!cand.id || isSummaryMessageId(cand.id)) continue;
    if (remaining.has(cand.id)) return true;
  }
  return false;
}

/** Pick the separator message to keep visible for a run junction spanning
 *  messages[from, to). Preference: plain user text > system > anything else
 *  non-assistant (tool results last — withdrawing one feeds INV2, which pulls
 *  its call back too). Only messages the fold itself owns (remaining) are
 *  candidates; already-picked ids are skipped. */
function pickRunSeparator(
  messages: CoreMessage[],
  from: number,
  to: number,
  remaining: ReadonlySet<string>,
  alreadyPicked: ReadonlySet<string>,
): string | null {
  let userPick: string | null = null;
  let systemPick: string | null = null;
  let otherPick: string | null = null;
  for (let j = from; j < to; j++) {
    const cand = messages[j]!;
    if (!cand.id || isSummaryMessageId(cand.id)) continue;
    if (!remaining.has(cand.id) || alreadyPicked.has(cand.id)) continue;
    if (isAssistantWireItem(cand)) continue; // an assistant cannot separate runs
    if (cand.role === "user" && cand.contentType === "text") {
      if (!userPick) userPick = cand.id;
    } else if (cand.role === "system") {
      if (!systemPick) systemPick = cand.id;
    } else if (!otherPick) {
      otherPick = cand.id;
    }
  }
  return userPick ?? systemPick ?? otherPick;
}
