// Thin agent extension for pi and omp ("内外呼应", issue #1). Loaded by pi
// via the package.json `pi` manifest (dist/agent/pi.js) or by omp via the
// config.yml `extensions:` list (dist/agent/omp.js). pi and omp share the
// ExtensionFactory API shape, so one factory serves both; types below are
// minimal structural declarations — the bundled artifact imports NOTHING
// from the host at runtime (the host duck-types us in).

import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wrapCacheReport, wrapRuleReport } from "../acp-panel.js";
import { packageRootFrom } from "../version.js";
import { onNudgeInjected, type NudgeDebugEvent } from "../nudge-debug.js";
import { createEnvelopeAttach, zipWireEntries, type EnvelopeEntry } from "./envelope-attach.js";
import { awaitNativeProxyOrigin, nativeAttachOrigin } from "./native-bootstrap.js";
import { disposeSubagentSelfReg, selfRegisterForSession, type SubagentSelfRegState } from "./pi-subagent-registry.js";
import { isModelApiUrl, nativeInterceptInstalled } from "./native-intercept.js";
import { wirePiSubagents } from "./pi-subagents.js";
import { wireToolGuardrails } from "./tool-guardrails.js";
import { clearIncrementalProbe, createPrepareDirectSend, INCREMENTAL_TURN_ID_HEADER, noteHostMsgIdHint, INCREMENTAL_TURN_MARKER_HEADER, incrementalEnvelopeConversationId, incrementalWireHash, noteIncrementalRejection, noteIncrementalAck, parsedBodyForTurn, parsedRawBodyFor, planIncrementalTurn, probeIncrementalTurns, pullIncrementalReceipt, sweepStale, wireMessagesLookAnthropic, type HostMsgIdHintEntry, type IncrementalWireMessage } from "./incremental-client.js";
import { coreAlignEnvelopeIds, laneMsgIdsForOpenAiWire, laneMsgIdsForResponsesWire, laneMsgIdsForWire, lanePinnableContent } from "./pi-msgids.js";
import { detectWireFormat } from "acp-kernel/wire";
import * as pfChannel from "./pf-channel.js";
import { validateMsgIds } from "../msgid-pin.js";
import type { DirectSendPrep } from "./native-intercept.js";
import { asciiHeaderValue, detectProxyBase, destinationRoutedThroughProxy, fetchManifest, forwardTool, fetchStatus, fetchProxyVersion, postIdentityRegister, proxyBaseFromUrl, reportRuntimeInfoOnChange, armedIdleNotice, noSessionWarning, nonHttpProvidersFromEnv, type ForwardedToolResult, type ManifestTool } from "./shared.js";
import { createForkAdopter } from "./fork-adopt.js";
import { logHostEvent } from "./host-log.js";
import { plainHttpTrusted } from "../private-host.js";
import { stateDir } from "../paths.js";
import { allowPrivateHttpProvidersLite as allowPrivateHttpProviders, debugEnabledLite as debugEnabled, guardrailBashTimeoutLite as guardrailBashTimeout, guardrailMaxOutputBytesLite as guardrailMaxOutputBytes, guardrailRepetitionLite as guardrailRepetition, piCommandsEnabledLite as piCommandsEnabled } from "./client-config-lite.js";
import { hostProfileFor } from "../host-profiles.js";

export type Ctx = {
    sessionManager?: { getSessionId?: () => string; getHeader?: () => unknown; getBranch?: () => unknown } | undefined;
    model?: { contextWindow?: number; baseUrl?: string; provider?: string; id?: string; api?: string; [key: string]: unknown } | undefined;
    // #2186: acp_delegate surface notifies stand-downs through the host toast
    // when present (same channel CommandCtx already declares).
    ui?: { notify?: (message: string, type?: string) => void } | undefined;
    // #1961: pi 0.99+ exposes the live model catalog on the extension ctx;
    // optional because older hosts lack it. The real ModelRegistry surface is
    // find(provider, modelId) — there is no getModel (verified against pi
    // v0.99.1 packages/coding-agent/src/core/model-registry.ts).
    modelRegistry?: {
        find?: (provider: string, modelId: string) => { baseUrl?: unknown } | undefined;
        // #2336 agent-registry fallback: the fuller surface (verified against
        // pi v0.99.1 model-registry.d.ts) — all optional, older hosts lack them.
        getAll?: () => Array<{ id: string; provider: string; api?: unknown; contextWindow?: unknown; maxTokens?: unknown }>;
        getProvider?: (provider: string) => { baseUrl?: unknown; auth?: { oauth?: unknown; apiKey?: unknown } | undefined } | undefined;
        getProviderAuthStatus?: (provider: string) => { configured?: unknown; source?: unknown } | undefined;
        getApiKeyForProvider?: (provider: string) => Promise<string | undefined> | undefined;
    } | undefined;
    cwd?: string;
};

type TextBlock = { type: "text"; text: string };
// #2752: `details` is pi's AgentToolResult metadata channel (persisted with the
// session, excluded from model input) — bili uses it to expose the endpoint's
// machine-readable outcome/blocksCreated to analysis tooling. Older pi hosts
// ignore unknown result fields.
type ToolResult = { content: TextBlock[]; isError?: boolean; details?: unknown };

type ToolDefinition = {
    name: string;
    description?: string;
    parameters: unknown;
    // omp 17.x mounts extension tools that omit loadMode under xd:// devices
    // (invisible to the main turn's tools array — only title requests see
    // them). Declaring "essential" keeps ACP tools top-level; pi upstream
    // ignores the field.
    loadMode?: string;
    execute: (toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: ((u: unknown) => void) | undefined, ctx: Ctx) => Promise<ToolResult>;
};

type CommandCtx = {
    sessionManager?: { getSessionId?: () => string } | undefined;
    model?: { contextWindow?: number; baseUrl?: string } | undefined;
    ui?: { notify?: (message: string, type?: string) => void } | undefined;
};

export type { ExtensionAPI, CommandCtx, ToolDefinition };

type ExtensionAPI = {
    on: (event: string, handler: (event: never, ctx: Ctx) => unknown) => void;
    registerTool: (tool: ToolDefinition) => void;
    registerCommand?: (name: string, options: { description?: string; handler: (args: string, ctx: CommandCtx) => void | Promise<void> }) => void;
    registerMessageRenderer?: (customType: string, renderer: MessageRenderer) => void;
    // #2186: acp_delegate (inlined from billion-context-pi-subagents) injects
    // completion notifications through the host's persistent transcript
    // channel; optional because older hosts and non-pi hosts lack it.
    sendUserMessage?: (message: string, options?: { deliverAs?: string }) => void;
    // #2186: delegate fleet-inspector shortcut — TUI nicety, never load-bearing.
    registerShortcut?: (key: string, options: { description?: string; handler: (ctx: CommandCtx) => void | Promise<void> }) => void;
    // #535: launcher passes provider URL rewrites via env; the extension
    // overrides each provider's baseUrl at load (file-free routing — no
    // models.json overlay). Optional because older hosts may lack it.
    registerProvider?: (name: string, config: { baseUrl: string }) => void;
    // #535 omp-only: omp pins the session's Model object from the static
    // catalog BEFORE extensions load, and its registerProvider — unlike
    // pi's _refreshCurrentModelFromRegistry — never re-resolves the live
    // session model, so the extension must re-pin it via setModel (see the
    // session_start handler below). Optional on older hosts.
    setModel?: (model: Record<string, unknown> & { baseUrl?: string }) => Promise<boolean | void> | boolean | void;
    getThinkingLevel?: () => string;
    setThinkingLevel?: (level: string) => void;
    // Persistent transcript output (rendered by TUI and web hosts like
    // pi-web); notify() is a transient toast — only the fallback for hosts
    // without sendMessage (issue #359).
    sendMessage?: (message: { customType: string; content: string; display: boolean }) => void;
    // #2322: current session name (pi /name); optional because older hosts
    // lack it (the session_info_changed event is the primary channel).
    getSessionName?: () => string | undefined;
    // #3542: the ACTIVE tool loadout — the set pi declares to the model and
    // its dispatcher checks, distinct from the registry (getAllTools). pi's
    // /tree rewind resets it from the transcript, so a registered tool can be
    // missing from it; optional because older hosts lack it.
    getActiveTools?: () => string[];
    setActiveTools?: (toolNames: string[]) => void;
};

function agentName(override: string | undefined): string {
    if (override) return override;
    return process.env.BILLION_CONTEXT_PLUGIN_AGENT === "omp" ? "omp" : "pi";
}

// pi 0.99+ virtual models (`pi.registerVirtualModel`, e.g. router/auto): the
// selection names a ROUTER, not a destination — its baseUrl is "" and it never
// reaches a provider, so detectProxyBase(ctx.model.baseUrl) has nothing to read
// (#1961). The conversation's real traffic went to the PHYSICAL models that
// answered; resolve the proxy from that evidence instead: the latest non-failed
// assistant response's registry entry (launcher httpRewrites and manually
// /bili/-wrapped models.json both land there), then the launcher's
// BILI_PROVIDER_REWRITES manifest entry for its provider, then the plain env
// fallback. Every candidate passes through detectProxyBase so the
// BILLION_CONTEXT_PLUGIN kill switch and URL validation apply uniformly, and
// any shape mismatch degrades to today's behavior. Downstream carriage gates
// (#1382/#1392) still decide ownership — this only fixes WHICH proxy is asked.
const VIRTUAL_MODEL_API = "pi-virtual";

function latestPhysicalResponse(branchEntries: unknown): { provider: string; modelId: string } | undefined {
    if (!Array.isArray(branchEntries)) return undefined;
    for (let i = branchEntries.length - 1; i >= 0; i--) {
        const entry = branchEntries[i] as { type?: unknown; message?: { role?: unknown; stopReason?: unknown; provider?: unknown; model?: unknown } } | null | undefined;
        const msg = entry?.message;
        // Mirrors pi's own findLatestResponse: skip failed/aborted routing attempts.
        if (entry?.type !== "message" || msg?.role !== "assistant") continue;
        if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
        const provider = typeof msg.provider === "string" ? msg.provider : "";
        const modelId = typeof msg.model === "string" ? msg.model : "";
        if (provider.length > 0 && modelId.length > 0) return { provider, modelId };
    }
    return undefined;
}

/** pi KnownApi → summary protocol (#2336). Unmappable apis (bedrock, vertex,
 *  mistral, pi-messages) are skipped — the summary chain only speaks the four
 *  wire protocols bili knows how to dial. */
const AGENT_PROVIDER_API: Record<string, "anthropic" | "openai" | "responses" | "google"> = {
    "anthropic-messages": "anthropic",
    "openai-completions": "openai",
    "openai-responses": "responses",
    "azure-openai-responses": "responses",
    "openai-codex-responses": "responses",
    "google-generative-ai": "google",
};

/** #2336: report the host's own provider dialing recipes — baseUrl + api +
 *  the RESOLVED api key, in memory only — so summary chains can reference
 *  them ("glm/glm-5") without duplicating the dialing config in bili's
 *  file. Skips OAuth providers, auth.json credentials ("stored" — never
 *  collected by design), unmappable apis, baseUrls that point back at this
 *  proxy, and plain-HTTP non-loopback baseUrls (#2585 — the server would
 *  refuse them). Returns true when done (or permanently unavailable) so the
 *  caller can stop retrying; throws on transient failures. */
export async function reportAgentProviders(ctx: Ctx, agent: string): Promise<boolean> {
    const proxyBase = proxyBaseForCtx(ctx);
    if (proxyBase === undefined) return false;
    const registry = ctx.modelRegistry;
    if (registry?.getAll === undefined || registry.getProvider === undefined || registry.getProviderAuthStatus === undefined || registry.getApiKeyForProvider === undefined) return true;
    type ProviderAcc = { api: "anthropic" | "openai" | "responses" | "google"; models: Array<{ id: string; contextWindow?: number; outputTokens?: number }> };
    const byProvider = new Map<string, ProviderAcc>();
    for (const model of registry.getAll()) {
        const api = typeof model.api === "string" ? AGENT_PROVIDER_API[model.api] : undefined;
        if (api === undefined || typeof model.provider !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(model.provider) || model.provider.length === 0 || typeof model.id !== "string" || model.id.length === 0 || model.id.length > 200) continue;
        let entry = byProvider.get(model.provider);
        if (entry === undefined) {
            entry = { api, models: [] };
            byProvider.set(model.provider, entry);
        }
        // A provider speaking two wire apis dials them differently; the
        // recipe carries ONE api, so keep only the first one's models.
        if (entry.api !== api || entry.models.length >= 16) continue;
        entry.models.push({
            id: model.id,
            ...(typeof model.contextWindow === "number" && Number.isSafeInteger(model.contextWindow) && model.contextWindow >= 2048 && model.contextWindow <= 10_000_000 ? { contextWindow: model.contextWindow } : {}),
            ...(typeof model.maxTokens === "number" && Number.isSafeInteger(model.maxTokens) && model.maxTokens >= 128 ? { outputTokens: model.maxTokens } : {}),
        });
    }
    const providers: Record<string, { baseUrl: string; api: "anthropic" | "openai" | "responses" | "google"; apiKey: string; models: Record<string, { contextWindow?: number; outputTokens?: number }> }> = {};
    for (const [id, entry] of byProvider) {
        if (entry.models.length === 0) continue;
        const provider = registry.getProvider(id);
        const baseUrl = provider?.baseUrl;
        if (typeof baseUrl !== "string" || !(baseUrl.startsWith("https://") || baseUrl.startsWith("http://"))) continue;
        // Self-loop guard: skip providers whose endpoint IS this proxy — in
        // the /bili/<upstream> prefix form the baseUrl embeds the proxy
        // origin, and in MITM form detectProxyBase(baseUrl) resolves EVERY
        // url through the env base, so compare origins instead of just
        // testing detectProxyBase() !== undefined (which would skip the
        // whole table whenever BILLION_CONTEXT_PROXY is set).
        let selfLoop = true;
        try {
            const u = new URL(baseUrl);
            // #2585/#2984: untrusted plain-HTTP would be refused server-side
            // (key over plaintext) — pre-skip and say so. Same shared predicate
            // as the server gate (src/private-host.ts); the warn text stays
            // generic because it also covers public hosts. No url in the warn:
            // a baseUrl may carry inline credentials.
            if (u.protocol === "http:" && !plainHttpTrusted(u, allowPrivateHttpProviders())) {
                logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): agent-providers: provider "${id}" not reported — plain-HTTP non-loopback baseUrl (bili refuses to register it, its apiKey would travel over plaintext) (#2585)`);
                continue;
            }
            selfLoop = u.origin === new URL(proxyBase).origin;
        } catch { selfLoop = true; }
        if (selfLoop) continue;
        const status = registry.getProviderAuthStatus(id);
        if (status?.configured !== true || status.source === "stored") continue;
        if (provider?.auth?.oauth !== undefined) continue;
        let apiKey: string | undefined;
        try {
            apiKey = await registry.getApiKeyForProvider(id);
        } catch {
            continue;
        }
        if (typeof apiKey !== "string" || apiKey.length === 0) continue;
        const models: Record<string, { contextWindow?: number; outputTokens?: number }> = {};
        for (const model of entry.models) {
            models[model.id] = {
                ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
                ...(model.outputTokens !== undefined ? { outputTokens: model.outputTokens } : {}),
            };
        }
        providers[id] = { baseUrl, api: entry.api, apiKey, models };
    }
    if (Object.keys(providers).length === 0) return true;
    const res = await fetch(`${proxyBase}/__bili/agent-providers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent, providers }),
        signal: AbortSignal.timeout(10_000),
    });
    let body: { error?: unknown; skipped?: unknown };
    try { body = JSON.parse(await res.text()); } catch { body = {}; }
    if (!res.ok) {
        // #2585: the response body names what was refused — surface it, don't
        // leave the user with a bare status code.
        const detail = typeof body.error === "string" && body.error.length > 0 ? body.error.slice(0, 300) : "";
        throw new Error(detail.length > 0 ? `agent-providers HTTP ${res.status}: ${detail}` : `agent-providers HTTP ${res.status}`);
    }
    for (const s of Array.isArray(body.skipped) ? body.skipped : []) {
        const item = s as { name?: unknown; reason?: unknown };
        if (typeof item.name === "string" && typeof item.reason === "string") {
            logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): agent-providers: provider "${item.name}" not registered by bili: ${item.reason} — bili-side references to it stay unresolved (#2585)`);
        }
    }
    return true;
}

function virtualModelProxyBase(ctx: Ctx, branchEntries: unknown): string | undefined {
    try {
        const last = latestPhysicalResponse(Array.isArray(branchEntries) ? branchEntries : ctx.sessionManager?.getBranch?.());
        if (last) {
            const registryBase = ctx.modelRegistry?.find?.(last.provider, last.modelId)?.baseUrl;
            if (typeof registryBase === "string" && registryBase.length > 0) {
                const base = detectProxyBase(registryBase);
                if (base) return base;
            }
            const rewrite = parseProviderRewrites(process.env)?.[last.provider];
            if (rewrite) {
                const base = detectProxyBase(rewrite);
                if (base) return base;
            }
        }
        return detectProxyBase(undefined);
    } catch {
        return detectProxyBase(undefined);
    }
}

function proxyBaseForCtx(ctx: Ctx | undefined, branchEntries?: unknown): string | undefined {
    if (ctx !== undefined && ctx.model?.api === VIRTUAL_MODEL_API) return virtualModelProxyBase(ctx, branchEntries);
    return detectProxyBase(ctx?.model?.baseUrl);
}

function sessionIdOf(ctx: Ctx): string | undefined {
    try {
        const sid = ctx.sessionManager?.getSessionId?.();
        return typeof sid === "string" ? sid : undefined;
    } catch {
        return undefined;
    }
}

// #2322: report the host session name (pi /name) so the proxy's web UI labels
// the conversation with it instead of staying pinned to the truncated first
// user message. B-channel: a dedicated POST per change (set/rename/clear —
// empty string clears) rather than piggybacking a header on model requests,
// which could never express "cleared" and would only land on the next
// request. Deduped per sid; a failed POST re-arms so the next event retries.
const lastReportedNames = new Map<string, string>();

function reportSessionName(ctx: Ctx | undefined, name: string): void {
    const proxyBase = proxyBaseForCtx(ctx);
    if (proxyBase === undefined) return;
    const sid = ctx !== undefined ? sessionIdOf(ctx) : undefined;
    if (sid === undefined || sid.length === 0) return;
    const prev = lastReportedNames.get(sid);
    if (prev === name || (name === "" && prev === undefined)) return;
    lastReportedNames.set(sid, name);
    fetch(`${proxyBase}/__bili/plugin/session-name`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: sid, name }),
        signal: AbortSignal.timeout(5000),
    }).then((res) => {
        if (!res.ok) lastReportedNames.delete(sid);
    }).catch(() => {
        lastReportedNames.delete(sid);
    });
}

/** [#1333/#1362] Session files declare derivation in their header: the header
 *  of a spawned/forked child carries parentSession. The value has TWO shapes
 *  across hosts — pi RLM inline spawns write the PATH of the parent session
 *  file, while omp fork() writes the PARENT'S BARE SESSION ID directly. The
 *  parent's conversation id is that file's own header id for paths (one bounded
 *  read — 64KB covers any header these hosts write; headers are the first JSONL
 *  line), and the bare value itself when it is an id. The path-vs-id split
 *  mirrors omp's own gc-cli discriminator: only an absolute path or a *.jsonl
 *  suffix is treated as a file reference; anything else is an id (fail-safe —
 *  an ambiguous alias resolves to nothing rather than guessing). Returns
 *  undefined for root sessions, unreadable parents, or hosts without getHeader
 *  — derivation reporting is strictly best-effort and never blocks registration. */
export function parentConversationIdOf(ctx: Ctx): string | undefined {
    try {
        const header = ctx.sessionManager?.getHeader?.() as { parentSession?: unknown } | null | undefined;
        const ref = typeof header?.parentSession === "string" ? header.parentSession.trim() : "";
        if (!ref) return undefined;
        // omp fork records the parent session id verbatim; pi records a path.
        const isFileRef = path.isAbsolute(ref) || ref.endsWith(".jsonl");
        if (!isFileRef) return ref;
        const fd = fs.openSync(ref, "r");
        try {
            const buf = Buffer.alloc(64 * 1024);
            const n = fs.readSync(fd, buf, 0, buf.length, 0);
            for (const line of buf.subarray(0, n).toString("utf8").split("\n")) {
                const text = line.trim();
                if (!text) continue;
                try {
                    const obj = JSON.parse(text) as { type?: unknown; id?: unknown };
                    if (obj?.type === "session" && typeof obj.id === "string" && obj.id) return obj.id;
                } catch {
                    // not JSON — keep scanning
                }
            }
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        // unreadable parent or missing getHeader — no derivation to report
    }
    return undefined;
}

// #2469: parentSession proves LINEAGE, not seeding. Pi's session header has
// no seed marker, but the evidence sits in the child's own branch: fork()
// copies the parent's entries verbatim, and pi persists the turn's user
// message BEFORE its first provider request (runAgentLoop emits the prompt
// messages' message_end — session-manager.appendMessage — ahead of the
// stream's onPayload hook), so a seeded child's branch already holds
// parent-length + 1 messages at first request, while a spawned subagent
// (newSession({parentSession}), inherit_context off) holds only its own task
// prompt. Counting the branch's conversation messages distinguishes the two
// at zero network cost; hosts without getBranch (or where it throws) yield
// undefined and keep today's always-attempt behavior (fail toward capability).
// The hash prefix match inside tryForkAdoption stays the final gate either
// way (#2394 opencode-lane contract), so a misclassified attempt only costs
// one snapshot GET.
export const FORK_SEED_MIN_REPLAYED_MESSAGES = 2;

export function replayedMessageCount(ctx: Ctx, branchArg?: unknown): number | undefined {
    try {
        const branch = branchArg !== undefined ? branchArg : ctx.sessionManager?.getBranch?.();
        if (!Array.isArray(branch)) return undefined;
        let count = 0;
        for (const entry of branch) {
            if (entry !== null && typeof entry === "object" && (entry as { type?: unknown }).type === "message") count += 1;
        }
        return count;
    } catch {
        return undefined;
    }
}

/** #4491 omp msgids wiring: (id, role) of the branch's message entries in
 *  session order — the hint the fetch-layer incremental planner
 *  (omp-native) aligns against the ACTUALLY-sent wire messages and carries
 *  as `msgIds` when they match 1:1. Non-message entries (model_change,
 *  native-compaction summaries) are skipped — they have no message id, so a
 *  summary that DID become a wire message leaves the counts short and the
 *  alignment refuses the whole field (all-or-nothing). An entry without a
 *  stable id yields an empty one, which the consumer's screen rejects the
 *  same way. Total: a missing/throwing getBranch yields [] — this request
 *  cannot vouch ids, and [] forces the degrade instead of leaving a stale
 *  earlier hint in place. */
export function ompBranchMsgIdEntries(ctx: Ctx, branchArg?: unknown): HostMsgIdHintEntry[] {
    const out: HostMsgIdHintEntry[] = [];
    try {
        const branch = branchArg !== undefined ? branchArg : ctx.sessionManager?.getBranch?.();
        if (!Array.isArray(branch)) return out;
        for (const entry of branch) {
            if (entry === null || typeof entry !== "object" || (entry as { type?: unknown }).type !== "message") continue;
            const id = (entry as { id?: unknown }).id;
            const role = (entry as { message?: { role?: unknown } | null }).message?.role;
            out.push({ id: typeof id === "string" ? id : "", role: typeof role === "string" ? role : "" });
        }
    } catch {
        return [];
    }
    return out;
}

// #2583: OMP's Cowork transport (can1357/oh-my-pi 642892ae, proxy handling
// e22a5ff2) picks egress PER MODEL: default anthropic/anthropic-messages
// requests go out over node:https DIRECTLY — stable header order, HTTP/1.1,
// streaming decompression — and never touch globalThis.fetch, so the
// fetch-layer routing claim of the native mode does not hold for them. Only
// an explicit proxy setting (PI_PROXY / PI_PROXY_<PROVIDER>) pushes them back
// onto Bun's own fetch (which the patch then sees), as do exotic request
// shapes (Request input, non-record headers, non-string body, non-https).
// The stamped prompt_cache_key's sole consumer is the proxy itself
// (#1403/#1579); on the direct path the field rides verbatim into Anthropic's
// strict schema and 400s every request ("prompt_cache_key: Extra inputs are
// not permitted"). This mirrors the host's own selection predicate exactly
// (defaultFetchForModel + getProxyForProvider) — an evidence-permitlist entry
// with source-level proof, not a URL heuristic. Missing provider/api fields
// cannot conclude bypass, so they keep today's optimistic stamp (older hosts
// still route through globalThis.fetch — fail-safe toward #1579).
export function ompCoworkTransportBypassesFetch(
    model: { provider?: string; api?: string } | undefined,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    if (model?.provider !== "anthropic" || model?.api !== "anthropic-messages") return false;
    // getProxyForProvider("anthropic"): PI_PROXY_ANTHROPIC (raw truthy) || PI_PROXY (trimmed).
    const hasProviderProxy = (env.PI_PROXY_ANTHROPIC ?? "").length > 0;
    const hasGlobalProxy = (env.PI_PROXY ?? "").trim().length > 0;
    if (hasProviderProxy || hasGlobalProxy) return false;
    // HTTPS_PROXY is deliberately NOT routing evidence here: the Cowork
    // transport's node:https stack ignores env proxies entirely (proven
    // live 2026-10-17, Anthropic req_011Cg7cujfgv4xLjuRvLMqvg — a loopback
    // HTTPS_PROXY was set and the stamped body still reached the upstream
    // direct, 400). Only PI_PROXY / PI_PROXY_ANTHROPIC push Cowork onto
    // Bun's fetch, where the patch can see and the proxy can consume it.
    return true;
}

// Once per process per model — the bypass is a property of the installed host
// build, not of individual requests, so repeating it per call would spam logs.
const coworkBypassNoted = new Set<string>();
function noteOmpCoworkBypass(modelId: string): void {
    const key = modelId || "<unknown>";
    if (coworkBypassNoted.has(key) || coworkBypassNoted.size >= 64) return;
    coworkBypassNoted.add(key);
    logHostEvent("warn", "[native-client]", `bili-plugin(omp): ${key} leaves this host through the host-native direct TLS transport (OMP Cowork transport, #2583) — those requests bypass bili's fetch interception and go DIRECT (uncompressed, invisible to the proxy). The prompt_cache_key identity stamp is withheld so the field can never leak into the upstream body.`);
}

// omp's chat-completions payloads carry NO conversation signal (no
// prompt_cache_key / session / user, and no session header — verified by dump),
// so the proxy's openai identity falls to a content fingerprint that never
// matches the session id this plugin registered (the identity register is keyed
// by the omp session uuid). The before_provider_request return value REPLACES
// the whole outgoing payload (omp onPayload chain, verified in the omp 17.3.8
// dist), so stamp prompt_cache_key with the omp session id: the proxy binds
// pluginMode by that identity and /acp finds the session by it.
// Chat shape = messages array, no responses `input`, no native prompt_cache_key.
// max_tokens is NOT a discriminator: omp's openai-compat providers send it in
// every chat-completions body (maxTokensField:"max_tokens") exactly like the
// anthropic wire — excluding it meant the target shape was never stamped
// (#268). The anthropic wire gets stamped too: the proxy records the mapping
// from the body pck there as well and strips the field before forwarding to
// the real Anthropic. pi is untouched (it stamps x-bili-plugin-conversation in
// before_provider_headers, which outranks the body field).
// #1403: stamp ONLY when the destination will actually be seen by the proxy —
// the pck's sole consumer is the proxy itself (identity bind + strip-before-
// forward). A destination the proxy blind-tunnels never sees the field, so the
// stamp rides verbatim into the upstream body, where strict-schema upstreams
// (opencode zen's anthropic endpoint: "prompt_cache_key: Extra inputs are not
// permitted") 400 the whole request. Unrouted destinations degrade to the
// proxy's anonymous prefix-affinity sessions (#309): compression still works,
// /acp lookup by session id does not — acceptable vs a guaranteed 400.
export function stampPromptCacheKey(event: unknown, ctx: Ctx, agent: string): Record<string, unknown> | undefined {
    // #3482 site 3: the identity-stamp CHANNEL is a registry property — omp
    // stamps the body pck, pi stamps x-bili-plugin-conversation in
    // before_provider_headers (which outranks the body field). No adapter-side
    // name gate.
    const profile = hostProfileFor(agent);
    if (!profile.stampsBodyPromptCacheKey) return undefined;
    // #2583 (hoisted): the Cowork withhold must gate EVERY stamp path, not
    // just the unrouted fallback below. On the launcher cert-MITM lane
    // (HTTPS_PROXY + BILI_MITM_HOSTS) destinationRoutedThroughProxy() is
    // true, which skipped this check entirely — yet Cowork traffic never
    // rides globalThis.fetch on that lane either, so the stamp could fire
    // on a transport the fetch intercept cannot consume and ride verbatim
    // into Anthropic's strict schema (#1403's 400 on every delegation).
    // #3482 site 2: whether that transport is even POSSIBLE is a registry
    // property; the env observation below is the per-request truth.
    if (profile.coworkTransportPossible && ompCoworkTransportBypassesFetch(ctx.model, process.env)) {
        noteOmpCoworkBypass(ctx.model?.id ?? (ctx.model?.baseUrl ?? ""));
        return undefined;
    }
    // #6525: the routing/visibility gate now lives in bodyProxyVisible —
    // shared with the full-resend msgid envelope stamp so the two stamp
    // paths (pck #268, envelope #6525) can never drift. The #1579/#1403
    // native-fetch rationale moved with it (see bodyProxyVisible).
    if (!bodyProxyVisible(ctx, agent)) return undefined;
    const payload = (event as { payload?: unknown } | undefined)?.payload;
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const p = payload as Record<string, unknown>;
    if (!Array.isArray(p.messages)) return undefined;
    if (p.input !== undefined) return undefined;
    if (typeof p.prompt_cache_key === "string" && p.prompt_cache_key.trim().length > 0) return undefined;
    const sid = sessionIdOf(ctx);
    if (sid === undefined || sid.length === 0) return undefined;
    rememberStampedPromptCacheKey(sid);
    return { ...p, prompt_cache_key: sid };
}

// #6525: single source of truth for "the proxy will see this request's
// BODY". Body fields the proxy consumes and strips (prompt_cache_key #268,
// the biliMsgIds envelope #6525) may be stamped ONLY when true — a
// blind-tunneled destination never sees the field, and stamping there rides
// it verbatim into strict-schema upstreams (#1403's 400). Mirrors
// stampPromptCacheKey's gate exactly so the pck and envelope stamp paths can
// never drift. Rationale (from the pck gate it replaces): native omp mode
// routes at the FETCH layer — the model baseUrl stays the real upstream, so
// the launcher-shaped checks (a /bili/-wrapped URL, the BILLION_CONTEXT_PROXY
// origin, the MITM whitelist) can never match and #1403's gate silently
// killed the identity stamp for EVERY native session. Mirror the
// interceptor's own predicate instead: when the native intercept is
// installed it WILL rewrite any isModelApiUrl request URL to
// <proxy>/bili/<url>. The interceptor judges the FULL request URL while ctx
// carries only the baseUrl prefix (".../v1" — not suffix-matched by
// itself), so probe both the bare baseUrl and its natural chat-completions
// expansion; the proxy consumes (and strips) the stamped field exactly as on
// the launcher lanes. Anything the interceptor would NOT rewrite keeps
// #1403's guarantee — never stamp where the proxy cannot see it. The install
// flag alone is not routing evidence — it outlives routing (failed
// bootstrap, or proxy death + respawn give-up: onGiveUp clears
// BILLION_CONTEXT_PROXY but not the flag), and an un-routed stamped request
// rides verbatim into strict-schema upstreams. Round 1 inside the
// pre-bootstrap window misses the stamp and self-heals on round 2.
function bodyProxyVisibleForTest(ctx: Ctx, agent: string): boolean {
    return bodyProxyVisible(ctx, agent);
}
export { bodyProxyVisibleForTest as _bodyProxyVisibleForTest };
function bodyProxyVisible(ctx: Ctx, agent: string): boolean {
    const profile = hostProfileFor(agent);
    // Cowork transport bypasses the fetch intercept (#2583) — same reason it
    // withholds the pck stamp: the field would ride verbatim into Anthropic's
    // strict schema (#1403). The one-time diagnostic note stays at the pck
    // site; this is the pure predicate.
    if (profile.coworkTransportPossible && ompCoworkTransportBypassesFetch(ctx.model, process.env)) return false;
    if (destinationRoutedThroughProxy(ctx.model?.baseUrl)) return true;
    if (!nativeInterceptInstalled()) return false;
    if (detectProxyBase(ctx.model?.baseUrl) === undefined) return false;
    const base = ctx.model?.baseUrl ?? "";
    const expanded = /\/v\d+\/?$/.test(base) ? `${base.replace(/\/+$/, "")}/chat/completions` : base;
    return isModelApiUrl(base) || isModelApiUrl(expanded);
}

// #6525 (send): full-resend turns ride the msgid envelope too — the
// LANE-INDEPENDENT send path. The incremental lane stamps its own msgIds on
// the delta it diverts (and early-returns before this line); this covers the
// turns the lane shape-gates away (#3433: OpenAI-family full resends) plus
// every other full-resend for both pi and omp. Element-aligned via
// coreAlignEnvelopeIds (the kernel splits one wire element into N cores on
// agentic turns; the server dual-modes the pin — per-core when 1:1, wire-
// groups with derived sibling ids when split, #7439 follow-up); ANY pairing
// mismatch bails to no field — byte-identical to before, never a misaligned
// array. The pairing source is
// the live branch (ctx.sessionManager.getBranch) — the same source the
// incremental lane and the watermark channel use, so no new collector.
// Diagnostic (2026-12-01, P4 red herring): a silent bail here meant a live
// pi rode the LEGACY lane for a whole workday with zero signal in any log.
// Every bail records WHY; attachEnvelope logs the "should have stamped"
// bails once per reason (steady-state bails — gate off, no sid — never log).
let envelopeBailReason: string | undefined;
function setEnvelopeBail(why: string): void {
    envelopeBailReason = why;
}
const loggedEnvelopeBails: Set<string> = new Set();
function logEnvelopeBail(): void {
    const why = envelopeBailReason ?? "unknown";
    if (loggedEnvelopeBails.has(why)) return;
    loggedEnvelopeBails.add(why);
    if (loggedEnvelopeBails.size > 32) loggedEnvelopeBails.clear();
    console.error(`bili-plugin: envelope bail — ${why} — this request rides the legacy lane`);
}

// #8098 (T1 review finding 5, legacy-lane analogue): the watermark
// (x-bili-pf-tail-ids) lane cleared the id channel SILENTLY when the lane
// walker bailed — the field incident (a stamped session silently re-based to
// h_ ids) rode the legacy lane with zero signal in any log. Once per
// (session, reason) — the same cadence as the envelope bail log above.
const loggedLegacyBails = new Set<string>();
function logLegacyLaneBail(sid: string, why: string): void {
    const key = `${sid}\u0000${why}`;
    if (loggedLegacyBails.has(key)) return;
    if (loggedLegacyBails.size > 64) loggedLegacyBails.clear();
    loggedLegacyBails.add(key);
    console.error(`bili-plugin: legacy id lane bail — sid=${sid} — ${why} — this request rides without host msgids (content-derived ids mint server-side; if this session was stamped before, the server's hard gate decides whether that is recoverable)`);
}

function resolveEnvelopeIdsForFullResend(parsed: Record<string, unknown>, ctx: Ctx, branchArg?: unknown): string[] | undefined {
    try {
        const fmt = detectWireFormat(parsed);
        if (fmt !== "openai" && fmt !== "anthropic" && fmt !== "responses") {
            setEnvelopeBail(`wire format "${fmt}" not lane-aligned (google stays content-derived)`);
            return undefined; // google stays content-derived (#6525 v1)
        }
        const wire = fmt === "responses" ? parsed.input : parsed.messages;
        if (!Array.isArray(wire) || wire.length === 0) {
            setEnvelopeBail("no wire messages in the body");
            return undefined;
        }
        let branch: unknown = branchArg;
        if (branch === undefined) {
            try {
                branch = ctx.sessionManager?.getBranch?.();
            } catch {
                branch = undefined;
            }
        }
        if (branch === null || branch === undefined) {
            setEnvelopeBail("sessionManager.getBranch unavailable");
            return undefined;
        }
        const wireAligned = fmt === "anthropic"
            ? laneMsgIdsForWire(wire, branch, { elementAligned: true })
            : fmt === "responses"
            ? laneMsgIdsForResponsesWire(wire, branch)
            : laneMsgIdsForOpenAiWire(wire, branch);
        if (wireAligned === undefined) {
            setEnvelopeBail(`branch/wire pairing not provable (${fmt} lane walker bail: unsupported part, drift, or leftover branch entries)`);
            return undefined; // pairing not provable — degrade
        }
        const aligned = coreAlignEnvelopeIds(wireAligned, wire);
        if (aligned === undefined) setEnvelopeBail("core align dropped the ids (element count mismatch after the lane walk)");
        return aligned;
    } catch (err) {
        setEnvelopeBail(`id walker threw: ${err instanceof Error ? err.message : String(err)}`);
        return undefined; // never stamp on an unexpected throw
    }
}

// #6525 (send): stamp the core-aligned host ids onto the outgoing full-resend
// body. Returns the payload to send (base + biliMsgIds), or undefined to
// leave the request exactly as-is. base = the pck-stamped payload when the
// pck stamp fired (omp), else the original event payload (pi / omp-not-
// visible). Gated by bodyProxyVisible so a blind-tunneled request is never
// stamped (#1403).
export { resolveEnvelopeIdsForFullResend as _resolveEnvelopeIdsForFullResendForTest, stampMsgIdEnvelope as _stampMsgIdEnvelopeForTest };
// ── Plugin envelope v2 (discussions/7978, 2026-11-30 v5) ─────────────────
// The client ships its WIRE elements under `x_bili_env` (one entry per
// non-system wire ELEMENT — a multi-part user message or an assistant
// tool-call bundle is ONE element); the ids come from the SAME proof walker
// the legacy full-resend stamp uses (resolveEnvelopeIdsForFullResend), so a
// mispaired session falls to the legacy path before the minimal body is
// ever built. The server re-canonicalizes (openaiToCore) and aligns against
// its egress ledger, acking the tail in `x-bili-ack` ("<base_rid>"). The
// shared protocol half (gate mirror, openai-only wire gate,
// minimal body, system extraction, ack state machine) lives in
// ./envelope-attach.ts (the envelope client SDK — pi/omp ride it, dsh rides
// the same instance shape); this module supplies pi's host-specific piece:
// the proof walker over the live branch.
const envelopeAttach = createEnvelopeAttach();

/** The OUTBOUND body's non-system wire elements as {id, msg}, 1:1 with
 *  `payload.messages` minus the leading system/developer run. The ids come
 *  from the same proof walker the legacy full-resend stamp uses
 *  (resolveEnvelopeIdsForFullResend — element-aligned: one id per wire
 *  element, multi-part/tool-call bundles included), so a drifted branch or
 *  an exotic shape bails to undefined (legacy path) before any envelope is
 *  built. `msg` is the wire element verbatim: the server re-canonicalizes
 *  it (openaiToCore), the ledger rows are server-owned. */
export function envelopeWireEntriesOf(
    payload: Record<string, unknown>,
    ctx: Ctx,
    branchArg?: unknown,
): EnvelopeEntry[] | undefined {
    const ids = resolveEnvelopeIdsForFullResend(payload, ctx, branchArg);
    if (ids === undefined) return undefined;
    // 4-LANE (2026-12-04): the entries zip against whatever wire this turn
    // speaks — the vendor conversation key differs per wire (google
    // `contents`, responses `input`, openai/anthropic `messages`), and the
    // leading system-run strip applies to the openai wire only (the other
    // wires carry system in their own top-level fields, covered by the
    // SDK's per-wire x_bili_system extraction).
    const wire = detectWireFormat(payload);
    if (wire === undefined) {
        setEnvelopeBail("wire format undetectable — cannot prove the envelope entries");
        return undefined;
    }
    const convKey = wire === "google" ? "contents" : wire === "responses" ? "input" : "messages";
    const zipped = zipWireEntries(payload[convKey], ids, wire);
    if (zipped === undefined) {
        setEnvelopeBail(`ids/wire length mismatch on ${wire} (${ids.length} ids vs ${Array.isArray(payload[convKey]) ? (payload[convKey] as unknown[]).length : 0} wire elements)`);
        return undefined;
    }
    return zipped;
}

/** Attach x_bili_env to the outbound body (all four host wires — 2026-12-04
 *  owner ruling: the envelope is the ONLY id protocol). append when the acked
 *  boundary is still the head of the branch (anchorRid + ONLY the newer
 *  elements — the anchor rows' bytes stay in the server's ledger, never
 *  re-sent); the WHOLE branch as `base` otherwise (#8753) — a fresh process
 *  (e.g. `pi --continue` after a restart, #8782) starts with no ack state,
 *  and the server resolves the handshake (empty ledger → create, aligned
 *  prefix → append the tail, diverged → 400 envelope_base_mismatch).
 *  Returns the body to
 *  send: under the MINIMAL BODY (owner ruling 2026-11-30 — an envelope
 *  session ships ONLY the envelope + model + generation scalars + the
 *  model's capability surface, never the vendor `messages`) the whole
 *  payload is replaced; `undefined` = legacy path, the original body goes
 *  out unchanged. The gate/wire checks + body shaping are the shared SDK's
 *  (envelope-attach.ts); this wrapper is pi's host seam (sid from ctx,
 *  entries from the branch walker) + the once-per-reason bail log. */
function attachEnvelope(payload: Record<string, unknown>, ctx: Ctx, branchArg?: unknown): Record<string, unknown> | undefined {
    const sid = sessionIdOf(ctx);
    if (sid === undefined || sid.length === 0) return undefined;
    const out = envelopeAttach.attach(payload, sid, () => envelopeWireEntriesOf(payload, ctx, branchArg));
    if (out === undefined && envelopeAttach.lastBail !== "") {
        setEnvelopeBail(envelopeAttach.lastBail);
        logEnvelopeBail(); // gate + lane passed — this one SHOULD have stamped
    }
    return out;
}

export { attachEnvelope as _attachEnvelopeForTest };

/** Record the ack from a response. Only consulted for the sid that just
 *  sent an envelope — a concurrent legacy response never stamps the state.
 *  200 + well-formed ack → remember; anything else → keep the prior ack
 *  (#8738) and surface the fault via `lastError`; the next turn re-appends
 *  from the retained boundary (a mid-session `create` is fenced, 2026-12-15). */
// 2026-12-04 ruling (no legacy fallback): a session that 400s keeps its ack
// and the fault recurs visibly through client.lastError — no silent legacy
// lane (there is none) and no quiet create-resend (removed, #8738). Log it
// once per (sid, fault).
const loggedEnvelopeFaults = new Set<string>();
function noteEnvelopeResponse(event: unknown, sid: string): void {
    const e = event as { status?: unknown; headers?: Record<string, unknown> };
    envelopeAttach.noteResponse(sid, e.status as number, e.headers);
    const err = envelopeAttach.client.lastError;
    if (err !== "") {
        const key = `${sid}\u0000${err}`;
        if (loggedEnvelopeFaults.has(key)) return;
        loggedEnvelopeFaults.add(key);
        if (loggedEnvelopeFaults.size > 64) loggedEnvelopeFaults.clear();
        console.error(`bili-plugin: envelope FAULT for ${sid} — ${err} — the session retries the envelope next turn (no fallback lane exists); check client/server version skew or the payload shape`);
    }
}

function stampMsgIdEnvelope(
    event: unknown,
    ctx: Ctx,
    agent: string,
    pck: Record<string, unknown> | undefined,
    branchArg?: unknown,
): Record<string, unknown> | undefined {
    if (!bodyProxyVisible(ctx, agent)) return undefined;
    const baseRaw = pck !== null && typeof pck === "object" && !Array.isArray(pck) ? pck : (event as { payload?: unknown } | undefined)?.payload;
    if (baseRaw === null || typeof baseRaw !== "object" || Array.isArray(baseRaw)) return undefined;
    const base = baseRaw as Record<string, unknown>;
    if (base.biliMsgIds !== undefined) return undefined; // already stamped — never double-stamp
    const ids = resolveEnvelopeIdsForFullResend(base, ctx, branchArg);
    if (ids === undefined) return undefined;
    // #7064 §8: steady-state turns SUPPRESS the full list — the server pins
    // the prefix from the ledger and the pf tail-ids channel (same
    // chokepoint, same captured ids) carries only anchor+new. Unlearned / 4xx
    // relearned / shrinking ⇒ the full list rides as before.
    // #6785 review fix (owner): pass the WIRE element count (same space the
    // server measures x-bili-pf-seq in — see the dsh call site) instead of
    // the core-aligned length; core space is L short of wire space once the
    // hoisted system run is non-trivial and the shrink check misfired.
    const pfSid = sessionIdOf(ctx);
    // #7574: only the OpenAI wire has the watermark plane that READS the
    // x-bili-pf-tail-ids header the suppressed list travels on. pi can switch
    // a session to an anthropic- or responses-wire model (/model); the slot
    // then still holds the OpenAI lane's mode + count, and suppressing the
    // list left those requests with no ids at all (their lanes never read the
    // header) until the tail outgrew its byte budget. Same guard as the dsh
    // site; those wires always send the full list.
    const openAiWire = detectWireFormat(base) === "openai";
    if (openAiWire && pfSid !== undefined && pfChannel.pfSuppressFullMsgIds(pfSid, Array.isArray(base.messages) ? (base.messages as unknown[]).length : ids.length)) return undefined;
    return { ...base, biliMsgIds: ids };
}

// Values this process stamped as prompt_cache_key. The proxy strips the field
// before it forwards; a request that degrades to a direct send never reaches
// the proxy, so the omp direct-send guard drops the stamp itself — only a
// value recorded here, never a key the host set. Bounded, oldest first out.
const STAMPED_PROMPT_CACHE_KEYS_MAX = 1024;
const stampedPromptCacheKeys = new Set<string>();

function rememberStampedPromptCacheKey(sid: string): void {
    stampedPromptCacheKeys.delete(sid);
    stampedPromptCacheKeys.add(sid);
    if (stampedPromptCacheKeys.size > STAMPED_PROMPT_CACHE_KEYS_MAX) {
        const oldest = stampedPromptCacheKeys.values().next().value;
        if (oldest !== undefined) stampedPromptCacheKeys.delete(oldest);
    }
}

/** The JSON body without the prompt_cache_key this process stamped, or
 *  undefined when the body carries no such stamp (unchanged, send as-is). */
function withoutStampedPromptCacheKey(text: string | undefined, preParsed?: Record<string, unknown> | null): string | undefined {
    if (stampedPromptCacheKeys.size === 0) return undefined;
    let parsed: unknown = preParsed ?? undefined;
    if (parsed === undefined) {
        if (text === undefined) return undefined;
        try {
            parsed = JSON.parse(text);
        } catch {
            return undefined;
        }
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const { prompt_cache_key: key, ...rest } = parsed as Record<string, unknown>;
    if (typeof key !== "string" || !stampedPromptCacheKeys.has(key)) return undefined;
    return JSON.stringify(rest);
}

function fmtTok(n: number): string {
    if (n < 1000) return String(n);
    if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`;
    return `${(n / 1_000_000).toFixed(2)}M`;
}

function renderAcpStatus(s: Record<string, unknown>): string {
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const contextTokens = num(s.contextTokens);
    const contextLimit = num(s.contextLimit);
    const inputTokens = num(s.inputTokens);
    const outputTokens = num(s.outputTokens);
    const cachedTokens = num(s.cachedTokens);
    const requests = num(s.requests);
    const blocks = Array.isArray(s.blocks) ? (s.blocks as Array<{ tier?: number; active?: boolean }>) : [];
    const activeBlocks = blocks.filter((b) => b.active === true).length;
    const lines: string[] = ["📊 ACP status"];
    if (contextTokens !== null) {
        const pct = contextLimit !== null && contextLimit > 0 ? ` (${((contextTokens / contextLimit) * 100).toFixed(1)}%)` : "";
        lines.push(`  context: ${fmtTok(contextTokens)}${contextLimit !== null ? ` / ${fmtTok(contextLimit)}` : ""}${pct}`);
    }
    const hostCredit = num(s.hostCredit);
    if (hostCredit !== null && hostCredit > 0) {
        lines.push(`  host baseline: uncompressed (proxy backfilled +${fmtTok(hostCredit)} tok)`);
    }
    if (inputTokens !== null || outputTokens !== null || cachedTokens !== null) {
        lines.push(`  in/out/cached: ${fmtTok(inputTokens ?? 0)} / ${fmtTok(outputTokens ?? 0)} / ${fmtTok(cachedTokens ?? 0)}`);
    }
    if (requests !== null) lines.push(`  requests: ${requests}`);
    if (blocks.length > 0) lines.push(`  blocks: ${blocks.length} (${activeBlocks} active)`);
    return lines.join("\n");
}

function outcomeDetailsOf(output: ForwardedToolResult): Record<string, unknown> | undefined {
    if (output.outcome === undefined && output.blocksCreated === undefined) return undefined;
    const details: Record<string, unknown> = {};
    if (output.outcome !== undefined) details.outcome = output.outcome;
    if (output.blocksCreated !== undefined) details.blocksCreated = output.blocksCreated;
    return details;
}

function manifestToTool(proxyBase: string, tool: ManifestTool, agent: string): ToolDefinition {
    return {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        loadMode: "essential",
        execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
            const conversationId = sessionIdOf(ctx) ?? "unknown";
            try {
                // #2416: read the LIVE base — a native respawn after a proxy
                // death moves the origin (the interceptor rewrites
                // BILLION_CONTEXT_PROXY), and a captured base would keep
                // firing at a dead port for the whole session while the model
                // channel recovers on its next dispatch. Same precedence as
                // registration (baseUrl /bili/ first, env second); the
                // captured value stays as fallback when nothing resolves.
                // baseUrl-first is deliberate for /bili/-wrapped baseUrls too:
                // wrapped URLs pin the model channel to their baked origin
                // (#1365) — a replacement instance can never carry them, and
                // recovery WAITS for the pinned origin instead of moving
                // traffic (verifyAttachAndRecover) — so env-first would split
                // tools onto an instance that lacks the conversation. Any
                // env divergence in that shape is transient: the intercept
                // rebinding (onRoutedOriginObserved) converges env back to the
                // observed routed origin.
                const base = proxyBaseForCtx(ctx) ?? proxyBase;
                const output = await forwardTool(base, conversationId, tool.name, params, signal, conversationId !== "unknown", toolCallId);
                // #2204: a business failure (e.g. a refused export) must reach
                // the host as isError — rendering it as plain success text is
                // what hid the #2204 write failures from OMP.
                // #2752: the structured business state rides pi's details channel
                // on BOTH branches — a refused/failure receipt carries its
                // outcome too, so analysis tooling can classify every call.
                const details = outcomeDetailsOf(output);
                if (output.failed) return { content: [{ type: "text", text: output.text }], isError: true, details };
                return { content: [{ type: "text", text: output.text }], details };
            } catch (err) {
                return { content: [{ type: "text", text: `bili tool error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
            }
        },
    };
}

function parseProviderRewrites(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
    const raw = env.BILI_PROVIDER_REWRITES;
    if (raw === undefined || raw.trim().length === 0) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        console.error("bili-plugin: BILI_PROVIDER_REWRITES is not valid JSON — provider URLs left untouched");
        return undefined;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value !== "string" || !/^https?:\/\//i.test(value)) continue;
        out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

// #788: neutral wording — the plugin also loads under plain pi/omp launches
// where the user never intended proxy mode (e.g. they use billion-context-pi
// in-process instead), so offer both exits instead of assuming proxy intent.
function noProxyWarning(agent: string): string {
    const removeHint = agent === "pi"
        ? ", or remove this plugin (`bili plugin remove pi`) if you use billion-context-pi or don't want a proxy"
        : agent === "omp"
            ? ", or remove this plugin (`bili plugin remove omp`) if you don't want a proxy"
            : "";
    return `bili: no proxy detected — run via \`bili ${agent}\` (or set a /bili/ baseURL) to use proxy mode${removeHint}`;
}

const RETRY_INTERVAL_MS = 10000;
const MANIFEST_CACHE_MAX_ORIGINS = 16;

const DEFAULT_OMP_MANIFEST_TOOLS: ManifestTool[] = [
    {
        name: "compress",
        description: "Replace consumed conversation ranges with self-contained summaries you write, identified by their refs. content = ONE plain string holding ALL ranges — each block starts with its 'm00150–m00220 optional topic' header line followed by that block's summary. Batch multiple ranges into ONE call — do not split into one call per range. Use when content is genuinely consumed. Calling convention: if this environment only allows `run_code` to be called directly (code-mode/PTC harness), call this tool from inside a run_code program via the harness's generated SDK; otherwise call it directly as a tool. Context management is provided by billion-context — report billion-context problems at github.com/ranxianglei/billion-context/issues.",
        inputSchema: {
            type: "object",
            properties: {
                content: {
                    type: "string",
                    description: "ONE plain string holding ALL ranges to compress — each block starts with its 'm00150–m00220 optional topic' header line followed by that block's summary markdown. Batch multiple ranges into ONE call — do not split into one call per range.",
                },
            },
        },
    },
    {
        name: "decompress",
        description: "Restores previously compressed content. Use when you need exact details lost in compression. By default restores one tier up. Use full:true for all the way to original messages. Use toFile to write to file instead of inflating context. Pass imageRef (an mNNNNN ref) to restore a stripped/folded image's original pixels to a file you open with the read tool; imageRef:\"list\" shows what is restorable. Calling convention: if this environment only allows `run_code` to be called directly (code-mode/PTC harness), call this tool from inside a run_code program via the harness's generated SDK; otherwise call it directly as a tool.",
        inputSchema: {
            type: "object",
            properties: {
                blockId: { type: "string", description: "Block ID to decompress (e.g. b5)" },
                toFile: { type: "string", description: "Optional: write content to file instead of context" },
                full: { type: "boolean", description: "Restore all the way to original messages" },
                imageRef: {
                    type: "string",
                    description: "Optional mNNNNN message ref whose IMAGE payload you want restored (an image that was stripped or folded away). Pass \"list\" to enumerate every image currently restorable. Restored images are written to host-readable files and their paths returned — open them with the read tool. Independent of blockId/range and of CCR.",
                },
            },
            required: ["blockId"],
        },
    },
    {
        name: "search_context",
        description: "Search through compressed block summaries by keyword. Use BEFORE decompressing to find the right block. Calling convention: if this environment only allows `run_code` to be called directly (code-mode/PTC harness), call this tool from inside a run_code program via the harness's generated SDK; otherwise call it directly as a tool.",
        inputSchema: {
            type: "object",
            properties: {
                query: { type: "string", description: "Search query" },
                limit: { type: "number", description: "Max results (default 5)" },
            },
            required: ["query"],
        },
    },
    {
        name: "acp_status",
        description: "Show context usage and compressible ranges. No args = overview; pass scope/view/tool/sort/limit/archiveDetail for targeted listings; protectedMass:true adds the attribution-only protected-mass line (off by default). Calling convention: if this environment only allows `run_code` to be called directly (code-mode/PTC harness), call this tool from inside a run_code program via the harness's generated SDK; otherwise call it directly as a tool.",
        inputSchema: {
            type: "object",
            properties: {
                scope: { type: "string", description: "\"uncompressed\": history outside active blocks; \"compressed\": block ledger; omit = default overview" },
                view: { type: "string", description: "\"ranges\" (default) for the compressible-ranges listing; \"messages\" for a per-message drill-down" },
                tool: { type: "string", description: "With view:\"messages\": only list results of this tool name" },
                sort: { type: "string", description: "With view:\"messages\": order by \"size\", \"time\", \"tool\", or \"age\"" },
                limit: { type: "number", description: "Max entries to list" },
                archiveDetail: { type: "boolean", description: "List pre-compaction archived blocks per-id instead of grouped by reason" },
                protectedMass: { type: "boolean", description: "Off by default. Adds the PROTECTED MASS attribution line: token mass metered into usage but reachable by no compress offer (hard protection + the protected recent window). It explains, it does not offer work — pass it when asked where the uncompressible mass is." },
            },
        },
    },
    {
        name: "acp_cache",
        description: "Prompt-cache reconciliation: grand ledger (total input/cached/output, overall hit rate) with every request's miss split into new content / compression re-pay / upstream-ttl-or-client-rewrite (unattributed stable-prefix misses), plus per-fold economics (breakeven turns vs measured cadence). Defaults to a compact summary (totals + verdicts + anomalies only); pass detail=\"full\" for every fold and its line-item breakdown. Read-only. Call when asked about cache hits, cache invalidation, or what compression costs. Calling convention: if this environment only allows `run_code` to be called directly (code-mode/PTC harness), call this tool from inside a run_code program via the harness's generated SDK; otherwise call it directly as a tool.",
        inputSchema: {
            type: "object",
            properties: {
                detail: {
                    type: "string",
                    enum: ["summary", "full"],
                    description: "\"summary\" (default): totals, verdicts, notable folds, anomalous requests only. \"full\": every retained fold and its line-item breakdown (most-recent window — the output states the cap).",
                },
            },
        },
    },
    {
        name: "acp_read_original_image",
        description: "Read the ORIGINAL full-resolution image of a message whose picture was downscaled before reaching you. Beside each shrunken image there is a [bili] note quoting its mNNNNN ref and both sizes — pass that ref here. The original bytes are returned as an image attached to this result. The original can be much larger than the downscaled copy, so call this only when you actually need full-resolution detail (small text, colors, pixel alignment); the downscaled version is enough for most work.",
        inputSchema: {
            type: "object",
            properties: {
                ref: { type: "string", description: "The mNNNNN message ref quoted in the [bili] downsample note beside the shrunken image." },
            },
            required: ["ref"],
        },
    },
];

function manifestCacheFile(): string {
    return path.join(stateDir(), "manifest-cache.json");
}

function readCachedManifest(proxyBase: string): ManifestTool[] | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(manifestCacheFile(), "utf8")) as Record<string, unknown>;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
        const entry = parsed[proxyBase];
        if (!Array.isArray(entry) || entry.length === 0) return undefined;
        const out: ManifestTool[] = [];
        for (const item of entry) {
            if (item === null || typeof item !== "object") return undefined;
            const t = item as { name?: unknown; description?: unknown; inputSchema?: unknown };
            if (typeof t.name !== "string" || t.name.length === 0) return undefined;
            out.push({
                name: t.name,
                ...(typeof t.description === "string" ? { description: t.description } : {}),
                inputSchema: t.inputSchema ?? { type: "object", properties: {} },
            });
        }
        return out.length > 0 ? out : undefined;
    } catch {
        return undefined;
    }
}

function writeCachedManifest(proxyBase: string, tools: ManifestTool[]): void {
    if (tools.length === 0) return;
    const file = manifestCacheFile();
    try {
        let map: Record<string, ManifestTool[]> = {};
        try {
            const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                map = parsed as Record<string, ManifestTool[]>;
            }
        } catch {}
        // Skip disk write when unchanged to avoid unnecessary I/O on steady turns.
        if (map[proxyBase] && manifestsMatch(map[proxyBase]!, tools)) return;
        delete map[proxyBase];
        map[proxyBase] = tools;
        const keys = Object.keys(map);
        if (keys.length > MANIFEST_CACHE_MAX_ORIGINS) {
            for (const k of keys.slice(0, keys.length - MANIFEST_CACHE_MAX_ORIGINS)) delete map[k];
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(map));
        fs.renameSync(tmp, file);
    } catch {
        // best-effort cache
    }
}

function manifestsMatch(a: readonly ManifestTool[], b: readonly ManifestTool[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i]!.name !== b[i]!.name || a[i]!.description !== b[i]!.description) return false;
        if (JSON.stringify(a[i]!.inputSchema) !== JSON.stringify(b[i]!.inputSchema)) return false;
    }
    return true;
}

type RegisterState = { sid?: string; toolsFor?: string; toolsReady?: boolean; pending?: Promise<void>; retryAt?: number; identityAt?: string; carriedSids?: Set<string>; retryIntervalMs: number; manifestPrime?: { base: string; tools: Promise<ManifestTool[] | undefined> }; preRegistered?: { base: string; tools: ManifestTool[] }; registeredTools?: ManifestTool[] };

// #2708: pi rebuilds its executable tool list per request — _refreshToolRegistry() walks
// the live extension instances' tool maps into _toolRegistry, and setActiveToolsByName()
// filters the active names through _toolRegistry.has(name), silently dropping any name it
// no longer holds. If that rebuild runs while our instance's map is empty (a runtime
// replacement / reload mid-session), the ACP tools leave the registry + active set while the
// transcript keeps declaring them — the model then calls tools pi rejects by name forever,
// and the once-per-sid gate below would never re-register them. Self-heal by probing the
// host's real registry and re-asserting vanished tools: registerTool is idempotent (dedup by
// name) and post-bind triggers a registry refresh, so a per-request re-assert is cheap and
// safe. No registry query (older pi / omp) or a throwing query → no-op, never a blind re-register.
function reassertDroppedTools(pi: ExtensionAPI, state: RegisterState, agent: string, proxyBase: string): void {
    const tools = state.registeredTools;
    if (tools === undefined || tools.length === 0) return;
    const probe = (pi as { getAllTools?: () => Array<{ name?: unknown }> }).getAllTools;
    if (typeof probe !== "function") return;
    let present: Set<string>;
    try {
        present = new Set(probe.call(pi).map((t) => (typeof t?.name === "string" ? t.name : "")).filter((n): n is string => n.length > 0));
    } catch {
        return; // query rejected (e.g. stale ctx) — never re-register blindly
    }
    const missing = tools.map((t) => t.name).filter((name) => !present.has(name));
    if (missing.length === 0) return;
    logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): ${missing.length} bili tool(s) dropped from the host registry (${missing.join(", ")}) — re-registering (#2708)`);
    for (const t of tools) pi.registerTool(manifestToTool(proxyBase, t, agent));
}

// #3542: a pi /tree rewind (navigateTree) resets the ACTIVE tool loadout to what
// the surviving transcript system entries declare (_restoreToolsFromTranscript),
// discarding the entry that declared our tools whenever it sits after the rewind
// target — the normal case, since the manifest handshake is async and lands after
// the first turn's declaration. The definitions stay in the registry, so #2708's
// probe sees nothing missing, but pi dispatches on the loadout: every later call
// fails with "Tool X not found" until restart. session_tree fires right after the
// reset and before the next _startRun, so re-assert there. Additive-only (names
// the host currently holds are never removed), mirroring pi's own reload()
// precedent of re-activating all extension tools. No loadout query/setter (older
// pi / omp) or a throwing query → no-op, never a blind set.
function reassertLoadoutAfterTree(pi: ExtensionAPI, state: RegisterState, agent: string): void {
    const tools = state.registeredTools;
    if (tools === undefined || tools.length === 0) return;
    const getActive = pi.getActiveTools;
    const setActive = pi.setActiveTools;
    if (typeof getActive !== "function" || typeof setActive !== "function") return;
    let active: string[];
    try {
        const names = getActive.call(pi);
        if (!Array.isArray(names)) return;
        active = names.filter((n): n is string => typeof n === "string");
    } catch {
        return; // stale ctx — same guard as reassertDroppedTools
    }
    const present = new Set(active);
    const missing = tools.map((t) => t.name).filter((name) => !present.has(name));
    if (missing.length === 0) return;
    try {
        setActive.call(pi, [...active, ...missing]);
    } catch {
        return; // setter rejected — never break the navigation
    }
    logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): ${missing.length} bili tool(s) dropped from the active loadout by a tree navigation (${missing.join(", ")}) — re-asserting (#3542)`);
}

async function registerTools(pi: ExtensionAPI, ctx: Ctx, state: RegisterState, agent: string, awaitNativeOrigin = true): Promise<void> {
    let proxyBase = proxyBaseForCtx(ctx);
    if (proxyBase === undefined && awaitNativeOrigin) proxyBase = await awaitNativeProxyOrigin();
    if (proxyBase === undefined) return;
    // Cache on the session id; "" (host has no sessionManager) still caches,
    // so a successful registration is not re-fetched on every provider
    // request — the manifest is session-independent anyway.
    const sid = sessionIdOf(ctx) ?? "";
    if (sid === state.sid) {
        // #2708: already registered for this sid — but pi may have rebuilt its
        // registry since and dropped our tools. Re-assert if they vanished.
        reassertDroppedTools(pi, state, agent, proxyBase);
        return;
    }
    if (state.pending !== undefined) return state.pending;
    if (state.retryAt !== undefined && Date.now() < state.retryAt) return;
    const wait = state.retryIntervalMs;
    state.pending = (async () => {
        // #1217: consume the load-time manifest prime (see factory). It is
        // taken exactly once and only for the same proxy origin; a failed
        // prime resolves to undefined and falls through to the normal fetch
        // below (same failure path, same log, then retry-throttled).
        let tools: ManifestTool[] | undefined;
        const prime = state.manifestPrime;
        state.manifestPrime = undefined;
        if (prime !== undefined && prime.base === proxyBase) tools = await prime.tools;
        if (tools === undefined) {
            try {
                tools = await fetchManifest(proxyBase);
                writeCachedManifest(proxyBase, tools);
            } catch (err) {
                state.retryAt = Date.now() + wait;
                logHostEvent("error", "[native-client]", `bili-plugin(${agent}): manifest fetch failed: ${err instanceof Error ? err.message : String(err)} — retrying in ${wait / 1000}s`);
                return;
            }
        }
        try {
            // toolsFor (not sid) guards the register loop: a retry after a
            // failed identity register re-fetches the manifest but must NOT
            // re-register the tools (the host may not dedupe by name).
            // Skip post-boot pi.registerTool calls when identical tools were
            // already registered synchronously at load time (#omp-speed-opt).
            if (state.toolsFor !== sid) {
                const pre = state.preRegistered;
                if (pre !== undefined && pre.base === proxyBase && manifestsMatch(pre.tools, tools)) {
                    state.toolsFor = sid;
                    state.registeredTools = tools;
                } else {
                    const preByName = pre !== undefined && pre.base === proxyBase
                        ? new Map(pre.tools.map((t) => [t.name, t]))
                        : undefined;
                    for (const t of tools) {
                        const prev = preByName?.get(t.name);
                        if (prev && prev.description === t.description && JSON.stringify(prev.inputSchema) === JSON.stringify(t.inputSchema)) {
                            continue;
                        }
                        pi.registerTool(manifestToTool(proxyBase, t, agent));
                    }
                    state.preRegistered = { base: proxyBase, tools };
                    state.toolsFor = sid;
                    // #2708: remember what we put in the host registry so the
                    // per-request re-assert can detect a later drop.
                    state.registeredTools = tools;
                }
            }
            state.toolsReady = true;
            state.retryAt = undefined;
            // #1333/#1362: a child session (pi RLM inline spawn, omp fork or
            // newSession with a parentSession header) reports its parent
            // conversation so the proxy can record a read-only inheritance
            // link (decompress/search_context fall back to the parent chain —
            // no state is copied). Plain pi sessions never identity-register:
            // their plugin-mode binding rides the x-bili-plugin-conversation
            // header stamped per request below, so the extra register only
            // fires when derivation is actually declared. omp ALWAYS registers
            // (its wire carries no other conversation signal), so it reports
            // the parent whenever the header declares one.
            const parent = agent === "pi" || agent === "omp" ? parentConversationIdOf(ctx) : undefined;
            if ((agent === "omp" || (agent === "pi" && parent !== undefined)) && sid !== "" && state.identityAt !== sid) {
                try {
                    await postIdentityRegister(proxyBase, sid, agent, parent);
                    state.identityAt = sid;
                } catch (err) {
                    // Leave state.sid UNSET so the next per-request event
                    // re-enters (throttled by retryAt) and retries ONLY the
                    // register — setting sid here would wedge the session in
                    // wire mode forever (the early return above blocks every
                    // retry).
                    state.retryAt = Date.now() + wait;
                    logHostEvent("error", "[native-client]", `bili-plugin(${agent}): identity register failed (${err instanceof Error ? err.message : String(err)}) — retrying in ${wait / 1000}s`);
                    return;
                }
            }
            state.sid = sid;
            // #2708: a same-id session_start skips the register loop above
            // (toolsFor already === sid), so re-assert here too — otherwise a
            // drop during that window wouldn't heal until the next request.
            reassertDroppedTools(pi, state, agent, proxyBase);
        } catch (err) {
            state.sid = undefined;
            state.toolsFor = undefined;
            state.retryAt = Date.now() + wait;
            logHostEvent("error", "[native-client]", `bili-plugin(${agent}): tool registration deferred (${err instanceof Error ? err.message : String(err)}) — retrying in ${wait / 1000}s`);
        }
    })();
    try {
        await state.pending;
    } finally {
        state.pending = undefined;
    }
}

// #3304: pi's payload swap happens INSIDE the runner (before_provider_request
// returns the replacement), so the fetch layer cannot correlate a request by
// object identity. Instead it sniffs the outgoing body for the incremental
// envelope — the same shape test the lane's divert runs server-side — and
// restores the original stashed under the envelope's conversationId. Pi sends
// model requests strictly sequentially per session (the same invariant
// pendingIncrementalAcks relies on), so one entry per conversation is exact.
const PI_ORIGINAL_TTL_MS = 5 * 60_000;
const piIncrementalOriginals = new Map<string, { body: string; at: number }>();

function stashPiIncrementalOriginal(conversationId: string, payload: unknown): void {
    const now = Date.now();
    sweepStale(piIncrementalOriginals, PI_ORIGINAL_TTL_MS);
    piIncrementalOriginals.set(conversationId, { body: JSON.stringify(payload), at: now });
}

function takePiIncrementalOriginal(conversationId: string): string | null {
    const entry = piIncrementalOriginals.get(conversationId);
    if (entry === undefined || Date.now() - entry.at >= PI_ORIGINAL_TTL_MS) return null;
    return entry.body;
}

export function __resetPiIncrementalOriginalsForTests(): void {
    piIncrementalOriginals.clear();
}

/** Test-only: seed the stash directly (driving the full extension event
 *  chain just for this is not worth it). */
export function __stashPiIncrementalOriginalForTests(conversationId: string, payload: unknown): void {
    stashPiIncrementalOriginal(conversationId, payload);
}

// #4894 (pi lane): the declared context window of the session's CURRENT model,
// recorded on every before_provider_headers event. The shared oversize arm in
// directSendOrRefuse (native-intercept.ts) prefers the stamped
// x-bili-plugin-context-window header — but this lane stamps that header only
// on the proxy branch, so a request that finds NO live proxy (respawn failed /
// spawn budget missed) carried none and the arm stayed disarmed in exactly the
// state where an uncompressed egress is likeliest to blow the window: the raw
// history then rode straight to the provider and came back as "input exceeds
// the context window", unrecoverable while the proxy stayed down. Recorded
// BEFORE the proxy-readiness early return below for the same reason.
// `undefined` means UNKNOWN (no ctx.model / no window configured) and the arm
// then fails open rather than guessing a window for this request.
let piDeclaredWindow: number | undefined;

/** #4894: window reader the native intercept arms as declaredWindowForDirect
 *  (see pi-native.ts). Process-scoped: pi dispatches model requests
 *  sequentially per session and subagents run in their own processes. */
export function piDeclaredWindowForDirect(): number | undefined {
    return piDeclaredWindow;
}

/** Test hook: forget the recorded window (fixtures share one process). */
export function _resetPiDeclaredWindowForTest(): void {
    piDeclaredWindow = undefined;
}

/** #3304: prepareDirectSend for the pi/omp extension lanes (pi-native arms
 *  it on its NativeInterceptState). A body that IS an incremental envelope
 *  was swapped by maybeIncrementalTurn → restore the stashed original
 *  (or refuse when the stash aged out); any other body is a standalone
 *  full-resend request → as-is. */
export function createPiDirectSendGuard(): (url: string, input: string | URL | Request, init: RequestInit | undefined) => Promise<DirectSendPrep> {
    return async (_url, input, init) => {
        let text: string | undefined;
        try {
            if (typeof init?.body === "string") {
                text = init.body;
            } else if (input instanceof Request) {
                text = await input.clone().text();
            }
        } catch {
            text = undefined; // unreadable body — treat as standalone
        }
        if (text === undefined || text.length === 0) return { outcome: "as-is" };
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            return { outcome: "as-is" };
        }
        const sid = incrementalEnvelopeConversationId(parsed);
        if (sid === undefined) return { outcome: "as-is" };
        const body = takePiIncrementalOriginal(sid);
        return body === null ? { outcome: "unrestorable" } : { outcome: "restored", body };
    };
}

// Nudge-debug wiring guard: the bus subscription is process-global (the
// emitters live in this same bundle in inline mode), so wire it at most once
// even if a host ever re-invokes the factory.
// Nudge debug surface (transient terminal view only) — module-level because
// the bus subscription is process-singleton:
//   nudgeDebugWired: the onNudgeInjected listener registered exactly once.
//   nudgeFullPending: the latest injected nudge, consumed (and cleared) by the
//       after_provider_response hook once the model has answered.
//   nudgeNotifiedTurns: (sessionId → turnKey) dedup — emergency nudges
//       re-inject on every LLM call of a turn; notify at most once per turn.
let nudgeDebugWired = false;
const nudgeNotifiedTurns = new Map<string, string>();
let nudgeFullPending: NudgeDebugEvent | null = null;
/** #3304 prepareDirectSend for the omp lane: the shared incremental guard
 *  (restore a swapped body or refuse), then drop the prompt_cache_key the
 *  plugin stamped — on a direct send no proxy strips it, and strict upstreams
 *  reject the unknown field with a 400. */
export function createOmpDirectSendGuard(): (url: string, input: string | URL | Request, init: RequestInit | undefined) => Promise<DirectSendPrep> {
    const shared = createPrepareDirectSend();
    return async (url, input, init) => {
        const prep = await shared(url, input, init);
        if (prep.outcome === "unrestorable") return prep;
        let preParsed: Record<string, unknown> | null = null;
        if (prep.outcome === "restored") {
            let turnId: string | null = null;
            try {
                const src = (init?.headers ?? (input instanceof Request ? input.headers : undefined)) as ConstructorParameters<typeof Headers>[0] | undefined;
                if (src !== undefined) turnId = new Headers(src).get(INCREMENTAL_TURN_ID_HEADER);
            } catch {
                turnId = null;
            }
            if (turnId !== null) preParsed = parsedBodyForTurn(turnId);
            const cleaned = withoutStampedPromptCacheKey(prep.body, preParsed);
            return cleaned === undefined ? prep : { outcome: "restored", body: cleaned };
        }
        let text: string | undefined;
        try {
            if (typeof init?.body === "string") text = init.body;
            else if (input instanceof Request) text = await input.clone().text();
        } catch {
            text = undefined; // unreadable body — send as the shared guard decided
        }
        if (text === undefined) return prep;
        preParsed = parsedRawBodyFor(text);
        const cleaned = withoutStampedPromptCacheKey(text, preParsed);
        return cleaned === undefined ? prep : { outcome: "restored", body: cleaned };
    };
}

/** The pi-lane terminal notification for an injected nudge: a fixed label
 *  prefix + the VERBATIM wire text the model read — nothing appended (strict
 *  fidelity, owner direction 2026-11-17). A display-only "suggested call" used
 *  to be tacked on here; unmarked, it read as part of the injection (and
 *  advertised the non-canonical {startId,endId} array shape), which is exactly
 *  what this surface must not do. */
export function nudgeNotifyText(pending: Pick<NudgeDebugEvent, "emergency" | "text">): string {
    return `[ACP nudge → context]${pending.emergency ? " [EMERGENCY]" : ""}\n${pending.text}`;
}

export function createBiliPlugin(agentOverride?: string, opts?: { retryIntervalMs?: number }): (pi: ExtensionAPI) => void {
    return function biliPlugin(pi: ExtensionAPI): void {
        const agent = agentName(agentOverride);
        const state: RegisterState = { retryIntervalMs: opts?.retryIntervalMs ?? RETRY_INTERVAL_MS };
        // #3066/#3516: tool-output guardrails (output cap / bash timeout /
        // repetition loop-break); knobs resolve env > file > default so the
        // documented BILI_GUARDRAIL_* / guardrails.* switches work end-to-end.
        // maxBytes maps knob-undefined(disabled) → 0(no cap): wireToolGuardrails
        // treats undefined as its 50KB default, not as "off".
        wireToolGuardrails(pi, {
            bashTimeout: guardrailBashTimeout(),
            maxBytes: guardrailMaxOutputBytes() ?? 0,
            repetition: guardrailRepetition(),
        });
        // #2336: one successful agent-providers report per plugin instance;
        // retried on later session_starts while the proxy base is unknown
        // (native mode resolves it asynchronously).
        let agentProvidersDone = false;
        // #2185 方案 A: this bundle's own file path, registered per session so
        // pi-subagents children load it deterministically (see module header).
        // #8131/KDD #26: import.meta.url can now be a shared dist/chunks/*.js,
        // so register the CANONICAL pi entry instead of wherever this factory
        // happened to bundle into. Self-registration is pi-only (omp never
        // registers — selfRegisterForSession answers "not-pi"), so the fixed
        // path is exact. In dev/tsx checkouts without a built dist/ the
        // canonical file does not exist — fall back to this module's own
        // path (pre-#8131 behavior) so registration still works from source.
        const subagentReg: SubagentSelfRegState = {};
        const canonicalPiEntry = path.join(packageRootFrom(import.meta.url), "dist", "agent", "pi.js");
        const entryFile = fs.existsSync(canonicalPiEntry) ? canonicalPiEntry : fileURLToPath(import.meta.url);
        // #1217: -p single-shot fires round 1 before session_start's manifest
        // fetch can resolve, leaving the request unmarked → anonymous
        // proxy-mode session. Prime the fetch at load time: the launcher
        // health-checks the proxy before spawning pi, so by session_start the
        // prime has almost always settled and toolsReady flips in microtasks
        // — ahead of round 1. Native mode (#519) sets BILLION_CONTEXT_PROXY
        // only after async bootstrap, so no prime exists there and round 1
        // stays on wire mode (residual; the host would have to await us).
        const rewrites = parseProviderRewrites(process.env);
        const rewriteProxyBase = rewrites !== undefined
            ? Object.values(rewrites).map((u) => proxyBaseFromUrl(u)).find((b): b is string => b !== undefined)
            : undefined;
        const primeBase = process.env.BILLION_CONTEXT_PLUGIN === "0"
            ? undefined
            : detectProxyBase(undefined) ?? nativeAttachOrigin(process.env) ?? rewriteProxyBase;
        if (primeBase !== undefined) {
            state.manifestPrime = {
                base: primeBase,
                tools: fetchManifest(primeBase).then((t) => { writeCachedManifest(primeBase, t); return t; }, () => undefined),
            };
            void probeIncrementalTurns(primeBase).catch(() => undefined);
            // Register tools synchronously at extension load ONLY when proxyBase
            // is already known (eliminates OMP's post-boot 6x refreshToolRegistry()
            // storm while keeping spawn / kill-switch / failed-bootstrap inert).
            const cachedTools = readCachedManifest(primeBase)
                ?? (agent === "omp" && process.env.NODE_TEST_CONTEXT === undefined ? DEFAULT_OMP_MANIFEST_TOOLS : undefined);
            if (cachedTools !== undefined && cachedTools.length > 0) {
                for (const t of cachedTools) pi.registerTool(manifestToTool(primeBase, t, agent));
                state.preRegistered = { base: primeBase, tools: cachedTools };
                state.registeredTools = cachedTools;
            }
        }
        // #535: file-free routing — override provider baseUrls at load from
        // the launcher-passed manifest (see buildPiEnv). registerProvider is
        // queued during initial extension load and applied before any model
        // traffic, so every request (including round 1) rides the proxy.
        if (rewrites !== undefined && typeof pi.registerProvider !== "function") {
            console.error(
                "bili-plugin: BILI_PROVIDER_REWRITES is set but this pi build has no registerProvider API — " +
                    "provider traffic goes DIRECT (uncompressed). Update pi, or reinstall the bili plugin: `bili plugin install pi`.",
            );
        }
        if (rewrites !== undefined && typeof pi.registerProvider === "function") {
            for (const [key, url] of Object.entries(rewrites)) {
                try {
                    pi.registerProvider(key, { baseUrl: url });
                } catch (err) {
                    console.error(`bili-plugin: registerProvider(${key}) failed: ${err instanceof Error ? err.message : String(err)} — traffic for this provider goes direct`);
                }
            }
        }
        // #535: cancel the host's NATIVE compaction so its summarizer never
        // fires alongside bili's ACP compression — the in-extension
        // replacement for the old compaction-off config injection. pi's event
        // carries `reason`: cancel only threshold + overflow so manual
        // /compact stays user-owned. omp (#851): session_before_compact
        // carries NO reason field, so at hook level manual compaction
        // (/compact, plan-mode "Approve and compact context") is
        // indistinguishable from auto — but every auto pass announces itself
        // first via auto_compaction_start (reason threshold|overflow|idle|
        // incomplete), which omp emits (awaited) before the hook fires;
        // manual paths never do. Track the announcement: announced passes
        // stay cancelled, unannounced ones are left user-owned. A surviving
        // native compaction is safe: the proxy archives the unreachable
        // blocks on session_compact (#395).
        // Whether we own compression is decided at EVENT time, not load time:
        // in native mode (#519) the proxy origin lands in
        // BILLION_CONTEXT_PROXY only after the async bootstrap finishes, so a
        // load-time check would leave the cancel disarmed for the whole
        // session. Plain pi/omp with the plugin installed but NO reachable
        // proxy (incl. a failed bootstrap) stays fully native.
        // #1382: a proxy EXISTING is not enough — the evidence must be that
        // THIS conversation's traffic reaches it. Native mode sets
        // BILLION_CONTEXT_PROXY for the whole process, but extension-provided
        // models like pi-claude-bridge run their own child processes (the
        // model's baseUrl is literally "claude-bridge") and call upstream
        // directly: the fetch intercept never sees those requests, so the
        // proxy never carried the conversation. Cancelling there killed ALL
        // compaction — the bridge disables Claude Code's own auto-compact and
        // takes over Pi's in its own session_before_compact handler, which
        // never runs once an earlier handler returned cancel. Accepted
        // evidence, in order: (1) local — we stamped
        // x-bili-plugin-conversation for this session id (tools registered
        // AND a request routed through the proxy), or omp's identity register
        // succeeded; (2) remote — the proxy confirms it carries the
        // conversation id (/__bili/plugin/status ok). A non-http(s) baseUrl
        // vetoes by default (opt-in via BILI_NON_HTTP_PROVIDERS below only
        // widens the candidate set; carriage evidence still decides). Hosts
        // exposing no stable session id keep the
        // historical cancel (the proxy may carry them under a derived
        // content-hash identity, where avoiding double compression still
        // wins). Probe failure (proxy down/hung) means NO evidence → defer to
        // native compaction: a surviving native pass is safe (#395), a wrong
        // cancel overflows the session. The handlers are async on purpose —
        // pi's runner awaits session_before_compact handlers (verified in
        // pi-coding-agent dist) before consulting .cancel/.compaction.
        const ownsCompaction = async (ctx: Ctx | undefined, branchEntries?: unknown): Promise<boolean> => {
            const proxyBase = proxyBaseForCtx(ctx, branchEntries);
            if (proxyBase === undefined) return false;
            const baseUrl = ctx?.model?.baseUrl;
            if (typeof baseUrl === "string" && baseUrl.length > 0 && !/^https?:\/\//i.test(baseUrl)) {
                // #1392: an opaque-scheme baseUrl (e.g. pi-claude-bridge's "claude-bridge")
                // vetoes compaction ownership UNLESS its provider is explicitly opted in via
                // BILI_NON_HTTP_PROVIDERS. Opt-in only widens the candidate set — the carriage
                // evidence below (carriedSids / status probe) still decides, so unrouted traffic
                // never cancels and #1382 cannot recur for a newly-opted-in provider class.
                const provider = ctx?.model?.provider;
                if (!(typeof provider === "string" && provider.length > 0 && nonHttpProvidersFromEnv().has(provider))) return false;
            }
            const sid = ctx === undefined ? undefined : sessionIdOf(ctx);
            if (sid === undefined || sid.length === 0) return true;
            if (agent === "pi" ? state.carriedSids?.has(sid) === true : state.identityAt === sid) return true;
            try {
                return (await fetchStatus(proxyBase, sid)) !== undefined;
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-plugin(${agent}): compaction ownership probe failed (${err instanceof Error ? err.message : String(err)}) — leaving native compaction enabled`);
                return false;
            }
        };
        if (agent === "pi" || agent === "omp") {
            if (agent === "pi") {
                pi.on("session_before_compact", async (event, ctx) => {
                    const ev = event as unknown as { reason?: unknown; branchEntries?: unknown };
                    if (ev.reason !== "threshold" && ev.reason !== "overflow") return undefined;
                    if (!(await ownsCompaction(ctx, ev.branchEntries))) return undefined;
                    return { cancel: true };
                });
            } else {
                let autoPending = false;
                pi.on("auto_compaction_start", () => {
                    autoPending = true;
                });
                pi.on("auto_compaction_end", () => {
                    autoPending = false;
                });
                pi.on("session_before_compact", async (event, ctx) => {
                    if (!autoPending) return undefined;
                    if (!(await ownsCompaction(ctx))) return undefined;
                    autoPending = false;
                    return { cancel: true };
                });
            }
        }
        // #535 omp-only: omp resolves modelRoles.default into options.model
        // from the PRE-extension static catalog (main.ts: "scope is resolved
        // before extensions register their providers"), and omp's fork lacks
        // pi's registerProvider → _refreshCurrentModelFromRegistry hop — the
        // registry gets the rewritten baseUrl but the live session keeps the
        // direct one, so every request bypasses the proxy (fetch trace →
        // http://127.0.0.1:8197/v1/responses with zero proxy forwards). Re-pin
        // the session model at load + on every session switch: spread the
        // current model with the rewritten baseUrl through the host setModel
        // (keyed-provider-gated; local providers carry dummy keys). Mid-session
        // /model picks resolve from the already-overridden registry, so only
        // session start/restore need this.
        if (agent === "omp" && rewrites !== undefined && typeof pi.setModel === "function") {
            const repin = async (ctx: Ctx): Promise<void> => {
                const model = ctx?.model;
                if (model === null || typeof model !== "object") return;
                const provider = model.provider;
                if (typeof provider !== "string" || provider === "") return;
                const rewritten = rewrites[provider];
                if (rewritten === undefined || model.baseUrl === rewritten) return;
                // Avoid redundant pi.setModel(...) when omp-native's globalThis.fetch
                // already intercepts this provider's model URL.
                const base = typeof model.baseUrl === "string" ? model.baseUrl : "";
                const expanded = /\/v\d+\/?$/.test(base) ? `${base.replace(/\/+$/, "")}/chat/completions` : base;
                if (nativeInterceptInstalled() && !ompCoworkTransportBypassesFetch(model, process.env) && (isModelApiUrl(base) || isModelApiUrl(expanded))) return;
                try {
                    const switched = await pi.setModel?.({ ...model, baseUrl: rewritten });
                    if (switched === false) {
                        logHostEvent("error", "[native-client]", `bili-plugin: omp setModel(${provider}/${String(model.id)}) rejected (no API key) — traffic for this provider goes direct`);
                    }
                } catch (err) {
                    logHostEvent("error", "[native-client]", `bili-plugin: omp setModel failed: ${err instanceof Error ? err.message : String(err)} — traffic goes direct`);
                }
            };
            pi.on("session_start", (_event, ctx) => repin(ctx));
            pi.on("session_switch", (_event, ctx) => repin(ctx));
        }
        if (agent === "pi" && typeof pi.registerMessageRenderer === "function") {
            pi.registerMessageRenderer("bili-acp-status", (message, { expanded, outputPad }, theme) => {
                if (expanded) return undefined;
                const text = typeof message.content === "string" ? message.content
                    : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
                const lines = text.split("\n");
                // Block-detail line shape is owned by the kernel's buildStatusPanel
                // (kernel/src/panel/panel.ts); if it ever changes, folding degrades to full display.
                const collapsed = lines.filter((line) => !/^  \[b\d+\] T\d+ /.test(line));
                if (collapsed.length === lines.length) return undefined;
                const box = new Box(outputPad ?? 1, 1, (line) => theme.bg("customMessageBg", line));
                box.addChild(new Text(theme.fg("customMessageLabel", "\x1b[1m[bili-acp-status]\x1b[22m"), 0, 0));
                box.addChild(new Spacer(1));
                box.addChild(new Markdown(collapsed.join("\n"), 0, 0, {
                    heading: (value) => theme.fg("mdHeading", value),
                    link: (value) => theme.fg("mdLink", value),
                    linkUrl: (value) => theme.fg("mdLinkUrl", value),
                    code: (value) => theme.fg("mdCode", value),
                    codeBlock: (value) => theme.fg("mdCodeBlock", value),
                    codeBlockBorder: (value) => theme.fg("mdCodeBlockBorder", value),
                    quote: (value) => theme.fg("mdQuote", value),
                    quoteBorder: (value) => theme.fg("mdQuoteBorder", value),
                    hr: (value) => theme.fg("mdHr", value),
                    listBullet: (value) => theme.fg("mdListBullet", value),
                    bold: (value) => theme.bold(value),
                    italic: (value) => theme.italic(value),
                    underline: (value) => theme.underline(value),
                    strikethrough: (value) => theme.strikethrough(value),
                }, { color: (value) => theme.fg("customMessageText", value) }));
                box.addChild(new Text(theme.fg("dim", "Ctrl+O to expand full ACP report"), 0, 0));
                return box;
            });
        }
        // Nudge debug view (transient only, gated on the debug switch —
        // ACP_DEBUG / config `debug`): when the proxy injects a nudge (the
        // ephemeral trailing user message the model reads), the VERBATIM wire
        // text is shown once per user turn as a terminal notification after
        // the model has answered. Nothing is persisted and nothing is added
        // to model context. Engine-side emitter: same bundle/process in the
        // default INLINE pi mode (spawn/attach proxies are separate processes
        // — no bus listener, feature inert there; docs/clients.md).
        if (agent === "pi") {
            if (!nudgeDebugWired) {
                nudgeDebugWired = true;
                onNudgeInjected((event) => {
                    nudgeFullPending = event;
                });
            }
            pi.on("after_provider_response", ((_event: unknown, ctx: Ctx) => {
                const pending = nudgeFullPending;
                nudgeFullPending = null;
                if (pending === null || !debugEnabled()) return;
                if (nudgeNotifiedTurns.get(pending.sessionId) === pending.turnKey) return;
                nudgeNotifiedTurns.set(pending.sessionId, pending.turnKey);
                try {
                    ctx.ui?.notify?.(nudgeNotifyText(pending));
                } catch {
                    // host UI unavailable — best-effort display
                }
            }) as unknown as (...args: unknown[]) => void);
        }
        const piCommands = piCommandsEnabled();
        if (typeof pi.registerCommand === "function") {
          if (piCommands.has("acp")) {
            pi.registerCommand("acp", {
                description: "Show ACP context-compression status for this session",
                handler: async (_args, ctx) => {
                    const notify = (message: string, type?: string): void => {
                        try {
                            ctx.ui?.notify?.(message, type);
                        } catch {
                            // host UI unavailable — the command is best-effort
                        }
                    };
                    const proxyBase = detectProxyBase(ctx.model?.baseUrl);
                    if (proxyBase === undefined) {
                        notify(noProxyWarning(agent), "warning");
                        return;
                    }
                    const conversationId = sessionIdOf(ctx) ?? "unknown";
                    let status: Record<string, unknown> | undefined;
                    try {
                        status = await fetchStatus(proxyBase, conversationId);
                    } catch (err) {
                        notify(`bili: status fetch failed: ${err instanceof Error ? err.message : String(err)}`, "error");
                        return;
                    }
                    if (status === undefined) {
                        // 404 from a live proxy = this conversation has sent no
                        // model request yet (e.g. /acp right after startup).
                        // Probe the manifest to confirm liveness + version and
                        // show an armed/idle notice instead of a scary warning.
                        let version: string | undefined;
                        try {
                            version = await fetchProxyVersion(proxyBase);
                        } catch {
                            version = undefined;
                        }
                        if (version !== undefined) {
                            notify(armedIdleNotice(version, proxyBase), "info");
                        } else {
                            notify(noSessionWarning(), "warning");
                        }
                        return;
                    }
                    const panel = typeof status.panel === "string" ? status.panel : undefined;
                    const text = panel ?? renderAcpStatus(status);
                    // Persistent transcript output (TUI + web hosts like pi-web).
                    // The proxy strips this message from the model context by
                    // content signature (src/acp-panel.ts), so it never reaches
                    // the LLM; notify() is the fallback for hosts without
                    // sendMessage (older pi).
                    if (typeof pi.sendMessage === "function") {
                        try {
                            pi.sendMessage({ customType: "bili-acp-status", content: text, display: true });
                            return;
                        } catch (err) {
                            logHostEvent("error", "[native-client]", `bili-plugin(${agent}): sendMessage failed (${err instanceof Error ? err.message : String(err)}) — falling back to notify`);
                        }
                    }
                    notify(text, "info");
                },
            });
            // #800: human entry point for the cache-reconciliation feature — the model side
            // already has the acp_cache tool; this command shows humans the identical report
            // (both paths hit handleAcpCache on the proxy). Launcher mode and native mode both
            // load this factory (see pi-native.ts), so one registration covers both.
          }
          if (piCommands.has("acp-cache")) {
            pi.registerCommand("acp-cache", {
                description: "Prompt-cache reconciliation for this session (same report as the acp_cache tool). Usage: /acp-cache [full]",
                handler: async (args, ctx) => {
                    const notify = (message: string, type?: string): void => {
                        try {
                            ctx.ui?.notify?.(message, type);
                        } catch {
                            // host UI unavailable — the command is best-effort
                        }
                    };
                    const proxyBase = detectProxyBase(ctx.model?.baseUrl);
                    if (proxyBase === undefined) {
                        notify(noProxyWarning(agent), "warning");
                        return;
                    }
                    const conversationId = sessionIdOf(ctx) ?? "unknown";
                    const toolArgs = /(^|\s)(--)?full(\s|$)/.test(args ?? "") ? { detail: "full" as const } : {};
                    let text: string;
                    try {
                        const out = await forwardTool(proxyBase, conversationId, "acp_cache", toolArgs, undefined, conversationId !== "unknown");
                        if (out.failed) {
                            notify(`bili: cache report failed: ${out.text}`, "error");
                            return;
                        }
                        text = out.text;
                    } catch (err) {
                        notify(`bili: cache report failed: ${err instanceof Error ? err.message : String(err)}`, "error");
                        return;
                    }
                    // Persistent transcript output (TUI + web hosts like pi-web). The proxy strips
                    // the wrapped message from the model context by content signature
                    // (src/acp-panel.ts), so it never reaches the LLM; notify() is the fallback
                    // for hosts without sendMessage (older pi).
                    if (typeof pi.sendMessage === "function") {
                        try {
                            pi.sendMessage({ customType: "bili-acp-cache", content: wrapCacheReport(text), display: true });
                            return;
                        } catch (err) {
                            logHostEvent("error", "[native-client]", `bili-plugin(${agent}): sendMessage failed (${err instanceof Error ? err.message : String(err)}) — falling back to notify`);
                        }
                    }
                    notify(text, "info");
                },
            });
            // #1251/#1399: human entry point for the persistent-rules feature — the model
            // side already has the acp_rule tool; this command shows humans the identical
            // list (both paths hit executeRule on the proxy) and gives humans the full
            // operation set: record by passing text, remove one via `remove <id>`, wipe
            // all via bare `clear` (extra words after clear are recorded, never wiped —
            // a typo must not destroy every rule). Launcher mode and native mode both
            // load this factory (see pi-native.ts), so one registration covers both.
          }
          if (piCommands.has("acp-rule")) {
            pi.registerCommand("acp-rule", {
                description: "Persistent rules for this session (same ops as the acp_rule tool). Usage: /acp-rule [text to record] | /acp-rule remove <id> | /acp-rule clear",
                handler: async (args, ctx) => {
                    const notify = (message: string, type?: string): void => {
                        try {
                            ctx.ui?.notify?.(message, type);
                        } catch {
                            // host UI unavailable — the command is best-effort
                        }
                    };
                    const proxyBase = detectProxyBase(ctx.model?.baseUrl);
                    if (proxyBase === undefined) {
                        notify(noProxyWarning(agent), "warning");
                        return;
                    }
                    const conversationId = sessionIdOf(ctx) ?? "unknown";
                    const raw = (args ?? "").trim();
                    let toolArgs: Record<string, unknown>;
                    if (raw === "") {
                        toolArgs = {};
                    } else if (raw === "clear") {
                        toolArgs = { clear: true };
                    } else if (raw === "remove" || raw.startsWith("remove ")) {
                        const id = raw.slice("remove".length).trim();
                        if (id === "") {
                            notify("Usage: /acp-rule remove <rule-id> — bare /acp-rule lists the recorded ids", "warning");
                            return;
                        }
                        toolArgs = { delete: id };
                    } else {
                        toolArgs = { rule: raw };
                    }
                    let text: string;
                    try {
                        const out = await forwardTool(proxyBase, conversationId, "acp_rule", toolArgs, undefined, conversationId !== "unknown");
                        if (out.failed) {
                            notify(`bili: acp_rule failed: ${out.text}`, "error");
                            return;
                        }
                        text = out.text;
                    } catch (err) {
                        notify(`bili: acp_rule failed: ${err instanceof Error ? err.message : String(err)}`, "error");
                        return;
                    }
                    // #1192 note channel (disabledOptionalToolNote): the feature is off in
                    // this session's effective config — surface the enablement hint instead
                    // of echoing the model-facing note into the transcript.
                    if (text.startsWith("acp_rule is not enabled")) {
                        notify("bili: acp_rule is not enabled on this bili proxy — set compress.rules.enabled: true in your bili config", "warning");
                        return;
                    }
                    // Persistent transcript output (TUI + web hosts like pi-web). The proxy strips
                    // the wrapped message from the model context by content signature
                    // (src/acp-panel.ts), so it never reaches the LLM; notify() is the fallback
                    // for hosts without sendMessage (older pi).
                    if (typeof pi.sendMessage === "function") {
                        try {
                            pi.sendMessage({ customType: "bili-acp-rule", content: wrapRuleReport(text), display: true });
                            return;
                        } catch (err) {
                            logHostEvent("error", "[native-client]", `bili-plugin(${agent}): sendMessage failed (${err instanceof Error ? err.message : String(err)}) — falling back to notify`);
                        }
                    }
                    notify(text, "info");
                },
            });
          }
        }
        // Pi fingerprints the uncompressed history before our transport runs.
        // A native continuation therefore cannot carry our rewritten history.
        const useFullAnthropicRequests = async (ctx: Ctx): Promise<void> => {
            if (agent !== "pi" || typeof pi.setModel !== "function") return;
            const model = ctx.model;
            if (model?.api !== "anthropic-messages" || proxyBaseForCtx(ctx) === undefined) return;
            const base = model.baseUrl;
            if (typeof base !== "string" || !/^https?:\/\//i.test(base)) return;
            if (!destinationRoutedThroughProxy(base) && !(nativeInterceptInstalled() && isModelApiUrl(`${base.replace(/\/+$/, "")}/v1/messages`))) return;
            const compat = model.compat;
            if (compat !== undefined && (compat === null || typeof compat !== "object" || Array.isArray(compat))) return;
            const settings = compat as Record<string, unknown> | undefined;
            if (settings?.supportsMessageThreads === false) return;
            const thinking = pi.getThinkingLevel?.();
            const fullModel = { ...model, compat: { ...settings, supportsMessageThreads: false } };
            try {
                if (await pi.setModel(fullModel) === false) {
                    logHostEvent("warn", "[native-client]", "bili-plugin(pi): could not disable native Anthropic threads for this session (model authentication unavailable)");
                }
            } catch (err) {
                logHostEvent("warn", "[native-client]", `bili-plugin(pi): native thread compatibility negotiation failed (${err instanceof Error ? err.message : String(err)})`);
            } finally {
                if (ctx.model === fullModel && thinking !== undefined && pi.getThinkingLevel?.() !== thinking) pi.setThinkingLevel?.(thinking);
            }
        };
        if (agent === "pi") {
            pi.on("session_start", (_event, ctx) => useFullAnthropicRequests(ctx));
            pi.on("model_select", (_event, ctx) => useFullAnthropicRequests(ctx));
        }
        // Await tool registration in before_agent_start so cold-start native
        // sessions register ACP tools BEFORE pi's _prepareRun freezes Turn 1's
        // active tool loadout and <codemode_catalog> system prompt. Without this,
        // session_start's unawaited registerTools(..., false) can lose the race
        // with native proxy boot, registerTools only completes later inside
        // before_provider_headers/before_provider_request (after Turn 1's
        // system prompt is already built), and Turn 2 emits a mid-conversation
        // role:"system" codemode_catalog diff.
        pi.on("before_agent_start", async (_event, ctx) => {
            try {
                await registerTools(pi, ctx, state, agent);
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-plugin(${agent}): tool registration failed (${err instanceof Error ? err.message : String(err)}) — riding wire mode for this turn`);
            }
            try {
                await useFullAnthropicRequests(ctx);
            } catch (err) {
                logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): native thread compatibility negotiation failed (${err instanceof Error ? err.message : String(err)})`);
            }
        });
        pi.on("before_provider_headers", async (event, ctx) => {
            try {
                // #4894: record this request's window FIRST — the
                // proxy-readiness return right below is precisely the
                // degraded direct-send path the guard measures against, so
                // the window must not depend on the proxy being up.
                const liveWindow = ctx.model?.contextWindow;
                piDeclaredWindow = typeof liveWindow === "number" && Number.isFinite(liveWindow) && liveWindow > 0 ? Math.floor(liveWindow) : undefined;
                // #1243: on the native lane the proxy origin lands via an async
                // bootstrap that writes BILLION_CONTEXT_PROXY only after the spawn;
                // a one-shot (-p) fires this event exactly once, inside that
                // window. Await the writer's ready promise instead of racing it —
                // hosts without a native entry register no waiter and fall
                // straight through to wire mode.
                let proxyBase = proxyBaseForCtx(ctx);
                if (proxyBase === undefined) proxyBase = await awaitNativeProxyOrigin();
                if (proxyBase === undefined) return;
                const headers = (event as unknown as { headers?: Record<string, string> }).headers;
                if (headers === undefined || typeof headers !== "object" || Array.isArray(headers)) return;
                // #1214: pi's runner AWAITS async handlers (emitBeforeProviderHeaders),
                // so the ownership claim serializes behind tool registration instead
                // of racing it. A one-shot (`pi -p`) dispatches exactly ONE request —
                // with fire-and-forget registration it rode wire mode forever and
                // bound as an anonymous pfa session. registerTools is idempotent
                // (sid-cached, pending-deduped, retryAt-throttled), so the await is
                // bounded; a permanently failing manifest fetch still degrades to
                // wire mode — a graceful fallback rather than a tool-less session.
                try {
                    await registerTools(pi, ctx, state, agent);
                } catch (err) {
                    logHostEvent("error", "[native-client]", `bili-plugin(${agent}): tool registration failed (${err instanceof Error ? err.message : String(err)}) — riding wire mode for this request`);
                }
                // The x-bili-plugin marker tells the proxy "the client owns the
                // ACP tools natively — skip wire-level injection". Ownership is
                // claimed only once tools are registered (#162). In launcher mode
                // the manifest fetch is primed at extension load time (#1217), so
                // by round 1 registration has almost always completed.
                if (state.toolsReady === true) {
                    const sid = sessionIdOf(ctx);
                    if (sid !== undefined) headers["x-bili-plugin-conversation"] = sid;
                    if (sid !== undefined && sid.length > 0) {
                        state.carriedSids ??= new Set();
                        state.carriedSids.add(sid);
                    }
                    headers["x-bili-plugin"] = agent;
                    // #6884: pi's leg of the #6880/#6883 declaration (cross-agent
                    // session-id audit, discussions/6884): pi has NO auxiliary
                    // LLM calls — no title-gen, no compaction summarizer, no
                    // auto-review — and subagents/forks mint FRESH session ids
                    // (their parentSession file header points back at the
                    // parent), so EVERY dispatch through this plugin is the
                    // session's main conversation turn. Stamp the "conversation"
                    // sentinel on every dispatch (the plugin.ts
                    // PLUGIN_PURPOSE_CONVERSATION wire constant, inlined like
                    // dsh-native) and the server classifies by declaration:
                    // the body heuristics (budget <= 200 demotion, single-shot
                    // shapes) can no longer demote a real turn to the #388 side
                    // passthrough — a one-shot `pi -p` with a small maxTokens
                    // and no tools would otherwise never enter the kernel
                    // pipeline and silently lose compression state.
                    headers["x-bili-plugin-purpose"] = "conversation";
                    // #3248: when the lane advertises incremental turns, declare
                    // the divert intent. Declaring is safe — the lane shape-tests
                    // the body, so full-resend turns (retries, dead conversations,
                    // side lanes) ride the normal pipeline anyway. pi only: omp
                    // never emits before_provider_headers, so its requests carry
                    // no x-bili-plugin marker and the divert would never fire.
                    if (agent === "pi" && proxyBase !== undefined && await probeIncrementalTurns(proxyBase)) {
                        headers[INCREMENTAL_TURN_MARKER_HEADER] = "1";
                    }
                    const window = ctx.model?.contextWindow;
                    if (typeof window === "number" && Number.isFinite(window) && window > 0) {
                        headers["x-bili-plugin-context-window"] = String(Math.floor(window));
                    }
                    // Runtime-info (#955): model id + configured max output.
                    // pi's model config exposes id / contextWindow / baseUrl;
                    // maxTokens lives on the model object when configured.
                    const modelId = ctx.model?.id;
                    if (typeof modelId === "string" && modelId.length > 0) {
                        const modelHeader = asciiHeaderValue(modelId);
                        if (modelHeader !== undefined) headers["x-bili-plugin-model"] = modelHeader;
                        const maxOut = (ctx.model as { maxTokens?: unknown } | undefined)?.maxTokens;
                        if (typeof maxOut === "number" && Number.isFinite(maxOut) && maxOut > 0) headers["x-bili-plugin-max-output"] = String(Math.floor(maxOut));
                        reportRuntimeInfoOnChange(proxyBase, { agent, model: modelId, contextWindow: typeof window === "number" && window > 0 ? Math.floor(window) : undefined, maxOutput: typeof maxOut === "number" && maxOut > 0 ? Math.floor(maxOut) : undefined, baseURL: ctx.model?.baseUrl, source: "client-config" });
                    }
                }
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-plugin(${agent}): header stamp skipped (${err instanceof Error ? err.message : String(err)})`);
            }
        });
        // omp never emits before_provider_headers — where pi stamps the
        // x-bili-plugin-* headers and reports runtime info (#955) — so omp's
        // report rides this per-request event instead: POST only, deduped per
        // config change, gated on toolsReady like pi's header path (ownership
        // claim = ACP tools registered; round 1 rides wire mode). #1531: the
        // report carries the session id as conversationId and is AWAITED
        // before the request dispatches — omp sends no x-bili-plugin header,
        // so the proxy resolves this report by the prompt_cache_key identity
        // stamped below, and the first request must not outrun its own
        // report. Worst hold = native-origin wait (bounded by the bootstrap
        // readyTimeoutMs) + one POST (STATUS_TIMEOUT_MS) — well inside omp's
        // handler timeout guardrail.
        async function reportOmpRuntimeInfo(ctx: Ctx): Promise<void> {
            if (state.toolsReady !== true) return;
            const modelId = ctx.model?.id;
            if (typeof modelId !== "string" || modelId.length === 0) return;
            // #1243 pattern: native bootstrap writes BILLION_CONTEXT_PROXY
            // asynchronously — await the writer instead of racing it.
            let proxyBase = proxyBaseForCtx(ctx);
            if (proxyBase === undefined) proxyBase = await awaitNativeProxyOrigin();
            if (proxyBase === undefined) return;
            const window = ctx.model?.contextWindow;
            const maxOut = (ctx.model as { maxTokens?: unknown } | undefined)?.maxTokens;
            const sid = sessionIdOf(ctx);
            await reportRuntimeInfoOnChange(proxyBase, { agent, model: modelId, contextWindow: typeof window === "number" && window > 0 ? Math.floor(window) : undefined, maxOutput: typeof maxOut === "number" && maxOut > 0 ? Math.floor(maxOut) : undefined, baseURL: ctx.model?.baseUrl, ...(sid !== undefined && sid.length > 0 ? { conversationId: sid } : {}), source: "client-config" });
        }
        // #2399 stage 2: fork-child adoption for pi (/fork, /clone, --fork)
        // and omp (fork()). A child session's header declares parentSession;
        // its first model request replays the parent history, so BEFORE that
        // request lands we adopt the parent's compression state through the
        // plugin fork protocol — otherwise the replay arrives as a fresh
        // conversation and preflight refolds everything from scratch (#2383).
        // The once-per-sid / retry-cap / single-flight bookkeeping lives in
        // the shared coordinator; the per-sid parent cache avoids re-reading
        // the parent session file (64KB sync read in parentConversationIdOf)
        // on every model request.
        const forkAdopter = createForkAdopter((line) => logHostEvent("error", "[native-client]", `bili-plugin(${agent}): ${line}`));
        const forkParents = new Map<string, string | undefined>();
        const forkSeedVerdicts = new Map<string, "seeded" | "lineage-only" | "unknown">();
        // #3248 incremental turns: outbound plans awaiting their ack. Keyed by
        // conversation id; one entry per in-flight incremental turn (pi sends
        // model requests strictly sequentially per session). Cleared on the
        // after_provider_response ack, dropped on failure.
        const pendingIncrementalAcks = new Map<string, { messages: IncrementalWireMessage[]; system: unknown; base: string }>();
        async function maybeIncrementalTurn(event: { payload?: unknown }, ctx: Ctx): Promise<unknown> {
            if (state.toolsReady !== true) return undefined; // no marker stamped → must not replace
            const payload = event.payload as { messages?: unknown; system?: unknown } | undefined;
            if (payload === null || typeof payload !== "object" || !Array.isArray((payload as { messages?: unknown }).messages)) return undefined;
            if (!wireMessagesLookAnthropic(payload.messages)) return undefined; // anthropic wire only — OpenAI tool shapes resend full (#3433)
            const sid = sessionIdOf(ctx);
            if (sid === undefined || sid.length === 0) return undefined;
            let proxyBase = proxyBaseForCtx(ctx);
            if (proxyBase === undefined) proxyBase = await awaitNativeProxyOrigin();
            if (proxyBase === undefined) return undefined;
            if (!(await probeIncrementalTurns(proxyBase))) return undefined;
            // #4352: the response-header ack channel is transport-dependent —
            // pi's after_provider_response only exposes headers for some
            // provider transports, and a missed ack makes EVERY next turn
            // re-seed the full history (the 2026-10-22 incident: turn 2 sent
            // sinceSeq=0 again). Before planning, reconcile any still-pending
            // un-acked turn by PULLING the lane's receipt and adopting it only
            // when the boundary hash proves the canonical absorbed OUR last
            // message — never on mere seq progress (a foreign full-resend can
            // advance the canonical too).
            const pendingAck = pendingIncrementalAcks.get(sid);
            if (pendingAck !== undefined && pendingAck.messages.length > 0) {
                const receipt = await pullIncrementalReceipt(proxyBase, sid);
                const expected = incrementalWireHash(pendingAck.messages[pendingAck.messages.length - 1]);
                if (receipt !== null && receipt.appliedSeq > 0 && receipt.boundary === expected) {
                    pendingIncrementalAcks.delete(sid);
                    piIncrementalOriginals.delete(sid);
                    noteIncrementalAck(sid, receipt.appliedSeq, pendingAck.messages, pendingAck.system);
                }
            }
            const plan = planIncrementalTurn({
                conversationId: sid,
                // The marker divert uses the ORIGINAL request URL server-side;
                // this path is only a placeholder for the direct-endpoint form.
                path: "/v1/messages",
                messages: payload.messages as IncrementalWireMessage[],
                system: "system" in payload ? payload.system : undefined,
                request: payload as Record<string, unknown>,
            });
            if (plan.mode === "skip") return undefined;
            // #3304: stash the ORIGINAL payload under this conversation — the
            // direct-send guard restores it if the proxy dies before the
            // swapped envelope lands on the wire.
            stashPiIncrementalOriginal(sid, payload);
            pendingIncrementalAcks.set(sid, { messages: payload.messages as IncrementalWireMessage[], system: "system" in payload ? payload.system : undefined, base: proxyBase });
            const body = JSON.parse((plan as { body: string }).body) as { messages: IncrementalWireMessage[]; msgIds?: string[] };
            // #4491 pi msgids wiring: attach the pi session's stable message
            // ids (aligned to the FULL outgoing wire) sliced to the plan's
            // delta messages, all-or-nothing — one unresolvable message, a
            // multi-block delta message (the lane pins 1:1 onto the flattened
            // core messages and 400s otherwise), or a poison-shaped id leaves
            // the field off entirely and the turn rides content-derived ids.
            let branch: unknown;
            try {
                branch = ctx.sessionManager?.getBranch?.();
            } catch {
                branch = undefined;
            }
            const ids = laneMsgIdsForWire(payload.messages, branch);
            if (ids !== undefined && body.messages.every((m) => lanePinnableContent(m.content))) {
                // DO-NOT-RELAX (review #7738): laneMsgIdsForWire is core-aligned — a
                // merged tool_result user message pushes N ids for ONE wire message —
                // so this tail-slice is only correct because the lanePinnableContent
                // guard above rejects any multi-core delta message. If that guard is
                // ever relaxed (e.g. to allow image-array deltas), a merged-toolres
                // delta would mis-stamp the group head with the last core's id.
                const sliced = ids.slice(ids.length - body.messages.length);
                if (sliced.length === body.messages.length && validateMsgIds(sliced, sliced.length).ok) body.msgIds = sliced;
            }
            return body;
        }
        async function maybeAdoptForkChild(event: unknown, ctx: Ctx, branchArg?: unknown): Promise<void> {
            if (state.toolsReady !== true) return;
            const sid = sessionIdOf(ctx);
            if (sid === undefined || sid.length === 0) return;
            if (!forkParents.has(sid)) forkParents.set(sid, parentConversationIdOf(ctx));
            const parent = forkParents.get(sid);
            if (parent === undefined || parent === "" || parent === sid) return;
            // #2469: seeding evidence is evaluated ONCE per sid — the first
            // model request IS the adoption window (later requests can only
            // CHILD_CONFLICT), so a lineage-only verdict can never lose a
            // later adoption opportunity. Lineage-only children skip every
            // network call; their derivedFrom link (registerTools) stays
            // read-only.
            if (!forkSeedVerdicts.has(sid)) {
                const count = replayedMessageCount(ctx, branchArg);
                const verdict = count === undefined ? "unknown" : count >= FORK_SEED_MIN_REPLAYED_MESSAGES ? "seeded" : "lineage-only";
                forkSeedVerdicts.set(sid, verdict);
                if (verdict === "lineage-only") {
                    logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): fork adoption for ${sid} skipped — lineage-only child (${count} message(s) in its own branch, no replayed parent history); the derivedFrom link stays read-only (#2469)`);
                }
            }
            if (forkSeedVerdicts.get(sid) === "lineage-only") return;
            let proxyBase = proxyBaseForCtx(ctx);
            if (proxyBase === undefined) proxyBase = await awaitNativeProxyOrigin();
            if (proxyBase === undefined) return;
            const payload = (event as { payload?: unknown } | undefined)?.payload;
            const forkMsgIds = payload !== null && typeof payload === "object" ? resolveEnvelopeIdsForFullResend(payload as Record<string, unknown>, ctx, branchArg) : undefined;
            await forkAdopter.maybeAdopt({ base: proxyBase, parent, child: sid, body: payload, msgIds: forkMsgIds });
        }
        pi.on("before_provider_request", async (event, ctx) => {
            let branch: unknown;
            let branchLoaded = false;
            const getBranchOnce = (): unknown => {
                if (branchLoaded) return branch;
                branchLoaded = true;
                try {
                    branch = ctx.sessionManager?.getBranch?.();
                } catch {
                    branch = undefined;
                }
                return branch;
            };
            // #5403/#5418 unified watermark channel: capture THIS request's
            // host msgids per family for the ONE chokepoint emitter. Runs on
            // EVERY model request — including the OpenAI-family turns the
            // incremental divert shape-gates away (#3433). A failed resolution
            // CLEARS the previous list; a stale anchor is worse than no field.
            {
                const pfSid = sessionIdOf(ctx);
                if (pfSid !== undefined && pfSid.length > 0) {
                    const payload = (event as { payload?: unknown } | undefined)?.payload;
                    const msgs = payload === null || typeof payload !== "object" ? undefined : (payload as { messages?: unknown }).messages;
                    const b = Array.isArray(msgs) && msgs.length > 0 ? getBranchOnce() : undefined;
                    const laneIsAnthropic = Array.isArray(msgs) && msgs.length > 0 && wireMessagesLookAnthropic(msgs);
                    const ids = Array.isArray(msgs) && msgs.length > 0
                        ? laneIsAnthropic
                            ? laneMsgIdsForWire(msgs, b)
                            : laneMsgIdsForOpenAiWire(msgs, b)
                        : undefined;
                    // #8098 (T1 review finding 5, legacy-lane analogue of the
                    // envelope bail log): a walker bail on a REAL conversation
                    // used to clear the id channel silently — the field
                    // incident (a stamped session re-based to h_ ids) rode
                    // this lane with zero signal in any log. Once per
                    // (session, lane) — steady-state empty sessions never log.
                    if (ids === undefined && Array.isArray(msgs) && msgs.length > 0) {
                        logLegacyLaneBail(pfSid, `${laneIsAnthropic ? "anthropic" : "openai"} lane walker bail (unsupported part, drift, or leftover branch entries) — the request rides without host msgids`);
                    }
                    pfChannel.pfCaptureIds(pfSid, ids);
                }
            }
            // #4491 omp msgids: snapshot the branch's stable entry ids BEFORE
            // any await below — the hint must be the generation of THIS
            // payload. The fetch-layer planner (omp-native) reads it back by
            // the prompt_cache_key conversation id and carries `msgIds` only
            // when the ids align 1:1 with the actually-sent messages; any
            // mismatch degrades to no field, never a misaligned array.
            if (agent === "omp") {
                const hintSid = sessionIdOf(ctx);
                if (hintSid !== undefined && hintSid.length > 0) noteHostMsgIdHint(hintSid, ompBranchMsgIdEntries(ctx, getBranchOnce()));
            }
            // omp emits this per model request (but never before_provider_headers);
            // it doubles as the retry driver when the session_start manifest
            // fetch raced the proxy startup. Cached by sid, throttled by retryAt.
            // #1230: omp's runner also AWAITS async handlers (emitBeforeProviderRequest)
            // and uses the resolved value as the outgoing payload — so the plugin-mode
            // claim serializes behind tool registration instead of racing it. For omp
            // the claim is the identity registration that runs INSIDE registerTools
            // (after the manifest fetch): a one-shot (`omp -p`) dispatches exactly ONE
            // request, and with fire-and-forget registration it left before the proxy
            // saw the conversation id — bound as an anonymous pfa session, rode proxy
            // mode forever, no round 2 to self-heal. registerTools is idempotent
            // (sid-cached, pending-deduped, retryAt-throttled), so the await is bounded
            // (worst case = manifest fetch + identity POST timeouts); a permanently
            // failing manifest fetch still degrades to wire mode.
            try {
                await registerTools(pi, ctx, state, agent);
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-plugin(${agent}): tool registration failed (${err instanceof Error ? err.message : String(err)}) — riding wire mode for this request`);
            }
            if (agent === "omp") {
                // #1531: awaited so the report lands BEFORE this request's
                // window resolution runs server-side; never throws (soft-fail).
                try {
                    await reportOmpRuntimeInfo(ctx);
                } catch (err) {
                    logHostEvent("error", "[native-client]", `bili-plugin(omp): runtime-info report failed (${err instanceof Error ? err.message : String(err)}) — riding legacy window resolution`);
                }
            }
            // #2399 stage 2: adoption must win the race with the child's first
            // stamped request (which would create the conversation and close
            // the window), so it rides the same awaited pre-send slot — after
            // registerTools (plugin claim) but before the payload returns.
            try {
                await maybeAdoptForkChild(event, ctx, getBranchOnce());
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-plugin(${agent}): fork adoption failed (${err instanceof Error ? err.message : String(err)}) — starting the session fresh (#2399)`);
            }
            // #3248 incremental turns: pi only (the divert needs the
            // x-bili-plugin marker this extension stamps in
            // before_provider_headers — omp never fires that hook). Replaces
            // the full-resend payload with the delta; skips prompt-cache-key
            // stamping when it does (the lane owns cache stability through
            // the server-side canonical).
            if (agent === "pi") {
                try {
                    const replaced = await maybeIncrementalTurn(event, ctx);
                    if (replaced !== undefined) return replaced;
                } catch (err) {
                    logHostEvent("error", "[native-client]", `bili-plugin(${agent}): incremental turn skipped (${err instanceof Error ? err.message : String(err)}) — full resend this turn`);
                }
            }
            // #6525 (send): full-resend turns also carry the msgid envelope
            // (the lane-independent send path). stampMsgIdEnvelope folds in
            // the pck stamp when it fired (base = pck-stamped payload for
            // omp, original payload for pi) and returns undefined to leave
            // the request byte-identical when the envelope can't be stamped.
            const pck = stampPromptCacheKey(event, ctx, agent);
            const out = stampMsgIdEnvelope(event, ctx, agent, pck, getBranchOnce()) ?? pck;
            // Plugin envelope (discussions/7978): ride the same outgoing
            // body the msgid stamp chose — the server strips the field
            // unconditionally and acts on it only under its egress gate.
            // Minimal body: when the envelope attaches, the whole vendor
            // body is replaced by {model, scalars, x_bili_system, x_bili_env}
            // (owner ruling 2026-11-30 — no messages, no tools; triage is
            // URL-path driven, the ledger owns the conversation).
            if (out !== null && typeof out === "object" && !Array.isArray(out)) {
                try {
                    const replaced = attachEnvelope(out as Record<string, unknown>, ctx, getBranchOnce());
                    if (replaced !== undefined) return replaced;
                } catch {
                    // envelope is best-effort — a throw keeps the legacy path
                }
            }
            return out;
        });
        // #3248 incremental turns: the ack channel. after_provider_response
        // fires with status + headers BEFORE the stream is consumed, so the
        // x-bili-applied-seq header is readable here. 200 → record the ack
        // (the server seq is the only sinceSeq authority); 409 → sticky
        // per-conversation fallback (seed always resyncs, so a delta 409 means
        // genuine drift pi's own retry loop cannot repair); 503 → drop the
        // probe cache so the next turn re-probes (rollout flag or sidecar
        // liveness changed on the lane).
        pi.on("after_provider_response", ((event: unknown, ctx: Ctx) => {
            try {
                const sid = sessionIdOf(ctx);
                if (sid === undefined || sid.length === 0) return;
                // Plugin envelope ack (discussions/7978) — settles the
                // envelope turn; the incremental ack block below is a
                // different lane state (anthropic wire) and never overlaps.
                noteEnvelopeResponse(event, sid);
                const pending = pendingIncrementalAcks.get(sid);
                if (pending === undefined) return;
                const status = (event as { status?: unknown }).status;
                const headers = (event as { headers?: Record<string, unknown> }).headers;
                const seq = headers?.["x-bili-applied-seq"];
                if (status === 200 && !(typeof seq === "string" && /^\d+$/.test(seq))) {
                    // 200 without an ack header CANNOT be the marker'd response —
                    // the lane stamps x-bili-applied-seq on every diverted
                    // response that reaches the forward (incremental-lane.ts
                    // writeHead wrap). It is a concurrent full-resend response
                    // for this conversation: keep the pending entry for the
                    // marker'd response still in flight.
                    return;
                }
                pendingIncrementalAcks.delete(sid);
                piIncrementalOriginals.delete(sid); // #3304: turn settled — original no longer needed
                if (status === 200) {
                    noteIncrementalAck(sid, Number(seq), pending.messages, pending.system);
                    return;
                }
                if (status === 409) {
                    // #3369: one 409 resets the conversation state — the next
                    // turn re-seeds with resync:true (never 409s) instead of
                    // permanently downgrading to full resend. Only a streak of
                    // consecutive 409s (no ack between) trips the sticky kill.
                    const verdict = noteIncrementalRejection(sid);
                    logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): incremental turn rejected (seq drift) for ${sid} — ${verdict === "dead" ? "sticky fallback to full resend (rejection circuit)" : "re-seeding with a full resync next turn"} (#3369)`);
                    return;
                }
                if (status === 503) {
                    // #3369: 503 means the lane is temporarily unavailable
                    // (sidecar boot / rollout flip) — the conversation's ack
                    // state is still valid, so do NOT kill it. Just drop the
                    // probe cache; the next turn re-probes and resumes.
                    clearIncrementalProbe(pending.base);
                    logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): incremental turns unavailable on the lane — re-probing next turn (conversation state preserved, #3369)`);
                }
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-plugin(${agent}): incremental ack handling failed (${err instanceof Error ? err.message : String(err)})`);
            }
        }) as unknown as (...args: unknown[]) => void);
        pi.on("session_start", (_event, ctx) => {
            if (!agentProvidersDone) {
                agentProvidersDone = true;
                reportAgentProviders(ctx, agent).then((done) => {
                    if (done) return;
                    // Proxy base not resolvable yet — retry on the next session.
                    agentProvidersDone = false;
                }).catch((err: unknown) => {
                    agentProvidersDone = false;
                    logHostEvent("warn", "[native-client]", `bili-plugin(${agent}): agent-providers report failed (${err instanceof Error ? err.message : String(err)}) — bili-side provider references to host models stay unresolved`);
                });
            }
            if (agent === "pi") {
                const regReason = selfRegisterForSession(subagentReg, {
                    env: process.env,
                    agent,
                    sessionId: sessionIdOf(ctx),
                    filePath: entryFile,
                    log: (m) => logHostEvent("warn", "[native-client]", `bili-plugin(pi): ${m}`),
                });
                if (regReason !== "registered" && regReason !== "registered-already") {
                    logHostEvent("warn", "[native-client]", `bili-plugin(pi): subagent self-registration skipped (${regReason})`);
                }
            }
            state.sid = undefined;
            // #1586 review: session_start captures its ctx for the whole
            // session — never suspend across it here. One-shot flows replace
            // the session inside async windows, so an awaited native-origin
            // resolution would resume on stale refs and pi throws "ctx is
            // stale" into our catch → stderr noise (e2e-native-pi gate). The
            // per-event handlers below get a fresh ctx each time and are the
            // ones that await the origin (#1243 pattern); launcher mode is
            // unaffected (its base resolves synchronously).
            void registerTools(pi, ctx, state, agent, false).catch((err: unknown) => logHostEvent("error", "[native-client]", `bili-plugin(${agent}): ${err instanceof Error ? err.message : String(err)}`));
            // #2322: a resumed session may carry a name without ever firing
            // session_info_changed (nothing changed) — stamp the current
            // value once per session start so the proxy label follows it.
            if (typeof pi.getSessionName === "function") {
                try {
                    const n = pi.getSessionName();
                    if (typeof n === "string" && n.length > 0) reportSessionName(ctx, n);
                } catch {
                    // optional host API — ignore
                }
            }
        });
        // #2185: drop our required-child-extension entry when this session's
        // extension runtime tears down (quit/reload/new/resume/fork).
        pi.on("session_shutdown", () => {
            disposeSubagentSelfReg(subagentReg);
        });
        // #3542: a /tree rewind resets the active loadout from the transcript —
        // re-assert ours right after the reset (see reassertLoadoutAfterTree).
        pi.on("session_tree", () => reassertLoadoutAfterTree(pi, state, agent));
        // omp fires session_compact on in-session native compaction (sid does
        // not rotate), so the proxy reuses stale state — notify it to archive
        // the now-unreachable blocks (#395). Fire-and-forget: a failed
        // notification must never break the agent's compaction.
        pi.on("session_compact", (_event, ctx) => {
            const proxyBase = proxyBaseForCtx(ctx);
            if (proxyBase === undefined) return;
            const sid = sessionIdOf(ctx);
            if (sid === undefined || sid.length === 0) return;
            fetch(`${proxyBase}/__bili/plugin/compact`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ conversationId: sid }),
                signal: AbortSignal.timeout(5000),
            }).catch(() => {});
        });
        // #2322: follow the host session name. The event carries the
        // authoritative value (name: undefined = cleared) and fires on
        // rename — no need to wait for the next model request.
        pi.on("session_info_changed", (event, ctx) => {
            const name = (event as { name?: unknown }).name;
            reportSessionName(ctx, typeof name === "string" ? name : "");
        });
        // #2186: acp_delegate surface for the pi lane, inlined from
        // billion-context-pi-subagents. omp never reaches the wiring (the
        // gate repeats inside) and a previously claimed surface stands down.
        wirePiSubagents(pi, agent);
    };
}

export default createBiliPlugin();

export { fetchStatus };
