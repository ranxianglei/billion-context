import { egressPlaneGateOn } from "../knobs.js";
import { pluginAgentHeader } from "../plugin.js";

/**
 * Egress-plane protocol guard (#8530 follow-up — envelope-only enforcement).
 *
 * When the egress plane is ON, a plugin-lane request MUST stay on the
 * plugin-lane header surface (the [anchor+delta] incremental wire; the
 * x-bili-env envelope protocol was retired in #8994). Every request header
 * that is not part of the allowed protocol surface is rejected with a 400
 * that names the offending header.
 *
 * This is deliberately a STRICT allowlist, not a denylist: the goal is to make
 * non-protocol traffic fail loudly (and turn CI red) so the truly useless headers
 * get retired instead of silently tolerated. The allowlist is a baseline that
 * grows as headers are proven to belong to the protocol — client SDK families
 * (sec-fetch-, x-stainless-, anthropic-, x-goog-), vendor wire headers (codex /
 * OpenAI, hop / tunnel), tracing (b3 / traceparent / tracestate), opencode
 * metadata, and bili's own protocol families (x-bili-pf-* watermark, x-zcode-*
 * memory attribution) have all been re-added; each re-add is marked inline with
 * the test / lane that proved it. What stays rejected are the genuinely legacy
 * carriers the envelope supersedes (x-bili-msg-ids, the x-bili-plugin-turn
 * incremental marker) and headers with no known consumer.
 *
 * Scope: only fires when the egress plane is on AND the request announces
 * itself on the plugin lane (carries x-bili-plugin). Non-plugin traffic and
 * egress-off deployments are untouched. Management/admin endpoints are already
 * answered before this guard runs (handleAdminRoute), and the incremental-lane
 * divert consumes x-bili-plugin-turn before handleRequest, so neither reaches
 * here.
 */
export const PROTOCOL_HEADER_ALLOWLIST: ReadonlySet<string> = new Set([
    // --- standard HTTP plumbing ---
    "accept",
    "accept-encoding",
    "accept-language",
    "authorization",
    "cookie",
    "host",
    "origin",
    "referer",
    "user-agent",
    "content-type",
    "content-length",
    "content-encoding", // request body compression directive (WS→HTTP egress fallback stamps it)
    "connection",
    "cache-control", // request cache directive (codex / many HTTP clients stamp it)
    "pragma", // legacy HTTP/1.0 cache directive (Pragma: no-cache)
    // --- bili plugin-lane stamps (src/plugin.ts) ---
    "x-bili-plugin",
    "x-bili-plugin-conversation",
    "x-bili-plugin-bypass",
    "x-bili-plugin-context-window",
    "x-bili-plugin-max-output",
    "x-bili-plugin-model",
    "x-bili-plugin-compression",
    "x-bili-plugin-instructions-mutable",
    "x-bili-plugin-agent",
    "x-bili-plugin-purpose",
    // --- dsh llm-adapter declaration headers (llm-deepseek adapter.ts) ---
    // dsh's llm-deepseek adapter stamps these on the wire request itself:
    // x-deepseek-harness-session-id on EVERY call (the dispatch's session id)
    // and x-deepseek-harness-compact: 1 on purpose=compaction dispatches.
    // Both ride bili's native relay untouched (RELAY_REQUEST_DROP does not
    // cover them) and cannot be dropped from a third-party client. bili
    // CONSUMES x-deepseek-harness-compact as the declared-compaction signal on
    // every guard lane (src/server/dsh-compaction-guard.ts dshCompactHeaderDeclared
    // — identification that no longer depends on instruction wording, the #2193
    // lesson); x-deepseek-harness-session-id is deliberately NOT consumed for
    // identity (audit #8310: a per-process counter would merge conversations
    // across dsh restarts) but must still pass the surface, or every dsh
    // request 400s under egress-on (the dsh e2e lanes pin
    // BILI_ROLLOUT_EGRESS_PLANE=0 — tests/e2e/e2e-native-dsh.test.ts:230 — so
    // nothing else covers this interaction). Proven by
    // tests/protocol-guard.test.ts + the issue2709/6880/5686 declared lanes.
    "x-deepseek-harness-compact",
    "x-deepseek-harness-session-id",
    // --- client-provided conversation identity ladder (src/session-id.ts) ---
    "x-session-id",
    "x-session-affinity",
    "x-opencode-session",
    "x-opencode-session-id",
    "x-acp-session",
    "x-claude-code-session-id",
    "x-grok-session-id",
    "x-grok-conv-id",
    "x-mavis-session-id",
    "agent-session-id",
    "x-conversation-id",
    "x-agent-task-id",
    "session-id",
    "session_id",
    // --- other consumed lane headers ---
    "anthropic-beta",
    "x-claude-code-request-class",
    "x-claude-code-agent-id",
    "x-claude-code-parent-agent-id",
    "x-codex-turn-metadata",
    "x-codex-beta-features",
    "x-openai-internal-codex-responses-lite",
    "thread-id",
    "x-bili-ws-lane",
    // --- codex / OpenAI-compatible client wire headers ---
    // The real codex CLI stamps these on every request it makes to an
    // OpenAI-compatible endpoint (the bili proxy rides that wire on the pi
    // codex-responses WS lane). They are API conventions / client metadata,
    // NOT state-smuggling carriers, so the guard must tolerate them or it 400s
    // every real codex request (#8551 allowlist baseline missed them;
    // e2e-pi-codex-ws proved it: cache-control, chatgpt-account-id, openai-beta,
    // originator, pragma, x-client-request-id all rejected).
    "originator", // codex thread originator (src/codex-compact.ts)
    "openai-beta", // OpenAI API beta flags, e.g. responses_websockets (src/responses-ws.ts)
    "openai-organization", // OpenAI org id (src/codex-catalog-cache.ts cache key)
    "openai-project", // OpenAI project id (src/codex-catalog-cache.ts cache key)
    "chatgpt-account-id", // ChatGPT account id (src/codex-catalog-cache.ts cache key)
    "x-client-request-id", // client-generated request id (tracing / idempotency)
    // --- bili's own hop / tunnel protocol markers ---
    // NOT legacy carriers: x-bili-hop is the per-server identity stamped on the
    // outbound upstream WS transport (#300, the only signal an upstream bili
    // already ran the request; src/ws-bridge.ts + src/server/context-window.ts),
    // and x-bili-tunnel is the tunnel marker (src/tunnel-guard.ts). The guard
    // rejected them on the pi codex-responses WS lane (e2e-pi-codex-ws:
    // "x-bili-hop, x-bili-tunnel" rejected) — they are bili protocol, must pass.
    "x-bili-hop",
    "x-bili-tunnel",
    // --- distributed-tracing metadata (W3C trace-context / B3) ---
    // Injected by client runtimes (opencode et al.) that carry tracing SDKs.
    // bili has no consumer for them, but they are unavoidable on every real
    // host and cannot be retired from a third-party client, so the guard must
    // tolerate them (same reasoning as sec-fetch-/x-stainless- below). The
    // opencode native e2e lane proved it: "b3, traceparent" rejected.
    "b3",
    "traceparent",
    "tracestate",
    // --- opencode client metadata ---
    // opencode stamps its client / project identity on every request; a
    // third-party client header the guard cannot ask opencode to drop. The
    // opencode native e2e lane proved it: "x-opencode-client, x-opencode-project"
    // rejected alongside b3 / traceparent.
    "x-opencode-client",
    "x-opencode-project",
    // Subagent / fork lineage: opencode attaches x-opencode-parent-session-id
    // AND x-parent-session-id together whenever the session carries a parentID
    // (subagent / fork sessions); the main session sends neither, which is why
    // every lane so far only proved the flat headers above. The guard 400'd
    // every opencode subagent request under egress-on (repro 2027-01-01,
    // opencode 2.4.3: "rejecting plugin-lane request, non-protocol header(s):
    // x-opencode-parent-session-id, x-parent-session-id" → envelope FAULT on
    // the child's first model call; #9822). bili does not consume them for
    // identity (the src/session-id.ts ladder is untouched) — they are opencode
    // client metadata the guard cannot ask opencode to drop, same reasoning as
    // x-opencode-client / x-opencode-project above.
    "x-opencode-parent-session-id",
    "x-parent-session-id",
    // --- vendor client SDK auth header ---
    // The anthropic SDK authenticates with `x-api-key` (NOT `authorization`).
    // The dsh-anthropic native lane stamps it on every request; rejecting it
    // 400s every real anthropic request (#8551 allowlist baseline missed it;
    // the local gate dsh-anthropic lane proved it: x-api-key rejected).
    "x-api-key",
    // --- zcode memory-attribution query id (src/session-id.ts) ---
    // zcodeMemoryConversation routes the memory-extract lane on
    // x-zcode-query-source / x-zcode-session-type (the x-zcode- prefix above)
    // PLUS a per-query x-query-id ([A-Za-z0-9_-]{1,128}); the prefix does not
    // cover it. Rejecting it 400s the lane
    // (tests/zcode-memory-isolation.test.ts: x-query-id, x-zcode-session-type).
    "x-query-id",
    // --- client-generated request identifiers (tracing / idempotency / retry) ---
    // x-request-id is stamped on retries (tests/zcode-memory-isolation.test.ts
    // sends it; the guard 400'd it), x-request-set-id marks Qoder side-task /
    // subagent requests (src/session-id.ts qoderSideTaskConversation).
    // x-client-request-id (codex) is already allowlisted above; these are the
    // generic siblings.
    "x-request-id",
    "x-request-set-id",
    // --- DSH 0.3 DeepSeek adapter attribution headers (dsh-llm-deepseek) ---
    // DSH 0.3's DeepSeek adapter stamps these on every model request
    // (dsh-llm-deepseek lib/index.js: x-deepseek-harness-user-id,
    // x-deepseek-harness-session-id, x-deepseek-harness-compact). The adapter
    // declares its own ADAPTER_HEADERS set of exactly these three names
    // (dsh-deepseek-llm-api-extensions). On the DSH plugin lane they arrive
    // alongside x-bili-plugin, and the egress protocol guard 400'd them
    // ("Non-protocol header(s) rejected: x-deepseek-harness-session-id,
    // x-deepseek-harness-user-id") in the 0.3.0-rc.2 headless smoke. Allow the
    // exact three names (no prefix tolerance) so the real adapter passes; DSH's
    // native lane still keys its conversation on x-bili-plugin-conversation
    // (src/session-id.ts deliberately ignores the per-process
    // x-deepseek-harness-session-id).
    "x-deepseek-harness-user-id",
    "x-deepseek-harness-session-id",
    "x-deepseek-harness-compact",
    // --- DSH 0.3 DeepSeek account-token auth + client identity headers ---
    // The DSH 0.3 DeepSeek account adapter (dsh-deepseek-account
    // resolveRequestCredential) sends x-dsh-auth-token (the account inference
    // credential) plus x-client-platform / x-client-version on account-token
    // model requests. They are forwarded to the DeepSeek inference origin and
    // the egress protocol guard 400'd them ("Non-protocol header(s) rejected:
    // x-client-platform, x-client-version, x-dsh-auth-token") — the DSH 0.3
    // account lane dies under egress-on without them. Exact names only.
    "x-dsh-auth-token",
    "x-client-platform",
    "x-client-version",
]);

/**
 * Auto-attached CLIENT-RUNTIME header families. These are emitted by the HTTP
 * client / SDK itself and CANNOT be stripped by the plugin author without
 * breaking the client: Node's undici `fetch` adds `sec-fetch-mode` (and browsers
 * add the rest of the `sec-fetch-*` set), and the stainless-generated OpenAI SDK
 * stamps its `x-stainless-*` telemetry (`-arch`, `-lang`, `-os`, `-runtime`,
 * `-runtime-version`, `-package-version`, `-retry-count`, `-timeout`, ...).
 * They are not protocol surface, but they are unavoidable on every real host —
 * rejecting them would 400 legitimate plugin traffic (the #8551 allowlist
 * baseline missed them; egress bench / gate-stub-cells dsh cell proved it). So
 * they are tolerated as PREFIXES; everything still fails loudly by default.
 *
 * The same reasoning covers vendor client SDK header FAMILIES. The anthropic and
 * google SDKs stamp their own `-`-prefixed headers on every request they make
 * (anthropic-version, anthropic-dangerous-direct-browser-access, x-goog-api-key,
 * x-goog-api-client, ...). The dsh-anthropic / dsh-google native lanes ride those
 * SDKs, so the guard must tolerate the families or it 400s every real request
 * (#8551 allowlist baseline missed them; the local gate dsh-anthropic / dsh-google
 * lanes proved it — anthropic-version / x-goog-api-key / ... rejected).
 */
const PROTOCOL_HEADER_ALLOWLIST_PREFIXES: readonly string[] = [
    "sec-fetch-", // sec-fetch-mode / -site / -dest / -user / -port (fetch, undici, browsers)
    "x-stainless-", // OpenAI (stainless) SDK telemetry
    "anthropic-", // anthropic SDK headers: -version, -dangerous-direct-browser-access, -beta
    "x-goog-", // google SDK headers: x-goog-api-key, x-goog-api-client
    // --- bili's own protocol families (re-added: proven to belong) ---
    // The pf handshake family (src/agent/pf-channel.ts): -count / -delta /
    // -tail-ids (request) and -seq (response). The server-side watermark
    // engine that consumed them was retired (#9435); the allowlist entry
    // stays so a stale client still carrying pf headers is not 400'd — with
    // no server stamping the client loop never arms and the headers are inert.
    "x-bili-pf-",
    // Incremental-lane turn correlation id (#5658, src/agent/incremental-client.ts
    // INCREMENTAL_TURN_ID_HEADER): the native plugins (opencode-native / dsh / omp)
    // stamp it on the diverted [anchor+delta] request alongside x-bili-plugin-turn
    // for in-process read-back ("the lane ignores it" — pure host↔bili bookkeeping,
    // stripped at egress by src/server/headers.ts). The guard 400'd it on the plugin
    // lane, hanging e2e-native-opencode's one-shot + compress lanes on the 400
    // (envelope FAULT). Proven to belong, re-added here.
    "x-bili-turn-id",
    // zcode memory-attribution family (src/session-id.ts zcodeMemoryConversation):
    // -query-source, -session-type. tests/zcode-memory-isolation.test.ts sends
    // them on the plugin lane; the guard 400'd x-zcode-session-type.
    "x-zcode-",
];

/**
 * Returns the request header names that are NOT on the allowlist, lowercased
 * and sorted. An empty array means the request header surface is on-protocol.
 * Pure function — no gating, no side effects — so tests can drive it directly.
 */
export function inspectProtocolHeaders(
    headers: Record<string, string | string[] | undefined>,
): string[] {
    const rejected: string[] = [];
    for (const name of Object.keys(headers)) {
        const lower = name.toLowerCase();
        if (PROTOCOL_HEADER_ALLOWLIST.has(lower)) continue;
        if (PROTOCOL_HEADER_ALLOWLIST_PREFIXES.some((p) => lower.startsWith(p))) continue;
        rejected.push(lower);
    }
    return rejected.sort();
}

/**
 * The guard fires only when the egress plane is on AND the request is on the
 * plugin lane (announces itself via x-bili-plugin). Returns false for
 * non-plugin traffic and when the egress plane is off.
 */
export function protocolGuardApplies(
    headers: Record<string, string | string[] | undefined>,
): boolean {
    return egressPlaneGateOn() && pluginAgentHeader(headers) !== undefined;
}