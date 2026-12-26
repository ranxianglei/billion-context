// src/server/codex-forge.ts — codex native-compaction interception (#2372/#332,
// restored after the #9174 clean-lane refactor dropped the producer but kept
// every consumer: the client entry's trigger dispatch (client-entry.ts), relay's
// local serve, the preflight skips and the Prepared.codexForge field).
//
// Codex compacts in two wire forms, plus the standalone endpoint:
//   • trigger — a last input item {type:"compaction_trigger"} ("/compact" or
//     auto-compaction); answered with the SSE pair buildTriggerForgeBody emits.
//   • prompt  — codex's built-in auto-compact template as the final user
//     message; answered with the assistant-message SSE stream.
//   • endpoint — POST /responses/compact; answered with {"output":[...]}
//     (forged in lane-converters.ts where the kernel pieces already live).
//
// Every form is answered LOCALLY only when the gate passes (#332): intercept
// mode, a codex host, and at least one active folded block whose summaries
// replace the compacted history. Everything else forwards verbatim — a compact
// the proxy cannot answer must reach upstream unchanged, never be half-applied.
//
// This module is pure forge logic: it detects forms, normalizes echoed items,
// captures summaries and builds bodies. The DISPATCH lives in client-entry.ts
// (the single client entry the lane spine delegates to); lane-run.ts carries no
// codex code (#9389 client-entry refactor).

import { defaultCountTokens } from "acp-kernel";
import type { Config } from "acp-kernel";
import type { ResponsesRequestBody } from "acp-kernel/wire";
import {
    buildPromptForgeBody,
    buildTriggerForgeBody,
    codexCompactGate,
    codexCompactMode,
    hasCompactionPrompt,
    hasCompactionTrigger,
    isCodexHost,
    mergeForgedSummaries,
    replaceBiliCompactionItems,
} from "../codex-compact.js";
import { getStore } from "../persist.js";
import { RESPONSES_REANCHOR_KEY } from "./responses-delta-lane.js";
import { markDirty } from "../session.js";
import type { Session } from "../session.js";

/** Which codex compaction form this request is, or undefined for a normal turn.
 *  Trigger wins: a trigger item is authoritative even if the prior user turn
 *  happened to open with the template (#2372 keeps the two shapes disjoint in
 *  practice; the ordering just makes the decision total). */
export function codexCompactForm(input: unknown): "trigger" | "prompt" | undefined {
    if (hasCompactionTrigger(input)) return "trigger";
    if (hasCompactionPrompt(input)) return "prompt";
    return undefined;
}

interface CodexEchoOutcome {
    replaced: number;
    dropped: number;
}

/** #2372 echo handling: a bili-forged compaction item the client replays back
 *  on the next turn is never for the upstream — replace it with the summary
 *  handoff message (or drop it when it carries no summary) IN PLACE, so both
 *  the core conversion and the wire rebuild see the normalized history. */
export function normalizeCodexEcho(parsed: ResponsesRequestBody): CodexEchoOutcome {
    if (!Array.isArray(parsed.input)) return { replaced: 0, dropped: 0 };
    const { items, replaced, dropped } = replaceBiliCompactionItems(parsed.input);
    if (replaced + dropped > 0) parsed.input = items;
    return { replaced, dropped };
}

/** Append-only capture of every active block summary the session has folded.
 *  Codex's own truncation can drop the fold markers from the resent history;
 *  the captured list is what keeps the model aware of what was compressed. */
function captureCodexForgedSummaries(session: Session): string[] {
    const prev = session.metadata.codexForgedSummaries as string[] | undefined;
    const captured = mergeForgedSummaries(prev, session.state.blocks);
    if (captured.length !== (prev?.length ?? 0)) {
        session.metadata.codexForgedSummaries = captured;
        markDirty(session);
    }
    return captured;
}

/** The developer-message sections re-injected on a codex turn whose history no
 *  longer echoes the forged handoff. Suppressed on the echo turn itself — there
 *  the handoff message already carries the summary, and duplicating it would
 *  bill the same text twice. */
export function codexForgedSummarySections(session: Session, echoReplaced: number): string[] {
    if (echoReplaced > 0) return [];
    return (session.metadata.codexForgedSummaries as string[] | undefined) ?? [];
}

// — head-section stash (#9389 client-entry refactor) —
//
// The sections above are computed ONCE per turn by the client entry (echo
// suppression applied) and stashed on the session; both consumers read the
// stash instead of recomputing: the responses adapter's toWire (steady prepare)
// and the compress-loop round-2 rebuild (relay's refreshFolded, fed through
// Prepared.codexDeveloperSections). session.metadata is the established
// cross-module channel (lane-run.ts reasoningBlank precedent).

export const CODEX_HEAD_SECTIONS_KEY = "codexHeadSections";

export function stashCodexHeadSections(session: Session, sections: string[]): void {
    session.metadata[CODEX_HEAD_SECTIONS_KEY] = sections;
}

export function clearCodexHeadSections(session: Session): void {
    delete session.metadata[CODEX_HEAD_SECTIONS_KEY];
}

export function readCodexHeadSections(session: Session): string[] {
    const v = session.metadata[CODEX_HEAD_SECTIONS_KEY];
    return Array.isArray(v) ? (v as string[]) : [];
}

/** #9389 review: echo detection only recognizes the fc_bili_/sentinel blob, but
 *  the PROMPT form replies with a plain assistant message whose text IS the
 *  summary — that echo comes back as replaced=0, so the same text would ride
 *  the history AND the developer head for consecutive turns. Drop any section
 *  the outbound messages already carry. */
export function filterAbsentSummaries(sections: string[], messages: readonly unknown[]): string[] {
    if (sections.length === 0) return [];
    const haystack = JSON.stringify(messages ?? []);
    return sections.filter((s) => s.length > 0 && !haystack.includes(s));
}

/** #9389 review: a locally forged compaction answers the host and replaces its
 *  history, but the forged resp_bili_* id never reaches recordResponsesWireTail,
 *  so the delta lane would still CONTINUE onto the pre-compaction upstream
 *  chain — the compression would be silently ineffective (the host believes it
 *  compacted while upstream keeps the full context). Force the next turn to
 *  re-CREATE, exactly like a fold does (same RESPONSES_REANCHOR_KEY).
 *  Caveat: codex replays its whole history today, so it never enters the delta
 *  arm that reads this flag — the stamp costs nothing and keeps the guard in
 *  place the day a codex turn does reach it. */
export function markCodexForgeReanchor(session: Session, log: (level: string, msg: string) => void): void {
    // #9270 precedent: on an instance with no unified sidecar (persistence
    // disabled, the sidecar closed, or a proven-corrupt boot) setSessionExt
    // throws through liveShadow() — a forge must never die on the stamp. A
    // failed stamp costs the next turn its forced re-CREATE (it decides from
    // the recorded tail instead); loud log, never silent (rule 0).
    const store = getStore();
    if (store === undefined) {
        log("warn", `[${session.id}] codex forge re-anchor stamp skipped: no session store — nothing to persist it in; the next delta turn decides from the recorded wire tail instead of a forced re-CREATE`);
        return;
    }
    try {
        store.setSessionExt(session.id, RESPONSES_REANCHOR_KEY, true);
    } catch (err) {
        log("error", `[${session.id}] codex forge re-anchor stamp FAILED (${String(err)}) — forge stands; the next delta turn decides from the recorded tail instead of a forced re-CREATE`);
    }
}

interface CodexForgeInput {
    session: Session;
    config: Config;
    parsed: ResponsesRequestBody;
    stream: boolean;
    form: "trigger" | "prompt";
    headers: Record<string, string | string[] | undefined>;
    transformOk: boolean;
    log: (level: string, msg: string) => void;
}

/** Build the forged success body for the two POST /responses forms. Returns
 *  undefined whenever the request must forward instead — the gate is the ONLY
 *  switch (#332 kill switch included). */
export function buildCodexForge(
    inp: CodexForgeInput,
): { kind: "trigger" | "prompt"; body: string; contentType: string } | undefined {
    const { session, config, parsed, stream, form, headers, transformOk, log } = inp;
    if (codexCompactMode() !== "intercept" || !isCodexHost(headers)) return undefined;
    if (!codexCompactGate(session, config.modelContextLimit, transformOk)) return undefined;
    const summaries = session.state.blocks.filter((b) => b.active).map((b) => b.summary);
    captureCodexForgedSummaries(session);
    // #5811: the prompt size must describe what the host SENT, not what we
    // forge — the largest of the client's own usage report and a count of the
    // inbound input is the conservative floor.
    const estimated = defaultCountTokens(typeof parsed.input === "string" ? parsed.input : JSON.stringify(parsed.input ?? ""));
    const total = Math.max(session.stats.lastInputTokens, estimated, 1);
    const usage = { inputTokens: total, outputTokens: 0, totalTokens: total };
    const summaryText = summaries.join("\n\n");
    const forged = form === "trigger" ? buildTriggerForgeBody(summaryText, usage, stream) : buildPromptForgeBody(summaryText, usage, stream);
    markCodexForgeReanchor(session, log);
    log("info", `[${session.id}] codex compact intercepted (${form} form); forged ${stream ? "SSE" : "JSON"} with ${summaries.length} block summary(s), upstream not contacted`);
    return { kind: form, ...forged };
}
