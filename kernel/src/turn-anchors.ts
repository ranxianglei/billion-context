/**
 * Turn-aligned classification (#8432, re-scoped by #9753).
 *
 * Classifies user-channel messages by position into two roles:
 *
 *   - **turn anchors** — the user message that STARTS a turn. TurnStrategy
 *     (#9753) uses these as the boundaries of its turn-aligned fold ranges.
 *     Anchors are NOT protected: #9753 removed the old #8432 soft zone
 *     (Rule 4), so a turn's user message FOLDS into that turn's summary like
 *     any other message. The summary is the only record of the turn's intent
 *     (see TURN_ALIGNED_NOTE); only the FIRST user message stays on the wire,
 *     via the prune first-user pin.
 *   - **mid-turn appends ("steers")** — user messages the host injects while
 *     the model is still working (opencode's `delivery: "steer"`, queued
 *     prompts, follow-ups typed during a run). #9753 removed the steer carve,
 *     so steers fold like ordinary messages (not span-safe protected). They
 *     are still classified — the predecessor scan is what separates them from
 *     anchors — though anchors are the only set consumed today.
 *
 * Classification is wire-shape only (the kernel never sees host metadata):
 * the nearest VISIBLE, non-synthetic predecessor message decides.
 *
 *   - predecessor is a tool-call / tool-result / another user message
 *     → the model was still working (or the user chained messages): steer.
 *   - predecessor is an assistant / system / reasoning message, or there is
 *     none (session start) → a new turn started: anchor.
 *
 * Skipped as predecessors AND as candidates: summary carriers (SUMMARY_HEADER
 * prefix or summaryOfBlockId), covered (folded) ids, and host-declared
 * injection reminders (virtualToolPathOf, #5109 family) — none of them is
 * work the turn produced.
 *
 * Known heuristic limit: a prompt typed right after an ESC interrupt also
 * follows a tool-result, so it classifies as a steer. The consequence is only
 * one lost fold boundary — never a wrong fold.
 */

import type { Config, CoreMessage } from "./types.js";
import { SUMMARY_HEADER, isSummaryMessageId } from "./prune.js";
import { virtualToolPathOf } from "./protected.js";
import { defaultCountTokens } from "./tokenize.js";

export interface TurnClassification {
  /** Raw ids of turn-anchor user messages — TurnStrategy's fold boundaries.
   *  NOT protected: they fold into the summary (#9753). */
  anchors: Set<string>;
  /** Raw ids of mid-turn appends. NOT carved (#9753) — they fold like ordinary
   *  messages; classified for completeness (anchors are the only set consumed
   *  today). */
  steers: Set<string>;
}

const EMPTY_CLASSIFICATION: TurnClassification = {
  anchors: new Set<string>(),
  steers: new Set<string>(),
};

/** Messages that carry no turn-work signal: summary carriers (bili's own or
 *  host checkpoint nodes), folded ids, and host-declared injection reminders.
 *  They are skipped both as classification candidates and as predecessors —
 *  an injection spliced into the user channel is not a turn boundary
 *  (#5109 family). */
function isInvisibleToTurns(
  msg: CoreMessage,
  covered: ReadonlySet<string>,
  config: Pick<Config, "messagePathOf">,
): boolean {
  if (msg.text?.startsWith(SUMMARY_HEADER)) return true;
  // #9963 (Bug A/B): a booked carrier is a USER-role message now; its id is the
  // reliable signal (the booked text may lead with the <acp> tag, not the
  // SUMMARY_HEADER). It is never a turn anchor / steer.
  if (isSummaryMessageId(msg.id)) return true;
  if (msg.summaryOfBlockId !== undefined) return true;
  if (covered.has(msg.id)) return true;
  if (virtualToolPathOf(msg, config) !== undefined) return true;
  return false;
}

/**
 * Classify user-channel messages into turn anchors and mid-turn appends.
 *
 * `covered` is the covered-id set (coveredMessageIds(state)). Callers MUST
 * pass the real set wherever the classification gates a fold (#8434
 * Finding B): a folded assistant predecessor changes the nearest VISIBLE
 * predecessor, so an empty set can classify the first message after a fold
 * differently than the screening side did.
 *
 * (`_countTokens` is retained for call-signature stability; the #8432
 * protection cap it once sized was removed in #9753, so it is unused.)
 *
 * Returns empty sets when turnAligned is not enabled (zero behavior change).
 */
export function classifyTurnMessages(
  messages: CoreMessage[],
  covered: ReadonlySet<string>,
  config: Pick<Config, "turnAligned" | "messagePathOf">,
  _countTokens: (text: string) => number = defaultCountTokens,
): TurnClassification {
  if (config.turnAligned !== true) return EMPTY_CLASSIFICATION;

  const anchors = new Set<string>();
  const steers = new Set<string>();

  // Precompute invisibility + token mass once (O(n)); the predecessor scan
  // then reads the arrays instead of re-scanning the tail per message.
  const n = messages.length;
  const invisible = new Array<boolean>(n);
  for (let i = 0; i < n; i++) {
    const msg = messages[i]!;
    invisible[i] = isInvisibleToTurns(msg, covered, config);
  }

  for (let i = 0; i < n; i++) {
    const msg = messages[i]!;
    if (msg.role !== "user") continue;
    if (invisible[i]) continue;

    // Effective predecessor = nearest message that carries turn-work signal.
    let j = i - 1;
    while (j >= 0 && invisible[j]) j--;
    if (j < 0) {
      anchors.add(msg.id); // session start = turn anchor
      continue;
    }
    const pred = messages[j]!;
    if (
      pred.role === "user" ||
      pred.contentType === "tool-call" ||
      pred.contentType === "tool-result"
    ) {
      steers.add(msg.id);
    } else {
      anchors.add(msg.id);
    }
  }

  return { anchors, steers };
}
