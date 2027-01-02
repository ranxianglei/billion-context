import type { WireProtocol } from "../util.js";
import { estimateRawBodyTokens } from "../preflight.js";
import { imageTokensInParsedBody } from "../image-tokens.js";
import { reserveOutputHeadroom, systemCarrierTexts } from "../util.js";
import { type ResolvedImageBilling } from "../image-tokens.js";
import { ACP_TOOL_NAMES, ABSORB_TOOL_NAME, BLOCK_OP_TOOL_NAMES, RULE_TOOL_NAME } from "acp-kernel";
import { READ_ORIGINAL_IMAGE_TOOL_NAME } from "../compress-tool.js";
import { dshCarrierRawMarkers } from "../durable-message-guards.js";
import { claudeAnthropicPersonaOrderApplies } from "../session-id.js";
import { detectAcpArtifacts } from "./chain-artifacts.js";
import { outputBudgetField, readOutputBudget, writeOutputBudget, type OutputBudgetField } from "./budget.js";

// #6752: the output-budget field plumbing lives in budget.ts now (generic wire
// plumbing, not side-lane logic); re-exported here so existing importers
// (server.ts, tests) keep working unchanged.
export { outputBudgetField, readOutputBudget, writeOutputBudget, type OutputBudgetField };

// #388: side requests (title-gen etc.) share the main session key but must not
// touch kernel state. Identified by a tiny output budget (same heuristic as
// prepareOpenai's isTitleGen); a missing/non-positive budget is never a side req.
// #546: a non-empty tools array marks an agent MAIN turn — clients that size the
// output budget from their raw (uncompressed) history shrink max_tokens to
// <=200 on long sessions; that must never demote the request to a side pass
// (title-gen requests never carry tools).
// #1699: explicit host intent outranks the budget heuristic. opencode v2 sends
// title-gen WITHOUT max_tokens (options {} for kind==="title"), so the budget
// path below can never see it; the host stamps its persona id
// (x-bili-plugin-agent) and a known side-request agent is a side req by
// definition regardless of budget.
export const SIDE_REQUEST_MAX_TOKENS = 200;

/** #6880: the auxiliary purposes dsh's GenerateOptions.purpose carries on the
 *  wire today: session-title (session-title-llm), compaction (compaction-basic
 *  summarizer), auto-review (experimental/auto-review classifyRisk),
 *  timeline-report (experimental/timeline summary). This set is DOCUMENTATION,
 *  not a gate: dsh's contract is "ordinary conversation requests leave purpose
 *  unset", so ANY non-empty declared purpose on a plugin-announced request
 *  classifies it as a side request by declaration. A brand-new sidecar purpose
 *  needs no bili recognizer anymore — the per-feature template chain
 *  (#2503/#4438/#5656/#5584) stays only as the fallback for pre-#6880 plugin
 *  installs. */
export const KNOWN_AUXILIARY_PURPOSES = new Set([
    "session-title",
    "compaction",
    "auto-review",
    "timeline-report",
]);
// Persona ids whose requests are side requests by intent (#1699). Main personas
// (build/plan/general/...) are deliberately absent — they are real turns.
export const SIDE_REQUEST_AGENTS: ReadonlySet<string> = new Set(["title"]);

// #2500: Anthropic server-executed tool types are versioned by date and the
// client NEVER executes them — a request whose ENTIRE tool surface is these
// types is a host-internal utility call (Claude Code's WebSearch sub-request,
// sent under the main session id), not an agent turn. The dated suffix is
// load-bearing: client-executed versioned tools (bash_20250124, text_editor_*,
// computer_*) must keep their sessions on the main pipeline, and unversioned
// client tools carry no matching type at all.
const SERVER_EXECUTED_TOOL_TYPES = /^(?:web_search|web_fetch)_\d{8}$/;

/** #2500: structural identification of a server-tool-only utility call.
 *  Decisive conditions (all must hold):
 *   - exactly ONE message (a forced-search turn replaying conversation history
 *     is a real main turn — the model may be asked to search mid-conversation);
 *   - non-empty tools where EVERY entry's type matches a server-executed
 *     web_search_/web_fetch_ version — mixing ANY client-side tool (including
 *     leaked bili tools) vetoes;
 *   - tool_choice absent or auto/any (string or object form); forcing
 *     {type:"tool",name} is allowed only for a DECLARED tool (Claude Code's
 *     thinking-off source shape forces {type:"tool",name:"web_search"});
 *     "none" or any unrecognized shape vetoes.
 *  Deliberately proto-safe by shape alone: OpenAI entries are type "function",
 *  the Responses wire uses `input` and unversioned types, Google uses
 *  functionDeclarations — none can match. */
export function isServerToolUtilityCall(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    const messages = p.messages;
    if (!Array.isArray(messages) || messages.length !== 1) return false;
    const tools = p.tools;
    if (!Array.isArray(tools) || tools.length === 0) return false;
    const declared = new Set<string>();
    for (const t of tools) {
        if (t === null || typeof t !== "object") return false;
        const type = (t as { type?: unknown }).type;
        if (typeof type !== "string" || !SERVER_EXECUTED_TOOL_TYPES.test(type)) return false;
        const name = (t as { name?: unknown }).name;
        if (typeof name === "string" && name.length > 0) declared.add(name);
    }
    const choice = p.tool_choice;
    if (choice === undefined) return true;
    if (choice === "auto" || choice === "any") return true;
    if (choice !== null && typeof choice === "object") {
        const c = choice as { type?: unknown; name?: unknown };
        if (c.type === "auto" || c.type === "any") return true;
        if (c.type === "tool" && typeof c.name === "string" && declared.has(c.name)) return true;
    }
    return false;
}

// #6548: the Responses-wire analogue of isServerToolUtilityCall. pi-web-access
// sends its xAI web-search backend as a deliberately minimal single-shot
// Responses body — `{ model, input, tools: [{type:"web_search"},
// {type:"x_search"}] }` — string input, no message history, no
// prompt_cache_key, and it exposes no config knob for extra headers or a
// session id, so the client cannot carry an identity here. That shape is NOT
// a conversation turn: it has no history to fingerprint and creates no
// session state, so the #286 refusal's rationale (content-fingerprint
// sessions would silently orphan state) does not apply to it — the refusal
// branch forwards it verbatim instead of hard-400ing.
// Decisive conditions (all must hold):
//   - `input` is a plain string (the single-shot prompt); an array input is
//     message history, and a missing input is degenerate;
//   - non-empty tools where EVERY entry's type is a Responses server-executed
//     search type (`web_search`, `web_search_preview`, `x_search`) — mixing
//     ANY client-side tool (`function`, `mcp`, ...) vetoes;
//   - no identity/history signal in the body: `previous_response_id`,
//     `session_id` or `prompt_cache_key` present means the call chains onto
//     a conversation (or carries an identity the #286 path already honors);
//   - tool_choice absent, "auto" or "required", or an object forcing a
//     DECLARED server tool; "none" vetoes (a request that forbids tool use
//     is not a tool call), as does forcing a client tool or an unrecognized
//     shape.
// Deliberately proto-safe by shape alone: the Anthropic detector above
// requires `messages`, so a Responses body can never match it — and this one
// requires string `input`, so an Anthropic body can never match it either.
const RESPONSES_SERVER_SEARCH_TOOL_TYPES: ReadonlySet<string> = new Set(["web_search", "web_search_preview", "x_search"]);

export function isResponsesServerToolSingleShot(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    if (typeof p.input !== "string") return false;
    if (typeof p.previous_response_id === "string" && p.previous_response_id !== "") return false;
    if (typeof p.session_id === "string" && p.session_id !== "") return false;
    if (typeof p.prompt_cache_key === "string" && p.prompt_cache_key !== "") return false;
    const tools = p.tools;
    if (!Array.isArray(tools) || tools.length === 0) return false;
    const declared = new Set<string>();
    for (const t of tools) {
        if (t === null || typeof t !== "object") return false;
        const type = (t as { type?: unknown }).type;
        if (typeof type !== "string" || !RESPONSES_SERVER_SEARCH_TOOL_TYPES.has(type)) return false;
        declared.add(type);
    }
    const choice = p.tool_choice;
    if (choice === undefined) return true;
    if (choice === "auto" || choice === "required") return true;
    if (choice !== null && typeof choice === "object") {
        const c = choice as { type?: unknown };
        if (typeof c.type === "string" && declared.has(c.type)) return true;
    }
    return false;
}

const STRUCTURED_FORMAT_TYPES: ReadonlySet<string> = new Set(["json_schema", "json_object"]);

/** #5073: structural identification of a tool-less structured-output utility
 *  call — a memory-extraction daemon such as Hindsight (inheriting the host's
 *  HTTPS_PROXY, under the main session id) sends no tools, asks for a JSON
 *  reply (`response_format` of type `json_schema`/`json_object` on the chat
 *  wire, or `text.format` of those types on the Responses wire), and carries a
 *  large output budget. Such a call is a one-shot utility request, not an
 *  agent turn: agent turns always carry an action surface (#546), so a strict
 *  backend rejects `tools` injected beside `response_format` with a 400. It
 *  therefore rides the #388 verbatim side passthrough.
 *  The no-tools veto is part of the predicate (not only the caller's #546
 *  guard) so callers that consult it independently of `isSideRequest` — the
 *  restoreOutputBudget skip in handle.ts, the same category as the #2500
 *  server-tool predicate — can never demote a tool-carrying main turn.
 *  `{type:"text"}` is plain prose and does not count. */
export function isStructuredOutputCall(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    const text = p.text;
    const format = p.response_format
        ?? (text !== null && typeof text === "object" ? (text as { format?: unknown }).format : undefined);
    if (format === null || typeof format !== "object") return false;
    const type = (format as { type?: unknown }).type;
    return typeof type === "string" && STRUCTURED_FORMAT_TYPES.has(type);
}

/** #6636: structural identification of a tool-less audio-output utility
 *  call — a TTS request on the chat wire carries a top-level `audio` object
 *  (`{voice, format}`, OpenAI chat-completions audio output) and no tools.
 *  It is a one-shot media side call, not an agent turn: agent turns always
 *  carry an action surface (#546), and a TTS model behind an
 *  OpenAI-compatible endpoint rejects the ACP decoration outright — the
 *  injected leading system prompt 400s ("messages[0] system role is not
 *  allowed for TTS model", Xiaomi MiMo mimo-v2.5-tts) and the per-message
 *  <acp> prefixes would be read aloud as text. Routed through the #388 side
 *  passthrough like the #2500/#5073 utility shapes above, so the request
 *  leaves the machine exactly as the client wrote it.
 *  The no-tools veto is part of the predicate (same discipline as
 *  isStructuredOutputCall): a tool-carrying request is a main turn even
 *  when it asks for audio output. An empty `audio` object does not count —
 *  it carries no media request. Residual, accepted: a tool-less plain chat
 *  turn that asks for audio output (voice-mode chat with no tools) also
 *  rides the side lane for that one turn — it forwards verbatim and its
 *  fold state simply does not advance; the ACP decoration is never needed
 *  for the reply to work, and the next tool-carrying turn rejoins the full
 *  pipeline. */
export function isAudioOutputCall(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    const audio = p.audio;
    if (audio === null || typeof audio !== "object" || Array.isArray(audio)) return false;
    return Object.keys(audio).length > 0;
}

export function isSideRequest(parsed: unknown, requestAgent?: string, purpose?: string): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    if (requestAgent !== undefined && SIDE_REQUEST_AGENTS.has(requestAgent)) return true;
    if (requestAgent === "main") return false;
    // #6880: the DECLARED purpose outranks every body heuristic. It arrives
    // pre-gated (plugin.ts only surfaces it behind the x-bili-plugin marker),
    // so a non-empty value is the plugin telling us — from the dispatch
    // options it itself controls — that this call is auxiliary: route it
    // through the #388 verbatim passthrough without content matching.
    if (purpose !== undefined && purpose.length > 0) return true;
    const p = parsed as Record<string, unknown>;
    // #2500: BEFORE the #546 rule — a server-tool-only utility call carries
    // non-empty tools but is not an agent turn. Routed through the #388 side
    // passthrough so its usage (often far above its own tiny context) can
    // never re-anchor the main session's nudge baseline (#1595) and nothing
    // gets injected into it. Explicit host intent above still outranks this.
    if (isServerToolUtilityCall(p)) return true;
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    // #5073: a toolless request that demands a structured JSON reply is a
    // utility call, not an agent turn (memory-extraction daemons such as
    // Hindsight that inherit the host's HTTPS_PROXY, with a large output
    // budget). Wire tools injected into it make strict backends reject the
    // pair with a 400. Routed through the #388 side passthrough like the #2500
    // server-tool shape above.
    if (isStructuredOutputCall(parsed)) return true;
    // #6636: a tool-less request asking for audio output (top-level `audio`
    // object — TTS on the chat wire) is a one-shot media side call, not an
    // agent turn. The ACP decoration 400s it (leading system prompt) and
    // would corrupt the spoken text (per-message tags), so it rides the
    // #388 side passthrough verbatim like the utility shapes above.
    if (isAudioOutputCall(parsed)) return true;
    const field = outputBudgetField(parsed);
    if (!field) return false;
    const raw = readOutputBudget(p, field);
    return typeof raw === "number" && raw > 0 && raw <= SIDE_REQUEST_MAX_TOKENS;
}

// #2503: dsh's title-gen sidecar stamps no persona header, and its output
// budget is host-sized, not bili-sized: dsh 0.2.1-alpha.2 raised the base
// bundle preset maxOutputTokens 64 -> 4096 ("a ceiling against runaway
// output" — reasoning tokens count), so the <=200 heuristic above now misses
// it: the title request looks like a main turn and, under the #1916 dsh
// persona fingerprint, forks onto a persisted |sub:<fp> ghost session instead
// of riding the #388 verbatim passthrough (e2e scenario A / #2241 fails).
// Match on the fixed first line of dsh's title system prompt (stable on the
// wire across rc.2/alpha.2; dsh-session-title-first-prompt-llm). The same
// no-tools veto as isSideRequest keeps any future main turn out of this path.
// The caller must gate on x-bili-plugin=dsh (evidence-per-client discipline,
// cf. dshPersonaFingerprintApplies in src/session-id.ts).
export const DSH_TITLE_SYSTEM_PREFIX = "Create a concise title for an AI coding-assistant session";

// #3149: on the anthropic wire the title prompt rides the TOP-LEVEL `system`
// field while messages[] holds only the user blob; reading messages[] alone
// (#2503) let the sidecar claim the raw anchor and fork the real conversation
// onto a |sub:<fp> ghost. systemCarrierTexts (src/util.ts) reads every wire.
export function isDshTitleRequest(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    return systemCarrierTexts(p).some((t) => t.startsWith(DSH_TITLE_SYSTEM_PREFIX));
}

// #4438: dsh's auto-review sidecar (@deepseek-ai/dsh-experimental-auto-review's
// classifyRisk()) fires before every native tool call under the Auto permission
// tier: a fixed REVIEW_POLICY system prompt + a freshly-flattened user body
// (ENVIRONMENT / PROJECT_INSTRUCTIONS / FILTERED_HISTORY / PENDING_ACTION), no
// tools, same conversation id as the main turn. On at least one deployment
// class (web profile behind a gateway) the extension's own model client reaches
// bili UNSTAMPED — no x-bili-plugin — while the session's sticky plugin binding
// keeps the #2432 rebase gate armed for it: every header-gated isolation gate
// (persona fork #1916, title clause #2503) misses the request, the blob rides
// the raw main key through the FULL pipeline, its embedded old-checkpoint
// framing false-positives the local-compaction carrier (#2621 class, total fold
// state wipe), and its usage sample clobbers the main baseline so the next turn
// skips the output clamp (#453) into permanent upstream 400s.
// Shape-decisive WITHOUT a caller-side header gate — deliberately different from
// isDshTitleRequest's discipline: the shape carries its own client evidence
// (dsh's fixed REVIEW_POLICY sentence, version-pinned like
// DSH_TITLE_SYSTEM_PREFIX / DSH_COMPACTION_INSTRUCTION_PREFIX), and the header
// gate is precisely what failed here. A main turn can never match: it carries a
// tools surface, and every entry-level loop below vetoes any assistant/tool
// turn — which every real history resend has.
// #6104: two bars were host-side FORMAT decisions that moved, not identity.
// REVIEW_POLICY gained a `REVIEW_POLICY` banner line (the sentence is no longer
// line 1 ⇒ line-scan, see DSH_AUTO_REVIEW_HEAD_LINES), and 0.2.2's
// reviewMessages() replays the WHOLE conversation as role:"user" text blobs (so
// the old `users === 1` bar rejected the very request it was written for, and
// the review then ate the fold ledger it was supposed to leave alone: 107 DEAD
// tombstones, 0 compressions across the reporter's 5 sessions). The replay veto
// never needed the user count — the assistant/tool veto carries it.
export const DSH_AUTO_REVIEW_SYSTEM_PREFIX = "You are the final authorization reviewer for exactly one pending tool call";

// #6104: dsh versions its REVIEW_POLICY by PREFIXING it with a banner line
// (`REVIEW_POLICY` on 0.2.2-rc.1), so a first-line pin silently misses the
// whole review traffic on any host build that adds one more line above the
// sentence. The pin stays version-pinned to the SENTENCE; only its position is
// read tolerantly — the first few lines of the system carrier, never the whole
// prompt (a policy QUOTED deep inside some other agent's prompt must not
// identify a review call; the reporter's own #6104 body shows nothing else in
// the request can rescue the match, so a miss here runs the review through the
// full pipeline and tombstones its refs as DEAD).
const DSH_AUTO_REVIEW_HEAD_LINES = 5;

/** The pinned reviewer sentence on any line of the system carrier's head. */
function isDshAutoReviewPolicy(text: string): boolean {
    const lines = text.split("\n", DSH_AUTO_REVIEW_HEAD_LINES);
    return lines.some((line) => line.trimStart().startsWith(DSH_AUTO_REVIEW_SYSTEM_PREFIX));
}

export function isDshAutoReviewRequest(protocol: string | null, parsed: unknown): boolean {
    if (protocol === null || !parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    // Same no-tools veto as isSideRequest/isDshTitleRequest: any action surface
    // marks an agent turn, not the reviewer's one-shot call.
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    // The fixed reviewer policy on ANY wire's system carrier (top-level system,
    // instructions, systemInstruction.parts, or a role:system entry in
    // messages[]/input[]) — systemCarrierTexts reads them all (#3149 lesson).
    if (!systemCarrierTexts(p).some(isDshAutoReviewPolicy)) return false;
    const entries = protocol === "responses" ? p.input : protocol === "google" ? p.contents : p.messages;
    if (!Array.isArray(entries)) return false;
    let users = 0;
    let userHasContent = false;
    for (const entry of entries) {
        if (entry === null || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const role = rec.role;
        if (role === "system" || role === "developer") continue;
        // Responses-side typed items that are not plain messages (reasoning,
        // function_call, …) can only appear in a real model round-trip.
        if (role !== "user") return false;
        if (rec.type !== undefined && rec.type !== "message") return false;
        users += 1;
        const c = rec.content ?? rec.parts;
        if (typeof c === "string") {
            if (c.length > 0) userHasContent = true;
        } else if (Array.isArray(c) && c.length > 0) {
            userHasContent = true;
        }
    }
    // ONE or MORE non-system messages with content: the freshly-flattened
    // review snapshot (#4438) or its history-replaying form (#6104). The replay
    // veto is the loop above — any assistant/tool turn returns false — so a real
    // history resend can never reach this line, whatever its user count.
    return users >= 1 && userHasContent;
}
/** #5687 follow-up: a sidecar never carries a durable-state marker. dsh injects
 *  its durable payloads (skills, workspace instructions, MCP catalog, runtime
 *  context, image typing, job notices) into the FIRST main turn's user blob. A
 *  tool-less single-user body carrying one of those markers is therefore a MAIN
 *  turn whose assistant surface happens to be empty — routing it to the verbatim
 *  side lane skips the kernel, so the classifier can never stamp the carrier's
 *  BLOCKED ref (#2419/#2446/#2447/#2481) and the wire-byte contracts of
 *  #2817/#5403 reset. Genuine sidecars (title / enhance / translate /
 *  auto-review) carry the host's own prompt and no marker, so they keep the
 *  side lane. */
function carriesDurableState(text: string): boolean {
    for (const marker of dshCarrierRawMarkers) if (text.indexOf(marker) >= 0) return true;
    return false;
}

/** #5687 follow-up (call-site narrowing): a utility sidecar pins a TINY fixed
 *  output budget (host presets: prompt-enhance 4096). Agent main turns either
 *  omit the field (openai wire) or size it from their conversation, so
 *  `isDshSingleShotSidecar` alone over-matches the FIRST unstyled main turn. */
const SINGLE_SHOT_SIDECAR_MAX_BUDGET = 8192;
export function hasSingleShotBudget(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    const budget = p.max_tokens ?? p.max_completion_tokens ?? p.max_output_tokens;
    return typeof budget === "number" && budget > 0 && budget <= SINGLE_SHOT_SIDECAR_MAX_BUDGET;
}

// #5656/#5584: dsh's per-feature sidecar pins above (title #2503, auto-review
// #4438) are whack-a-mole — every NEW one-shot sidecar dsh ships around the
// main conversation (prompt-enhance in #5656: "请重写以下提示词…" rewrites the
// user's input before sending) arrives under the SAME conversation id, with
// its OWN system prompt, no tools, one user blob — and misses every pinned
// prefix. If it fires before the first main turn it CLAIMS the raw-key anchor
// (first-seen-instructions semantics), exiling the real conversation onto
// `<id>|sub:<fp>` for the session lifetime: the host-stamped management calls
// (compress / acp_status) resolve the bare id, see the 1-message ghost, never
// match a ref, trip the circuit breaker — compression is permanently dead and
// the context grows unbounded (the session-drift explosion family; 11 of 13
// sessions on the reporter's machine, feeding #5671's terminal 7.3×-window
// deaths). This is the STRUCTURAL close: the two things a one-shot sidecar can
// never fake, per #546 ("a non-empty tools array marks an agent MAIN turn") and
// #4438's replay veto — NO action surface (tools absent/empty; dsh's own
// request builder emits no tools key only when the resolved tool set is
// empty, agent-loop buildRequest) and a single-shot body (exactly ONE
// non-system message with content, no assistant/tool turn anywhere). System
// text is deliberately NOT pinned: the next sidecar must not reopen the hole.
// A non-empty system carrier is REQUIRED so the kernel's empty-instructions
// path (aux calls riding the main session through the full pipeline, pinned in
// tests/dsh-persona-fingerprint.test.ts phase 6) keeps its contract.
// Residual, accepted (narrowed by #5687 follow-up): a tool-less MAIN turn 1
// that ALSO passes the call-site budget screen (small pinned output,
// hasSingleShotBudget) and carries no durable-state marker still rides the
// verbatim side lane for that one turn; turn 2+ replays history and rejoins
// the full pipeline. The caller must gate on the dsh lane
// (evidence-per-client discipline, cf. isDshTitleRequest).
export function isDshSingleShotSidecar(protocol: string | null, parsed: unknown): boolean {
    if (protocol === null || !parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    // Same no-tools veto as isSideRequest/isDshTitleRequest/isDshAutoReviewRequest.
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    // A sidecar carries its own persona; an empty system is the kernel's
    // empty-instructions path, not this gate's business.
    if (!systemCarrierTexts(p).some((t) => t.trim().length > 0)) return false;
    const entries = protocol === "responses" ? p.input : protocol === "google" ? p.contents : p.messages;
    if (!Array.isArray(entries)) return false;
    let users = 0;
    let userHasContent = false;
    for (const entry of entries) {
        if (entry === null || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const role = rec.role;
        if (role === "system" || role === "developer") continue;
        // Responses-side typed items that are not plain messages (reasoning,
        // function_call, …) can only appear in a real model round-trip.
        if (role !== "user") return false;
        if (rec.type !== undefined && rec.type !== "message") return false;
        users += 1;
        const c = rec.content ?? rec.parts;
        if (typeof c === "string") {
            if (c.length > 0) userHasContent = true;
            // #5687 follow-up: a durable-state marker means this is a MAIN turn's
            // injected context, never a utility sidecar.
            if (carriesDurableState(c)) return false;
        } else if (Array.isArray(c) && c.length > 0) {
            userHasContent = true;
            for (const part of c) {
                if (part === null || typeof part !== "object") continue;
                const text = (part as { text?: unknown }).text;
                if (typeof text === "string" && carriesDurableState(text)) return false;
            }
        }
    }
    return users === 1 && userHasContent;
}

// #5135: Claude Code's session-title sidecar (terminal CLI, proxy mode — no
// x-bili-plugin stamp). It fires at session start UNDER THE SAME
// x-claude-code-session-id as the first main turn, ~1ms ahead of it. Field
// shape (0.1.209, three machines): a single user message wrapping the first
// prompt in \x3csession\x3e…\x3c/session\x3e, no tools, an output budget past
// the <=200 heuristic, and its OWN system prompt — so pre-fix it entered the
// #4774 order resolver on the virgin id and CLAIMED the raw key as kernel
// anchor; the main turn then arrived tagChanged and history-disjoint and
// forked onto a |sub:<fp> lane for the session lifetime (#2156 form: side
// requests must never claim the anchor). A main turn can never match: it
// carries a tools surface and multi-turn history; the one-entry bar rejects
// every history-replaying request. The caller must gate on
// claudeAnthropicPersonaOrderApplies (evidence-per-client discipline): the
// wrapper alone is not client proof.
export const CLAUDE_CODE_TITLE_SESSION_TAG = "\x3csession\x3e";

export function isClaudeCodeTitleRequest(protocol: string | null, parsed: unknown): boolean {
    if (protocol === null || !parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    // Same no-tools veto as isSideRequest/isDshTitleRequest/isDshAutoReviewRequest.
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    const entries = protocol === "responses" ? p.input : protocol === "google" ? p.contents : p.messages;
    // Exactly ONE entry total: on the anthropic wire the system rides top-level,
    // so any extra messages[] row (a role:system entry included) is a replayed
    // history, not the one-shot title call.
    if (!Array.isArray(entries) || entries.length !== 1) return false;
    const entry = entries[0];
    if (entry === null || typeof entry !== "object") return false;
    const rec = entry as Record<string, unknown>;
    if (rec.role !== "user") return false;
    if (rec.type !== undefined && rec.type !== "message") return false;
    const c = rec.content ?? rec.parts;
    let text = "";
    if (typeof c === "string") {
        text = c;
    } else if (Array.isArray(c)) {
        for (const b of c) {
            if (b !== null && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string") {
                text += (b as Record<string, unknown>).text as string;
            }
        }
    }
    return text.trimStart().startsWith(CLAUDE_CODE_TITLE_SESSION_TAG);
}

// #6884 (wire-client legs of the cross-agent session-identity audit; follow-on
// to the pi purpose declaration in #7077): every client on the verbatim
// session-id roster (src/session-id.ts — grok-shell, mcode, goose, CodeBuddy,
// opencode) mints ONE id per logical conversation and per-client source review
// confirmed the lifecycle is healthy (forks/subagents mint fresh ids with a
// parent pointer). The exposure is elsewhere: each fires auxiliary LLM calls
// (titles, compaction, suggestions, memory, naming) UNDER THE SAME id, and
// their body shapes defeat isSideRequest (no tools plus a missing, small or
// large budget), so they would enter the main session's kernel pipeline as
// conversation turns. Each predicate below is a SHAPE only — the caller must
// gate it on the client's own wire signal (its session header / compaction
// header / constant User-Agent), the same trust tier as the roster itself.

// mcode's title sidecar calls the model with EXACTLY ONE tool —
// `submit_session_title` (session-title-model-adapter.ts:17, pinned budget
// TITLE_MAX_TOKENS=1000) — under the main conversation's mvs_ id. A main turn
// never matches: it carries mcode's full tool surface beside the title tool,
// so the length-1 bar rejects every real turn. Name is read proto-
// agnostically (openai `{function:{name}}` and flat `{name}`).
export const MCODE_TITLE_TOOL = "submit_session_title";
export function isMcodeTitleRequest(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object") return false;
    const tools = (parsed as Record<string, unknown>).tools;
    if (!Array.isArray(tools) || tools.length !== 1) return false;
    const t = tools[0];
    if (t === null || typeof t !== "object") return false;
    const o = t as Record<string, unknown>;
    if (o.name === MCODE_TITLE_TOOL) return true;
    const fn = o.function;
    return fn !== null && typeof fn === "object" && (fn as Record<string, unknown>).name === MCODE_TITLE_TOOL;
}

// mcode's prompt suggestion (default ON — fired after every accepted answer)
// and its Goal evaluator send a tool-less, BUDGET-LESS single user message
// reusing the main turn's resolved headers, including x-mavis-session-id
// (prompt-suggestion-service.ts:655-692; the evaluator's 32k budget variant
// keeps the same shape). Budget-less defeats the <=200 rung and no-tools
// defeats the #546 main rung, so isSideRequest can never see them — hence
// this dedicated clause. A real mcode main turn vetoes at every bar: it
// carries the full tool surface, and turn 2+ replays assistant/tool history
// (the role loop below rejects any non-user entry). Residual, accepted (same
// class as #5687): a tool-less FIRST main turn under a zero-tools config rides
// the side lane for that one turn; the next turn replays history and rejoins
// the full pipeline. No system carrier is required (the suggestion sends
// none) — that is the difference from isDshSingleShotSidecar.
export function isMcodeOneShotAuxRequest(protocol: string | null, parsed: unknown): boolean {
    if (protocol === null || !parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    // Same no-tools veto as isSideRequest/isDshTitleRequest: any action surface
    // marks an agent turn.
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    const entries = protocol === "responses" ? p.input : protocol === "google" ? p.contents : p.messages;
    if (!Array.isArray(entries)) return false;
    let users = 0;
    let userHasContent = false;
    for (const entry of entries) {
        if (entry === null || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const role = rec.role;
        if (role === "system" || role === "developer") continue;
        // The replay veto: ANY assistant/tool turn is a history resend, not a
        // one-shot auxiliary call.
        if (role !== "user") return false;
        if (rec.type !== undefined && rec.type !== "message") return false;
        users += 1;
        const c = rec.content ?? rec.parts;
        if (typeof c === "string") {
            if (c.length > 0) userHasContent = true;
        } else if (Array.isArray(c) && c.length > 0) {
            userHasContent = true;
        }
    }
    return users === 1 && userHasContent;
}

// opencode's built-in title agent (on by default) fires CONCURRENTLY with the
// first main turn of every root session, under the root session's OWN id
// (runner/llm.ts:202): a single user message framed by a fixed wire template
// (session/title.ts:37-41), no tools, and NO output budget (kind==="title" →
// options {} — see the #1699 note at the top of this file). The #1699 defense
// covers only PLUGIN installs (x-bili-plugin-agent: title); the caller gates
// this clause on the opencode User-Agent (app.ts:22 — a constant format
// "opencode/<channel>/<version>/<name>", not a plugin signal), so this closes
// the pure-proxy gap. Both frame variants are pinned: the first-turn call and
// the regeneration call (≤8000 chars of history, same framing).
export const OPENCODE_TITLE_FRAME_PREFIXES: readonly string[] = [
    "Here is the first message of the conversation:",
    "Here is the conversation so far:",
];
// opencode 2.x moved the title identity OUT of the fixed user-message frame and
// INTO the system carrier (the e2e fake's /title generator/i is the lenient
// twin; this head-scoped prefix pin is the version-stable production form, cf.
// DSH_TITLE_SYSTEM_PREFIX). The pure-proxy lane carries NO x-bili-plugin-agent
// header, so the shape must be its own evidence — the same discipline as
// isDshTitleRequest, reading the same systemCarrierTexts (#3149 lesson: the
// carrier rides instructions / top-level system / systemInstruction.parts /
// role:system|developer entries depending on the wire). Head-scoped via
// startsWith so a sentence QUOTED deeper inside another prompt cannot identify
// it (#6104 lesson). Undetected, the title call rides the root session's own id
// and rewrites the egress cache anchor (a system-row U) mid-run.
export const OPENCODE_TITLE_SYSTEM_PREFIX = "You are a title generator";
export function isOpencodeTitleRequest(protocol: string | null, parsed: unknown): boolean {
    if (protocol === null || !parsed || typeof parsed !== "object") return false;
    const p = parsed as Record<string, unknown>;
    // No-tools veto (same discipline as every clause above).
    if (Array.isArray(p.tools) && p.tools.length > 0) return false;
    // opencode 2.x: the title carrier IS the identity — no budget bar on this
    // path. The carrier is version-pinned evidence and the caller gates on the
    // opencode User-Agent, so a budgeted variant of the title call is still the
    // title agent's side request, not a main turn.
    if (systemCarrierTexts(p).some((t) => t.trimStart().startsWith(OPENCODE_TITLE_SYSTEM_PREFIX))) return true;
    // opencode 1.x framing path: budget-LESS is part of the pinned shape
    // (kind==="title" sends options {}): a budgeted single-user request is not
    // the title agent's wire form.
    if (outputBudgetField(p) !== null) return false;
    // ONE user entry total: on the chat wires the system prompt rides INSIDE
    // messages[] (so the entry count cannot be the bar — that is the #3149
    // class of bug); any assistant/tool row is a replayed history and vetoes,
    // and a second user entry does too.
    const entries = protocol === "responses" ? p.input : protocol === "google" ? p.contents : p.messages;
    if (!Array.isArray(entries)) return false;
    let userText: string | null = null;
    for (const entry of entries) {
        if (entry === null || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const role = rec.role;
        if (role === "system" || role === "developer") continue;
        if (role !== "user") return false;
        if (rec.type !== undefined && rec.type !== "message") return false;
        if (userText !== null) return false;
        const c = rec.content ?? rec.parts;
        let text = "";
        if (typeof c === "string") {
            text = c;
        } else if (Array.isArray(c)) {
            for (const b of c) {
                if (b !== null && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string") {
                    text += (b as Record<string, unknown>).text as string;
                }
            }
        }
        userText = text;
    }
    if (userText === null) return false;
    const t = userText.trimStart();
    return OPENCODE_TITLE_FRAME_PREFIXES.some((prefix) => t.startsWith(prefix));
}

// #8974: zcode's side-request recognizer. Unlike the shape-driven sidecars
// above, zcode stamps its OWN request-purpose attribution on EVERY model
// request — the x-zcode-query-source header (adapters/src/model/runner-
// attribution.ts: createModelRequestAttributionHeaders emits it from
// statusContext.querySource, gated by /^[A-Za-z0-9_.:-]{1,128}$/u). So the
// caller needs NO separate client gate: the header is zcode's own wire
// signal, the same trust tier as codebuddyCompactionSidecar's x-compaction
// and grokAuxSidecar's x-grok-session-id (#6884: "the same trust tier as
// the roster itself").
//
// Value set: an explicit ALLOWLIST of the three side values the #8974
// evidence pins — NOT a blocklist of main values. A blocklist would demote
// every FUTURE zcode query-source value to the verbatim side lane the moment
// zcode mints one (the a4b44451 vocabulary already carries a dozen values,
// and querySourceForTask mints main-turn labels from task types), silently
// stripping compression from real turns. The allowlist only grows with
// traffic/code evidence (KDD #9 evidence-permitlist discipline).
//  - "session_title": the title sidecar (core/src/runtime/methods/title-
//    generation-sidecar.ts:52 SESSION_TITLE_QUERY_SOURCE, used at
//    session-title.ts:230,240). It shares the MAIN session's x-session-id
//    (title-generation-sidecar.ts:130-137: createRuntimeModel(this, ...)
//    inherits statusContext.sessionId) with maxOutputTokens=min(5000, model
//    max) (auxiliary-model-options.ts) — far above SIDE_REQUEST_MAX_TOKENS,
//    so the budget rung never sees it. This is the #8974 pollution.
//  - "compact": the compaction summarizer (compact-active.ts:298,392,444,482
//    querySource "compact"; the summary request at :402-427) — same shared
//    session id, window-proportional output budget (well above 200).
//  - "web_search_tool": the WebSearch tool's model sub-call
//    (tool/handlers/websearch.ts:123 metadata.querySource; request at
//    :90-107) — same shared session id, auxiliaryModelOptions budget.
// Deliberately NOT gated (known vocabulary at a4b44451, held pending wire
// evidence): goal_summary_title — source-wise it is session_title under a
// different label (goal-summary-title.ts:269 calls the SAME
// generateTitleCandidate sidecar: same createRuntimeModel session inheritance,
// tools:[], host-sized budget), so it would pollute main identically; it stays
// out only until a capture confirms it rides the proxy. Also ungated:
// web_fetch_processing (webfetch-processing.ts:57), project_memory_recall,
// input_prediction, git_commit_message, workspace_generate_text,
// provider_settings_connectivity. "main_turn"/"subagent"/"workflow_child"
// are real agent turns (turn-model-step-usage.ts:55-60 querySourceForTask —
// subagent/workflow turns mint FRESH x-session-ids and ride their own
// sessions); "project_memory_extract" belongs to zcodeMemoryConversation
// (src/session-id.ts:126), which keys it onto its own |aux:zcode-memory:
// lane — complementary, and must stay out of the side lane.
//
// NO #546 no-tools veto here, unlike the shape-driven sidecars above: the
// veto discriminates BODY shapes, and the evidence pins tools on two of the
// three allowlisted values — compact resends the main loop's tool catalog on
// purpose for prefix-cache alignment (compact-active.ts:286-289 comment,
// :422 tools: prepared.request.tools), and the web-search sub-call carries
// its single provider-native search contract (websearch.ts:100
// tools:[createProviderNativeWebSearchContract(input)]; :180-200
// executionMode "providerNative" — the provider executes it, never the
// client). A blanket veto would miss every legitimate compact/web-search
// request. The header value IS the identification, and the main-turn paths
// can never emit an allowlisted value.
const ZCODE_AUX_QUERY_SOURCES: ReadonlySet<string> = new Set([
    "session_title",
    "compact",
    "web_search_tool",
]);

export function isZcodeAuxRequest(headers: Record<string, string | string[] | undefined>): boolean {
    const source = headers["x-zcode-query-source"];
    if (typeof source !== "string") return false;
    return ZCODE_AUX_QUERY_SOURCES.has(source);
}

// #8982: CodeBuddy auxiliary (sidecar) identification via the client's OWN
// categorical declaration — the x-agent-purpose header. CodeBuddy stamps EVERY
// model call with a purpose (resolveAgentPurposeHeader); the values below are
// exactly its AUXILIARY_PURPOSES + compaction-purpose sets (the client's own
// "this is not the main conversation" classification, dist enum W e7/te). The
// main-conversation purposes (conversation / conversation:compact / automation,
// plus the custom_agent:/mod: prefixes) are deliberately NOT listed — they stay
// on the main lane. Same trust tier as zcode's x-zcode-query-source: the header
// value IS the identification, the main-turn paths can never emit an allowlisted
// value.
//
// Why this closes a gap (vs the existing x-compaction clause): CodeBuddy keys
// every request of a session with the SAME X-Conversation-ID (session.id), and
// bili keys its session by that header (identity-codebuddy.ts). The compaction
// request was already caught via x-compaction; the OTHER auxiliary purposes —
// title (conversation_topic), handoff_summary, side_question, view_image,
// memory_*, insights, prompt_hook, suggestion, the classifier/reviewer calls —
// reuse the main conversation id too, so without this clause they land on the
// main session and overwrite its usage/model/snapshot. Per-value evidence:
// verify-closed source analysis of @tencent-ai/codebuddy-code 2.191.3
// (dist/codebuddy-lite-wb.mjs enum W). Subagents are already separated by their
// own X-Conversation-ID + X-Parent-Conversation-ID, so they are not this clause's
// concern.
const CODEBUDDY_AUX_PURPOSES: ReadonlySet<string> = new Set([
    "summary",
    "handoff_summary",
    "webfetch",
    "conversation_topic",
    "memory_selection",
    "insights",
    "prompt_hook",
    "agent_instructions",
    "prompt_suggestion",
    "memory_extraction",
    "auto_mode_classifier",
    "security_reviewer",
    "content_security_reviewer",
    "context_summary_pre_message",
    "side_question",
    "view_image",
    "context_compact",
    "context_summary_max_token",
]);

export function isCodebuddyAuxPurpose(headers: Record<string, string | string[] | undefined>): boolean {
    const purpose = headers["x-agent-purpose"];
    if (typeof purpose !== "string") return false;
    return CODEBUDDY_AUX_PURPOSES.has(purpose);
}

// #9000: header-only auxiliary (sidecar) identification — the client's OWN wire
// headers, the same trust tier as the roster, no body shape. The streaming gate
// (body-stream.ts evaluateStreamCandidate) uses it to keep side traffic out of the
// incremental/discard path BEFORE the body is parsed: the discard fires mid-stream,
// and body-shape sidecar identification is only available after parse — by which
// point the prefix bytes are already gone. Mirrors the header clauses in handle.ts
// (grokAuxSidecar / codebuddyCompactionSidecar / zcodeAuxSidecar); x-bili-plugin
// announcements are excluded separately by the gate. Lane-only headers (claude
// persona-order, x-mavis-session-id, agent-session-id, opencode user-agent) are NOT
// sidecar-specific — they also appear on main turns — so they are deliberately not
// consulted here.
export function isAuxiliarySidecarByHeaders(headers: Record<string, string | string[] | undefined>): boolean {
    const nonEmpty = (name: string): boolean => {
        const v = headers[name];
        if (typeof v === "string") return v.length > 0;
        if (Array.isArray(v)) return v.some((x) => typeof x === "string" && x.length > 0);
        return false;
    };
    // zcode: title / compact / web-search (the client's own categorical declaration).
    if (isZcodeAuxRequest(headers)) return true;
    // grok: every auxiliary path stamps x-grok-session-id WITHOUT x-grok-turn-idx
    // (main turns ALWAYS stamp the turn index — grok's own README:32 contract).
    if (nonEmpty("x-grok-session-id") && !nonEmpty("x-grok-turn-idx")) return true;
    // CodeBuddy: the compaction request itself carries x-compaction (deliberately
    // NOT x-context-compacted, which marks an ordinary post-compaction MAIN turn).
    if (nonEmpty("x-compaction")) return true;
    // CodeBuddy: the client's own auxiliary-purpose declaration (title,
    // summary, side_question, view_image, memory_*, the classifier/reviewer
    // calls). Main-conversation purposes never emit these values, so this is
    // sidecar-specific. (#8982)
    if (isCodebuddyAuxPurpose(headers)) return true;
    return false;
}

function sideHeaderValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
    const v = headers[name];
    const s = typeof v === "string" ? v : Array.isArray(v) ? v[0] : undefined;
    const t = s?.trim();
    return t && t.length > 0 ? t : undefined;
}

function sideNonEmptyHeader(headers: Record<string, string | string[] | undefined>, name: string): boolean {
    const v = headers[name];
    if (typeof v === "string") return v.length > 0;
    if (Array.isArray(v)) return v.some((x) => typeof x === "string" && x.length > 0);
    return false;
}

function sideArrayKeyOf(protocol: WireProtocol | null): "messages" | "input" | "contents" {
    return protocol === "responses" ? "input" : protocol === "google" ? "contents" : "messages";
}

// #9844: the side-request classification ladder as ONE shared predicate.
// handle.ts classifies the full parsed body; the egress-incremental resend
// probe (#9633) arms on a synth whose conversation array is null-marked — every
// entry-reading clause (dsh title / dsh auto-review / dsh single-shot / claude
// title / mcode one-shot / goose single-shot / opencode title / leaked-bili
// artifacts) goes blind on that synth, so the side body armed the probe and
// entered the main kernel pipeline instead of the #388 side passthrough.
// Probe callers pass a lazy `withEntries` (materialized from the scanned
// element spans); the cheap header/tools screen below decides whether the
// elements are ever decoded at all.
interface SideRequestLikeSignals {
    readonly protocol: WireProtocol | null;
    readonly headers: Record<string, string | string[] | undefined>;
    /** Top-level body fields; the conversation array may be nulled (probe synth) or the real array. */
    readonly parsed: unknown;
    /** Conversation element count; defaults to the conversation array length. */
    readonly elementCount?: number;
    /** Returns parsed with the conversation array materialized; defaults to parsed. */
    readonly withEntries?: () => Record<string, unknown>;
    readonly rawBody?: Buffer;
    readonly countTokens?: boolean;
    readonly responsesCompact?: boolean;
    /** #9844 B: the lane phase's dsh sticky-binding leg (session.metadata.pluginAgent
     *  === "dsh") for a request arriving without the live x-bili-plugin header.
     *  Lazy — called only after a dsh review / single-shot shape already matched
     *  (the probe runs before session resolution). */
    readonly stickyDsh?: () => boolean;
    /** Body system text the probe already decoded (the synth nulls the
     *  conversation array, so systemCarrierTexts cannot see a messages[0] system). */
    readonly systemText?: string;
}

export function isSideRequestLike(s: SideRequestLikeSignals): boolean {
    const { protocol, headers } = s;
    if (s.countTokens || s.responsesCompact || protocol === null) return false;
    const body = s.parsed !== null && typeof s.parsed === "object" && !Array.isArray(s.parsed)
        ? s.parsed as Record<string, unknown>
        : {};
    const pluginAgent = sideHeaderValue(headers, "x-bili-plugin");
    const sideAgent = pluginAgent !== undefined ? sideHeaderValue(headers, "x-bili-plugin-agent") : undefined;
    const rawDeclaredPurpose = pluginAgent !== undefined ? sideHeaderValue(headers, "x-bili-plugin-purpose") : undefined;
    const declaredPurpose = rawDeclaredPurpose === "conversation" ? undefined : rawDeclaredPurpose;
    const declaredPiMainTurn = rawDeclaredPurpose === "conversation" && pluginAgent === "pi";

    const arrayKey = sideArrayKeyOf(protocol);
    const rawEntries = body[arrayKey];
    const elementCount = s.elementCount ?? (Array.isArray(rawEntries) ? rawEntries.length : 0);
    const cheap: Record<string, unknown> = Array.isArray(rawEntries)
        ? body
        : { ...body, [arrayKey]: new Array(elementCount) };

    const grokAuxSidecar = sideNonEmptyHeader(headers, "x-grok-session-id")
        && !sideNonEmptyHeader(headers, "x-grok-turn-idx");
    const mcodeLane = sideNonEmptyHeader(headers, "x-mavis-session-id");
    const gooseLane = sideNonEmptyHeader(headers, "agent-session-id");
    const codebuddyCompactionSidecar = sideNonEmptyHeader(headers, "x-compaction");
    const codebuddyAuxSidecar = isCodebuddyAuxPurpose(headers);
    const zcodeAuxSidecar = isZcodeAuxRequest(headers);
    const opencodeLane = typeof headers["user-agent"] === "string" && headers["user-agent"].startsWith("opencode/");
    const claudeLane = claudeAnthropicPersonaOrderApplies(headers);

    if (isSideRequest(cheap, declaredPiMainTurn ? "main" : sideAgent, declaredPurpose)) return true;
    if (mcodeLane && isMcodeTitleRequest(cheap)) return true;
    if (grokAuxSidecar || codebuddyCompactionSidecar || codebuddyAuxSidecar || zcodeAuxSidecar) return true;

    const toolsPresent = Array.isArray(cheap.tools) && cheap.tools.length > 0;
    const ccTitleCandidate = sideAgent !== "main" && claudeLane && elementCount === 1;
    const dshCandidate = pluginAgent === "dsh" && sideAgent !== "main";
    // #9844 B: mirror of the lane phase's sticky dsh leg — an unstamped review /
    // single-shot on a sticky dsh session (no title: the lane's title clause is
    // live-header-only). Cheap shape screen first; stickyDsh() is consulted only
    // once the full-body shape matched.
    const stickyDshCandidate = !dshCandidate && sideAgent !== "main" && !toolsPresent
        && s.stickyDsh !== undefined
        && (hasSingleShotBudget(cheap)
            || systemCarrierTexts(cheap).some(isDshAutoReviewPolicy)
            || (s.systemText !== undefined && isDshAutoReviewPolicy(s.systemText)));
    const leakedCandidate = pluginAgent !== undefined && sideAgent !== "main"
        && headers["x-bili-ws-lane"] === undefined
        && hasLeakedBiliToolsOnly(cheap);
    const needEntries = ccTitleCandidate || leakedCandidate
        || (!toolsPresent && (dshCandidate || stickyDshCandidate || mcodeLane || gooseLane || opencodeLane));
    if (!needEntries) return false;
    const full = s.withEntries !== undefined ? s.withEntries() : body;
    if (ccTitleCandidate && isClaudeCodeTitleRequest(protocol, full)) return true;
    if (dshCandidate && (isDshTitleRequest(full) || isDshAutoReviewRequest(protocol, full)
        || (hasSingleShotBudget(cheap) && isDshSingleShotSidecar(protocol, full)))) return true;
    if (stickyDshCandidate && (isDshAutoReviewRequest(protocol, full)
        || (hasSingleShotBudget(cheap) && isDshSingleShotSidecar(protocol, full)))
        && s.stickyDsh!()) return true;
    if (mcodeLane && isMcodeOneShotAuxRequest(protocol, full)) return true;
    if (gooseLane && isDshSingleShotSidecar(protocol, full)) return true;
    if (opencodeLane && isOpencodeTitleRequest(protocol, full)) return true;
    if (leakedCandidate && detectAcpArtifacts(s.rawBody ?? Buffer.alloc(0), full) === null) return true;
    return false;
}

// #2170 measure 1: the two lane gates extracted from src/server.ts so they have
// ONE home and an exhaustive truth-table test. They are PURE — the two effects
// that guard demotion (detectAcpArtifacts' full-history re-encode and the
// stripLeakedBiliTools mutation) stay in the caller and MUST stay lazily
// evaluated after demoteGate (never hoisted — see the sideRequestLike note in
// src/server.ts: the artifact scan may only run for the all-bili subset).
export interface DemoteGateSignals {
    countTokens: boolean;
    responsesCompact: boolean;
    protocol: WireProtocol | null;
    pluginMode: boolean;
    requestAgent: string | undefined;
    wsLaneEnvelope: boolean;
    publicForkPrefix: boolean;
}
// Heuristic demotion eligibility — every conjunct is cheap (no request-body
// scan). `publicForkPrefix` deliberately vetoes: a public-fork child's EARLY
// mainline turns (raw inherited prefix, no artifacts yet, no agent header)
// false-positive the leak-shape heuristic; once anchored, the fork's side
// requests enter the lane via `sideIntent` instead (which resolves without
// any fork input — the #2164 fix).
export function demoteGate(s: DemoteGateSignals): boolean {
    return !s.countTokens && !s.responsesCompact && s.protocol !== null && s.pluginMode
        && s.requestAgent !== "main" && !s.wsLaneEnvelope && !s.publicForkPrefix;
}

export interface SideLaneSignals {
    countTokens: boolean;
    responsesCompact: boolean;
    protocol: WireProtocol | null;
    // stripLeakedBiliTools() ran and stripped (only ever true when demoteGate
    // held and detectAcpArtifacts returned null — the caller's short-circuit).
    stripApplied: boolean;
    sideIntent: boolean;
    requestAgent: string | undefined;
    // #2500: caller-supplied label for a structurally identified side request
    // (the max_tokens<=200 fallback string below cannot describe it).
    sideLabel?: string;
}
export type SideLaneDecision = { lane: "side" | "main"; demoted: boolean; reason: string };
// The #388 lane decision. `demoted` ⊆ `lane === "side"`. No fork input can
// reach here: intent-certain side requests ride the lane under a fork receipt
// (#2164) — that property is structural (there is no fork field to consult).
export function resolveSideLane(s: SideLaneSignals): SideLaneDecision {
    if (s.countTokens || s.responsesCompact || s.protocol === null) {
        return { lane: "main", demoted: false, reason: "not a model turn" };
    }
    if (s.stripApplied) {
        return { lane: "side", demoted: true, reason: "leaked bili tools stripped (#1897)" };
    }
    if (s.sideIntent) {
        const reason = s.sideLabel ?? (s.requestAgent !== undefined ? `agent=${s.requestAgent}` : `max_tokens<=${SIDE_REQUEST_MAX_TOKENS}`);
        return { lane: "side", demoted: false, reason };
    }
    return { lane: "main", demoted: false, reason: "main turn" };
}

// #1897: hosts like omp register bili's ACP tools as first-class extension tools
// and include them in EVERY model request — including side requests (title-gen),
// which carry no host action tools of their own. The title request defeats both
// existing signals at once: omp titles with max_tokens=1024 (> the budget gate)
// AND the leaked bili tools make the #546 "non-empty tools = main turn" rule fire,
// so the title payload rides processTurn under the main session id (refs/usage
// pollution + ~4K of billed tool tokens per session start). Structural signal: a
// request whose ENTIRE tools array is bili's own context-management set has no
// action surface — it is a side request with leaked bili tools, not an agent turn
// (an agent turn needs a world to act in). Renamed opt-in tools (absorb.toolName)
// stay out of the set on purpose: only the kernel-fixed names are
// guaranteed bili-owned, and any host tool vetoes the demotion.
export const BILI_TOOL_NAMES: ReadonlySet<string> = new Set([
    ...ACP_TOOL_NAMES,
    // #5765: block ops are opt-in but kernel-fixed (no rename surface) —
    // bili-owned names, so they count toward the "entire array is bili's set"
    // structural signal like the other kernel-fixed ACP names.
    ...BLOCK_OP_TOOL_NAMES,
    ABSORB_TOOL_NAME,
    RULE_TOOL_NAME,
    READ_ORIGINAL_IMAGE_TOOL_NAME,
]);

/** Tool names declared by `parsed.tools`, proto-agnostically. null when the
 *  array is absent/empty or any entry is unparseable (a veto, not an error):
 *  openai `{type:"function",function:{name}}`, responses/anthropic `{name}`,
 *  google `{functionDeclarations:[{name}]}` (one entry may declare many). */
function biliToolNamesIn(parsed: Record<string, unknown>): string[] | null {
    const tools = parsed.tools;
    if (!Array.isArray(tools) || tools.length === 0) return null;
    const names: string[] = [];
    for (const t of tools) {
        if (!t || typeof t !== "object") return null;
        const o = t as Record<string, unknown>;
        const decls = o.functionDeclarations;
        if (Array.isArray(decls)) {
            for (const d of decls) {
                if (!d || typeof d !== "object" || typeof (d as Record<string, unknown>).name !== "string") return null;
                names.push((d as Record<string, unknown>).name as string);
            }
            continue;
        }
        let name = o.name;
        if (typeof name !== "string") {
            const fn = o.function;
            if (fn && typeof fn === "object" && typeof (fn as Record<string, unknown>).name === "string") name = (fn as Record<string, unknown>).name;
        }
        if (typeof name !== "string") return null;
        names.push(name);
    }
    return names;
}

/** #1897: true when `parsed` carries ONLY bili's own tools (no host action
 *  surface) — the caller must route the request through the side passthrough.
 *  On a match the leaked `tools` key is deleted, restoring the pre-bili wire
 *  shape upstream expects for a tool-less utility call. Any host tool,
 *  unparseable entry, or missing/empty tools leaves the body untouched. A
 *  STARVED output budget (<= SIDE_REQUEST_MAX_TOKENS) also vetoes: per #546 a
 *  starved tool-carrying request is the death-spiral rescue path —
 *  restoreOutputBudget must run so the model regains the output room to emit
 *  compress — so such requests stay main turns even when every tool is bili's. */
/** #2156: READ-ONLY structural twin of stripLeakedBiliTools — same verdict,
 *  no mutation. Lets callers (the persona-lane bypass in server.ts) ask
 *  "would this request be demoted via #1897?" before any decision point that
 *  must not pay the mutation or re-run the check. */
export function hasLeakedBiliToolsOnly(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const p = parsed as Record<string, unknown>;
    const names = biliToolNamesIn(p);
    if (names === null || !names.every((n) => BILI_TOOL_NAMES.has(n))) return false;
    const field = outputBudgetField(p);
    if (field) {
        const raw = readOutputBudget(p, field);
        if (typeof raw === "number" && raw > 0 && raw <= SIDE_REQUEST_MAX_TOKENS) return false;
    }
    return true;
}

export function stripLeakedBiliTools(parsed: unknown): boolean {
    if (!hasLeakedBiliToolsOnly(parsed)) return false;
    delete (parsed as Record<string, unknown>).tools;
    return true;
}

// #3071: absolute capability floor for the output budget when NO source knows a
// ceiling for the model. The client's raw-history-derived budget decays unbounded
// (…, 3071, 2061, 252, <=200); "last non-starved wins" then pins the session at a
// death rattle with NO lower bound, and a fresh fork child inherits that rattle and
// forwards it verbatim (max_tokens=1 out the door). Floor the forwarded budget at
// this minimum so a ceiling-less model can never truncate every reply below the
// point where the model can even emit a compress call or short visible text. It is
// a LOWER bound only — a healthy client value above it passes through untouched.
// #3406: the floor applies ONLY when the session has no FUNCTIONAL bound of
// its own (born-starved / fork-inherited rattle, or a high-water below
// OUTPUT_HIGH_WATER_TRUST_MIN). A high-water at/above the trust line is the
// session's own proven budget — the healthy branch forwarded it verbatim and the
// provider accepted it at full value — so it is an explicit smaller legal bound:
// raising it to this floor trades a degraded-but-working session for a hard 400
// on any provider whose maxOutputTokens cap sits below 32K.
// Magnitude is 32K, not 8K (#3071 follow-up, owner decision 2026-10-15): a ceiling-less
// model generally sustains >=32K of output, while 8K is consumed by a single modest
// thinking block before any visible text survives, so 8K left the problem unfixed.
// Flat (not window-relative): restoreOutputBudget runs BEFORE the window is resolved
// at its call site, and both the downstream #453 clamp and the output-headroom
// reservation (which self-caps at 25% of window) bound the result by real headroom
// regardless of this floor.
export const OUTPUT_RESTORE_ABSOLUTE_FLOOR = 32768;

// #3406: a recorded high-water is trusted as the restore target (never raised
// to the absolute floor) only when it is a FUNCTIONAL budget — at or above the
// same capability line the #453 downstream clamp already enforces
// (OUTPUT_CLAMP_MIN_OUTPUT, src/server/budget.ts: "capability floor for the
// clamped budget", #3071/#2490) and the same magnitude a real host ships as a
// deliberate preset (dsh bundle 4096, "a ceiling against runaway output"). A
// high-water below it is the observed #3071 death-rattle zone (decay chains
// …, 2061, 252): too small to emit a compress call or visible text, so it is
// NOT treated as a legal bound and the floor still overrides it.
const OUTPUT_HIGH_WATER_TRUST_MIN = 4096;

// #1840/#3071: one-shot "restore has no ceiling" warnings, keyed by SESSION+MODEL.
// #1840 keyed them by MODEL alone, but the degradation is SESSION-scoped: the
// session actually being starved got no warn because another session hit the same
// ceiling-less model first (#3071 path 2a). Keying by session+model gives each
// affected session exactly one WARN naming itself while staying bounded (the cap
// limits the set size, not the turn count).
const warnedNoOutputCeiling = new Set<string>();
const WARNED_NO_OUTPUT_CEILING_CAP = 4096;
function noteNoOutputCeilingWarning(sessionId: string, model: string): boolean {
    const key = `${sessionId}|${model}`;
    if (warnedNoOutputCeiling.has(key)) return false;
    if (warnedNoOutputCeiling.size >= WARNED_NO_OUTPUT_CEILING_CAP) warnedNoOutputCeiling.clear();
    warnedNoOutputCeiling.add(key);
    return true;
}
export function _resetNoOutputCeilingWarningsForTest(): void {
    warnedNoOutputCeiling.clear();
}
function noCeilingWarnText(sessionId: string, model: string, from: number, to: number): string {
    return `[${sessionId}] output-budget restore has NO known output ceiling for model=${model} (raised ${from} -> ${to}) — the target was the client's own raw-history estimate, which decays unbounded; while it stays pathologically small every turn truncates at max-tokens. Declare the model's max output in the bili config (providers.<url>.models."${model}".output) or have the client report it to floor the restore higher (#1840/#3071)`;
}

// #3438: one-shot per SESSION+MODEL warn for the UNRESCUABLE dsh-lane mid-band —
// a tool-carrying budget above the <=200 starve gate with NO known output ceiling
// cannot be told apart from a deliberate cap, so it forwards verbatim; this warn
// gives the previously silent high-water branch observability without spamming.
const warnedDshMidBandNoCeiling = new Set<string>();
function noteDshMidBandNoCeilingWarning(sessionId: string, model: string): boolean {
    const key = `${sessionId}|${model}`;
    if (warnedDshMidBandNoCeiling.has(key)) return false;
    if (warnedDshMidBandNoCeiling.size >= WARNED_NO_OUTPUT_CEILING_CAP) warnedDshMidBandNoCeiling.clear();
    warnedDshMidBandNoCeiling.add(key);
    return true;
}
export function _resetDshMidBandWarningsForTest(): void {
    warnedDshMidBandNoCeiling.clear();
}

// #2904: the no-ceiling degraded state surfaced by the /acp panel, the
// /__bili/plugin/status?conversationId= JSON and the web session page while it holds. #1840's
// once-per-model log warn is invisible to GUI hosts (stderr swallowed), so the
// pinning this issue reports has no user-reachable signal; this record is that
// signal, cleared as soon as a ceiling appears or the client's own estimate
// recovers. Single slot: only the most recently starved ceiling-less model is
// tracked (a session realistically pins on its CURRENT model).
interface OutputBudgetDegradedState { model: string; value: number; ts: number }
function clearNoCeilingDegraded(session: { metadata: Record<string, unknown> }, model: string): void {
    const cur = session.metadata.outputBudgetDegraded as OutputBudgetDegradedState | undefined;
    if (cur !== undefined && cur.model === model) delete session.metadata.outputBudgetDegraded;
}

/** #546: clients that derive the output budget from their RAW (uncompressed)
 *  history drive it down to <=200 tokens on long sessions, then truncate every
 *  reply mid-thought — the model cannot even emit a compress tool call, so the
 *  loop can never rescue the session. The proxy's compressed view still fits
 *  the window, so remember the healthy budget per session (last non-starved
 *  value wins) and restore it on tool-carrying main requests whose budget has
 *  starved. Mutates `parsed` in place BEFORE prepare() serializes it.
 *  #1665/#1840: the remembered water mark can itself be pathologically low — a
 *  client that sizes its budget from RAW history decays through small positive
 *  values (…, 680, 234) before starving at <=200, so "last non-starved wins"
 *  ends holding a death rattle; a session first opened into bili with an
 *  already-oversized history never seeds anything at all. Floor the restore
 *  target at the best-known OUTPUT ceiling for the model (`outputCeiling`,
 *  resolved by the caller through the same source chain as the output-headroom
 *  fallback — #1840 widened the #1665 operator-declared-only floor to
 *  runtime-info / launcher / registry sources) so a broken client cannot pin
 *  the session at a few hundred tokens forever. The #453 clamp downstream
 *  still bounds the result by real window headroom. A ceiling at/below the
 *  side-request threshold is not usable; a water mark ABOVE the ceiling no
 *  longer wins (#3833): it is a stale cross-model artifact — the restore is
 *  clamped down to the ceiling and the over-bound water corrected in place.
 *  #3071/#3406: when NO source knows a ceiling, a starved request is floored
 *  at OUTPUT_RESTORE_ABSOLUTE_FLOOR unless the session's recorded high-water is
 *  a functional budget (>= OUTPUT_HIGH_WATER_TRUST_MIN) — a fresh/forked
 *  session with no high-water and a decayed death-rattle high-water both keep
 *  the floor (#3071), while a proven working high-water is restored to AS-IS
 *  and never raised above (#3406): it is the budget the provider already
 *  accepted at full value, and raising it to the 32K floor hard-rejects on
 *  providers that cap maxOutputTokens below 32K (availability over ideology,
 *  #3128). A non-starved value is always trusted and recorded verbatim as the
 *  high-water. The no-ceiling condition warns once per SESSION+model (the
 *  degradation is session-scoped).
 *  #3438: on lanes whose host stamps the model-declared maxTokens onto every
 *  main turn by contract (`dshLane` — the dsh host's pi-ai buildBaseOptions
 *  default), a tool-carrying budget BELOW the known ceiling is a raw-history
 *  collapse, not intent: the client's estimator sees zero real usage on
 *  replayed history and falls back to chars/4 over the unfolded history, which
 *  shrinks toward zero as the raw history approaches the window. Such mid-band
 *  values (above the <=200 starve gate) are treated as starved too — restored
 *  through the same target logic — and are NEVER recorded as the high-water
 *  (they are collapse evidence, not proven health). With NO known ceiling the
 *  lane cannot judge collapse from intent: the value forwards verbatim but
 *  warns once per SESSION+model so the operator can declare the model's output
 *  cap to arm the rescue.
 *  #2904 follow-up: the opencode plugin lane (`opencodeLane`) collapses the same
 *  way — its V2 host stamps limit.output (= the ceiling) on a healthy turn and
 *  decays the budget only via a window-minus-raw-history subtraction down to a
 *  1024 floor. But the decay is GRADUAL, so a below-ceiling value is collapse
 *  ONLY once it has ALSO fallen under OUTPUT_HIGH_WATER_TRUST_MIN; above that
 *  line a deliberate cap (opencode V1's static 32000) is intent and passes
 *  through. A thinking model handed the 1024 floor spends it all on reasoning,
 *  emits zero visible text / tool calls, ends length, and the degenerate-turn
 *  retry (#732/#821) inherits the same starved budget and loops forever — so the
 *  collapse must be restored to a usable budget here, letting the model emit a
 *  compress call or visible text. Other lanes keep the old behavior byte-exact —
 *  a deliberately small budget elsewhere is intent, not collapse. */
export function restoreOutputBudget(
    parsed: unknown,
    session: { id: string; metadata: Record<string, unknown> },
    log: (level: string, msg: string) => void,
    outputCeiling?: number,
    /** #3438: true when this lane's host stamps the model-declared maxTokens onto every main turn by contract (dsh/pi-ai buildBaseOptions default) — see the doc above. */
    dshLane?: boolean,
    /** #2904 follow-up: true when this is the opencode plugin lane (x-bili-plugin: opencode). Its V2 host stamps limit.output when healthy and decays the budget only via a window-minus-raw-history subtraction, so a below-ceiling budget that has ALSO fallen under the trust line is a raw-history collapse, not intent — see the doc above. */
    opencodeLane?: boolean,
): void {
    const field = outputBudgetField(parsed);
    if (!field) return;
    const p = parsed as Record<string, unknown>;
    const value = readOutputBudget(p, field);
    if (value === undefined) return;
    const modelName = typeof p.model === "string" && p.model.length > 0 ? p.model : "?";
    // A usable ceiling is known from some source (runtime-info / launcher /
    // configured route / registry); a value at/below the side threshold is not usable.
    const ceiling = typeof outputCeiling === "number" && outputCeiling > SIDE_REQUEST_MAX_TOKENS ? outputCeiling : undefined;
    // #3438: on the dsh lane a below-ceiling tool-carrying budget IS the collapse
    // signature (see the doc above) — it must not pass through as "healthy", and
    // it must not seed the high-water as if it were proven health.
    // #2904 follow-up: the opencode plugin lane collapses the same way, but its
    // budget decays GRADUALLY (window − raw-history estimate) down to a 1024 floor
    // instead of snapping straight below the ceiling. A healthy opencode turn
    // stamps limit.output (= the ceiling); only the raw-history subtraction pulls
    // it down. So a below-ceiling budget is collapse ONLY once it has also fallen
    // under the trust line (OUTPUT_HIGH_WATER_TRUST_MIN) — above that line a
    // deliberate cap (e.g. opencode V1's static 32000) must still pass through.
    const collapsed = ceiling !== undefined && value < ceiling && (
        dshLane === true ||
        (opencodeLane === true && value < OUTPUT_HIGH_WATER_TRUST_MIN)
    );
    if (value > SIDE_REQUEST_MAX_TOKENS && !collapsed) {
        session.metadata.outputBudgetHighWater = value;
        // #2904: a healthy (non-starved) budget means the client's own estimate
        // recovered — the active no-ceiling pin for THIS model is gone, so drop
        // its marker (other models' markers are untouched).
        clearNoCeilingDegraded(session, modelName);
        // #3438: dsh-lane mid-band with NO known ceiling — bili cannot judge
        // collapse from intent here, so forward verbatim but surface the gap once.
        if (dshLane === true && ceiling === undefined && Array.isArray(p.tools) && p.tools.length > 0 && noteDshMidBandNoCeilingWarning(session.id, modelName)) {
            log("warn", `[${session.id}] dsh-lane main request carries output budget ${value} with NO known output ceiling for model=${modelName} — cannot tell a raw-history collapse from deliberate intent, forwarding verbatim; declare the model's max output (providers.<url>.models."${modelName}".output) to arm the mid-band collapse rescue (#3438)`);
        }
        return;
    }
    // Starved or #3438-collapsed main request (budget + tools present). A side
    // request (no tools) never reaches here — restoring it would break its side status.
    if (!Array.isArray(p.tools) || p.tools.length === 0) return;
    const highWaterRaw = session.metadata.outputBudgetHighWater;
    const highWater = typeof highWaterRaw === "number" && highWaterRaw > SIDE_REQUEST_MAX_TOKENS ? highWaterRaw : undefined;
    let target = highWater;
    if (ceiling !== undefined) {
        // #3833: the ceiling is a HARD upstream bound on this model's output
        // (glm-5.3 rejects max_tokens above 131072 with 400 code 1210). A
        // cross-model high-water learned from a previous model whose declared
        // ceiling was higher must NOT be restored verbatim into this model's
        // request — clamp the restore target down to the ceiling and correct the
        // over-bound water IN PLACE so every subsequent turn stops replaying it
        // instead of re-poisoning each turn (#3833 root cause 3: the water is a
        // session-level scalar with no model dimension). A water at/below the
        // ceiling keeps the pre-existing raise-to-ceiling rescue (#1665/#1840);
        // with no water the ceiling floors the restore (unchanged).
        if (highWater !== undefined && highWater > ceiling) {
            session.metadata.outputBudgetHighWater = ceiling;
            log("warn", `[${session.id}] output budget high-water ${highWater} exceeds ${modelName}'s declared output ceiling ${ceiling} — corrected the session high-water to the ceiling in place so subsequent turns stop replaying the over-bound value (#3833: a cross-model high-water must not outlive its origin model)`);
        }
        target = ceiling;
    } else if (target === undefined || target < OUTPUT_HIGH_WATER_TRUST_MIN) {
        // #3071 path 1 + path 2b: a starved budget with NO usable bound of its
        // own must never leave the proxy verbatim — a fresh fork child inherits
        // the parent's rattle with no high-water, and a death-rattle high-water
        // (below OUTPUT_HIGH_WATER_TRUST_MIN) is itself the poisoned quantity,
        // so both fall to the capability floor.
        // #3406: a high-water AT/ABOVE the trust line is the session's own
        // proven budget — the healthy branch forwarded it verbatim and the
        // provider accepted it at full value — so it is an explicit smaller
        // legal bound. Never raise above it: a provider hard-capping
        // maxOutputTokens below this floor rejects the raised value outright
        // (400), trading a degraded-but-working session for a failing one
        // (availability over ideology, #3128).
        target = OUTPUT_RESTORE_ABSOLUTE_FLOOR;
    }
    if (typeof target === "number") {
        writeOutputBudget(p, field, target);
        const note = ceiling !== undefined
            ? (highWater === undefined
                ? "; no healthy high-water yet — using known output ceiling (#1665/#1840)"
                : (highWater > ceiling
                    ? `; high-water ${highWater} exceeded the ceiling — clamped to it and the water corrected in place (#3833)`
                    : `; high-water ${highWater} below known output ceiling — floored (#1665/#1840)`))
            : (target === highWater
                ? "; no known output ceiling — restored to the session's own recorded budget, never raised above it (#3406)"
                : "; no known output ceiling — floored to the absolute capability minimum (#3071)");
        // #3438: the <=200 starve keeps its original wording; a mid-band
        // collapse names itself so the incident log distinguishes the two entries.
        const origin = collapsed && value > SIDE_REQUEST_MAX_TOKENS
            ? (opencodeLane === true && dshLane !== true
                ? "#2904: opencode-lane raw-history collapse below the trust line"
                : "#3438: dsh-lane mid-band collapse above the <=200 starve gate")
            : "#546: client shrank it from its raw-history estimate";
        log("info", `[${session.id}] output budget restored ${value} -> ${target} (${origin}${note})`);
    }
    // #2904: persist the no-ceiling degraded state for the user-visible surfaces.
    // With the #3071 absolute floor a ceiling-less starve is ALWAYS restored (never
    // forwarded verbatim), so target is always a number in that branch.
    if (ceiling !== undefined) clearNoCeilingDegraded(session, modelName);
    else session.metadata.outputBudgetDegraded = { model: modelName, value: typeof target === "number" ? target : value, ts: Date.now() };
    if (ceiling === undefined && noteNoOutputCeilingWarning(session.id, modelName)) {
        log("warn", noCeilingWarnText(session.id, modelName, value, typeof target === "number" ? target : value));
    }
}

// defaultCountTokens counts CJK per-char but real tokenizers encode CJK at
// ~0.6-0.75 tokens/char, so CJK-heavy raw bodies over-estimate by up to ~1.6x.
// Everywhere else that bias is safe (it only compresses earlier); here it
// would hard-deny a payload that really fits (retryable: false), so tolerate
// 15% over the window — borderline payloads forward, and a real overflow 400
// still teaches the learned limit.
const SIDE_REQUEST_GUARD_TOLERANCE = 1.15;

/** #554: side requests are forwarded VERBATIM (no pipeline, #388), so a payload
 *  over the upstream window is a guaranteed 400 that preflight can never fix
 *  from this path. Block here instead of forwarding: estimate the RAW body
 *  (CJK-aware text + image tokens) against the effective window — the declared
 *  modelContextLimit (#987: no learned window exists anymore) minus the output
 *  reservation on routes that carry one (#4205: decided by the caller via
 *  shouldReserveOutputHeadroom with route+model evidence — the guard stays
 *  pure mechanics and self-reserves once from the UNRESERVED limit it is
 *  handed). blocked=false with limit<=0 means "window unknown — forward as
 *  before". blocked requires estimate >= limit x SIDE_REQUEST_GUARD_TOLERANCE
 *  (estimator bias). */
export function sideRequestGuard(
    parsed: unknown,
    protocol: WireProtocol,
    modelContextLimit: number,
    imageBilling: ResolvedImageBilling = "bytes",
    configuredCap?: number,
    headroomCap: number = 1,
    armedLimit: number = 0,
    /** #1843 L1: pre-resolved image reserve (learned truth when fresh, else the
     *  prior) — replaces the internal billing-based estimate when provided so
     *  the guard sees the same image channel every other gate consumes. */
    imageReserve?: number,
    /** #4205: whether THIS route reserves the output budget from the window —
     *  policy lives at the call site (shouldReserveOutputHeadroom sees route +
     *  model evidence the guard cannot); default false keeps non-reserving
     *  callers byte-identical. */
    reserveHeadroom: boolean = false,
): { blocked: boolean; estimate: number; limit: number } {
    let limit = modelContextLimit;
    // #987: no learned window exists, but a usage-grounded arm left by an
    // overflow 400 (the upstream STATED that size) is live evidence this
    // session cannot exceed it — a side request above it is the same
    // guaranteed 400 (#554 loop). The arm is one-shot memory (a successful
    // turn's usage overwrites it); it never re-centers the declared window.
    if (armedLimit > 0 && (limit <= 0 || armedLimit < limit)) limit = armedLimit;
    const field = outputBudgetField(parsed);
    const maxOut = (field ? readOutputBudget(parsed as Record<string, unknown>, field) : undefined) ?? 0;
    if (reserveHeadroom && limit > 0) limit = reserveOutputHeadroom(limit, maxOut, headroomCap);
    const imageMass = imageReserve ?? imageTokensInParsedBody(protocol, parsed, imageBilling, configuredCap);
    const estimate = estimateRawBodyTokens(parsed) + imageMass;
    return { blocked: limit > 0 && estimate >= limit * SIDE_REQUEST_GUARD_TOLERANCE, estimate, limit };
}
