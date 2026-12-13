import { egressPlaneGateOn } from "../knobs.js";
import { pluginAgentHeader } from "../plugin.js";

/**
 * Egress-plane protocol guard (#8530 follow-up — envelope-only enforcement).
 *
 * When the egress plane is ON, a plugin-lane request MUST speak the x-bili-env
 * envelope protocol and nothing else. Every request header that is not part of
 * the allowed protocol surface is either (a) a legacy transport carrier the
 * envelope supersedes (x-bili-msg-ids, the x-bili-pf-* watermark handshake,
 * the x-bili-plugin-turn incremental marker) or (b) injected noise that has no
 * consumer anywhere in the request path (b3 / traceparent / tracestate from
 * W3C/B3 tracing, opencode's x-opencode-client / x-opencode-project, ...).
 * Both are rejected with a 400 that names the offending headers, so the owner
 * can walk the list back into the allowlist one header at a time.
 *
 * This is deliberately a STRICT allowlist, not a denylist: the goal is to make
 * non-protocol traffic fail loudly (and turn CI red) so the useless headers get
 * retired instead of silently tolerated. The allowlist is the baseline; headers
 * are re-added as they are proven to belong to the protocol.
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
    "connection",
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
]);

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
        if (!PROTOCOL_HEADER_ALLOWLIST.has(lower)) {
            rejected.push(lower);
        }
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