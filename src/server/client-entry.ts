// src/server/client-entry.ts — the client entry layer (#9389 refactor).
//
// Everything a CLIENT protocol quirk forces the proxy to do before the
// protocol-agnostic lane spine runs lives here: codex's native-compaction echo
// normalization, compaction-form detection, and the local forge dispatch for
// the two POST /responses forms. The lane spine (lane-run.ts) and its adapters
// carry ZERO codex code — the entry hands the pipeline the one protocol-neutral
// fact it needs (the compaction form, via LaneArgs.compactionForm) and owns
// the rest. Single call site: handle.ts.
//
// Contract (#332): a compaction request is either answered LOCALLY (gate
// passed — the forge) or forwarded through the unchanged pipeline; it is never
// half-applied. Non-compaction turns pass through untouched.

import type { IncomingMessage } from "node:http";
import type { Config } from "acp-kernel";
import type { ResponsesRequestBody } from "acp-kernel/wire";
import { codexCompactGatePre, codexCompactMode, isCodexHost, replaceBiliCompactionItems } from "../codex-compact.js";
import type { Session } from "../session.js";
import type { Prepared } from "../server.js";
import {
    buildCodexForge,
    clearCodexHeadSections,
    codexCompactForm,
    codexForgedSummarySections,
    filterAbsentSummaries,
    normalizeCodexEcho,
    readCodexHeadSections,
    stashCodexHeadSections,
} from "./codex-forge.js";

type ClientLog = (level: string, msg: string) => void;

interface ClientEntryArgs {
    /** wire protocol label (null = unresolved). Only "responses" carries the
     *  codex native-compaction forms. */
    protocol: string | null;
    /** true on the POST /responses/compact endpoint route — the endpoint form
     *  is forged inside lane-converters (it needs the kernel pipeline pieces),
     *  the entry never touches it. */
    responsesCompact: boolean;
    /** the parsed request body. The entry mutates `parsed.input` IN PLACE
     *  (echo normalization); handle.ts's `work === parsed` identity carries
     *  the mutation into the lane. */
    parsed: Record<string, unknown>;
    /** the raw request bytes. The fallback-forward path re-parses THESE, so a
     *  pipeline-mutated parsed object can never leak into a verbatim forward. */
    bodyBuffer: Buffer;
    req: IncomingMessage;
    session: Session;
    /** reqConfig as of the dispatch point — BEFORE the #3450 one-wall
     *  adjustment, matching the old trigger-dispatch gate judgment. */
    config: Config;
    log: ClientLog;
    /** runs the full lane pipeline (the trigger path prepares before forging). */
    runPrepare: () => Promise<Prepared>;
    /** post-runPrepare observation hook (memProbe). */
    onPrepared: (prepared: Prepared) => void;
    /** publishes the detected compaction form to the caller BEFORE runPrepare
     *  runs — the pipeline reads it from LaneArgs.compactionForm. */
    onForm: (form: "trigger" | "prompt" | undefined) => void;
    /** publishes the history-rewrite fact BEFORE any nested runPrepare — the
     *  trigger-form path runs the pipeline inside this call and LaneArgs must
     *  already carry historyReanchor (mirrors onForm). */
    onHistoryReanchor: (historyReanchor: boolean) => void;
    /** true when the incremental resend probe armed a BOOTSTRAP hit (the body
     *  carries neither an anchor nor a genuine model reply). */
    incrementalBootstrap?: boolean;
}

type ClientEntryOutcome =
    /** an ordinary turn (or a prompt-form compaction whose forge attaches
     *  after the pipeline) — continue with the normal flow. `historyReanchor`
     *  is set when entry normalization rewrote the client's history in place
     *  (an echoed bili compaction item replaced or dropped): the ledger must
     *  re-anchor onto this turn's history instead of pairing stale rows. */
    | { kind: "continue"; form: "trigger" | "prompt" | undefined; historyReanchor?: boolean }
    /** the forge answered the client locally — serve `body`, never upstream. */
    | { kind: "answered"; prepared: Prepared; body: string }
    /** the trigger form was not intercepted — forward the (normalized) body
     *  with no pipeline, no preflight, no window clamp (#332). */
    | { kind: "forward"; body: Buffer };

export async function runClientEntry(args: ClientEntryArgs): Promise<ClientEntryOutcome> {
    const { protocol, responsesCompact, parsed, bodyBuffer, req, session, config, log, runPrepare, onPrepared, onForm, onHistoryReanchor, incrementalBootstrap } = args;
    if (protocol !== "responses" || responsesCompact) {
        onForm(undefined);
        return { kind: "continue", form: undefined };
    }
    if (parsed === null || typeof parsed !== "object") {
        // No parseable body object: nothing to normalize or detect. The request
        // proceeds exactly like a null-body request on any other wire — the
        // body validators / lane judge it, the entry does not.
        onForm(undefined);
        return { kind: "continue", form: undefined };
    }
    // #2372 echo: a previous turn's forged compaction item comes back from the
    // client — rewrite it in place into the summary handoff message (or drop a
    // summary-less legacy record) BEFORE anything hashes or converts the body.
    // Running here, the single client entry, keeps the dedupe key honest
    // (#8970 review MEDIUM-2): the same history in two wire spellings (raw
    // sentinel blob vs a bare fc_bili_ prefix) must hash to ONE in-flight key.
    const echo = normalizeCodexEcho(parsed as unknown as ResponsesRequestBody);
    if (echo.replaced + echo.dropped > 0) {
        log("info", `[${session.id}] codex echo: replaced ${echo.replaced} echoed bili compaction item(s) with summary handoff message(s)${echo.dropped > 0 ? `, dropped ${echo.dropped} summary-less item(s)` : ""}`);
    }
    // Form detection is deliberately TEXT-BASED, not host-gated: a turn whose
    // tail user message carries the codex compaction prompt is a compaction-
    // generation turn whoever sent it, so it skips the #3477 boundary archive and
    // the plugin-fold reconcile (issue3477-responses-compaction-archive test4
    // drives exactly this via a pi-plugin host). The FORGE and the summary stash
    // below ARE host-gated (isCodexHost / buildCodexForge) — a non-codex client
    // never receives a forged answer; it only gets the compaction-turn
    // bookkeeping, matching master's text-matched DSH-guard behaviour.
    const form = codexCompactForm((parsed as { input?: unknown }).input);
    const historyReanchor = echo.replaced + echo.dropped > 0
        || (incrementalBootstrap === true && session.metadata["codexForgedSummaries"] !== undefined);
    onHistoryReanchor(historyReanchor);
    onForm(form);
    if (isCodexHost(req.headers)) {
        // The captured-summary stash the responses adapter re-injects into the
        // head developer item. The echo turn is suppressed — there the handoff
        // message already carries the summaries, and duplicating them would
        // bill the same text twice.
        stashCodexHeadSections(session, codexForgedSummarySections(session, echo.replaced));
    } else {
        // A non-codex responses client never receives forged summaries; clear
        // any stash from an earlier codex turn so the adapter injects nothing.
        clearCodexHeadSections(session);
    }
    if (form !== "trigger") {
        // prompt form: the forge attaches AFTER the pipeline (the gate needs
        // the post-transform state — see attachCodexPromptForge); undefined
        // form: ordinary turn, the stash above serves the adapter.
        return { kind: "continue", form, historyReanchor };
    }
    if (!isCodexHost(req.headers)) {
        // A non-codex responses client that somehow carries codex's
        // compaction_trigger vocabulary is not ours to intercept — and the
        // forward-below fallback exists to protect CODEX's own local history,
        // which does not apply here. Hand the turn to the ordinary pipeline
        // exactly as master does for a non-codex host. The text-driven
        // compactionForm still flags it a compaction turn for the #3477
        // archive skip (issue3477 test4's host-independent rule); only the
        // intercept / forge / fallback path is codex-host gated.
        return { kind: "continue", form, historyReanchor };
    }
    // #332: codex's native remote-compaction request (trigger form) is
    // dispatched before prepare/preflight. When it is not intercepted, keep
    // what codex sent except for local bili compaction markers: a
    // preflight-compressed or rebuilt payload diverges from codex's local
    // history, non-OpenAI backends 400 the compaction_trigger item, and
    // folding bili's state into codex's own compaction as a side effect is
    // wrong. #3686: host policy, not wire profile.
    const mode = codexCompactMode();
    const gatePre = codexCompactGatePre(session, config.modelContextLimit);
    if (mode === "intercept" && gatePre) {
        const prepared = await runPrepare();
        onPrepared(prepared);
        // transformOk is true by construction on this path: the kernel pass
        // either completed (the gate's fold-size check is the real judge) or
        // threw inside runPrepare — which propagates like any other pipeline
        // failure, never a half-forged answer.
        const forged = buildCodexForge({
            session,
            config,
            parsed: parsed as unknown as ResponsesRequestBody,
            stream: (parsed as ResponsesRequestBody).stream === true,
            form: "trigger",
            headers: req.headers,
            transformOk: true,
            log,
        });
        if (forged !== undefined) {
            prepared.codexForge = forged;
            // No resetAfterSuccess here: the answered path is served locally
            // (relay's codexForge branch returns before the rebase schedule),
            // so there is no upstream round to rebase after — same reasoning
            // as the prompt form's explicit false in attachCodexPromptForge.
            // #9389: a forge turn re-stamps RESPONSES_REANCHOR_KEY inside
            // buildCodexForge — this turn's res-done commit must NOT clear it,
            // or the next turn would CONTINUE onto the pre-compaction chain.
            if (prepared.egressPendingHandle !== undefined) prepared.egressPendingHandle.responsesReanchorClear = false;
            return { kind: "answered", prepared, body: forged.body };
        }
    }
    const why = mode !== "intercept" ? "BILI_CODEX_COMPACT=pass" : !gatePre ? "gate preconditions not met" : "transform/forge failed";
    // runPrepare may have mutated parsed before the forge failed to answer.
    // Normalize the ORIGINAL wire input only: fc_bili_* records are local
    // summaries, not valid upstream compaction items.
    const original = JSON.parse(bodyBuffer.toString("utf8")) as ResponsesRequestBody;
    const { items, replaced, dropped } = replaceBiliCompactionItems(Array.isArray(original.input) ? original.input : []);
    const normalized = replaced + dropped > 0;
    const forwardBody = normalized ? Buffer.from(JSON.stringify({ ...original, input: items })) : bodyBuffer;
    log("info", `[${session.id}] codex compaction_trigger request not intercepted (${why}) — forwarding ${normalized ? `with bili summaries normalized (replaced=${replaced}, dropped=${dropped})` : "verbatim"} (no preflight, no rebuild, no window clamp)`);
    return { kind: "forward", body: forwardBody };
}

/** Point 1 — post-pipeline, pre-preflight: attach the PROMPT-form forge. The
 *  gate lives inside buildCodexForge (intercept mode + codex host + an active
 *  fold backing the summaries); undefined means the turn proceeds as an
 *  ordinary request. Must run BEFORE the preflight gate, which reads
 *  prepared.codexForge to skip preflight on a forged turn (#3008). */
export function attachCodexPromptForge(inp: {
    session: Session;
    config: Config;
    parsed: ResponsesRequestBody;
    stream: boolean;
    headers: Record<string, string | string[] | undefined>;
    log: ClientLog;
    prepared: Prepared;
}): void {
    const forged = buildCodexForge({
        session: inp.session,
        config: inp.config,
        parsed: inp.parsed,
        stream: inp.stream,
        form: "prompt",
        headers: inp.headers,
        transformOk: true,
        log: inp.log,
    });
    if (forged === undefined) return;
    inp.prepared.codexForge = forged;
    // The prompt form replaces the client's pending auto-compact turn with the
    // forged assistant message; there is no upstream round to rebase after
    // (#460's schedule belongs to the endpoint passthrough that reached
    // upstream), so no post-success reset is armed.
    inp.prepared.resetAfterSuccess = false;
    if (inp.prepared.egressPendingHandle !== undefined) inp.prepared.egressPendingHandle.responsesReanchorClear = false;
}

/** Point 2 — post-preflight: the compress-loop round-2 rebuild (relay's
 *  refreshFolded → pickAdapter) re-renders the SAME developer head, so it must
 *  receive the sections the steady wire got. Filters again against the FINAL
 *  processed messages — preflight may have re-folded the history between the
 *  steady prepare and this point. */
export function attachClientEntrySections(inp: {
    protocol: string | null;
    responsesCompact: boolean;
    headers: Record<string, string | string[] | undefined>;
    prepared: Prepared;
    session: Session;
}): void {
    if (inp.protocol !== "responses" || inp.responsesCompact || !isCodexHost(inp.headers)) return;
    inp.prepared.codexDeveloperSections = filterAbsentSummaries(readCodexHeadSections(inp.session), inp.prepared.processedMessages);
}
