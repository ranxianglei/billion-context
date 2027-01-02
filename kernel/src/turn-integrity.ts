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
  /** #9398: raw id -> first index in `messages`. The scoped gate locates
   *  every folded id by index instead of re-scanning the history; first
   *  occurrence wins (the kernel contract guarantees ids are unique within a
   *  session, so duplicates cannot arise). */
  idIndex: Map<string, number>;
  /** #9398: grouped message id -> its group index (INV1 candidate lookup). */
  groupByMessageId: Map<string, number>;
  /** #9398: toolCallId -> the tool-result id answering it (first result wins,
   *  mirroring resultIdByCallId). Inverse lookup for INV2 candidates when the
   *  folded id is the result half of a pair. */
  resultToCallId: Map<string, string>;
  /** #9398: toolCallId -> positions in {@link IntegrityPre.callMessages} of
   *  every call message carrying it, ascending. INV2 iterates its candidates
   *  in callMessages order without re-scanning the full call list per pass. */
  callMsgPositionsByCallId: Map<string, number[]>;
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
  // #9398: positional indexes for the scoped gate. All O(n), built once per
  // pass; computeIntegrityWithdrawalsScoped then locates every folded id by
  // index instead of re-scanning the history per candidate unit.
  const idIndex = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const id = messages[i]!.id;
    if (id && !idIndex.has(id)) idIndex.set(id, i);
  }
  const groupByMessageId = new Map<string, number>();
  groups.forEach((members, groupIndex) => {
    for (const id of members) groupByMessageId.set(id, groupIndex);
  });
  const resultToCallId = new Map<string, string>();
  for (const [callId, resultId] of resultIdByCallId) {
    if (!resultToCallId.has(resultId)) resultToCallId.set(resultId, callId);
  }
  const callMsgPositionsByCallId = new Map<string, number[]>();
  callMessages.forEach((m, pos) => {
    const callId = typeof m.toolCallId === "string" ? m.toolCallId : undefined;
    if (callId === undefined) return;
    const positions = callMsgPositionsByCallId.get(callId);
    if (positions) positions.push(pos);
    else callMsgPositionsByCallId.set(callId, [pos]);
  });
  return {
    reasoningIds,
    callIds,
    callMessages,
    callIdByMessageId,
    resultIdByCallId,
    groups,
    turnKeyById,
    idIndex,
    groupByMessageId,
    resultToCallId,
    callMsgPositionsByCallId,
  };
}

/**
 * Fold-integrity gate (#684, reworked by #10215 方案B): given the ids a fold
 * removes from the visible stream, return the ids that must stay visible
 * instead. This gate now enforces only:
 *
 *   - INV2 — a tool-call and its tool-result are one exchange: a pair the fold
 *     would split is withdrawn together.
 *   - INV3 — (#9122) when the fold's strippable anchors would leave two
 *     assistant messages from different turns adjacent — merging them into a
 *     single assistant run — one non-assistant separator message is withdrawn
 *     so the two runs stay separated on every wire.
 *
 * The old directional INV1 turn withdrawal (reasoning folds while a same-turn
 * call stays visible → withdraw the whole turn) was REMOVED from this gate by
 * #10215 方案B. Ordinary turns now fold atomically — reasoning run + call burst
 * + paired results all go together — via the reasoning-pair boundary widening,
 * so their reasoning is reclaimed instead of pinned by a withdrawal. The
 * all-or-nothing safety guarantee ("a kept-visible tool-call keeps its whole
 * turn, so it never loses its reasoning run") is preserved by
 * computeKeptCallTurnCompensation below, which the recommend screen and the
 * apply mirror run to a fixpoint AROUND this gate. Because both operators are
 * monotone, fixpoint(INV2, INV3, turn-compensation) equals the old interleaved
 * fixpoint(INV1, INV2, INV3): same withdrawals, no orphaned reasoning.
 *
 * INV2 and INV3 still feed each other (withdrawing a pair can expose a run
 * junction), so the gate repeats until nothing changes; a pair is acted on
 * once and reported once. Turn keeps are counted by the compensation helper.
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
  const handledPairs = new Set<string>();

  const built = pre ?? buildIntegrityPre(messages);
  const callIdByMessageId = built.callIdByMessageId;
  const resultIdByCallId = built.resultIdByCallId;
  let splitRunCount = 0;
  let changed = true;
  while (changed) {
    changed = false;

    // #10215 方案B: the directional INV1 turn withdrawal was REMOVED from this
    // gate. Ordinary turns fold atomically (reasoning run + call burst + paired
    // results) via the reasoning-pair boundary widening, so no turn-integrity
    // withdrawal is needed to let their reasoning reclaim. The all-or-nothing
    // safety net — a kept-visible tool-call keeps its whole turn — now lives in
    // computeKeptCallTurnCompensation, applied by the recommend screen and the
    // apply mirror around this gate. This gate keeps only INV2 (call/result
    // pairs) and INV3 (#9122 assistant-run separation).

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
    // #10215 方案B: INV1 turn withdrawal moved to the compensation helper;
    // this gate no longer keeps whole turns, so it reports 0 split turns.
    splitTurnCount: 0,
    splitPairCount: handledPairs.size,
    splitRunCount,
  };
}

/** #10215 方案B compensation: the all-or-nothing turn keep that replaces the
 *  directional INV1 withdrawal. A turn whose reasoning run would fold while a
 *  tool-call of the same turn stays VISIBLE is kept whole (every member stays
 *  visible), so a kept assistant tool-call never loses its reasoning run
 *  (strict-echo DeepSeek rejects a call without its reasoning; KDD#10 forbids
 *  blanking signed reasoning_content). Covered calls (invisibleIds) do not
 *  count as kept-visible (#5531), and the reverse #564 split (reasoning+text
 *  kept, call+result folded) is untouched — only reasoning-fold + call-kept
 *  fires. This is exactly the old INV1 condition; it lives outside the gate so
 *  ordinary fully-compressible turns (no kept call) fold their reasoning freely.
 *  The recommend screen and the apply mirror run this to a fixpoint with the
 *  INV2/INV3 gate. Returns the ids to keep visible and the number of turns kept. */
export function computeKeptCallTurnCompensation(
  messages: CoreMessage[],
  foldedIds: ReadonlySet<string>,
  pre?: IntegrityPre,
  invisibleIds?: ReadonlySet<string>,
): { ids: Set<string>; turnCount: number } {
  const built = pre ?? buildIntegrityPre(messages);
  const ids = new Set<string>();
  let turnCount = 0;
  for (const group of built.groups) {
    const foldHasReasoning = group.some(
      (id) => foldedIds.has(id) && built.reasoningIds.has(id),
    );
    if (!foldHasReasoning) continue;
    const keptHasCall = group.some(
      (id) =>
        !foldedIds.has(id) &&
        built.callIds.has(id) &&
        !invisibleIds?.has(id),
    );
    if (!keptHasCall) continue;
    turnCount++;
    for (const id of group) ids.add(id);
  }
  return { ids, turnCount };
}

/** #10215 方案B: run an INV2/INV3 integrity gate to a fixpoint WITH the
 *  all-or-nothing turn compensation. Both operators are monotone (they only
 *  remove ids from the fold candidate set), so alternating gate-then-compensation
 *  to a fixpoint equals the old interleaved INV1+INV2+INV3 fixpoint: the gate
 *  runs first each pass so the compensation sees INV2-kept calls, and the loop
 *  re-runs the gate after a turn keep (a kept call can expose a new INV3
 *  junction). Each id is withdrawn once, so the per-pass counts accumulate
 *  exactly. The gate callback receives the shrinking candidate set and the
 *  shared IntegrityPre; full and scoped gates plug in here so the recommend
 *  screen and the apply mirror share one judgment (pinned equal by the
 *  differential fuzz). */
function gateWithCompensationFixpoint(
  messages: CoreMessage[],
  foldedIds: ReadonlySet<string>,
  built: IntegrityPre,
  invisibleIds: ReadonlySet<string> | undefined,
  gate: (remaining: ReadonlySet<string>) => IntegrityWithdrawals,
): IntegrityWithdrawals {
  const remaining = new Set(foldedIds);
  const withdrawn = new Set<string>();
  let splitTurnCount = 0;
  let splitPairCount = 0;
  let splitRunCount = 0;
  let changed = true;
  while (changed) {
    changed = false;
    const g = gate(remaining);
    if (g.withdrawn.size > 0) {
      for (const id of g.withdrawn) {
        remaining.delete(id);
        withdrawn.add(id);
      }
      splitPairCount += g.splitPairCount;
      splitRunCount += g.splitRunCount;
      changed = true;
    }
    const comp = computeKeptCallTurnCompensation(
      messages,
      remaining,
      built,
      invisibleIds,
    );
    if (comp.ids.size > 0) {
      for (const id of comp.ids) {
        remaining.delete(id);
        withdrawn.add(id);
      }
      splitTurnCount += comp.turnCount;
      changed = true;
    }
  }
  return { withdrawn, splitTurnCount, splitPairCount, splitRunCount };
}

/** Full-array gate + turn compensation fixpoint (the recommend-screen judgment). */
export function computeIntegrityWithdrawalsWithCompensation(
  messages: CoreMessage[],
  foldedIds: ReadonlySet<string>,
  pre?: IntegrityPre,
  invisibleIds?: ReadonlySet<string>,
): IntegrityWithdrawals {
  const built = pre ?? buildIntegrityPre(messages);
  return gateWithCompensationFixpoint(
    messages,
    foldedIds,
    built,
    invisibleIds,
    (remaining) =>
      computeIntegrityWithdrawals(messages, remaining, built, invisibleIds),
  );
}

/** Scoped gate + turn compensation fixpoint (the apply-mirror judgment). */
export function computeIntegrityWithdrawalsScopedWithCompensation(
  messages: CoreMessage[],
  foldedIds: ReadonlySet<string>,
  pre?: IntegrityPre,
  invisibleIds?: ReadonlySet<string>,
  scope?: IntegrityScope,
): IntegrityWithdrawals {
  const built = pre ?? buildIntegrityPre(messages);
  return gateWithCompensationFixpoint(
    messages,
    foldedIds,
    built,
    invisibleIds,
    (remaining) =>
      computeIntegrityWithdrawalsScoped(
        messages,
        remaining,
        built,
        invisibleIds,
        scope,
      ),
  );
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

/** #9398: visibility-skip pointers for the scoped run-separation walk.
 *  nextPassable[i] = the smallest index >= i whose message is *passable*
 *  (carries an id, is not a strippable summary anchor, is not covered by
 *  invisibleIds); messages.length when none remains. prevPassable[i]
 *  mirrors it backwards (-1 when none). Built once per (messages,
 *  invisibleIds) pair: the pointers depend only on the message array and
 *  the coverage set, never on the fold's own ids, so one build serves
 *  every candidate unit of a screening pass. */
export interface IntegrityScope {
  nextPassable: Int32Array;
  prevPassable: Int32Array;
}

function isPassableMessage(
  msg: CoreMessage,
  invisibleIds: ReadonlySet<string> | undefined,
): boolean {
  return (
    !!msg.id &&
    !isSummaryMessageId(msg.id) &&
    (invisibleIds === undefined || !invisibleIds.has(msg.id))
  );
}

/** #9398: build the scoped walk's visibility pointers for one
 *  (messages, invisibleIds) pair. O(n), once per screening pass (see
 *  IntegrityScope).
 *
 *  Mutation contract: the pointers snapshot invisibleIds at build time.
 *  A caller that caches the result (ProjectionShared.integrityScopes keys
 *  the cache on the Set identity) MUST treat the coverage Set as immutable
 *  afterwards - mutating it in place would silently stale the cached
 *  pointers. Every current caller passes a stable set per screening pass:
 *  the fresh path reuses one preExistingCoverage object for the whole
 *  pass, the merge paths pass undefined. */
export function buildIntegrityScope(
  messages: CoreMessage[],
  invisibleIds?: ReadonlySet<string>,
): IntegrityScope {
  const n = messages.length;
  const nextPassable = new Int32Array(n + 1);
  nextPassable[n] = n;
  for (let i = n - 1; i >= 0; i--) {
    nextPassable[i] = isPassableMessage(messages[i]!, invisibleIds)
      ? i
      : nextPassable[i + 1]!;
  }
  const prevPassable = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    prevPassable[i] = isPassableMessage(messages[i]!, invisibleIds)
      ? i
      : i > 0
        ? prevPassable[i - 1]!
        : -1;
  }
  return { nextPassable, prevPassable };
}

/**
 * #9398: the scoped fold-integrity gate. Same judgment, same fixed point and
 * same outputs as {@link computeIntegrityWithdrawals}, but the per-pass work
 * is bounded by the unit's own span instead of the whole message history —
 * the recommendation chain screened every candidate unit with a full
 * O(n) walk per invariant, so total cost was O(units x n x passes) and #9122
 * (a third full scan per pass) quadrupled the constant.
 *
 * Exactness argument (pinned by the differential fuzz in
 * tests/issue9398-scoped-integrity-fuzz.test.ts):
 *
 * - remaining only ever shrinks from foldedIds, so a turn group, call /
 *   result pair or run junction whose every touching id is outside
 *   foldedIds can never fire: INV1 needs a group member in remaining,
 *   INV2 needs a pair half in remaining, and INV3 only acts on junctions
 *   whose gap still holds a remaining id (both the separator candidates
 *   and gapHasFoldOwned require it). Candidate sets derived once from
 *   foldedIds therefore stay valid for every pass — and a pair whose two
 *   halves both start folded but diverge later (one withdrawn by INV1/INV3)
 *   is still covered, because the call half is in foldedIds from the start.
 *
 * - The run walk is windowed to [sL, sR]: sL = the last passable message
 *   before the first folded index, sR = the first passable after the last.
 *   A junction left of sL would have to span sL — sL is permanently visible
 *   (passable, and no index <= hmin-1 is ever folded) — and the full walk
 *   breaks such a junction at sL exactly as this walk starts fresh there.
 *   Junctions right of sR have gaps beyond hmax, holding no folded id. So
 *   the window loses no junction the full walk could act on, and inside it
 *   the walk sees the same visible sequence with the same prev-chain state.
 *
 * - Stale folded ids (absent from messages) and summary anchors are inert
 *   for the full walk; this version keeps them in remaining (so the
 *   needsFullWithdrawal size check and the caller's recheck loops see
 *   identical sets) but never locates them by index. An all-stale fold set
 *   short-circuits to the empty result the full walk also produces.
 */
export function computeIntegrityWithdrawalsScoped(
  messages: CoreMessage[],
  foldedIds: ReadonlySet<string>,
  pre?: IntegrityPre,
  invisibleIds?: ReadonlySet<string>,
  scope?: IntegrityScope,
): IntegrityWithdrawals {
  const built = pre ?? buildIntegrityPre(messages);
  const holeIdx: number[] = [];
  for (const id of foldedIds) {
    const idx = built.idIndex.get(id);
    if (idx !== undefined) holeIdx.push(idx);
  }
  if (holeIdx.length === 0) {
    return {
      withdrawn: new Set<string>(),
      splitTurnCount: 0,
      splitPairCount: 0,
      splitRunCount: 0,
    };
  }
  holeIdx.sort((a, b) => a - b);
  const sc = scope ?? buildIntegrityScope(messages, invisibleIds);
  const hmin = holeIdx[0]!;
  const hmax = holeIdx[holeIdx.length - 1]!;
  const windowStart = hmin > 0 ? sc.prevPassable[hmin - 1]! : -1;
  const windowEnd = sc.nextPassable[Math.min(hmax + 1, messages.length)]!;

  // #10215 方案B: INV1 turn candidates removed with the INV1 withdrawal;
  // only INV2 call/result candidates remain.
  const candCallIds = new Set<string>();
  for (const id of foldedIds) {
    if (built.callIds.has(id)) {
      const cid = built.callIdByMessageId.get(id);
      if (cid !== undefined) candCallIds.add(cid);
    } else {
      const cid = built.resultToCallId.get(id);
      if (cid !== undefined) candCallIds.add(cid);
    }
  }

  // INV2 candidates: every call message carrying a candidate toolCallId, in
  // callMessages order. Later call messages sharing a toolCallId stay in the
  // list; handledPairs gates them exactly as in the full walk.
  const candPos: number[] = [];
  for (const cid of candCallIds) {
    const ps = built.callMsgPositionsByCallId.get(cid);
    if (ps !== undefined) candPos.push(...ps);
  }
  candPos.sort((a, b) => a - b);
  const candCalls: CoreMessage[] = [];
  let lastPos = -1;
  for (const pos of candPos) {
    if (pos !== lastPos) {
      candCalls.push(built.callMessages[pos]!);
      lastPos = pos;
    }
  }

  const remaining = new Set(foldedIds);
  const withdrawn = new Set<string>();
  const handledPairs = new Set<string>();
  let splitRunCount = 0;
  let changed = true;
  while (changed) {
    changed = false;

    // #10215 方案B: INV1 turn withdrawal removed (see the full gate); the
    // all-or-nothing turn compensation runs outside this gate. INV2 + INV3
    // remain, in the same fixed order.

    for (const m of candCalls) {
      const callId = built.callIdByMessageId.get(m.id);
      if (callId === undefined || handledPairs.has(callId)) continue;
      const resultId = built.resultIdByCallId.get(callId);
      if (resultId === undefined) continue;
      if (remaining.has(m.id) === remaining.has(resultId)) continue;
      handledPairs.add(callId);
      remaining.delete(m.id);
      remaining.delete(resultId);
      withdrawn.add(m.id);
      withdrawn.add(resultId);
      changed = true;
    }

    // INV3 (#9122): assistant-run separation, re-derived from remaining on
    // every pass exactly as the full walk does — runs after INV2 in the
    // same fixed order.
    const sep = scopedRunSeparation(
      messages,
      remaining,
      built,
      sc,
      holeIdx,
      windowStart,
      windowEnd,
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
      // Same ruling as the full walk: the fold removed the only separator
      // and nothing it owns can take its place — withdraw the whole fold.
      // No splitRunCount bump (there is no partial split to describe).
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
    // #10215 方案B: INV1 moved to the compensation helper; 0 split turns here.
    splitTurnCount: 0,
    splitPairCount: handledPairs.size,
    splitRunCount,
  };
}

/** #9398: the windowed INV3 walk. Same junction rule, same separator
 *  preference and same needsFullWithdrawal ruling as
 *  {@link computeRunSeparationWithdrawals}; the differences are purely
 *  computational:
 *  - the walk steps over passable messages only (the scope's pointers),
 *    starting at windowStart and stopping after windowEnd. Every junction
 *    outside that window is a no-op in the full walk too: a junction left
 *    of windowStart has its gap broken by the permanently visible
 *    windowStart (no index <= hmin-1 is ever folded), and a junction right
 *    of windowEnd either holds windowEnd inside its gap — which overwrites
 *    prev exactly as it does here — or lies beyond hmax, holding no folded
 *    id at all.
 *  - both gap scans iterate the fold's own hole indices (ascending, via
 *    binary search) instead of every message in the gap. Holes carry ids by
 *    construction and the scans apply the full scans' skips (summary
 *    anchors, assistant wire items for the separator), so no candidate the
 *    full scans would have seen is lost.
 */
function scopedRunSeparation(
  messages: CoreMessage[],
  remaining: ReadonlySet<string>,
  built: IntegrityPre,
  sc: IntegrityScope,
  holeIdx: number[],
  windowStart: number,
  windowEnd: number,
): { withdrawn: Set<string>; junctionCount: number; needsFullWithdrawal: boolean } {
  const withdrawn = new Set<string>();
  let junctionCount = 0;
  let needsFullWithdrawal = false;
  let prev: CoreMessage | null = null;
  let prevIndex = -1;
  let prevKey: number | undefined;
  let i = sc.nextPassable[windowStart >= 0 ? windowStart : 0]!;
  while (i < messages.length) {
    const m = messages[i]!;
    // Folded this pass: the full walk sees through it and keeps the
    // prev-chain, so this window does the same.
    if (remaining.has(m.id)) {
      i = sc.nextPassable[i + 1]!;
      continue;
    }
    if (isAssistantWireItem(m)) {
      const key = built.turnKeyById.get(m.id);
      if (
        prev &&
        key !== prevKey &&
        (runPhaseOf(m) === 0 || runPhaseOf(m) < runPhaseOf(prev))
      ) {
        const separator = pickRunSeparatorScoped(
          messages,
          prevIndex + 1,
          i,
          remaining,
          withdrawn,
          holeIdx,
        );
        if (separator !== null) {
          withdrawn.add(separator);
          junctionCount++;
        } else if (
          gapHasFoldOwnedScoped(
            messages,
            prevIndex + 1,
            i,
            remaining,
            holeIdx,
          )
        ) {
          // Same ruling as the full walk: the fold removed the only
          // separator and nothing it owns can take its place.
          needsFullWithdrawal = true;
        }
      }
      prev = m;
      prevIndex = i;
      prevKey = key;
    } else {
      prev = null;
    }
    if (i >= windowEnd) break;
    i = sc.nextPassable[i + 1]!;
  }
  return { withdrawn, junctionCount, needsFullWithdrawal };
}

/** First position in the ascending hole-index list whose value is >= target. */
function lowerBoundIdx(holeIdx: number[], target: number): number {
  let lo = 0;
  let hi = holeIdx.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (holeIdx[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Scoped gapHasFoldOwned: same ruling, holes-only scan. */
function gapHasFoldOwnedScoped(
  messages: CoreMessage[],
  from: number,
  to: number,
  remaining: ReadonlySet<string>,
  holeIdx: number[],
): boolean {
  for (let k = lowerBoundIdx(holeIdx, from); k < holeIdx.length; k++) {
    const j = holeIdx[k]!;
    if (j >= to) break;
    const cand = messages[j]!;
    if (!cand.id || isSummaryMessageId(cand.id)) continue;
    if (remaining.has(cand.id)) return true;
  }
  return false;
}

/** Scoped pickRunSeparator: same preference order, holes-only scan. */
function pickRunSeparatorScoped(
  messages: CoreMessage[],
  from: number,
  to: number,
  remaining: ReadonlySet<string>,
  alreadyPicked: ReadonlySet<string>,
  holeIdx: number[],
): string | null {
  let userPick: string | null = null;
  let systemPick: string | null = null;
  let otherPick: string | null = null;
  for (let k = lowerBoundIdx(holeIdx, from); k < holeIdx.length; k++) {
    const j = holeIdx[k]!;
    if (j >= to) break;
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
