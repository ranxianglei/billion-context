import { BILI_HOST_RECOVERY_OWNER_HEADER } from "../util.js";

/** Session ids are client-provided verbatim (#286) — sanitize before using
 *  one in a debug-dump FILENAME so a hostile value cannot escape the dir. */
export function safeSessionId(id: string | undefined): string {
    return (id ?? "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
}

/** 400 body for requests carrying no client-provided conversation identity
 *  AND no usable replayed history. Anonymous requests with a real message
 *  history are resolved by prefix affinity (#309); only degenerate probes
 *  (empty / system-only, or a fingerprint-sized history) fail explicitly. */
export const NO_IDENTITY_MESSAGE =
    "Missing stable conversation identity. Send one of the headers: x-session-id, x-session-affinity, x-acp-session, x-opencode-session-id, x-opencode-session, x-claude-code-session-id, session-id — or body session_id / prompt_cache_key (responses/openai/anthropic). Requests replaying a conversation history are matched by content prefix affinity (#309); this one carries no usable history signal.";

/** 400 body for requests the egress plane refuses to serve anonymously
 *  (owner ruling 2026-12-14): with the plane ON, a request with no
 *  client-provided identity would ride the #309 prefix-affinity lane, but
 *  those content-derived pfa-* sessions record no lineage and cannot survive
 *  a proxy restart — every restart silently re-registers the conversation as
 *  a NEW anonymous session (the gate-local lane B fork-bug evidence). The
 *  refusal is loud instead of silently lossy. Starts with the same phrase as
 *  NO_IDENTITY_MESSAGE so clients keying on that prefix see one identity
 *  error family. */
export const NO_IDENTITY_EGRESS_MESSAGE =
    "Missing stable conversation identity while the egress plane is ON. Send one of the headers: x-session-id, x-session-affinity, x-acp-session, x-opencode-session-id, x-opencode-session, x-claude-code-session-id, session-id — or body session_id / prompt_cache_key. With the egress plane ON the anonymous prefix-affinity lane (#309) is refused: its content-derived session ids record no lineage and cannot survive a proxy restart (owner ruling 2026-12-14). Set BILI_ROLLOUT_EGRESS_PLANE=0 (or rollout.features.egressPlane=false) to run the anonymous lane.";

export const UPSTREAM_HOP_HEADERS = new Set([
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    // RFC 7230 §6.1 hop-by-hop headers. proxy-authorization in particular
    // carries client→proxy credentials that must never reach the model
    // endpoint. (#80)
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    // #1117: bili-internal passthrough marker (native fetch patch → proxy);
    // never meaningful to a real upstream.
    "x-bili-passthrough",
    // OMP host owns recovery; consume this marker before provider egress.
    BILI_HOST_RECOVERY_OWNER_HEADER,
    // #5418: watermark fastpath handshake — client→proxy watermark claim and
    // proxy→client measured total. Pure billing-plane bookkeeping; the A/B
    // golden (tests/issue5403-watermark-fastpath.test.ts) pins that neither
    // ever reaches a model endpoint.
    "x-bili-pf-count",
    "x-bili-pf-seq",
    "x-bili-pf-tail-ids",
    "x-bili-pf-delta",
    // #5658: incremental-lane turn correlation id — the native plugin stamps it
    // on a diverted model request alongside x-bili-plugin-turn to correlate the
    // applied-seq ack. Pure host↔bili bookkeeping; like the pf-* handshake
    // headers above it must never reach a model endpoint, so strip at egress.
    "x-bili-turn-id",
    // #5825: stamped msgid channel — opencode V2 (and any host that can't
    // rewrite its body) rides the host message ids here, comma-joined. Pure
    // host↔bili bookkeeping like the pf-* handshake above; the real upstream
    // must never see it.
    "x-bili-msg-ids",
    // zed cloud lane marker: stamped by the /completions envelope classifier in
    // handle() so the prepare* layers can tell the zed wire apart (its response
    // is NDJSON byte-passthrough, so the model-side compress surface is off).
    // Pure bili-internal bookkeeping like the pf-* handshake above; the real
    // upstream must never see it.
    "x-bili-zed-lane",
    "te",
    "trailer",
    "upgrade",
    // expect: end-to-end per spec (not a §6.1 hop-by-hop), but undici fetch
    // throws UND_ERR_NOT_SUPPORTED when forwarding it — strip at every egress
    // site (#5369).
    "expect",
]);

// #8981: host↔bili protocol headers, consumed at ingress only. Matches the
// bare x-bili-plugin head and the x-bili-plugin-* family. Both egress
// chokepoints (buildForwardTarget and finalizeResponsesWsUpstreamHeaders)
// strip them toward EXTERNAL upstreams; a loopback upstream keeps them — it
// is the local trust domain and may group the conversation by them (#9273).
// x-bili-hop / x-bili-tunnel and x-session-id are not part of this family.
export function isBiliPluginProtocolHeader(name: string): boolean {
    const lower = name.toLowerCase();
    return lower === "x-bili-plugin" || lower.startsWith("x-bili-plugin-");
}

// content-encoding is end-to-end (RFC 9110 §7.2), NOT hop-by-hop — but the two
// directions need opposite treatment. RESPONSES: Node's fetch transparently
// decodes compressed bodies, so the upstream's encoding marker must not reach
// the client (it would try to decompress already-plain bytes) — stripped at
// the response-forward sites below. REQUESTS: the marker describes exactly the
// bytes bili forwards — decoded/rebuilt bodies have it dropped at decode time
// (handle()), while verbatim passthrough bodies (#619 undecodable encodings,
// unknown paths) MUST keep it so upstream applies its own decode; forwarding
// encoded request bytes without the marker made upstream reject undeclared
// binary bodies (#677).
export const RESPONSE_ONLY_STRIP_HEADERS = new Set(["content-encoding"]);

// RFC 7230 §6.1: the Connection header names additional hop-by-hop headers
// that must be stripped per-message. Returns their lowercased names.
export function connectionNamedHeaders(conn: string | string[] | undefined): Set<string> {
    const out = new Set<string>();
    if (!conn) return out;
    for (const part of Array.isArray(conn) ? conn : [conn]) {
        for (const name of part.split(",")) {
            const t = name.trim().toLowerCase();
            if (t) out.add(t);
        }
    }
    return out;
}

/** Codex advertises its own server-side context compaction via this beta
 *  feature. It conflicts with bili's client-side compress (bili IS the
 *  compression layer) and third-party aggregators reject it with
 *  "invalid range / ref not found". Strip it so bili's compress is the sole
 *  mechanism. Used by BOTH outbound derivations — the HTTP forward path
 *  (buildForwardTarget) and the WS lane's final egress
 *  (finalizeResponsesWsUpstreamHeaders, #3073) — so every outbound Responses
 *  request carries the same surface regardless of which internal code path
 *  produced it. */
export function stripRemoteCompactionBetaFeature(headers: Record<string, string>): void {
    const betaKey = Object.keys(headers).find((h) => h.toLowerCase() === "x-codex-beta-features");
    if (!betaKey) return;
    const kept = headers[betaKey]
        .split(",")
        .map((s) => s.trim())
        .filter((f) => f && f !== "remote_compaction_v2");
    if (kept.length > 0) headers[betaKey] = kept.join(",");
    else delete headers[betaKey];
}

export function buildForwardHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        // expect: undici fetch rejects it with UND_ERR_NOT_SUPPORTED — dropped
        // here so no egress path can forward it (#5369).
        if (k.toLowerCase() === "content-length" || k.toLowerCase() === "host" || k.toLowerCase() === "expect" || k.toLowerCase() === BILI_HOST_RECOVERY_OWNER_HEADER) continue;
        out[k] = v;
    }
    out["content-type"] = "application/json";
    return out;
}
