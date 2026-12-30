// Native-mode fetch interception (#519): a globalThis.fetch patch that
// silently routes model-API requests through a bili proxy that the extension
// itself spawned (see pi-native.ts). Verified end-to-end on pi 0.83.6: pi's
// provider stack (pi-stable-ai → Anthropic/OpenAI SDKs) resolves its fetch
// from the global at FIRST-request client construction, so a patch installed
// at extension load always wins. The patch is surgical — it rewrites ONLY
// model-API shaped URLs and leaves every other request untouched.

import { installFetchChain, isDeadClosureError, isInlineOriginUrl, resetFetchChainForTest } from "./fetch-chain/index.js";
import { logHostEvent } from "./host-log.js";
import { serveInlineOrigin } from "./pi-inline.js";

import { envMillis } from "./native-bootstrap.js";
import { matchModelEndpoint, type ModelEndpointPattern } from "../model-endpoints.js";
import { mediaBytesOfWireBody } from "./media-bytes.js";
import { promptMassOfWireBody } from "./prompt-mass.js";
import * as pfChannel from "./pf-channel.js";
import { probeLiveness, type LivenessVerdict } from "../liveness.js";
import { BILI_PASSTHROUGH_HEADER, CALIBRATED_TEXT_TOKEN_RATIO, MIN_ASSUMED_WINDOW_TOKENS } from "../util.js";
import { DSH_COMPACT_HEADER, DSH_COMPACTION_MARKER_SNIFFS, dshCompactHeaderDeclared, isDshCompactionCallDecisive } from "../server/dsh-compaction-guard.js";
import { APIG_RESIGN_HEADER, APIG_RESIGN_CREDENTIAL_HEADER, APIG_RESIGN_SCHEME, clearSignedRefusal, encodeApigCredential, inboundSignedScheme, recordSignedRefusal, resignEnabled, resignPassthroughEnabled, signedRefusal } from "../apig-resign.js";

/** #2924: takeover-gate verdict. `true` claims the request; `false` keeps the
 *  host's #1117 semantics (raw URL → direct, routed URL → passthrough);
 *  `"refuse-oversized"` asks the transport to fail this ONE request locally
 *  (protocol-shaped 422, the #2709 precedent) because forwarding it
 *  uncompressed cannot succeed — the body provably exceeds the model's
 *  context window. */
export type GateVerdict = boolean | "refuse-oversized" | "refuse-oversized-unattributed" | "refuse-host-dying";

/** #3304: prepareDirectSend's verdict for one fall-back send to the real
 *  upstream (see the state field). */
export type DirectSendPrep =
    | { outcome: "as-is" }
    | { outcome: "restored"; body: string }
    | { outcome: "unrestorable" };

/** #3654: why createLiveOriginResolver found nothing to route to — the
 *  refusal wording must tell a live-but-saturated proxy (the busy wait window
 *  exhausted) apart from a dead one or a failed bootstrap. #4125:
 *  "send-failed" marks the send-failure recovery paths (the held origin
 *  answered its probe but the send threw, and recover() produced no
 *  replacement) so a give-up line can name that branch too. */
export type UnavailableReason = "busy-exhausted" | "dead" | "bootstrap-failed" | "send-failed";

export interface NativeInterceptState {
    /** Proxy origin ("http://127.0.0.1:PORT") once the bootstrap resolved.
     *  Written by the owner (pi-native.ts); read synchronously on each call. */
    origin: string | undefined;
    /** Origin the WS wrapper should rewrite codex Responses URLs to, when it
     *  differs from `origin`. Inline mode (#3278 follow-up): `origin` is the
     *  never-dialable pseudo-origin, so the WS lane needs the loopback bridge
     *  (inline-ws.ts) instead. Holds the bridge origin, a Promise settling to
     *  it (bridge still booting; construction defers, bounded, then degrades
     *  DIRECT if it settles undefined), or undefined (use `origin`). */
    wsOrigin?: string | Promise<string | undefined>;
    /** Resolves to the proxy origin once healthy, or undefined on failure. */
    ready: Promise<string | undefined>;
    /** Owner hook: re-run the bootstrap (proxy died → respawn). */
    respawn?: () => Promise<string | undefined>;
    /** Owner hook: fired once when a respawn attempt fails and the session
     *  degrades to direct sends for good — clear proxy-owned state (e.g. the
     *  BILLION_CONTEXT_PROXY env) so event-time ownership checks disarm with
     *  the traffic. */
    onGiveUp?: () => void;
    /** #3654: set before createLiveOriginResolver returns undefined — why
     *  nothing was routable (see UnavailableReason: "busy-exhausted" | "dead"
     *  | "bootstrap-failed", plus #4125's "send-failed" set by the send-failure
     *  recovery paths just before they fire onGiveUp); cleared on the next
     *  successful resolution. The refusal builder reads it to keep a
     *  live-but-saturated proxy out of "proxy unavailable" wording; the dsh
     *  give-up seam appends it to the client event line (#4125). */
    lastUnavailableReason?: UnavailableReason;
    /** #4516: how long a request may hold while an IN-FLIGHT respawn settles
     *  before degrading to direct/refuse — the owner knows its own bring-up
     *  budget (pi spawn mode: SPAWN_BUDGET_MS + margin). Without it the
     *  generic 15s readiness cap would refuse or direct-send a turn that
     *  would have routed fine had it waited out a slow cold start (#4515). */
    spawnWaitMs?: number;
    /** Attach mode (#809): route through a user-supplied external proxy at
     *  state.origin instead of a spawned one. Set by the host entry when a
     *  BILLION_CONTEXT_ATTACH / launcher-preset BILLION_CONTEXT_PROXY is
     *  present. Rewrites model URLs to the attach origin exactly like spawn
     *  mode (opencode V1's fetch patch and #809's probe+rewrite semantics
     *  depend on it); already-routed `/bili/` URLs still pass through except
     *  for headersFor stamping. The attached proxy is often owned by ANOTHER
     *  launcher that can exit mid-session (#1130) — hosts arm state.respawn
     *  so an observed death triggers the same runtime recovery as spawn
     *  mode; without respawn, an observed death degrades to direct sends
     *  instead of failing every request forever. */
    attach?: boolean;
    /** Optional header hook (#941): called synchronously per model-API
     *  request with the (pre-rewrite) target URL. A non-undefined return is
     *  merged into the outgoing request headers — dsh-native uses it to
     *  stamp x-bili-plugin* once its tools are registered, gating plugin
     *  mode exactly like pi.ts's before_provider_headers stamp. Returning
     *  undefined sends the request untouched (wire mode). */
    headersFor?: (url: string) => Record<string, string> | undefined;
    /** #2399: async pre-send hook — awaited (defensively; a hook error never
     *  breaks the request) per attributed model-API request after the tools
     *  gate clears and BEFORE headersFor is consulted. dsh-native uses it to
     *  adopt a fork child's parent state via the plugin fork protocol before
     *  the child's first replayed request lands. Unlike headersFor it sees
     *  the request init (body) and may spend async time; wire-mode requests
     *  (headersFor returns nothing) still pass through it — the hook itself
     *  gates on its own conditions. */
     beforeSend?: (url: string, init: RequestInit | undefined) => Promise<void>;
    /** #3304: consulted immediately before ANY fall-back send to the REAL
     *  upstream (proxy-death give-up, bootstrap-fail, unattributed direct,
     *  signed passthrough). Lanes that mutate the outgoing payload (the
     *  incremental-turn adapters) arm it; every other lane leaves it
     *  undefined and each fall-back behaves byte-identically to pre-#3304.
     *  The hook sees the SAME (input, init) pair the fall-back would send
     *  (headers/body already mutated by the lane's own swap) and answers:
     *  - "as-is"        — the payload is a standalone request → send it;
     *  - "restored"     — send `body` INSTEAD (the pre-mutation original);
     *  - "unrestorable" — the payload was mutated and cannot be undone →
     *                     the direct send is refused locally (TypeError) so
     *                     a lane-only body never reaches a provider that
     *                     cannot parse it; the host's retry re-runs the full
     *                     decision (re-probe, re-plan) from scratch. */
    prepareDirectSend?: (url: string, input: string | URL | Request, init: RequestInit | undefined) => DirectSendPrep | Promise<DirectSendPrep>;
    /** #4894: the model context window for requests that carry NO
     *  x-bili-plugin-context-window header on their degraded direct path —
     *  consulted by directSendOrRefuse AFTER the header lookup, at EVERY
     *  fall-back site (not-ready, respawn give-up, unattributed direct):
     *  the header is stamped only by the proxy branch, so a request that
     *  finds no live proxy carries none and the shared oversize arm (#4516)
     *  stays disarmed in exactly the state where an uncompressed egress is
     *  most likely to blow the window (dsh slow boot past the spawn budget,
     *  #4609 → direct-for-process-lifetime → prompt_too_long storm). Lanes
     *  arm it with their per-request session-model resolution (the same one
     *  their gate's oversize arm uses); it answers synchronously and may
     *  return undefined — the arm then fails open, byte-identical to today.
     *  A wrong model's window is worse than none: resolve per request or
     *  stay silent. */
    declaredWindowForDirect?: () => number | undefined;
    /** #3248 incremental turns: response hook — fired with the routed
     *  Response BEFORE it is returned to the host, so response headers are
     *  readable without consuming the stream. Native hosts use it to read
     *  x-bili-applied-seq (the ack channel). Always fires with the
     *  HOST-REQUESTED url (the fetch argument) — never a rerouted or retried
     *  target. #3329: the optional third argument carries THIS DISPATCH'S
     *  outgoing headers (lowercase-name record; init.headers wins over a
     *  Request-object input's own headers, exactly as fetch itself resolves
     *  them) — consumers correlate a response back to THE REQUEST that
     *  produced it via their per-request correlation id stamped on send,
     *  because several conversations share one provider URL and keying by
     *  url alone mis-attributes a late response to whichever conversation
     *  happened to plan last on that URL. Undefined for a dispatch with no
     *  readable headers. Best-effort: never throws into the request path. */
    onResponse?: (url: string, response: Response, headers?: Record<string, string>) => void;
    /** #1117: attribution gate — called per model-API request with the
     *  (pre-rewrite) target URL. Returning false means the caller is NOT the
     *  host itself (e.g. a third-party in-process plugin riding the host's
     *  LLM bridge, whose model calls hit the same URLs): the request is NOT
     *  claimed — raw URLs send direct, already-routed `/bili/` URLs are
     *  stamped with the passthrough marker instead. Undefined (hosts without
     *  an attribution signal) keeps URL-shape claiming for every caller.
     *  #2924: the verdict may be a Promise (dsh-native's `threw` path retries
     *  attribution before deciding) and may be `"refuse-oversized"`,
     *  `"refuse-oversized-unattributed"` or `"refuse-host-dying"` (#8051) —
     *  local policy refusals the transport answers with a 422 instead of a
     *  direct send. The optional body size lets the gate make that
     *  call without re-reading the request. */
    takeoverGate?: (url: string, body?: { bytes: number }, init?: RequestInit) => GateVerdict | Promise<GateVerdict>;
    /** Host-owned DSH manual compaction side call, proven by the host runtime. */
    isNativeDshCompaction?: () => boolean;
    /** How long a pre-ready model request waits for the bootstrap before
     *  falling back to a direct (uncompressed) send. */
    readyTimeoutMs?: number;
    /** Owner hook (#1268): resolves when the host-side ACP tool registration
     *  has finished its FIRST attempt (success OR failure). Model-API requests
     *  await it (bounded by readyTimeoutMs) before headersFor is consulted, so
     *  the first request of a fresh session is stamped into plugin mode instead
     *  of silently riding wire mode because registration lost the boot race
     *  (observed live: dsh fires R1 ~90ms before the manifest lands). Undefined
     *  (every lane that does not arm one) = no wait, behavior unchanged. */
    toolsReady?: Promise<unknown>;
    /** #1365: origin baked into already-routed `/bili/` model URLs observed
     *  by this process (sticky; last observation wins). Routed URLs are
     *  STATICALLY pinned to that origin — a spawned replacement can never
     *  carry them — so attach lanes treat this as evidence their model
     *  channel cannot follow a new instance: wait for the pinned target /
     *  fail loudly instead of spawning a second proxy (split brain). */
    routedOrigin?: string;
    /** #1365 owner hook: fired when routed model traffic is observed at an
     *  origin different from the one previously noted (late evidence — e.g.
     *  the first routed request landing after the attach decision already
     *  settled elsewhere). The owner binds its tool surface to the observed
     *  origin when healthy, or the session splits across two instances. */
    onRoutedOriginObserved?: (origin: string) => void;
    /** Test/observability hook: every dispatched decision. */
    onDispatch?: (url: string, action: "rewrite" | "direct" | "self" | "retry" | "refused") => void;
    /** #1290: observability hook — fired for every POST request the fetch patch
     *  lets through WITHOUT routing because its URL is not a recognized model
     *  endpoint (isModelApiUrl miss). Such requests never reach a bili proxy,
     *  so without this their "went direct (uncompressed)" outcome was completely
     *  silent — #1158's logging promise only covered the attribution gate below.
     *  #1657: non-POST methods are excluded — a GET/HEAD cannot carry a prompt,
     *  so it cannot be model inference, and host tooling traffic (npm registries,
     *  catalog JSONs, git refs — ~18 lines per dsh web boot) used to drown the
     *  real failure lines. Called per request; hosts dedup once-per-process-
     *  per-endpoint like takeoverGate. Undefined hosts stay silent. */
    onUnroutedModelUrl?: (url: string) => void;
    /** #1884: observability hook — fired for every model-API request that
     *  carries a body-covering signature (SDK-HMAC-SHA256 family). Hosts
     *  dedup; undefined hosts stay silent. */
    onSignedModelUrl?: (url: string, scheme: string) => void;
    /** #1884 re-sign arm: called when a signed model request is about to be
     *  routed. A returned credential arms the server-side re-signer (the
     *  request tunnels with the x-bili-resign markers and every egress body
     *  bili produces is re-signed); undefined falls back to the #1886 direct
     *  send — bytes untouched, inbound signature intact, no compression. */
    resignCredentialFor?: (url: string, scheme: string, inboundAk?: string) => Promise<{ ak: string; sk: string; token?: string } | undefined>;
}

// #1410: same-process installs share one identity — Symbol.for keeps the
// double-load check working across duplicate copies of this module (a plain
// Symbol would let a second copy re-install on top of the first).
const INTERCEPT_FLAG = Symbol.for("billion-context.native-fetch-intercept");

export type ConversationDispatchKind = "proxied" | "bypassed";

// The installed fetch chain can outlive a hot-reimport of the Pi hooks (#3394).
const DISPATCHES = Symbol.for("billion-context.native-conversation-dispatches");
const dispatchHost = globalThis as { [DISPATCHES]?: Map<string, ConversationDispatchKind> };
const conversationDispatches = dispatchHost[DISPATCHES] ??= new Map<string, ConversationDispatchKind>();

export function recordConversationDispatch(sid: string | undefined, kind: ConversationDispatchKind): void {
    if (sid === undefined) return;
    conversationDispatches.delete(sid);
    conversationDispatches.set(sid, kind);
    if (conversationDispatches.size > 256) {
        const oldest = conversationDispatches.keys().next();
        if (!oldest.done) conversationDispatches.delete(oldest.value);
    }
}

export function lastConversationDispatch(sid: string): ConversationDispatchKind | undefined {
    return conversationDispatches.get(sid);
}

export function _resetConversationDispatchForTest(): void {
    conversationDispatches.clear();
}

// #3394: which intercept state routes RIGHT NOW, read by the fetch chain AND
// the Codex Responses WS chain (#3558) at call time. INTERCEPT_FLAG /
// WS_INTERCEPT_FLAG only mark "a chain exists"; this ONE slot carries the live
// instance. A host hot-reimport (DSH 0.2.1-alpha.3 profile recomposition)
// re-applies with a FRESH state — the once-per-process chains must follow that
// new instance instead of staying closed over the first one's dead state. Both
// transports share this single slot so the whole plugin instance moves
// atomically when a new module instance is applied.
export const ACTIVE_STATE = Symbol.for("billion-context.native-intercept-state");

// #3394 hardening: install generation paired with ACTIVE_STATE, bumped by every
// installNativeFetchIntercept / installNativeWebSocketIntercept call (#3558).
// Object identity alone cannot tell apart "a newer module instance" from "a
// newer activation of the SAME instance" (dsh deactivate/reactivate re-applies
// the module-level state, #2082/#2101) — the generation stops an older
// activation's late dispose from clearing a slot a later apply() already
// rebound.
export const ACTIVE_STATE_SEQ = Symbol.for("billion-context.native-intercept-state-seq");

// #2090: the built-in-scheme passthrough opt-in (#1884 escape hatch) is the
// only path where a signed request goes DIRECT — make it LOUD in host logs so
// the user knows this link runs uncompressed. Once per URL, never per request.
const signedDirectSeen = new Set<string>();
function noteSignedDirect(url: string, scheme: string, why: string): void {
    let key = url.split("?")[0];
    try {
        const u = new URL(url);
        key = `${u.origin}${u.pathname}`;
    } catch { /* keep the raw query-stripped form */ }
    if (signedDirectSeen.has(key) || signedDirectSeen.size >= 128) return;
    signedDirectSeen.add(key);
    logHostEvent("warn", "[native-client]", `bili-native: ${scheme}-signed model request forwarded DIRECT (${why}): ${key}`);
}

// Model-API endpoint suffixes across the wires bili proxies: Anthropic
// `/v1/messages`, OpenAI chat `/v1/chat/completions` (and legacy
// `/v1/completions`), Responses `/v1/responses`, Mistral
// `/v1/chat/completions`|`/v1/conversations`, Google native
// `/v1beta/models/<model>:(streamGenerateContent|generateContent|countTokens)`,
// and Google Cloud Code / Antigravity's v1internal dialect
// `/v1internal:(streamGenerateContent|generateContent|countTokens)` (#4256).
// The model methods are exactly the three the proxy core prepares
// (#2493; other Google methods such as `:predict` have no pipeline); the
// v1internal arm matches ONLY those same three so Antigravity's non-model
// control-plane POSTs (loadCodeAssist, fetchUserInfo, … — see
// isV1InternalControlPlanePath) keep passing through direct. Version segment
// is optional and unpinned (zhipuai uses `/v4/chat/completions`, bailian
// mounts `/apps/anthropic/v1/messages`), so match on the trailing shape only.
// The model id may itself carry a namespace — a gateway route (`models/hard:
// streamGenerateContent`) or a provider prefix relayed verbatim (`models/
// antigravity/gemini-3.8-flash:streamGenerateContent`, omp `google-generative-ai`
// providers) — so the id accepts `/` and is bounded only by the method colon and
// the query. Excluding it silently classified those requests as non-model
// traffic: the interceptor forwarded them straight to the upstream, so the
// session never reached the proxy (no window resolution, no compression, and
// `acp_status` reporting "unknown plugin conversation") (#5593).
const MODEL_API_SUFFIX = /(?:^|\/)(?:v\d+\/)?(?:messages|chat\/completions|completions|responses|conversations)\/?$|(?:^|\/)models\/[^:?]+:(?:streamGenerateContent|generateContent|countTokens)$|(?:^|\/)v1internal:(?:streamGenerateContent|generateContent|countTokens)$/;

// #1295: declared custom-wire endpoints (src/model-endpoints.ts) — the SAME
// config source the proxy classifier reads, so client claim and proxy
// classification can no longer drift. Entries populate this at plugin load;
// a config change takes effect on the next host start.
let declaredPatterns: readonly ModelEndpointPattern[] = [];

export function setDeclaredModelEndpoints(patterns: readonly ModelEndpointPattern[]): void {
    declaredPatterns = patterns;
}

/** Current declared patterns (read-only view). Host gates consult this to let
 *  explicitly declared endpoints through even when heuristic attribution is
 *  unavailable (#1295). */
export function getDeclaredModelEndpoints(): readonly ModelEndpointPattern[] {
    return declaredPatterns;
}

/** True when the URL points at a model-API endpoint worth proxying. Never
 *  true for bili's own proxy paths (`/bili/…`, `/__bili/…`) or non-HTTP(S). */
/** True when this process carries the native fetch intercept (#519) — every
 *  isModelApiUrl request WILL be rewritten to the proxy regardless of what
 *  the model config's baseUrl says. Lets identity stamping mirror the
 *  interceptor's own routing decision (#1579) instead of guessing from
 *  launcher-shaped URL forms. */
export function nativeInterceptInstalled(): boolean {
    return (globalThis as Record<PropertyKey, unknown>)[INTERCEPT_FLAG] === true;
}

export function isModelApiUrl(url: string): boolean {
    if (!/^https?:\/\//i.test(url)) return false;
    if (url.includes("/__bili/") || url.includes("/__acp/")) return false;
    try {
        const u = new URL(url);
        const segments = u.pathname.split("/").filter((s) => s.length > 0);
        if (segments[0] === "bili") return false;
        // #1295: an explicit declaration outranks the built-in suffix table.
        if (matchModelEndpoint(declaredPatterns, url) !== undefined) return true;
        const pathname = u.pathname.replace(/\/+$/, "");
        return MODEL_API_SUFFIX.test(pathname);
    } catch {
        return false;
    }
}

/** Normalize either init.headers or a Request-object input — the two forms a
 *  dispatch can arrive in — into a lowercased-name header record. */
function headerRecordOf(input: string | URL | Request, init?: RequestInit): Record<string, string> | undefined {
    let headers: Headers | undefined;
    if (init?.headers !== undefined) headers = new Headers(init.headers);
    else if (input !== null && typeof input === "object" && !(input instanceof URL)) {
        try {
            headers = new Headers((input as Request).headers);
        } catch {
            headers = undefined;
        }
    }
    if (headers === undefined) return undefined;
    const record: Record<string, string> = {};
    for (const [name, value] of headers) record[name] = value;
    return record;
}

/** Detect a body-covering signature from either init.headers or a
 *  Request-object input — the two forms a dispatch can arrive in — by
 *  normalizing to lowercased header names and delegating to the single
 *  shape-based detector shared with the proxy guard (#1884/#2090). Returns
 *  the scheme token (e.g. "sdk-hmac-sha256") or undefined for unsigned
 *  traffic. */
export function bodySignedSchemeOf(input: string | URL | Request, init?: RequestInit): string | undefined {
    const record = headerRecordOf(input, init);
    return record === undefined ? undefined : inboundSignedScheme(record);
}

/** The SDK-HMAC-SHA256 signing account is named in the inbound Authorization
 *  (`SDK-HMAC-SHA256 Access=<ak>,…`). bili re-signs every egress body (#1884),
 *  so it must sign with THE SAME account the request was issued under — not an
 *  arbitrary pool account — or a multi-account pool collapses to one credential
 *  and off-account models break upstream (#3106). Returns `<ak>` or undefined
 *  when the header is absent or carries no `Access=` field. */
export function inboundApigAccessKey(input: string | URL | Request, init?: RequestInit): string | undefined {
    const record = headerRecordOf(input, init);
    if (record === undefined) return undefined;
    const auth = String(record["authorization"] ?? "").trim();
    const match = /\bAccess=([^,\s]+)/.exec(auth);
    const ak = match?.[1];
    return ak !== undefined && ak.trim() !== "" ? ak.trim() : undefined;
}

/** True when the URL addresses bili's own control plane (`/__bili/*`,
 *  `/__acp/*`, or a `/bili/<protocol>/<url>` tunnel) — expected direct
 *  traffic, not an unrecognized endpoint (#1290): reporting it as "not a
 *  recognized model endpoint" would flag bili's own requests. */
function isBiliControlUrl(url: string): boolean {
    if (url.includes("/__bili/") || url.includes("/__acp/")) return true;
    try {
        const segments = new URL(url).pathname.split("/").filter((s) => s.length > 0);
        return segments[0] === "bili";
    } catch {
        return false;
    }
}

/** A URL already routed by a bili proxy in `/bili/` rewrite form
 *  (`${proxy}/bili/${upstream}`): returns the embedded upstream URL when it
 *  is model-API shaped, else undefined. The launcher's settings overlay
 *  produces these; the patch does not rewrite them (routing is already
 *  done) but DOES stamp plugin headers on them. */
export function routedBiliModelUrl(url: string): string | undefined {
    if (!/^https?:\/\//i.test(url) || url.includes("/__bili/") || url.includes("/__acp/")) return undefined;
    const m = /^https?:\/\/[^/]+\/bili\/(?:responses\/)?(https?:\/.+)$/i.exec(url);
    if (m === null) return undefined;
    return isModelApiUrl(m[1]) ? m[1] : undefined;
}

function fetchUrlOf(input: string | URL | Request): string | undefined {
    try {
        if (typeof input === "string") return input;
        if (input instanceof URL) return input.href;
        if (input !== null && typeof input === "object" && typeof (input as Request).url === "string") {
            return (input as Request).url;
        }
    } catch {
        // fallthrough
    }
    return undefined;
}

/** HTTP method of a fetch call, uppercased: init.method wins (spec: init
 *  overrides a Request-object input), then the Request object's own method,
 *  then the fetch default GET. */
function fetchMethodOf(input: string | URL | Request, init?: RequestInit): string {
    const m = init?.method;
    if (typeof m === "string") return m.toUpperCase();
    try {
        if (input !== null && typeof input === "object" && !(input instanceof URL)) {
            const rm = (input as Request).method;
            if (typeof rm === "string") return rm.toUpperCase();
        }
    } catch {
        // fallthrough
    }
    return "GET";
}

/** Merge extra headers into a (input, init) pair, preserving all three
 *  init.headers forms (Headers instance, entries array, plain object) and
 *  rebuilding a Request-object input with the merged headers (its body
 *  stream passes through explicitly — undici refuses to copy a body-bearing
 *  Request without duplex). Returns the original pair unchanged when there
 *  is nothing to merge. */
function withHeaders(input: string | URL | Request, init: RequestInit | undefined, extra: Record<string, string> | undefined): { input: string | URL | Request; init: RequestInit | undefined } {
    if (extra === undefined || Object.keys(extra).length === 0) return { input, init };
    if (input instanceof Request) {
        try {
            const headers = new Headers(input.headers);
            for (const [k, v] of Object.entries(extra)) headers.set(k, v);
            const rebuilt = new Request(input.url, { method: input.method, headers, body: input.body, signal: input.signal, duplex: "half" });
            return { input: rebuilt, init };
        } catch {
            return { input, init };
        }
    }
    if (init?.headers === undefined) return { input, init: { ...init, headers: { ...extra } } };
    if (init.headers instanceof Headers) {
        const headers = new Headers(init.headers);
        for (const [k, v] of Object.entries(extra)) headers.set(k, v);
        return { input, init: { ...init, headers } };
    }
    if (Array.isArray(init.headers)) {
        return { input, init: { ...init, headers: [...init.headers, ...Object.entries(extra)] } };
    }
    if (typeof init.headers === "object" && init.headers !== null) {
        return { input, init: { ...init, headers: { ...(init.headers as Record<string, string>), ...extra } } };
    }
    return { input, init };
}

function pluginConversationHeaderOf(input: string | URL | Request, init?: RequestInit): string | undefined {
    return outgoingHeadersOf(input, init)?.["x-bili-plugin-conversation"]?.trim() || undefined;
}

function hasBiliPluginHeaders(input: string | URL | Request, init?: RequestInit): boolean {
    return Object.keys(outgoingHeadersOf(input, init) ?? {}).some(key => key.startsWith("x-bili-plugin"));
}

function withoutBiliPluginHeaders(input: string | URL | Request, init?: RequestInit): { input: string | URL | Request; init: RequestInit | undefined } {
    const keep = (key: string) => !key.toLowerCase().startsWith("x-bili-plugin");
    if (init?.headers === undefined) {
        if (!(input instanceof Request)) return { input, init };
        const headers = new Headers([...input.headers].filter(([key]) => keep(key)));
        try {
            // Supplying an init resets both referrer fields unless explicitly carried over.
            const rebuilt = new Request(input, { headers, duplex: "half", referrer: input.referrer, referrerPolicy: input.referrerPolicy });
            return { input: rebuilt, init };
        } catch {
            return { input, init };
        }
    }
    const headers = init.headers instanceof Headers ? new Headers([...init.headers].filter(([key]) => keep(key)))
        : Array.isArray(init.headers) ? init.headers.filter(([key]) => keep(key))
        : Object.fromEntries(Object.entries(init.headers).filter(([key]) => keep(key)));
    return { input, init: { ...init, headers } };
}

/** #3329: the outgoing headers of a dispatch exactly as fetch resolves them —
 *  init.headers wins over a Request-object input's own headers (spec: init
 *  overrides), normalized to a lowercase-name record so response-time
 *  consumers can look up their per-request correlation id without re-deriving
 *  the merge rules. undefined when no headers exist or none can be read. */
function outgoingHeadersOf(input: string | URL | Request, init?: RequestInit): Record<string, string> | undefined {
    try {
        const src = init?.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined;
        if (src === undefined) return undefined;
        const out: Record<string, string> = {};
        for (const [k, v] of new Headers(src)) out[k.toLowerCase()] = v;
        return out;
    } catch {
        return undefined;
    }
}

// #4566: hop hygiene. A host process memoizes its proxy hop for its whole life
// (omp stamps PI_PROXY_ANTHROPIC into init.proxy per provider; the launcher
// exports HTTPS_PROXY/BILLION_CONTEXT_PROXY). When the lane's port moves
// (busy-drop ladder, build-mismatch ladder) or the instance dies, every
// intercepted dispatch keeps riding the STALE hop: bun dials it even for
// loopback targets, so a rewrite onto our own live origin round-trips through
// the dead port (connection refused), and a direct fallback CONNECTs the real
// upstream through whichever bili happens to answer that port
// (SELF_SIGNED_CERT_IN_CHAIN without the CA). Nothing inside a running host can
// re-memoize — so the intercept, which already re-resolves the TARGET per
// request (#3654), must also own the hop:
//  - a dispatch whose FINAL target is a loopback bili origin never carries
//    init.proxy (a loopback target needs no hop; the healthy-lane case was a
//    self-proxy round-trip before and is outcome-identical after);
//  - a direct fallback drops a hop PROVEN bili-owned (an evidence-permitlist,
//    the KDD-9 discipline: env values of bili-owned names plus the origins
//    this process recorded) and scopes NO_PROXY around the send while a
//    bili-owned ENV hop exists, so bun cannot route the real upstream through
//    the dead lane. A hop whose value is not bili-owned (the user's own proxy
//    posture) is never touched.

function initProxyOf(init: RequestInit | undefined): string | undefined {
    if (init === undefined || typeof init !== "object") return undefined;
    const p = (init as Record<string, unknown>).proxy;
    return typeof p === "string" && p.length > 0 ? p : undefined;
}

function withoutInitProxy(init: RequestInit | undefined): RequestInit | undefined {
    if (init === undefined || typeof init !== "object") return init;
    if (!Object.prototype.hasOwnProperty.call(init, "proxy")) return init;
    const copy: Record<string, unknown> = { ...init };
    delete copy.proxy;
    return copy as RequestInit;
}

/** Normalize a proxy/origin value ("http://h:p", bare "h:p", trailing slash)
 *  to a comparable lowercase origin. undefined when empty/unparseable. */
function normalizeHopValue(value: string): string | undefined {
    const t = value.trim().replace(/\/+$/, "").toLowerCase();
    if (t.length === 0) return undefined;
    try {
        return t.includes("://") ? new URL(t).origin : new URL(`http://${t}`).origin;
    } catch {
        return undefined;
    }
}

function isLoopbackTarget(url: string): boolean {
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return false;
    }
    const h = u.hostname; // URL.hostname brackets IPv6 literals ([::1])
    return h === "localhost" || h === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

const droppedHopsLogged = new Set<string>();
function logDroppedHop(hop: string, target: string): void {
    if (droppedHopsLogged.has(hop) || droppedHopsLogged.size >= 32) return;
    droppedHopsLogged.add(hop);
    logHostEvent("warn", "[native-client]", `bili-native: dropping host-cached proxy hop ${hop} for ${target} — the hop outlived its lane and would dial a dead/moved proxy; the dispatch goes hopless instead (#4566)`);
}

/** Loopback-target sites (routed/self/rewrite/dsh-divert): the final target is
 *  a loopback bili origin, so whatever hop the host cached is either a
 *  no-op round-trip (healthy lane) or a dead-end (moved/died lane) — drop it. */
function hoplessForLoopback(target: string, init: RequestInit | undefined): RequestInit | undefined {
    const hop = initProxyOf(init);
    if (hop === undefined || !isLoopbackTarget(target)) return init;
    logDroppedHop(hop, target);
    return withoutInitProxy(init);
}

/** Hop values this process was GIVEN by bili: env values of the names bili
 *  itself exports (PI_PROXY / PI_PROXY_* / BILLION_CONTEXT_PROXY) plus the
 *  origins this process recorded (live, baked-routed, verified-dead-and-
 *  replaced). A user-set generic HTTP(S)_PROXY is NOT in this set. */
function biliOwnedHopValues(env: NodeJS.ProcessEnv, state: NativeInterceptState, replacedOrigins: ReadonlySet<string>): Set<string> {
    const out = new Set<string>();
    for (const [k, v] of Object.entries(env)) {
        if ((k === "PI_PROXY" || k.startsWith("PI_PROXY_") || k === "BILLION_CONTEXT_PROXY") && v !== undefined && v.length > 0) {
            const n = normalizeHopValue(v);
            if (n !== undefined) out.add(n);
        }
    }
    for (const o of [state.origin, state.routedOrigin, ...replacedOrigins]) {
        if (o === undefined) continue;
        const n = normalizeHopValue(o);
        if (n !== undefined) out.add(n);
    }
    return out;
}

/** The env-var hop a URL would ride per scheme (HTTPS_PROXY for https:,
 *  HTTP_PROXY for http:, ALL_PROXY last resort). undefined when none is set. */
function envHopForUrl(url: string, env: NodeJS.ProcessEnv): string | undefined {
    let proto = "";
    try {
        proto = new URL(url).protocol;
    } catch {
        return undefined;
    }
    const keys = proto === "https:" ? ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] : ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
    for (const k of keys) {
        const v = env[k];
        if (v !== undefined && v.trim().length > 0) return v;
    }
    return undefined;
}

/** Reference-counted NO_PROXY scoping: while a bili-owned env hop exists, a
 *  fallback send to host H must not ride it — H is added to NO_PROXY/no_proxy
 *  for the send's duration and removed again. Refcounts keep concurrent sends
 *  safe (single-threaded JS: no torn state between increment and decrement);
 *  the base values are captured lazily on the first hold and restored EXACTLY
 *  on the last release. Bun honors runtime NO_PROXY changes immediately
 *  (probed on bun 1.4.0); node hosts treat these vars as inert for their
 *  fetch. The mutation is process-wide — children spawned during the hold
 *  window inherit the entries forever — so only NO_PROXY-safe hosts are ever
 *  held (no IPv6 literals; #7319). */
const noProxyHolds = new Map<string, number>();
let noProxyBase: { upper: string | undefined; lower: string | undefined } | undefined;

function applyNoProxyHolds(): void {
    const join = (base: string | undefined): string => {
        const parts = base === undefined ? [] : base.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
        for (const h of noProxyHolds.keys()) {
            if (!parts.some((p) => p.replace(/^\./, "") === h)) parts.push(h);
        }
        return parts.join(",");
    };
    process.env.NO_PROXY = join(noProxyBase?.upper);
    process.env.no_proxy = join(noProxyBase?.lower);
}

function acquireNoProxyHold(host: string): void {
    if (noProxyBase === undefined) noProxyBase = { upper: process.env.NO_PROXY, lower: process.env.no_proxy };
    noProxyHolds.set(host, (noProxyHolds.get(host) ?? 0) + 1);
    applyNoProxyHolds();
}

function releaseNoProxyHold(host: string): void {
    const n = (noProxyHolds.get(host) ?? 0) - 1;
    if (n <= 0) noProxyHolds.delete(host);
    else noProxyHolds.set(host, n);
    if (noProxyHolds.size === 0) {
        if (noProxyBase !== undefined) {
            if (noProxyBase.upper === undefined) delete process.env.NO_PROXY;
            else process.env.NO_PROXY = noProxyBase.upper;
            if (noProxyBase.lower === undefined) delete process.env.no_proxy;
            else process.env.no_proxy = noProxyBase.lower;
            noProxyBase = undefined;
        }
    } else {
        applyNoProxyHolds();
    }
}

/** True when the host is already exempted by the CURRENT NO_PROXY/no_proxy
 *  (exact match or dot-suffix entry) — then no temporary hold is needed. */
function hostExemptedByNoProxy(host: string, env: NodeJS.ProcessEnv): boolean {
    const entries = [...(env.NO_PROXY ?? "").split(","), ...(env.no_proxy ?? "").split(",")]
        .map((s) => s.trim().replace(/^\./, "").toLowerCase())
        .filter((s) => s.length > 0);
    return entries.some((e) => host === e || host.endsWith(`.${e}`));
}

/** #2592/#2709: client-side mirror of the passthrough lane's cheap ASCII
 *  prefilter — true when the dispatch body contains ANY tracked
 *  DSH_COMPACTION_MARKER_SNIFFS wording (the exact bytes the server sniffs;
 *  imported, not re-derived). A hit is NOT
 *  decisive (a conversation that merely quotes the directive matches too); the
 *  diverted request lands on the proxy's unattributed passthrough lane, where
 *  detectPassthroughDshCompactionCall runs the marker-decisive
 *  last-user-message check and either refuses (#2709) or relays verbatim —
 *  an over-match costs one loopback hop. Body forms that cannot be read
 *  without disturbing the dispatch (ReadableStream/FormData) fail OPEN:
 *  direct send, today's behavior, with the post-hoc rebase floor (#2742) as
 *  the backstop. A Request-object input is probed through a CLONE — the
 *  original must stay sendable (#2496). init.body wins over a Request
 *  input's own body (spec: init overrides), mirroring fetchMethodOf. */
async function dshCompactionMarkerInBody(input: string | URL | Request, init?: RequestInit): Promise<boolean> {
    const text = await readableModelBodyText(input, init);
    return text !== undefined && DSH_COMPACTION_MARKER_SNIFFS.some((sniff) => text.includes(sniff));
}

/** Declared-field identification (dsh 0.3.0+): dsh's own adapter header
 *  x-deepseek-harness-compact: 1 on the dispatch — read through
 *  outgoingHeadersOf (#3329 normalization: init.headers wins over a Request's
 *  own, lowercase record). Declarations do NOT need a readable body: a stream
 *  body that the text marker cannot peek still declares itself here. */
function dshCompactionDeclaredInDispatch(input: string | URL | Request, init?: RequestInit): boolean {
    const headers = outgoingHeadersOf(input, init);
    return headers !== undefined && dshCompactHeaderDeclared(headers);
}

/** #5686: readable plain-text form of a dispatch body for marker probing.
 *  Returns the full body text, or undefined when the form cannot be read
 *  without disturbing the dispatch (ReadableStream/FormData bodies) or
 *  cannot be decoded (#4912 RangeError on oversized buffers) — callers must
 *  treat undefined as FAIL OPEN, never as evidence either way. A
 *  Request-object input with no init.body is probed through a CLONE so the
 *  original stays sendable (#2496); init.body wins over the Request's own
 *  body (spec: init overrides), mirroring fetchMethodOf. */
async function readableModelBodyText(input: string | URL | Request, init?: RequestInit): Promise<string | undefined> {
    const body: unknown = init?.body;
    if (body === undefined) {
        if (input === null || typeof input !== "object" || input instanceof URL) return undefined;
        try {
            const probe = (input as Request).clone();
            return await probe.text();
        } catch {
            return undefined;
        }
    }
    if (typeof body === "string") return body;
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof Blob) {
        try {
            return await body.text();
        } catch {
            return undefined;
        }
    }
    if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
        const bytes = body instanceof ArrayBuffer ? body : new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength);
        try {
            return new TextDecoder().decode(bytes);
        } catch {
            // #4912: undecodable buffer (e.g. >V8-max-string-length, where
            // decode throws RangeError) — fail OPEN like every other
            // unreadable form above; the probe must never throw out of the
            // intercept (it runs on EVERY POST, proxy up or down).
            return undefined;
        }
    }
    return undefined;
}

/** #5686: which protocol wire shape this model URL speaks, for the
 *  client-side marker-DECISIVE check (isDshCompactionCall needs the wire
 *  family to know whether to read messages[] or input[]). chat/completions
 *  and bare /completions speak openai; /responses speaks responses; 
 *  /messages speaks anthropic (openai-compatible gateways included — both
 *  read messages[]). Google/custom wires are undecidable here and stay out
 *  of scope exactly like the server-side guard header rules (§PROTOCOL
 *  COVERAGE). */
function modelProtocolHintFromUrl(url: string): string | null {
    let pathname: string;
    try {
        pathname = new URL(url).pathname.toLowerCase();
    } catch {
        pathname = url.toLowerCase();
    }
    if (pathname.includes("/chat/completions") || pathname.endsWith("/completions")) return "openai";
    if (pathname.includes("/responses")) return "responses";
    if (pathname.endsWith("/messages")) return "anthropic";
    return null;
}

/** #2924: best-effort body size for the gate's oversize arm — strings and
 *  byte buffers only. Stream/FormData bodies and absent bodies yield
 *  undefined, which disables the size arm for that request (the gate then
 *  keeps #1117 semantics — never a false refusal from missing data). */
// #5613: streamed bodies carry their size in the DECLARED Content-Length even
// though the bytes are not buffered yet. The over-window fuse needs exactly
// that number — without it every stream-shaped send fails open by construction
// (the #5613 bricking shape). The raw body string stays undefined for these,
// so pricing bills ALL header-declared bytes as core text: the conservative
// refusal direction, same convention as undecodable buffers (#4912). Small
// declared sizes (<~3.5 MB against the 1M-token bar) stay under the calibrated
// estimate and ride through untouched.
function contentLengthDeclared(init: RequestInit | undefined): number | undefined {
    const headers = init?.headers;
    if (headers === undefined) return undefined;
    try {
        if (headers instanceof Headers) {
            const v = headers.get("content-length");
            return v !== null && v !== "" ? Number(v) : undefined;
        }
        if (Array.isArray(headers)) {
            const entry = headers.find(([k]) => k.toLowerCase() === "content-length");
            const raw = entry?.[1];
            const v = Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
            return v !== "" ? Number(v) : undefined;
        }
        if (typeof headers === "object") {
            const entry = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-length");
            const v = entry?.[1];
            return typeof v === "string" && v !== "" ? Number(v) : undefined;
        }
    } catch {
        return undefined;
    }
    return undefined;
}

function bodyByteSizeOf(init: RequestInit | undefined): { bytes: number } | undefined {
    const body: unknown = init?.body;
    if (typeof body === "string") return { bytes: Buffer.byteLength(body) };
    if (body instanceof Uint8Array) return { bytes: body.byteLength };
    if (body instanceof ArrayBuffer) return { bytes: body.byteLength };
    // Stream/readable body: the buffered cases above miss, but a declared
    // Content-Length still makes the SIZE knowable — price it instead of
    // silently failing open (#5613).
    const declared = contentLengthDeclared(init);
    if (declared !== undefined && Number.isInteger(declared) && declared > 0) return { bytes: declared };
    return undefined;
}

/** #5405/#5408: byte count of what a dispatch would actually put on the wire,
 *  for the silent-direct ceiling. Unlike bodyByteSizeOf it also covers bodies
 *  riding a Request object (clone-probed — the dispatch payload stays
 *  sendable, #2496) and Blob/URLSearchParams forms; stream reads stop once
 *  `cap` is exceeded so memory stays bounded no matter how large the body is.
 *  Returns undefined when the size cannot be determined WITHOUT consuming the
 *  payload (init-body streams, FormData, exotic forms) — callers disarm the
 *  guard then; never a false refusal from missing data (#2924/#4068).
 *  init.body wins over the Request's own body (spec: init overrides). */
async function outgoingBodyBytesCapped(input: string | URL | Request, init: RequestInit | undefined, cap: number): Promise<number | undefined> {
    const body: unknown = init?.body;
    if (typeof body === "string") return Buffer.byteLength(body);
    if (ArrayBuffer.isView(body)) return (body as ArrayBufferView).byteLength;
    if (body instanceof ArrayBuffer) return body.byteLength;
    if (body instanceof Blob) return body.size;
    if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString());
    if (input instanceof Request && body === undefined) {
        let probe: Request;
        try {
            probe = input.clone();
        } catch {
            return undefined;
        }
        if (probe.body === null) return 0;
        return streamBytesCapped(probe.body, cap);
    }
    return undefined;
}

async function streamBytesCapped(stream: ReadableStream<Uint8Array>, cap: number): Promise<number | undefined> {
    try {
        const reader = stream.getReader();
        try {
            let total = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > cap) break;
            }
            return total;
        } finally {
            // The probe is always a CLONE (#2496) — an unconsumed tail is
            // garbage-collected with it. Do NOT await reader.cancel() here:
            // on undici's synthesized request-body streams its promise never
            // settles, and awaiting it would hang every oversized dispatch.
            reader.releaseLock();
        }
    } catch {
        return undefined;
    }
}

/** #2924 direction 1: protocol-shaped local refusal — 422 per the #2709
 *  precedent (not 401/403 credential-class, not 408/429/5xx transient-class),
 *  so hosts and SDKs treat it as a policy refusal of this ONE request and
 *  surface it instead of retrying or disabling a credential. Reachable only via
 *  the threw+oversized arm (the host's agent scope died mid-request): while it
 *  stays dead, retrying the same call keeps failing, so the remedy is a host
 *  restart (session state is persisted on disk), not another attempt (#3589). */
function oversizeRefusal(url: string): Response {
    const message =
        "billion-context refused this request locally: the host's attribution lookup threw mid-request (its agent scope is disposed/closing), and this body is priced over the model's context window under the calibrated size check (conservative text pricing — every declared byte of prompt mass counts as text (transport-only fields are excluded when the body parses, #7106), and the bar is the larger of the client-declared window and 1,000,000 tokens) — forwarding it uncompressed would be rejected upstream (#2924). " +
        "While that scope stays dead, retrying this same call will keep failing; restart the client host once (its session state is persisted on disk, so nothing is lost) so the oversized history can be folded back under the window. If you cannot restart, start a fresh session instead. If the model's real window is larger than the client host declared, fix the host's model declaration and restart — the direct path reopens.";
    const headers = { "content-type": "application/json", "x-bili-gate": "oversize-refusal" };
    if (url.endsWith("/messages")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status: 422, headers });
    }
    return new Response(JSON.stringify({ error: { type: "server_error", code: "bili_gate_oversize_refusal", message, retryable: false } }), { status: 422, headers });
}

/** #4068/#4079: local refusal for an UNATTRIBUTED body the gate proved cannot
 *  fit any window. `none` verdicts keep #1117 direct semantics by design — an
 *  agentless lane is not ours to manage — but a body whose optimistic
 *  byte-floor token count already exceeds the window has no direct future:
 *  the raw send 400s/413s upstream and the host retries the SAME oversized
 *  history every turn (the #4068 loop: a 6,165,048-token send against a
 *  1,048,580 window). Refusing locally is damage control, not management —
 *  same 422 policy-refusal class as oversizeRefusal, distinct remedy wording
 *  (there is no broken scope to restart). */
function unattributedOversizeRefusal(url: string): Response {
    const message =
        "billion-context refused this request locally: it is not attributed to any bili-managed session, and its core text is priced over the model's context window (conservative text pricing — every declared byte of prompt mass counts as text (transport-only fields are excluded when the body parses, #7106), and the bar is never assumed below the larger of the client-declared window and 1,000,000 tokens) — sending it directly to the provider can only be rejected (every retry re-sends the same oversized history, #4068). " +
        "If the model's real window is larger than the client host declared, fix the host's model declaration and restart — the direct path reopens. Otherwise, route the conversation through a bili-managed session so it can be compressed (check the client's bili plugin attribution), or trim/remove the oversized content (e.g. a giant paste or tool result), or start a fresh session.";
    const headers = { "content-type": "application/json", "x-bili-gate": "oversize-refusal-unattributed" };
    if (url.endsWith("/messages")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status: 422, headers });
    }
    return new Response(JSON.stringify({ error: { type: "server_error", code: "bili_gate_oversize_refusal_unattributed", message, retryable: false } }), { status: 422, headers });
}

/** #8051: local refusal when the HOST ITSELF is tearing down — its service
 *  context that carries session identity is disposed (host quit / self-update
 *  / runtime rebuild). Distinct from every other refusal: size is irrelevant,
 *  and the identity loss CANNOT recover in-process (a disposed context never
 *  self-heals, #3578) — so bili stops managing model requests for this host
 *  and hands every one back with the full-restart remedy instead of riding
 *  the dying host direct. The latch clears on the first ok attribution
 *  (plugin re-apply after an in-process rebuild), which is the self-heal leg. */
function hostDyingRefusal(url: string): Response {
    const message =
        "billion-context refused this request locally: your host app is quitting or restarting (its session identity is no longer available), so bili cannot bind this turn to the saved session. Fully quit and reopen the app to continue — your conversation is saved on disk and will come back after the restart. This refusal repeats for every model request until the app is restarted.";
    const headers = { "content-type": "application/json", "x-bili-gate": "host-dying-refusal" };
    if (url.endsWith("/messages")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status: 422, headers });
    }
    return new Response(JSON.stringify({ error: { type: "server_error", code: "bili_gate_host_dying_refusal", message, retryable: false } }), { status: 422, headers });
}

/** #5686: local refusal for a MARKER-DECISIVE dsh native-compaction summarize
 *  call on a path about to degrade to a DIRECT send (no usable proxy right
 *  now). Forwarding would let the summarization checkpoint land upstream and
 *  dsh frame it into a checkpoint that DURABLY SHADOWS the session's raw
 *  history — irreversible compression-substrate loss (#1729 doctrine); "
 *  either compress, or refuse" leaves refusal as the only legal outcome here
 *  (#3651). Distinct from the server's refusal (which needs the session
 *  ledger): this fires where no bili instance answered at all. Protocol-
 *  shaped like oversizeRefusal so the host treats it as a policy refusal of
 *  ONE request; dsh logs 'step compaction failed' and continues the turn. */
function compactionDirectRefusal(url: string): Response {
    const message =
        "billion-context refused this request locally: it is a dsh native-compaction summarize call (final user message starts with the COMPACTION_INSTRUCTION directive), and no usable bili proxy was available at this moment \u2014 sending it directly to the provider would make the summarization checkpoint land durably and shadow this conversation's raw history, destroying bili's compression base (#1729/#5686). This ONE compaction attempt fails; dsh continues the turn normally. Restore or start the bili proxy (or restart the host) so the next compaction can run under bili.";
    const headers = { "content-type": "application/json", "x-bili-gate": "dsh-compaction-refused" };
    if (url.endsWith("/messages")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status: 422, headers });
    }
    return new Response(JSON.stringify({ error: { type: "server_error", code: "bili_gate_dsh_compaction_refused", message, retryable: false } }), { status: 422, headers });
}

/** #5405: the empty-slot branch has no attribution and no window knowledge.
 *  Small by-design direct sends must still pass; a multi-megabyte model POST
 *  is the one shape that cannot be allowed to ride out silently. Return a
 *  protocol-shaped 422 (not a throw) so the host treats it as a policy
 *  refusal of one request; the slot normally rebinds on the next activation,
 *  so retryable:true is honest. */
/** #5996: the empty-slot refusal now has TWO bases. The original one (#5405) is
 *  the byte ceiling; the added one is a token-window doom priced against the
 *  last window a lane resolved in this process — a sub-ceiling body whose core
 *  text prices over that window would 400 upstream uncompressed, so refuse it
 *  here instead. Same 422 policy-refusal class, same retryable remedy (the slot
 *  rebinds on the next activation); only the stated basis differs. */
function emptySlotOversizeRefusal(
    url: string,
    doom?: NonNullable<ReturnType<typeof bodyOverWindowDetail>>,
): Response {
    // Same declared-vs-bar distinction as fallbackOversizeRefusal (#4079): the
    // doom prices against max(resolved, 1M floor), so when the resolved window
    // is below the floor, naming the BAR as if the lane had resolved it would
    // misstate the model's real window.
    const barNote = doom === undefined
        ? ""
        : doom.declaredWindow === doom.window
          ? `against the ${doom.window.toLocaleString("en-US")} token window the active lane resolved`
          : `against the ${doom.window.toLocaleString("en-US")} token local bar (${doom.declaredWindow.toLocaleString("en-US")} resolved by the active lane; the bar never assumes below ${MIN_ASSUMED_WINDOW_TOKENS.toLocaleString("en-US")}, #4079)`;
    const basis = doom === undefined
        ? "this model request is larger than the silent-direct byte ceiling"
        : doom.promptTokens === undefined
          ? `this model request's core text prices at ~${doom.estTokens.toLocaleString("en-US")} tokens (optimistic floor ${doom.floorTokens.toLocaleString("en-US")}) ${barNote}`
          : `this model request's prompt prices at ~${doom.estTokens.toLocaleString("en-US")} tokens (optimistic floor ${doom.floorTokens.toLocaleString("en-US")}; transport-only fields excluded on the ${doom.protocol ?? "detected"} lane, #7106) ${barNote}`;
    const message =
        "billion-context refused this request locally: the native interceptor's live-state slot is empty (the plugin is between activations or was deactivated), and " + basis + " — forwarding it would send the prompt to the provider uncompressed (#5405/#5996). " +
        "The slot normally rebinds on the next plugin activation; retry shortly. If it persists, restart the host so the interceptor can rebind.";
    const headers = { "content-type": "application/json", "x-bili-gate": "oversize-refusal-no-live-state" };
    if (url.endsWith("/messages")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message, retryable: true } }), { status: 422, headers });
    }
    return new Response(JSON.stringify({ error: { type: "server_error", code: "bili_gate_oversize_refusal_no_live_state", message, retryable: true } }), { status: 422, headers });
}

/** #5405: same byte ceiling for an unattributed gate verdict. This is not a
 *  window-doom verdict (the 1M floor may still allow the body), so it needs
 *  its own marker and wording; retryable:true because attribution can return —
 *  EXCEPT the media-only-oversize case (#8147): when the inline media alone
 *  already exceeds the ceiling, no retry or re-attribution can bring it under
 *  (folding acts on text, not media), so the flag is false to stop the host
 *  from treating a terminal refusal as a transient upstream error.
 *  #7450: the ceiling is on TOTAL bytes but compression only acts on text —
 *  when the media split is known, name it in the message so the user can tell
 *  at a glance whether any folding could ever bring this body under the cap. */
export function unattributedByteOversizeRefusal(url: string, detail: { bytes: number; cap: number; mediaBytes?: number }): Response {
    const basis = `its body (${detail.bytes.toLocaleString("en-US")} B) is larger than the silent-direct byte ceiling (${detail.cap.toLocaleString("en-US")} B)`;
    // #8147: the media-only-oversize case is unrecoverable — the media alone
    // exceeds the ceiling, so no retry (or re-attribution, which would not
    // remove the media) can bring it under. The remedy text already says so;
    // the retryable flag must agree, or the host treats a terminal refusal as
    // a transient upstream error and burns a futile retry loop.
    const mediaOnly = detail.mediaBytes !== undefined && detail.mediaBytes >= detail.cap;
    const retryable = !mediaOnly;
    const remedy = detail.mediaBytes !== undefined && detail.mediaBytes > 0
        ? detail.mediaBytes >= detail.cap
            ? `Of those bytes, ${detail.mediaBytes.toLocaleString("en-US")} B is inline media (images/audio) that no compression can shrink — the media alone already exceeds the ceiling, so this conversation cannot fit under it as-is: start a fresh session or attach smaller images. Routing through a bili session will not remove the media.`
            : `Of those bytes, ${detail.mediaBytes.toLocaleString("en-US")} B is inline media that compression cannot shrink; the rest is text a bili-managed session can fold. Route the conversation through a bili-managed session so the text can be compressed under the ceiling, or retry after the host re-establishes attribution.`
        : "Route the conversation through a bili-managed session so it can be compressed, or retry after the host re-establishes attribution.";
    const message =
        "billion-context refused this request locally: it is not attributed to a bili-managed session and " + basis + ", so forwarding it would send a multi-megabyte prompt to the provider uncompressed (#5405). " +
        remedy;
    const headers = { "content-type": "application/json", "x-bili-gate": "oversize-refusal-unattributed-bytes" };
    if (url.endsWith("/messages")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message, retryable } }), { status: 422, headers });
    }
    return new Response(JSON.stringify({ error: { type: "server_error", code: "bili_gate_oversize_refusal_unattributed_bytes", message, retryable } }), { status: 422, headers });
}

// ———— Oversized doom math (#2924/#4068, media-aware since #4111) ——————
// Serves both the dsh takeoverGate arms and the shared direct-fallback arm
// below — the gateless lanes (pi/omp/opencode-V1) have no size judgment at
// all on their degraded path without it (#4516).

// The media-aware byte walk lives in media-bytes.ts (#4111) — the shared
// home dsh/opencode-native also import from; do not redefine it here.

/** Every oversize-refusal arm prices media-excluded core text at TWO tiers:
 *  the optimistic bytes/4 FLOOR (a strict lower bound) and the CALIBRATED
 *  estimate — session-ledger measurement shows this host family's real bodies
 *  bill upstream ~14% above the floor (#5613: a send that passed every old
 *  floor-only check still bricked its session upstream). Returns the refusal
 *  numbers when EITHER tier exceeds the #4079-floored window — `provablyOver`
 *  marks the stronger floor tier for message wording. A body with no size,
 *  no raw text, or no resolvable window yields undefined: callers keep their
 *  direct semantics (#1117) — unknown data can never trigger a refusal.
 *  Media-excluded stage-2 re-pricing keeps #4111's false-refusal fix: base64
 *  mass is billed by the upstream's image lane, not as text; undecodable or
 *  missing raw text bills ALL bytes as core (the conservative direction).
 *  Stage ordering is cheap-first: the worst-case calibrated estimate on the
 *  RAW mass disarms without the media walk; the floor short-circuit is gone
 *  because the calibrated tier fires BELOW the old bar (owner-approved
 *  fail-close on large history, 2026-11-07). */
export function bodyOverWindowDetail(
    bodyBytes: number | undefined,
    rawBody: string | undefined,
    declaredWindow: number | undefined,
): { coreBytes: number; mediaBytes: number; floorTokens: number; estTokens: number; provablyOver: boolean; window: number; declaredWindow: number; promptTokens?: number; protocol?: string } | undefined {
    if (bodyBytes === undefined || declaredWindow === undefined) return undefined;
    const window = Math.max(declaredWindow, MIN_ASSUMED_WINDOW_TOKENS);
    // Worst case: zero media credits → core = full mass. If even THAT fits
    // the calibrated bar, no raw body can refuse — skip the JSON walk.
    // #7106: bytes/3 bounds CJK-dense text (1 token per 3-byte char) from above;
    // bytes/4 is only the ASCII bound and would skip this check for CJK bodies.
    if (Math.ceil((bodyBytes / 3) * CALIBRATED_TEXT_TOKEN_RATIO) <= window) return undefined;
    const mediaBytes = rawBody === undefined ? 0 : mediaBytesOfWireBody(rawBody);
    const coreBytes = Math.max(bodyBytes - mediaBytes, 0);
    // #7106: when the body parses, price the PROMPT mass instead of the whole
    // wire body. DSH stamps transport-only top-level fields (dsh_session_log up
    // to 8 MiB, dsh_plugin_packages) that never reach the model, so whole-body
    // byte pricing refuses healthy in-window requests before the provider ever
    // sees them. Byte pricing stays the fallback for bodies we cannot price by
    // shape (non-JSON, or no recognizable prompt key).
    const promptMass = promptMassOfWireBody(rawBody);
    const floorTokens = promptMass === undefined
        ? Math.ceil(coreBytes / 4)
        : promptMass.promptTokens; // media stays excluded, as the byte math has since #4111
    // A shape-priced prompt is a direct token count (CJK-aware, same walker as the
    // server gates), not a byte heuristic: compare it to the window as-is. Only the
    // byte fallback keeps the 1.14 calibration bias.
    // #4111 two-tier contract unchanged: the calibrated tier is floor x 1.14 and
    // the bare floor is the provably-over tier — #7106 only changes what the
    // floor PRICES (prompt mass when the body parses, whole-body bytes otherwise).
    // #7106 review: apply the 1.14 calibration ONLY to the byte heuristic. A
    // shape-priced prompt is already a token count, so multiplying it would
    // double-calibrate and refuse at ~0.877 x window (the wrong direction for
    // the false-refusal this issue fixes).
    const estTokens = promptMass === undefined
        ? Math.ceil(floorTokens * CALIBRATED_TEXT_TOKEN_RATIO)
        : floorTokens;
    if (estTokens <= window) return undefined;
    return {
        coreBytes, mediaBytes, floorTokens, estTokens, provablyOver: floorTokens > window, window, declaredWindow,
        ...(promptMass === undefined ? {} : { promptTokens: promptMass.promptTokens, protocol: promptMass.protocol }),
    };
}

/** The model context window every plugin lane stamps onto its model requests
 *  (pi/opencode/dsh/omp all do). The shared direct-fallback size arm needs it
 *  client-side because the proxy — which knows windows server-side — is
 *  precisely what is unavailable (#4516). */
const CONTEXT_WINDOW_HEADER = "x-bili-plugin-context-window";

/** #5405: a missing live-state slot used to forward every model request
 *  straight to the provider, even when the body was far larger than any
 *  plausible context window. Normal small direct sends (plugin intentionally
 *  deactivated) must keep working, but a multi-megabyte prompt cannot be
 *  allowed to ride out silently: refuse it locally and tell the user to
 *  restart the host so the interceptor can rebind.
 *
 *  The arms measure RAW body bytes (#5408) — base64-inflated media included —
 *  which is deliberately simple but media-blind: an in-window session carrying
 *  one medium image routinely crosses 2 MiB raw while its real token cost stays
 *  far under the window. Default raised 2 → 8 MiB by owner ruling (2026-11-07,
 *  #5826 release review); runaway prompts the guard exists for are tens/hundreds
 *  of MB, so 8 MiB still stops them. */
export const MAX_SILENT_DIRECT_BODY_BYTES = 8 * 1024 * 1024;

/** #5826-review knob: `BILI_SILENT_DIRECT_MAX_MB` (megabytes, > 0; fractions
 *  allowed). Resolved per call so env edits apply without a reload; missing or
 *  invalid values fall back to the default above. */
function silentDirectBodyCapBytes(): number {
    const mb = Number(process.env.BILI_SILENT_DIRECT_MAX_MB ?? "");
    return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : MAX_SILENT_DIRECT_BODY_BYTES;
}

/** #5405 follow-up: emit at most one state-missing warning per live-state
 *  generation. A missing slot is a process-wide condition, not a per-request
 *  event; without this gate a direct-send window would write one line for
 *  every turn. Reset on bind/clear so a new empty window is still visible. */
let lastMissingStateLogSeq: unknown = Symbol("unset");

function declaredWindowFromHeaders(input: string | URL | Request, init: RequestInit | undefined): number | undefined {
    const headers = outgoingHeadersOf(input, init);
    if (headers === undefined) return undefined;
    const value = headers[CONTEXT_WINDOW_HEADER];
    if (value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** #5996: the empty-slot branch has NO state and NO stamped header to resolve
 *  the model window from (headersFor only runs on the proxy branch, #4894), so
 *  a body under the 8 MiB byte cap but over the token window sailed through raw
 *  and 400'd upstream (#5996: a CJK-heavy 6.7 MiB / ~2.1M-token body < 8 MiB yet
 *  far past a 1M window). The one window source available process-wide is the
 *  LAST value any lane resolved while routing normally — captured here from
 *  headersFor output on every successful proxy route, which is precisely the
 *  steady state that precedes a slot-empties event. Undefined until first seen:
 *  cold start then fails open to today's byte-cap-only semantics. */
let lastKnownContextWindow: number | undefined;

/** #5996: remember a resolved context window for the empty-slot doom check.
 *  Most-recent-valid wins across model switches; an invalid value leaves the
 *  previous one intact. */
function noteResolvedContextWindow(n: number | undefined): void {
    if (n === undefined) return;
    const v = Number(n);
    if (Number.isFinite(v) && v > 0) lastKnownContextWindow = Math.floor(v);
}

/** #5996: remember a window that headersFor stamped onto a routed request's
 *  outgoing headers; a missing/invalid header leaves the previous value intact. */
function captureStampedWindow(headers: Record<string, string> | undefined): void {
    if (headers === undefined) return;
    const v = headers[CONTEXT_WINDOW_HEADER];
    if (v === undefined) return;
    noteResolvedContextWindow(Number(v));
}

/** #4516: measure what a direct send would actually put on the wire — byte
 *  count plus the raw string when decodable (stage-2 media re-pricing needs
 *  it). Request-object inputs are CLONED before reading (the caller's body
 *  must stay undisturbed — #2496 discipline). Unreadable bodies (streams,
 *  FormData) → undefined → the size arm stays disarmed; never a false
 *  refusal from missing data. */
async function directSendBodyMeasure(input: string | URL | Request, init: RequestInit | undefined): Promise<{ bytes: number; raw?: string } | undefined> {
    const size = bodyByteSizeOf(init);
    if (size !== undefined) {
        const body: unknown = init?.body;
        let raw: string | undefined;
        try {
            if (typeof body === "string") raw = body;
            else if (body instanceof Uint8Array) raw = new TextDecoder().decode(body);
            else if (body instanceof ArrayBuffer) raw = new TextDecoder().decode(new Uint8Array(body));
        } catch {
            // #4912: undecodable buffer (>V8-max-string-length throws
            // RangeError) → raw unknown; bodyOverWindowDetail then bills
            // ALL bytes as core text (media=0) — the conservative refusal
            // direction, same convention as the Request branch below
            // returning undefined for unreadable bodies.
            raw = undefined;
        }
        return { bytes: size.bytes, raw };
    }
    if (input instanceof Request) {
        try {
            const buf = await input.clone().arrayBuffer();
            return { bytes: buf.byteLength, raw: new TextDecoder().decode(buf) };
        } catch {
            return undefined;
        }
    }
    return undefined;
}

/** #4516: local refusal for a DEGRADED direct send the lane proved cannot
 *  fit its own window. Same 422 policy-refusal class as oversizeRefusal /
 *  unattributedOversizeRefusal, distinct remedy wording: bili retries the
 *  proxy automatically (cooldown-gated respawn, see installNativeFetchIntercept),
 *  so a later retry can genuinely succeed — hence retryable:true, unlike the
 *  gate arms whose remedy is a host restart. */
function fallbackOversizeRefusal(
    url: string,
    doom: { coreBytes: number; mediaBytes: number; floorTokens: number; estTokens: number; provablyOver: boolean; window: number; declaredWindow: number },
    reason?: UnavailableReason,
): Response {
    // #4824: "send-failed" reads as died here too — the proxy WAS live and
    // died mid-session; the give-up reason slot keeps the branch name for the
    // fire-time consumer (#4125), while this steady-state wording cares only
    // about died-vs-never-came-up-vs-busy.
    const why =
        reason === "dead" || reason === "send-failed"
            ? "the bili proxy died and no replacement came up"
            : reason === "busy-exhausted"
              ? "the bili proxy is alive but unresponsive within the wait budget (#3654)"
              : "the bili proxy did not come up (spawn failed or is still starting past the wait budget)";
    const windowNote =
        doom.declaredWindow === doom.window
            ? `the model context window (${doom.window.toLocaleString("en-US")})`
            : `the model context window (${doom.declaredWindow.toLocaleString("en-US")} declared; the local bar never assumes below ${doom.window.toLocaleString("en-US")}, #4079)`;
    const message =
        `billion-context refused this request locally: ${why}, so this body would go to the provider uncompressed — but its core text alone (est ~${doom.estTokens.toLocaleString("en-US")} tok; ${doom.floorTokens.toLocaleString("en-US")} tok optimistic floor${doom.provablyOver ? ", which already exceeds the window on its own" : ""}) exceeds ${windowNote}; the provider rejects it and every retry re-sends the same oversized history, so the turn cannot succeed while the proxy stays down (#4516/#5613). ` +
        "bili keeps retrying the proxy automatically — retry shortly; if this conversation has outgrown the window, start a fresh session.";
    const headers = { "content-type": "application/json", "x-bili-gate": "oversize-refusal-fallback" };
    if (url.endsWith("/messages")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status: 422, headers });
    }
    return new Response(JSON.stringify({ error: { type: "server_error", code: "bili_gate_oversize_refusal_fallback", message, retryable: true } }), { status: 422, headers });
}

export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
    });
    try {
        return await Promise.race([p, timeout]);
    } catch (err) {
        // #983: a rejected bootstrap used to vanish silently here — surface
        // the real error so a dead-spawn looks different from a slow one.
        logHostEvent("error", "[native-client]", `bili-native: proxy bootstrap failed (${err instanceof Error ? err.message : String(err)}) — falling back after timeout`);
        return undefined;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

export async function readyOrigin(state: NativeInterceptState): Promise<string | undefined> {
    if (state.origin !== undefined) return state.origin;
    return withTimeout(state.ready, state.readyTimeoutMs ?? 15000);
}

// ———— Routed-channel evidence (#1365) ————————————————————————————
// Already-routed `/bili/` model URLs carry their proxy origin baked into the
// string; nothing bili does at runtime can move them to a different instance.
// Observing one is therefore DIRECT EVIDENCE that this process's model channel
// is pinned — the attach lanes consume it to decide wait/fail over spawn.

// #3923: lanes without an owner hook (spawn mode — pi/opencode/dsh/omp/zcode/
// kimi all arm the hook only in ATTACH mode) used to absorb routed-channel
// evidence SILENTLY: baked `/bili/` URLs kept passing through to their foreign
// origin while raw URLs followed state.origin, splitting one conversation
// across two live instances with zero signal. Warn once per foreign origin
// instead. (Attach lanes keep their owner-hook behavior untouched.)
const routedMismatchWarned = new Set<string>();

/** Record the origin of an already-routed model URL on the shared state and
 *  fire the owner hook on a transition (first observation or a NEW origin).
 *  MUST be called before any gate/await in the dispatch path: the recording
 *  must never be blocked by machinery it itself informs (the #1268 toolsReady
 *  gate waits on tool registration, which waits on the attach decision, which
 *  consumes this evidence — ordering it after the gate would self-deadlock
 *  the first request). */
export function noteRoutedOrigin(state: NativeInterceptState, url: string): void {
    let origin: string;
    try {
        origin = new URL(url).origin;
    } catch {
        return;
    }
    if (state.routedOrigin === origin) return;
    state.routedOrigin = origin;
    if (state.onRoutedOriginObserved === undefined) {
        const held = state.origin;
        const normalizedHeld = held === undefined ? undefined : held.replace(/\/+$/, "").toLowerCase();
        if (held !== undefined && normalizedHeld !== origin.toLowerCase() && !routedMismatchWarned.has(origin)) {
            if (routedMismatchWarned.size >= 128) routedMismatchWarned.clear();
            routedMismatchWarned.add(origin);
            logHostEvent("error", "[native-client]", `bili-native: model traffic observed at ${origin} but this process's proxy is ${held} — requests will split across two bili instances and same-conversation state will desync (#394); align your client's /bili/ base URL with ${held} or stop one of the instances (#3923)`);
        }
    }
    state.onRoutedOriginObserved?.(origin);
}

const EVIDENCE_GRACE_DEFAULT_MS = 5000;
const EVIDENCE_GRACE_POLL_MS = 100;

/** Wait up to the evidence-grace window for the first routed model request to
 *  reveal where this process's model channel is pinned. The startup attach
 *  decision runs BEFORE the first request (the liveness probe fails in
 *  milliseconds; the request lands seconds later), so an immediate spawn
 *  fallback would race ahead of the evidence — the grace window lets the
 *  channel shape declare itself. Returns the observed origin (pinned channel:
 *  never spawn) or undefined (no routed traffic within the window — the
 *  channel is presumed raw and may follow a replacement, legacy behavior).
 *  BILI_ATTACH_EVIDENCE_GRACE_MS overrides the default; unset = unchanged. */
export async function observeRoutedOrigin(state: NativeInterceptState): Promise<string | undefined> {
    const limit = envMillis(process.env, "BILI_ATTACH_EVIDENCE_GRACE_MS", EVIDENCE_GRACE_DEFAULT_MS);
    const startedAt = Date.now();
    for (;;) {
        const observed = state.routedOrigin;
        if (observed !== undefined) return observed;
        const elapsed = Date.now() - startedAt;
        if (elapsed >= limit) return undefined;
        await new Promise((r) => setTimeout(r, Math.min(EVIDENCE_GRACE_POLL_MS, limit - elapsed)));
    }
}

// ———— Live-origin resolution (#1135) ——————————————————————————————
// Shared by BOTH OpenCode lanes (the native entry's V2 route and the
// launcher plugin's V2 route): each outgoing request resolves the LIVE proxy
// origin — fast-path the held origin through a TTL-cached liveness probe, and
// when it is dead drive state.respawn (cooldown-gated unless we just lost an
// origin we were actively routing to) and adopt whatever replacement lands.
// #3654: the probe is THREE-state (src/liveness.ts). Connect-refused = dead
// (instant, unchanged fast path). Connected-but-no-health-answer = busy —
// the event loop is saturated (a large compression in flight), NOT dead:
// dropping a busy HELD origin would respawn into the SAME process
// (twin-collision, #3044), so instead the origin is held and re-probed at a
// jittered cadence inside a bounded wait window. A busy REPLACEMENT (just
// respawned or adopted) is routed to anyway — its loop drains and the request
// queues instead of failing for nothing. A transient blip that recovers to
// the SAME origin costs nothing (the session never migrates); a genuinely
// dead origin falls back to whatever the owner's respawn produces (a
// self-spawned proxy, or another healthy shared instance via discovery).
// Returns undefined when nothing is alive — callers MUST degrade to direct
// sends, not fail-closed.

const HEALTH_TIMEOUT_MS = 1500;
/** #3654: total budget for re-probing a BUSY held origin before declaring it
 *  lost. Deliberately far above HEALTH_TIMEOUT_MS: the point is to ride out
 *  multi-second event-loop saturation (large compressions), not to widen the
 *  single-shot probe. */
const BUSY_WAIT_CAP_MS = 10_000;
/** #3654: base interval between busy re-probes (jittered 0.5x–1.5x). */
const BUSY_REPROBE_BASE_MS = 1_000;
/** Probe-verdict trust window (#928). Far below RESPAWN_COOLDOWN_MS: that
 *  cooldown already assumes multi-second proxy stability, so a few-second
 *  detection horizon is consistent with it while removing the per-request RTT. */
const HEALTH_PROBE_TTL_MS = 2_000;
const RESPAWN_COOLDOWN_MS = 15_000;
// #4516: test-only override for the shared intercept's respawn retry cadence.
let respawnCooldownOverrideMs: number | undefined;

/** Default liveness probe: GET /__bili/health under the single-shot budget —
 *  now three-state (#3654): TCP connect refused classifies dead in
 *  milliseconds instead of eating the whole budget. */
async function probeOriginHealth(origin: string): Promise<LivenessVerdict> {
    return probeLiveness(origin, HEALTH_TIMEOUT_MS);
}

/** Wrap a probe in a per-origin TTL cache (#928). Only DEFINITE verdicts are
 *  cached: alive skips the steady-state loopback RTT; dead avoids re-paying
 *  the full HEALTH_TIMEOUT_MS on every request across the death+cooldown
 *  window. BUSY is never cached — a saturation episode ends within seconds and
 *  caching it would solidify "slow" into "dead" (#3654). Stale entries for
 *  other origins are evicted on insert, keeping the map bounded. */
function withProbeTtl(probe: (origin: string) => Promise<LivenessVerdict>, ttlMs: number): (origin: string) => Promise<LivenessVerdict> {
    const cache = new Map<string, { verdict: LivenessVerdict; at: number }>();
    return (origin) => {
        const now = Date.now();
        const hit = cache.get(origin);
        if (hit !== undefined && now - hit.at < ttlMs) return Promise.resolve(hit.verdict);
        return probe(origin).then((verdict) => {
            const t = Date.now();
            for (const [key, entry] of cache) if (t - entry.at >= ttlMs) cache.delete(key);
            if (verdict.state !== "busy") cache.set(origin, { verdict, at: t });
            return verdict;
        });
    };
}

export interface LiveOriginResolverDeps {
    /** Injectable liveness probe (tests); defaults to probeLiveness over
     *  /__bili/health under HEALTH_TIMEOUT_MS. Legacy boolean probes stay
     *  accepted (true → alive, false → dead). */
    probe?: (origin: string) => Promise<LivenessVerdict | boolean>;
    /** Bootstrap retry interval when no live origin is held (tests shrink it). */
    respawnCooldownMs?: number;
    /** Probe-verdict cache TTL; defaults to HEALTH_PROBE_TTL_MS (tests shrink it). */
    probeTtlMs?: number;
    /** #3654: busy-wait budget for a saturated HELD origin; defaults to
     *  BUSY_WAIT_CAP_MS (tests shrink it). */
    busyWaitCapMs?: number;
    /** #3654: base interval between busy re-probes; defaults to
     *  BUSY_REPROBE_BASE_MS (tests shrink it). */
    busyReprobeBaseMs?: number;
}

/** Build the per-request live-origin resolver over a shared intercept state.
 *  The owner arms `state.respawn` (self-spawn for spawn mode, probe-then-
 *  fallback for attach mode — #1130/#1135); this resolver only decides WHEN
 *  to fire it and whether the result is actually alive. */
export function createLiveOriginResolver(state: NativeInterceptState, deps: LiveOriginResolverDeps = {}): () => Promise<string | undefined> {
    // #1957: a health verdict describes a PROCESS GENERATION, not a URL. A
    // respawn puts a new process behind the same origin (lane port memory,
    // #1723), so every verdict obtained before that boundary is void — a
    // stale negative hit would send the first post-recovery request(s)
    // direct (uncompressed) until the TTL lapses. At each respawn the TTL
    // cache is rebuilt (kills cached verdicts) and `generation` advances
    // (kills in-flight verdicts, which must not clear a healthy
    // replacement that already landed).
    const rawProbe = deps.probe ?? probeOriginHealth;
    const probeFn = (origin: string): Promise<LivenessVerdict> => rawProbe(origin).then((v) => typeof v === "boolean" ? { state: v ? "alive" : "dead" } : v);
    const probeTtlMs = deps.probeTtlMs ?? HEALTH_PROBE_TTL_MS;
    let probe = withProbeTtl(probeFn, probeTtlMs);
    let generation = 0;
    const respawnCooldownMs = deps.respawnCooldownMs ?? RESPAWN_COOLDOWN_MS;
    const busyWaitCapMs = deps.busyWaitCapMs ?? BUSY_WAIT_CAP_MS;
    const busyReprobeBaseMs = deps.busyReprobeBaseMs ?? BUSY_REPROBE_BASE_MS;
    let lastRespawn = 0;
    // #3654: one entry per busy episode per origin (attempt count) so the log
    // announces an episode ONCE (the first caller that sees it) and concurrent
    // callers in the same episode only count attempts.
    const busyEpisodes = new Map<string, { attempts: number }>();
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    return async (): Promise<string | undefined> => {
        let ownedThenLost = false;
        // #5823/#5449: origin released after a busy-window exhaustion — a respawn
        // returning to it is a re-attach, not a replacement; the log says which.
        let lostBusyOrigin: string | undefined;
        let lossReason: UnavailableReason | undefined;
        const held = state.origin;
        const gen = generation;
        if (held !== undefined) {
            const v = await probe(held);
            // Act on the verdict only if the world didn't move while it was
            // in flight: a concurrent caller's respawn (generation bump) or
            // any origin change underneath us voids it — re-resolve instead.
            if (gen === generation && state.origin === held) {
                if (v.state === "alive") {
                    state.lastUnavailableReason = undefined;
                    return held;
                }
                if (v.state === "dead") {
                    logHostEvent("info", "[native-client]", `bili-native: liveness: ${held} dead (${v.detail ?? "no answer"}) — clearing origin`);
                    // Proxy died mid-session. Clearing origin first makes concurrent
                    // callers share the same state.ready (dedup).
                    ownedThenLost = true;
                    lossReason = "dead";
                    state.origin = undefined;
                } else {
                    // #3654: BUSY — TCP connect succeeded but /__bili/health never
                    // answered within the budget: the event loop is saturated
                    // (typically a large compression), not dead. Dropping this
                    // origin would respawn into the SAME process (twin-collision,
                    // #3044); ride out the episode instead.
                    const freshEpisode = !busyEpisodes.has(held);
                    const ep = busyEpisodes.get(held) ?? { attempts: 0 };
                    busyEpisodes.set(held, ep);
                    if (freshEpisode) {
                        logHostEvent("info", "[native-client]", `bili-native: liveness: ${held} BUSY (${v.detail ?? "no health answer"}) — holding origin, re-probing (budget ${busyWaitCapMs}ms) (#3654)`);
                    }
                    const deadline = Date.now() + busyWaitCapMs;
                    for (;;) {
                        if (Date.now() >= deadline) break;
                        const jitter = 0.5 + Math.random(); // 0.5x–1.5x
                        await sleep(Math.min(busyReprobeBaseMs * jitter, Math.max(0, deadline - Date.now())));
                        if (gen !== generation || state.origin !== held) break;
                        ep.attempts += 1;
                        const again = await probe(held);
                        if (gen !== generation || state.origin !== held) break;
                        if (again.state === "alive") {
                            busyEpisodes.delete(held);
                            logHostEvent("info", "[native-client]", `bili-native: liveness: ${held} alive again after ${ep.attempts} busy re-probe(s)`);
                            state.lastUnavailableReason = undefined;
                            return held;
                        }
                        if (again.state === "dead") {
                            busyEpisodes.delete(held);
                            logHostEvent("info", "[native-client]", `bili-native: liveness: ${held} dead during busy episode (${again.detail ?? "no answer"}, attempt ${ep.attempts}) — respawning`);
                            ownedThenLost = true;
                            lossReason = "dead";
                            state.origin = undefined;
                            break;
                        }
                        logHostEvent("info", "[native-client]", `bili-native: liveness: ${held} still busy — re-probe attempt ${ep.attempts}`);
                    }
                    if (state.origin === held && gen === generation) {
                        // Window exhausted while still busy: lost-for-this-request,
                        // but record WHY so the refusal says "saturated", not "dead".
                        busyEpisodes.delete(held);
                        logHostEvent("warn", "[native-client]", `bili-native: liveness: ${held} still busy after ${ep.attempts} re-probe(s) over ${busyWaitCapMs}ms — letting go, respawning (#3654)`);
                        ownedThenLost = true;
                        lossReason = "busy-exhausted";
                        lostBusyOrigin = held;
                        state.origin = undefined;
                    }
                }
            }
        }
        // Retry bootstrap whenever no live origin is held — either just lost
        // it or the load-time bootstrap failed (the hook cannot observe send
        // failures, so nothing else would retry). Cooldown bounds attempts to
        // one per interval instead of one per request.
        if (state.respawn !== undefined && (ownedThenLost || Date.now() - lastRespawn >= respawnCooldownMs)) {
            lastRespawn = Date.now();
            generation += 1;
            probe = withProbeTtl(probeFn, probeTtlMs);
            // Same generation boundary as the verdict-cache rebuild above: a
            // post-respawn busy episode behind the same origin must announce
            // itself instead of inheriting a stale pre-respawn episode entry.
            busyEpisodes.clear();
            state.ready = state.respawn();
        }
        const o = await readyOrigin(state);
        if (o !== undefined) {
            const v = await probe(o);
            if (v.state === "alive") {
                state.lastUnavailableReason = undefined;
                return o;
            }
            if (v.state === "busy") {
                // #3654: a just-landed replacement that is already busy is still
                // ALIVE — routing to it queues the request behind the saturating
                // fold; refusing here would fail the very request the adoption
                // existed to save.
                if (o === lostBusyOrigin) {
                    logHostEvent("warn", "[native-client]", `bili-native: liveness: ${o} still BUSY after let-go (${v.detail ?? "no health answer"}) — bootstrap returned the SAME origin we just released, no different endpoint surfaced; routing anyway, the request will queue until its event loop drains or its watchdog frees the port (#3654/#4811/#4762)`);
                } else {
                    logHostEvent("info", "[native-client]", `bili-native: liveness: replacement ${o} BUSY (${v.detail ?? "no health answer"}) — routing anyway, the request will queue (#3654)`);
                }
                state.lastUnavailableReason = undefined;
                return o;
            }
        }
        state.lastUnavailableReason = lossReason ?? "bootstrap-failed";
        if (ownedThenLost) state.onGiveUp?.();
        return undefined;
    };
}

/** Replace the outgoing request reference with a new Request against
 *  `target`, preserving method/headers/body (a Request.url is read-only,
 *  #810 — the reference itself moves). When the body cannot be copied the
 *  original request is left untouched (it goes direct rather than dying). */
export function replaceRequestTarget(e: { request?: unknown }, target: string): void {
    const old = e.request;
    if (old == null) return;
    try {
        e.request = new Request(target, old as unknown as Request);
    } catch {
        // undici refuses to copy a body-bearing Request without explicit
        // duplex — reconstruct with the body stream passed explicitly.
        const src = old as unknown as { method?: unknown; headers?: Iterable<readonly [string, string]> | null; body?: ReadableStream<Uint8Array> | null; signal?: AbortSignal };
        try {
            const init: RequestInit & { duplex?: "half" } = { method: typeof src.method === "string" ? src.method : "GET", signal: src.signal };
            const pairs: [string, string][] = [];
            try {
                for (const pair of src.headers ?? []) pairs.push([pair[0], pair[1]]);
            } catch {}
            if (pairs.length > 0) init.headers = pairs;
            if (src.body != null) {
                init.body = src.body as RequestInit["body"];
                init.duplex = "half";
            }
            e.request = new Request(target, init);
        } catch {
            // replacement impossible (exotic body) — request goes direct
        }
    }
}

/** Replace the hook's request with a new Request carrying a NEW BODY (and
 *  optionally extra headers) while preserving url/method/headers. The
 *  incremental-turn adapters use it: the host hands a real fetch Request
 *  whose target and headers must survive while the body is swapped for the
 *  incremental payload. A string body needs no duplex. */
export function replaceRequestPayload(e: { request?: unknown }, body: string, extraHeaders?: Record<string, string>): void {
    const old = e.request as { url?: unknown; method?: unknown; headers?: unknown; signal?: AbortSignal } | null | undefined;
    if (old == null || typeof old.url !== "string") return;
    try {
        const headers = new Headers((old.headers ?? undefined) as ConstructorParameters<typeof Headers>[0]);
        for (const [k, v] of Object.entries(extraHeaders ?? {})) headers.set(k, v);
        e.request = new Request(old.url, {
            method: typeof old.method === "string" ? old.method : "POST",
            headers,
            body,
            signal: old.signal,
        });
    } catch {
        // replacement impossible (exotic request) — the caller's plan is
        // abandoned; the request goes out full exactly as the host built it
    }
}

/** #3304: rebuild a fall-back dispatch carrying `body` INSTEAD of whatever
 *  `init`/the Request carried. The restored body rides INIT so fetch-spec
 *  precedence (init over Request fields) stays exactly what the original
 *  dispatch had; a string body needs no duplex. */
export function withRestoredBody(input: string | URL | Request, init: RequestInit | undefined, body: string): { input: string | URL | Request; init: RequestInit | undefined } {
    if (input instanceof Request) {
        try {
            const plain = new Request(input.url, { method: input.method, headers: input.headers, signal: input.signal });
            return { input: plain, init: { ...(init ?? {}), body } };
        } catch {
            const headers: Record<string, string> = {};
            try {
                for (const [k, v] of input.headers) headers[k] = v;
            } catch {}
            return { input: input.url, init: { ...(init ?? {}), method: input.method, headers, body, signal: init?.signal !== undefined ? init.signal : input.signal } };
        }
    }
    return { input, init: { ...(init ?? {}), body } };
}

/** Re-point the process-level live-state slot at the activating instance and
 *  advance its generation, so every transport (fetch + Codex Responses WS)
 *  follows the newest applied module instance (#3394/#3558). Called at the TOP
 *  of every install — including the ones that find a chain already present and
 *  bail — because "which instance is active" is independent of whether THIS
 *  transport's wrapper got (re)installed. Returns true when the slot was empty
 *  before: the caller then warns once, since a pre-live-state chain cannot be
 *  rewritten to read the slot until the host restarts. */
export function bindLiveStateSlot(state: NativeInterceptState): boolean {
    const g = globalThis as Record<PropertyKey, unknown>;
    const firstBind = g[ACTIVE_STATE] === undefined;
    const seq = Number(g[ACTIVE_STATE_SEQ] ?? 0) + 1;
    g[ACTIVE_STATE_SEQ] = seq;
    g[ACTIVE_STATE] = state;
    lastMissingStateLogSeq = undefined;
    return firstBind;
}

/** Install the global fetch patch. The first call wraps globalThis.fetch and
 *  returns true; later calls return false (a process installs one chain) BUT
 *  always rebind the live-state slot, so a host hot-reimport that re-applies
 *  with a fresh state takes over routing without a restart (#3394). */
export function installNativeFetchIntercept(initialState: NativeInterceptState): boolean {
    const g = globalThis as Record<PropertyKey, unknown>;
    // Point the slot at whichever state is being activated. The dispatch below
    // reads g[ACTIVE_STATE] per request, so the newest applied instance wins
    // even though the chain itself was wrapped only once.
    const hadChain = g[INTERCEPT_FLAG] === true;
    const firstBind = bindLiveStateSlot(initialState);
    if (hadChain) {
        // A chain from an EARLIER build already wraps fetch and cannot be
        // rewritten to read this slot — until the host restarts, requests route
        // through that old closure. Say so once instead of failing silent.
        if (firstBind) logHostEvent("warn", "[native-client]", "native fetch chain predates live-state routing; restart the host once for model requests to follow this plugin instance (#3394)");
        return false;
    }
    // Shared across every re-armed chain link (a re-arm replaces the chain
    // top but must not forget what this process already learned).
    // #4516: dispatch-mode transition tracking. The old one-shot `warned`
    // fired exactly once per process, so every LATER entry into (and exit
    // out of) the degraded state was invisible in bili.log. Track the coarse
    // mode and log ONLY transitions (bounded noise): entries carry the
    // reason, recovery announces itself. By-design direct traffic
    // (unattributed passthrough, signed opt-in) never flips the tracker.
    let dispatchMode: "proxy" | "direct" | "refused" | undefined;
    const noteDispatchMode = (next: "proxy" | "direct" | "refused", detail?: string): void => {
        if (dispatchMode === next) return;
        const prev = dispatchMode;
        dispatchMode = next;
        if (next === "proxy") {
            if (prev !== undefined) logHostEvent("info", "[native-client]", `bili-native: proxy recovered — model requests resume compression (was ${prev})`);
        } else {
            logHostEvent("error", "[native-client]", detail ?? `bili-native: model requests now go ${next}`);
        }
    };
    // #4516: timestamp of the last cooldown-gated respawn retry (main branch)
    // and whether this process ever held a live origin (refusal wording:
    // "never came up" vs "came up, then died").
    let lastRespawnAttempt = 0;
    let everHeldOrigin = false;
    // Origins verified dead-and-replaced during a runtime recovery (#1130).
    // Launcher settings overlays bake the origin into request URLs, so after
    // a replace we must reroute those pre-baked URLs before they touch the
    // network again. Only ever contains origins we ourselves observed dying.
    const replacedOrigins = new Set<string>();

    installFetchChain((chainSend) => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        // #6841 rework: never hand pseudo-origin traffic to a downstream
        // that may be a foreign wrapper. The pi-web-access wrapper sits
        // ABOVE the inline link; with its proxy scope on it curls an
        // INLINE_ORIGIN URL before bili's chain ever sees it, so the #1662
        // depth-1 fix never runs on that path. Bili cannot observe the
        // wrapper's scope state from outside, so the rule is unconditional:
        // every INLINE_ORIGIN send from this dispatch is served in-process
        // by the inline transport instead. Non-inline sends pass through
        // untouched, and when the inline transport was never installed the
        // serve returns undefined and the send goes down the chain as today.
        const send = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const url = fetchUrlOf(input);
            if (url !== undefined && isInlineOriginUrl(url)) {
                const served = await serveInlineOrigin(input, init);
                if (served !== undefined) return served;
            }
            return chainSend(input, init);
        };
        const sendProxied = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
            const sid = pluginConversationHeaderOf(input, init);
            const resp = await send(input, init);
            recordConversationDispatch(sid, "proxied");
            return resp;
        };
        const url = fetchUrlOf(input);
        // #3394: resolve the ACTIVE state per request instead of capturing the
        // first installer's — a hot-reimport swapped in a fresh instance whose
        // headersFor/takeoverGate/origin live on ITS state. No fallback to the
        // captured one: an empty slot means no plugin is active, so pass through
        // direct rather than hit a disposed context.
        const state = g[ACTIVE_STATE] as NativeInterceptState | undefined;
        if (url === undefined) return send(input, init);
        if (state === undefined) {
            // #5405: a missing slot means bili is not active, so small calls
            // keep their clean direct path. An oversized model request is the
            // one case we must not forward silently: the provider would bill
            // and truncate a prompt the plugin never compressed. Fail locally
            // and say how to restore routing instead.
            if (fetchMethodOf(input, init) === "POST" && isModelApiUrl(url)) {
                // #5408 addendum to #5405: the body may ride a Request object
                // rather than init — measure what would actually go out
                // (clone-probed, capped), or hosts that construct Requests
                // bypass the guard entirely.
                const cap = silentDirectBodyCapBytes();
                const size = await outgoingBodyBytesCapped(input, init, cap);
                if (size !== undefined && size > cap) {
                    logHostEvent("error", "[native-client]", `bili-native: intercept state missing — refusing oversized direct model request (${size.toLocaleString("en-US")} B > ${cap.toLocaleString("en-US")} B) with a local 422; the slot will rebind on the next activation (#5405/#5408)`);
                    return emptySlotOversizeRefusal(url);
                }
                // #5996: the byte cap alone cannot catch a sub-ceiling body that
                // still prices over the model's token window (a CJK-heavy 6.7 MiB
                // body is ~2.1M tokens yet under 8 MiB). Run the SAME window-aware
                // doom the degraded path uses, against the last window a lane
                // resolved in this process. No window ever seen (cold start) →
                // skip: fail open to today's byte-cap-only semantics. The body is
                // ≤ cap here, so buffering it for the media walk is bounded.
                if (lastKnownContextWindow !== undefined && size !== undefined) {
                    const measured = await directSendBodyMeasure(input, init);
                    const doom = bodyOverWindowDetail(measured?.bytes ?? size, measured?.raw, lastKnownContextWindow);
                    if (doom !== undefined) {
                        logHostEvent("error", "[native-client]", `bili-native: intercept state missing — refusing oversized direct model request LOCALLY instead of letting it 400 upstream (core text est ~${doom.estTokens.toLocaleString("en-US")} tok, optimistic floor ${doom.floorTokens.toLocaleString("en-US")} tok${doom.mediaBytes > 0 ? `, media ${doom.mediaBytes.toLocaleString("en-US")} B excluded` : ""}, vs ${doom.window.toLocaleString("en-US")} tok window); the slot will rebind on the next activation (#5996)`);
                        return emptySlotOversizeRefusal(url, doom);
                    }
                }
                const seq = g[ACTIVE_STATE_SEQ];
                if (lastMissingStateLogSeq !== seq) {
                    lastMissingStateLogSeq = seq;
                    let host = "unknown";
                    try { host = new URL(url).host; } catch { /* unparseable URL — host stays "unknown" */ }
                    const bytes = size === undefined ? "unknown" : `${size.toLocaleString("en-US")} B`;
                    logHostEvent("warn", "[native-client]", `bili-native: intercept state missing — model request goes direct (uncompressed, ${bytes}, ${host}); bili is not bound to a live state`);
                }
            }
            return send(input, init);
        }
        // #1268: hold the request until the host's ACP tool registration has
        // finished its first attempt, so headersFor can stamp it into plugin
        // mode. Steady state costs nothing (gate already resolved). A timeout
        // or a failed registration falls through exactly like today — the
        // request proceeds un-stamped (wire mode).
        let gateLogged = false;
        const waitToolsGate = async (): Promise<void> => {
            const gate = state.toolsReady;
            if (gate === undefined) return;
            const t0 = Date.now();
            await withTimeout(gate, state.readyTimeoutMs ?? 15000);
            const held = Date.now() - t0;
            if (!gateLogged && held >= 50) {
                gateLogged = true;
                logHostEvent("warn", "[native-client]", `[bili-native] held model request ${held}ms for ACP tool registration (#1268)`);
            }
        };
        // Rebuild a Request-object input against a different target. A
        // caller-side defect here (already-consumed or locked body) must not
        // reach the proxy-death branch below — respawning would orphan a
        // fresh proxy for a request that can never be sent.
        const makeTarget = (target: string): string | URL | Request =>
            typeof input === "string" || input instanceof URL ? target : new Request(target, input);

        // Runtime recovery (#1130): the origin just failed against is dead.
        // Clear it first (readyOrigin must not short-circuit onto the stale
        // value), ask the owner to bring up a replacement, await it. Returns
        // the replacement origin, or undefined when nothing came up. An
        // origin that comes back as ITSELF (transient blip) is not recorded
        // as replaced — URLs baked against it stay valid.
        const recover = async (deadOrigin: string): Promise<string | undefined> => {
            if (state.respawn === undefined) return undefined;
            state.origin = undefined;
            state.ready = state.respawn();
            const again = await readyOrigin(state);
            if (again !== undefined && again !== deadOrigin) replacedOrigins.add(deadOrigin);
            return again;
        };

        // #3304: ask the lane whether this fall-back payload may go to the
        // real upstream AS-IS. Fail-safe direction: an armed hook that
        // throws is treated as "unrestorable" — never risk sending bytes the
        // lane may have mutated.
        const prepareForDirectSend = async (url: string, input: string | URL | Request, init: RequestInit | undefined): Promise<DirectSendPrep> => {
            const hook = state.prepareDirectSend;
            if (hook === undefined) return { outcome: "as-is" };
            try {
                return await hook(url, input, init);
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-native: prepareDirectSend hook failed (${err instanceof Error ? err.message : String(err)}) — refusing the direct send (#3304)`);
                return { outcome: "unrestorable" };
            }
        };

        // #3304: the guarded fall-back send. `defaultInput` is what the site
        // would send without the guard (usually `input`; makeTarget(routedTarget)
        // on the routed give-up). Restored bodies ride INIT so fetch-spec
        // precedence (init over Request) stays exactly what the original
        // dispatch had. `degradeLog` marks the DEGRADED call sites (bootstrap
        // failed / proxy died / respawn failed): only those flip the dispatch-
        // mode tracker, because the other callers are by-design direct traffic,
        // not degradation (#4516).
        /** #4566: hop hygiene for the FALLBACK (direct-to-real-upstream) send —
         *  the single choke point every give-up / bootstrap-fail / unattributed /
         *  signed-passthrough path funnels through. Two independent stale hops can
         *  kill the send here: (a) the host-memoized init.proxy (omp caches
         *  PI_PROXY_ANTHROPIC per process) — dropped when PROVEN bili-owned;
         *  (b) the launcher-exported HTTPS_PROXY/HTTP_PROXY env hop — neutralized
         *  for the target host via scoped NO_PROXY while it points at a bili
         *  origin. A hop whose value is not bili-owned is never touched. */
        const sanitizeFallbackHop = (dispatchUrl: string, init: RequestInit | undefined): { init: RequestInit | undefined; dispose: () => void } => {
            const owned = biliOwnedHopValues(process.env, state, replacedOrigins);
            let cleaned = init;
            const hop = initProxyOf(init);
            if (hop !== undefined) {
                const n = normalizeHopValue(hop);
                if (n !== undefined && owned.has(n)) {
                    logDroppedHop(hop, dispatchUrl);
                    cleaned = withoutInitProxy(init);
                }
            }
            let heldHost: string | undefined;
            const envHop = envHopForUrl(dispatchUrl, process.env);
            if (envHop !== undefined) {
                const n = normalizeHopValue(envHop);
                if (n !== undefined && owned.has(n)) {
                    let host: string | undefined;
                    try {
                        host = new URL(dispatchUrl).hostname.toLowerCase();
                    } catch {
                        // no parseable host → nothing to scope
                    }
                    // #7319: never write an IPv6 literal into NO_PROXY — URL.hostname
                    // brackets it ([::1]) and Python httpx (trust_env) crashes at
                    // client construction on bracketed/bare IPv6 entries (InvalidURL:
                    // Invalid port). No bracket convention satisfies both Node's URL
                    // output and httpx's parsing, so IPv6 hosts skip the hold: a
                    // fallback send to one rides the env hop on Bun (Node fetch is
                    // env-inert) — accepted over poisoning every child of the host
                    // process.
                    if (host !== undefined && !host.includes(":") && !hostExemptedByNoProxy(host, process.env)) {
                        heldHost = host;
                        acquireNoProxyHold(host);
                    }
                }
            }
            return {
                init: cleaned,
                dispose: () => {
                    if (heldHost !== undefined) releaseNoProxyHold(heldHost);
                },
            };
        };

        const directSendOrRefuse = async (
            dispatchUrl: string,
            defaultInput: string | URL | Request,
            init: RequestInit | undefined,
            degradeLog?: string,
            nativeDshCompaction = false,
        ): Promise<Response> => {
            const prep = await prepareForDirectSend(dispatchUrl, defaultInput, init);
            if (prep.outcome === "unrestorable") {
                // A lane-only payload (e.g. an incremental delta) cannot be
                // forwarded to a provider that cannot parse it — refusing
                // locally keeps the host's retry loop driving the decision
                // again (re-probe / re-plan) instead of burning the turn on
                // an upstream 400.
                state.onDispatch?.(dispatchUrl, "refused");
                if (degradeLog !== undefined) noteDispatchMode("refused", `bili-native: ${degradeLog} — lane-only payload refused locally instead (#3304)`);
                logHostEvent("error", "[native-client]", `bili-native: no usable proxy and the request carries a lane-only payload — failing locally instead of sending it to the provider; retry the turn (#3304): ${dispatchUrl}`);
                throw new TypeError("billion-context: proxy unavailable — the request payload is lane-specific (incremental turn) and cannot be forwarded to the provider directly; retry the turn (#3304)");
            }
            // #5686: the last leak window of the #1729 doctrine — every
            // degraded direct send (no live proxy / respawn exhausted /
            // gateless host process) used to carry a dsh native-compaction
            // summarize call STRAIGHT to the provider, whose normal reply dsh
            // then frames into a checkpoint that DURABLY SHADOWS this session's
            // raw history (compression substrate destroyed, identity fork
            // follows — the #5517/#5656 report cluster). "Either compress,
            // or refuse" (#3651 ruling): with no usable proxy, refusal is the
            // only legal outcome for THIS call class. A DECLARED call (dsh's
            // own x-deepseek-harness-compact: 1 adapter header) refuses with no
            // body read at all; otherwise only a MARKER-DECISIVE call refuses
            // (final user message starts with a tracked COMPACTION_INSTRUCTION
            // via isDshCompactionCallDecisive — the codex-shared 0.3.0 wording
            // is not decisive on the Responses wire, #9389 — quoting the
            // directive mid-body,
            // Google/custom wires, and UNdeclared unreadable/stream bodies keep
            // today's direct semantics exactly; fail-open per #2496/#4912).
            // Routed /bili/ dispatches are excluded — they still reach a bili
            // instance whose own guards (#2043 lane) handle the call with full
            // session evidence. Synchronous origin test on purpose: awaiting
            // readyOrigin here would hold every degraded send up to the 15 s
            // readiness timeout, and each caller below already ran that wait.
            if (
                !nativeDshCompaction &&
                state.origin === undefined &&
                routedBiliModelUrl(dispatchUrl) === undefined &&
                fetchMethodOf(defaultInput, init) === "POST" &&
                isModelApiUrl(dispatchUrl)
            ) {
                // Declared-field first (dsh 0.3.0+): dsh's own adapter header
                // identifies the call with NO body read — an unreadable/stream
                // body (the text path's fail-open case) still refuses here, and
                // a reworded INSTRUCTION can no longer blind the lane. The
                // marker-decisive text path stays as the fallback for installs
                // that stamp nothing (#2193 lesson).
                const declaredCompact = dshCompactionDeclaredInDispatch(defaultInput, init);
                // A declared call refuses WITHOUT reading the body — skip the
                // read entirely (a stream body is unreadable anyway: the text
                // path's fail-open case).
                const bodyText = declaredCompact ? undefined : (prep.outcome === "restored" ? prep.body : await readableModelBodyText(defaultInput, init));
                const markerHit = bodyText !== undefined && DSH_COMPACTION_MARKER_SNIFFS.some((sniff) => bodyText.includes(sniff));
                if (declaredCompact || markerHit) {
                    const hint = modelProtocolHintFromUrl(dispatchUrl);
                    if (hint !== null) {
                        let decisive = declaredCompact;
                        if (!decisive) {
                            let parsed: unknown;
                            try {
                                parsed = JSON.parse(bodyText ?? "");
                            } catch {
                                parsed = undefined;
                            }
                            decisive = parsed !== undefined && isDshCompactionCallDecisive(hint, parsed);
                        }
                        if (decisive) {
                            const basis = declaredCompact ? `declared ${DSH_COMPACT_HEADER} header` : "final user message = COMPACTION_INSTRUCTION";
                            state.onDispatch?.(dispatchUrl, "refused");
                            if (degradeLog !== undefined) noteDispatchMode("refused", `bili-native: ${degradeLog} — dsh native compaction summarize call refused locally (#5686, ${basis})`);
                            logHostEvent("error", "[native-client]", `bili-native: dsh native compaction summarize call refused LOCALLY (422) instead of a direct send (${basis}) — no usable bili proxy at this moment, and forwarding would let the checkpoint land upstream and durably shadow this session's raw history (#1729/#5686); dsh logs 'step compaction failed' and continues the turn: ${dispatchUrl}`);
                            return compactionDirectRefusal(dispatchUrl);
                        }
                    }
                }
            }
            // #4516/#4894: without a live proxy the raw history rides straight
            // to the provider — refuse LOCALLY what provably cannot fit the
            // model's own window: the upstream rejects it and every retry
            // re-sends the same oversized history, so the turn can never
            // succeed while the proxy stays down. The window comes from the
            // stamped header first (request-specific; every plugin lane stamps
            // it on proxy-bound requests), then from the lane's per-request
            // resolution (#4894: declaredWindowForDirect) — the header is
            // absent on precisely the not-ready path where the proxy branch
            // never ran, which is where an uncompressed egress most needs the
            // guard. Neither source → skip measuring entirely (the doom check
            // is undefined by construction, and windowless lanes must not
            // clone/buffer the body — up to 5 GiB — per degraded direct send
            // for nothing); unreadable body / body that fits once media is
            // excluded → fail open, exactly like the gate arms.
            const declaredWindow = declaredWindowFromHeaders(defaultInput, init) ?? state.declaredWindowForDirect?.();
            noteResolvedContextWindow(declaredWindow); // #5996: feed the empty-slot doom check
            const measured = declaredWindow === undefined
                ? undefined
                : prep.outcome === "restored"
                  ? { bytes: Buffer.byteLength(prep.body), raw: prep.body }
                  : await directSendBodyMeasure(defaultInput, init);
            const doom = measured !== undefined ? bodyOverWindowDetail(measured.bytes, measured.raw, declaredWindow) : undefined;
            if (doom !== undefined) {
                state.onDispatch?.(dispatchUrl, "refused");
                if (degradeLog !== undefined) noteDispatchMode("refused", `bili-native: ${degradeLog} — oversized request refused locally instead (core text est ~${doom.estTokens.toLocaleString("en-US")} tok, ${doom.floorTokens.toLocaleString("en-US")} tok optimistic floor > ${doom.window.toLocaleString("en-US")} tok window)`);
                logHostEvent("error", "[native-client]", `bili-native: oversized request refused locally instead of direct send — core text est ~${doom.estTokens.toLocaleString("en-US")} tok (${doom.floorTokens.toLocaleString("en-US")} tok optimistic floor; ${doom.coreBytes.toLocaleString("en-US")} B / 4 × ${CALIBRATED_TEXT_TOKEN_RATIO}${doom.mediaBytes > 0 ? `, media ${doom.mediaBytes.toLocaleString("en-US")} B excluded` : ""}, #4111/#5613) exceeds the ${doom.window.toLocaleString("en-US")} tok window: ${dispatchUrl}`);
                return fallbackOversizeRefusal(dispatchUrl, doom, state.lastUnavailableReason);
            }
            // #5405/#5408: when no window source exists at all, or the gate's
            // 1M-token floor disarms doom (a ~975K-token body against a small
            // declared window), a raw-byte ceiling still catches the
            // catastrophic case without second-guessing the token math.
            // Non-degraded call sites only — degraded paths just ran the
            // window-aware doom above, and a flat ceiling there would override
            // known large windows. A restored body IS what goes out, so it is
            // what gets measured.
            if (degradeLog === undefined && fetchMethodOf(defaultInput, init) === "POST") {
                const cap = silentDirectBodyCapBytes();
                const silentBytes = prep.outcome === "restored"
                    ? Buffer.byteLength(prep.body)
                    : measured !== undefined
                      ? measured.bytes
                      : await outgoingBodyBytesCapped(defaultInput, init, cap);
                if (silentBytes !== undefined && silentBytes > cap) {
                    state.onDispatch?.(dispatchUrl, "refused");
                    // #7450: the ceiling is on TOTAL bytes but compression only
                    // acts on text — bill the incompressible media share (when
                    // the raw body is cheaply at hand) so the refusal and the
                    // log say whether any folding could ever bring this body
                    // under the cap.
                    const silentRaw = prep.outcome === "restored"
                        ? prep.body
                        : measured?.raw ?? (typeof init?.body === "string" ? init.body : undefined);
                    const silentMediaBytes = silentRaw !== undefined ? mediaBytesOfWireBody(silentRaw) : undefined;
                    logHostEvent("error", "[native-client]", `bili-native: unattributed oversized model request refused locally with a 422 (${silentBytes.toLocaleString("en-US")} B > ${cap.toLocaleString("en-US")} B${silentMediaBytes !== undefined && silentMediaBytes > 0 ? `; ${silentMediaBytes.toLocaleString("en-US")} B inline media, incompressible` : ""}); would be sent uncompressed (#5405/#5408)`);
                    return unattributedByteOversizeRefusal(dispatchUrl, { bytes: silentBytes, cap, mediaBytes: silentMediaBytes });
                }
            }
            // #4566: clean the stale hops only when a real send follows — the
            // refusal paths above never dial out, so no hold is armed for them.
            // Await the send inside the try, so the NO_PROXY hold
            // outlives the in-flight request; finally releases it on settle or
            // failure alike.
            const hop = sanitizeFallbackHop(dispatchUrl, init);
            try {
                const direct = prep.outcome === "as-is" ? { input: defaultInput, init: hop.init } : withRestoredBody(defaultInput, hop.init, prep.body);
                state.onDispatch?.(dispatchUrl, "direct");
                if (!nativeDshCompaction) recordConversationDispatch(pluginConversationHeaderOf(defaultInput, hop.init), "bypassed");
                const resp = await send(direct.input, direct.init);
                if (degradeLog !== undefined) noteDispatchMode("direct", `bili-native: ${degradeLog}: ${dispatchUrl}`);
                return resp;
            } finally {
                hop.dispose();
            }
        };

        // Already-routed `/bili/` model requests (launcher settings overlay):
        // routing is done, but plugin headers still decide wire vs plugin
        // mode — stamp and pass through untouched otherwise.
        const routedTarget = routedBiliModelUrl(url);
        // A real host-side compact operation already supplies the model prompt,
        // range, and response handling. Keep that auxiliary request out of the
        // ACP main turn. Identify it from DSH's scope, never from caller headers.
        // A signed request stays on the existing signing/policy path.
        if (state.isNativeDshCompaction?.() === true &&
            fetchMethodOf(input, init) === "POST" &&
            (routedTarget !== undefined || isModelApiUrl(url)) &&
            bodySignedSchemeOf(input, init) === undefined) {
            const target = routedTarget ?? url;
            const targetInput = routedTarget === undefined ? input : makeTarget(target);
            const headers = new Headers(outgoingHeadersOf(input, init));
            for (const key of [...headers.keys()]) {
                if (key.startsWith("x-bili-")) headers.delete(key);
            }
            return directSendOrRefuse(target, targetInput, { ...init, headers }, undefined, true);
        }
        if (routedTarget !== undefined) {
            // #1117: routing already happened (settings overlay), so an
            // unattributed caller cannot be refused here — mark it for
            // byte-untouched passthrough instead of letting it ride the
            // pipeline as an anonymous client. Its failures are not ours to
            // recover: the host's own attributed traffic drives the respawn
            // below, and once a replacement lands the pre-emptive reroute
            // carries unattributed riders along (still passthrough-marked).
            if (state.takeoverGate !== undefined) {
                const verdict = await state.takeoverGate(routedTarget, bodyByteSizeOf(init), init);
                if (verdict === "refuse-oversized" || verdict === "refuse-oversized-unattributed" || verdict === "refuse-host-dying") {
                    // #2924 direction 1 (routed lane): an already-routed body
                    // the gate could not claim and that provably cannot fit
                    // fails LOCALLY here too — the #1117 passthrough marker
                    // would forward it verbatim into the very upstream 400 the
                    // raw lane already refuses. The unattributed variant
                    // (#4068) covers the same shape without a broken scope;
                    // the host-dying verdict (#8051) covers a host whose
                    // session identity is gone for good (teardown in flight).
                    state.onDispatch?.(url, "refused");
                    return verdict === "refuse-oversized" ? oversizeRefusal(url) : verdict === "refuse-oversized-unattributed" ? unattributedOversizeRefusal(url) : hostDyingRefusal(url);
                }
                if (verdict !== true) {
                    const stamped = withHeaders(input, init, { [BILI_PASSTHROUGH_HEADER]: "1" });
                    return directSendOrRefuse(url, stamped.input, stamped.init);
                }
            }
            // #1365: attributed routed traffic pins this process's model channel
            // to the baked origin — record it BEFORE the gate (noteRoutedOrigin).
            noteRoutedOrigin(state, url);
            // The gate must clear BEFORE headersFor is consulted — the hook
            // reads the host's live tool-registration state, and evaluating
            // it pre-gate would freeze an un-stamped decision forever.
            await waitToolsGate();
            if (state.beforeSend !== undefined) {
                try {
                    await state.beforeSend(url, init);
                } catch (err) {
                    logHostEvent("error", "[native-client]", `bili-native: beforeSend hook failed (${err instanceof Error ? err.message : String(err)}) — request continues (#2399)`);
                }
            }
            const routedExtra = state.headersFor?.(routedTarget);
            // #5403/#5418: the watermark handshake (x-bili-pf-count / -tail-ids)
            // is emitted ONCE here for every routed model request — lanes differ
            // only in where their ids are captured (pfChannel.pfCaptureIds).
            // pfRequestHeaders must see the MERGED view: the conversation header
            // may come from headersFor (dsh lane) rather than the client request (#5813).
            const pfOutgoing = outgoingHeadersOf(input, init) ?? {};
            const pfExtra = pfChannel.pfRequestHeaders({ ...pfOutgoing, ...(routedExtra ?? {}) });
            const allExtra = { ...(routedExtra ?? {}), ...pfExtra };
            captureStampedWindow(allExtra); // #5996: remember this lane's resolved window
            let target = url;
            const baked = new URL(url);
            if (replacedOrigins.has(baked.origin)) {
                // This URL was baked against an origin we already verified
                // dead-and-replaced (#1130) — reroute it before paying
                // another connection failure.
                const fresh = await readyOrigin(state);
                if (fresh !== undefined && fresh !== baked.origin) target = `${fresh}${baked.pathname}${baked.search}`;
            }
            const stamped = withHeaders(target === url ? input : makeTarget(target), hoplessForLoopback(target, init), allExtra);
            try {
                state.onDispatch?.(target, target === url ? "self" : "retry");
                const resp = await sendProxied(stamped.input, stamped.init);
                try {
                    // #5403/#5418 central learn point: this request's measured
                    // total T rides back in x-bili-pf-seq; store per-conversation.
                    pfChannel.pfLearnStamp(outgoingHeadersOf(stamped.input, stamped.init) ?? {}, resp.status, resp.headers);
                    state.onResponse?.(url, resp, outgoingHeadersOf(stamped.input, stamped.init));
                } catch {
                    // observability hooks only — never break the response
                }
                noteDispatchMode("proxy");
                return resp;
            } catch (err) {
                // The overlay bakes a specific proxy origin into these URLs;
                // that proxy can die mid-session when its owning launcher
                // exits while later sessions still ride it (#1130). A
                // network-level failure (undici TypeError) triggers one
                // recovery + one retry; if no replacement comes up, degrade
                // to a direct send of the embedded upstream instead of
                // failing the request forever. Recovery re-attempts on every
                // subsequent failure — only this path can reroute the
                // overlay-baked URLs. A dead-closure error (#1410) is NOT a
                // proxy death — send() already exhausted every live anchor;
                // respawning would churn a healthy proxy for the wrong fault.
                if (!(err instanceof TypeError) || isDeadClosureError(err)) throw err;
                // #2496 guard: a Request-object body disturbed by the failed
                // send cannot be re-sent — `new Request(target, input)` would
                // throw a confusing "Body is unusable" (or, for some stream
                // bodies, silently send an empty/EOF body). The request is
                // unrecoverable either way: surface the original failure
                // instead of retrying or degrading to a direct send (PR #2581
                // review).
                if (input instanceof Request && input.bodyUsed) throw err;
                const deadOrigin = new URL(target).origin;
                const again = await recover(deadOrigin);
                if (again !== undefined) {
                    // #2496: a recovery that lands back on the SAME origin is a
                    // transient blip, not a loss — the proxy is alive and the
                    // baked URL still points at it, so retry there instead of
                    // giving up (the old give-up fired onGiveUp, which deletes
                    // BILLION_CONTEXT_PROXY process-wide in the omp/pi lanes).
                    const u = new URL(target);
                    const retried = `${again}${u.pathname}${u.search}`;
                    const restamped = withHeaders(makeTarget(retried), hoplessForLoopback(retried, init), allExtra);
                    state.onDispatch?.(retried, "retry");
                    const resp = await sendProxied(restamped.input, restamped.init);
                    try {
                        state.onResponse?.(url, resp, outgoingHeadersOf(restamped.input, restamped.init));
                    } catch {
                        // observability hook only — never break the response
                    }
                    noteDispatchMode("proxy");
                    return resp;
                }
                state.lastUnavailableReason = "send-failed";
                state.onGiveUp?.();
                // #4125/#4824: no trailing "dead" stomp here — the give-up
                // consumer (dsh client-event line) reads this slot AFTER the
                // callback to name the branch that fired; overwriting it with
                // the steady-state verdict rewrites history. Steady-state
                // degraded-mode visibility is #4516's dispatch-mode tracker's
                // job (noteDispatchMode below), not this slot's.
                return directSendOrRefuse(routedTarget, makeTarget(routedTarget), init, "no live proxy — model requests go direct (uncompressed)");
            }
        }
        if (!isModelApiUrl(url)) {
            // #1657: only POST can carry model traffic — npm registries,
            // catalog JSONs, git refs and the rest of the host's tooling are
            // GET and would otherwise fire the hook once per boot per endpoint.
            if (!isBiliControlUrl(url) && fetchMethodOf(input, init) === "POST") {
                state.onUnroutedModelUrl?.(url);
                const sid = pluginConversationHeaderOf(input, init);
                if (sid !== undefined) recordConversationDispatch(sid, "bypassed");
                if (sid !== undefined || hasBiliPluginHeaders(input, init)) {
                    const stripped = withoutBiliPluginHeaders(input, init);
                    return send(stripped.input, stripped.init);
                }
            }
            return send(input, init);
        }
        // #1884/#2090 plan A + owner binary-contract ruling ("要么一定压缩，
        // 或者一定拒绝"): a body-covering signature cannot survive a rewrite —
        // routing these through the proxy un-armed makes the upstream reject
        // every request with 401 (APIG.0301 body hash mismatch / SigV4
        // SignatureDoesNotMatch). A signed request therefore has exactly TWO
        // legal outcomes here: re-signed+compressed (host supplies the
        // credential — dsh credential service, built-in scheme only — and the
        // request tunnels WITH a re-sign arm) or REFUSED locally (403 naming
        // the scheme). There is NO unsigned pass-through outcome: letting a
        // signed body through un-compressed would hide the bypass from the
        // user, which is exactly what the ruling forbids. The sole exception
        // is the pre-existing #1884 escape hatch on the BUILT-IN scheme itself
        // (resign["sdk-hmac-sha256"].passthrough / BILI_RESIGN_PASSTHROUGH) —
        // its refusal has a user-side fix (provide the credential), so an
        // explicit opt-in there is a real decision, not a cop-out; for every
        // OTHER scheme passthrough settings are INERT and the request is
        // always refused. Refusals are remembered (recordSignedRefusal) so
        // bili startups keep listing unresolved schemes until bili ships
        // their re-signer. BILI_RESIGN=0 or `resign["<scheme>"].enabled=false`
        // un-deploy the branch entirely (pre-#1884 behavior: signed bodies
        // ride the normal takeover path) and clear the scheme's refusal
        // memory.
        let resignExtra: Record<string, string> | undefined;
        const signedScheme = bodySignedSchemeOf(input, init);
        if (signedScheme !== undefined) {
            if (!resignEnabled(undefined, signedScheme)) {
                clearSignedRefusal(signedScheme);
            } else {
                state.onSignedModelUrl?.(url, signedScheme);
                let cred: { ak: string; sk: string; token?: string } | undefined;
                if (signedScheme === APIG_RESIGN_SCHEME && state.resignCredentialFor !== undefined) {
                    try {
                        cred = await state.resignCredentialFor(url, signedScheme, inboundApigAccessKey(input, init));
                    } catch {
                        cred = undefined;
                    }
                }
                if (cred === undefined) {
                    const builtinPassthrough = signedScheme === APIG_RESIGN_SCHEME && resignPassthroughEnabled(undefined, signedScheme);
                    if (!builtinPassthrough) {
                        state.onDispatch?.(url, "refused");
                        recordSignedRefusal(signedScheme, url);
                        const refusal = signedRefusal(signedScheme, url.endsWith("/messages") ? "anthropic" : "openai");
                        return new Response(refusal.body, { status: refusal.status, headers: { "content-type": refusal.contentType, "x-bili-resign": "unavailable" } });
                    }
                    clearSignedRefusal(signedScheme);
                    noteSignedDirect(url, signedScheme, "built-in passthrough opt-in (#1884) — byte-untouched, no compression");
                    return directSendOrRefuse(url, input, init);
                }
                resignExtra = {
                    [APIG_RESIGN_HEADER]: APIG_RESIGN_SCHEME,
                    [APIG_RESIGN_CREDENTIAL_HEADER]: encodeApigCredential(cred),
                };
            }
        }
        // #1117: URL shape alone cannot claim a request — every model call in
        // the process hits the same endpoints. When the host supplies an
        // attribution gate, an unattributed caller keeps its original URL and
        // sends direct (never touches a bili proxy).
        if (state.takeoverGate !== undefined) {
            // #2924: the gate may need async settle-retries on a `threw`
            // attribution, and may answer `"refuse-oversized"` — both await
            // fine; a plain sync boolean (every other host) is unchanged.
            const verdict = await state.takeoverGate(url, bodyByteSizeOf(init), init);
            if (verdict !== true) {
                // #2592/#2709 residual leak: an agentless dsh compaction call on a
                // RAW provider URL (no settings overlay → nothing routed it) rode
                // this branch direct and landed — the 4/49 field-report shape, with
                // only the post-hoc rebase floor (#2742) to catch it. Divert JUST
                // marker-sniffed (or declared-header) POSTs into the proxy's unattributed passthrough
                // lane (same stamp the overlay-routed case above uses), where the
                // #2709 guard runs the decisive check: refused (422; dsh logs
                // "step compaction failed" and continues the turn) — the former
                // allowDshCompaction opt-out was removed (#3666), so the refusal
                // is unconditional. Everything else — plain traffic, stream bodies that
                // cannot be peeked, a dead proxy — keeps #1117's direct semantics.
                // Declared-field first (dsh 0.3.0+): a dispatch carrying dsh's
                // own x-deepseek-harness-compact: 1 diverts EVEN when the body
                // cannot be peeked (stream bodies fail the text marker open) —
                // the server-side passthrough guard refuses it from the
                // declaration alone, no body read needed.
                if (fetchMethodOf(input, init) === "POST"
                    && (dshCompactionDeclaredInDispatch(input, init) || await dshCompactionMarkerInBody(input, init))) {
                    const compactionOrigin = await readyOrigin(state);
                    if (compactionOrigin !== undefined) {
                        const diverted = `${compactionOrigin}/bili/${url}`;
                        const stamped = withHeaders(makeTarget(diverted), hoplessForLoopback(diverted, init), { [BILI_PASSTHROUGH_HEADER]: "1" });
                        state.onDispatch?.(diverted, "rewrite");
                        return send(stamped.input, stamped.init);
                    }
                }
                // #2924 direction 1: a provably-oversized body that the gate
                // could not claim fails LOCALLY (422, host-visible) instead of
                // riding #1117's direct send into a guaranteed upstream 400 —
                // on a >window local history that 400 kills the whole session,
                // because every later request carries the same history.
                // #8051: a host-dying attribution fails locally too — the
                // identity loss cannot recover in-process, so direct would
                // ride the dying host with an unbound session.
                if (verdict === "refuse-oversized" || verdict === "refuse-oversized-unattributed" || verdict === "refuse-host-dying") {
                    state.onDispatch?.(url, "refused");
                    return verdict === "refuse-oversized" ? oversizeRefusal(url) : verdict === "refuse-oversized-unattributed" ? unattributedOversizeRefusal(url) : hostDyingRefusal(url);
                }
                return directSendOrRefuse(url, input, init);
            }
        }

        let origin = await readyOrigin(state);
        if (origin === undefined && state.respawn !== undefined && Date.now() - lastRespawnAttempt >= (respawnCooldownOverrideMs ?? RESPAWN_COOLDOWN_MS)) {
            // #4516: after a load-time bootstrap failure NOTHING else retries
            // — recover() needs a send failure against a HELD origin, and the
            // resolver-based lanes are opencode-only — so a failed spawn used
            // to mean direct-for-process-lifetime. Retry the owner's bootstrap
            // request-driven, bounded by the same cooldown createLiveOriginResolver
            // uses; the owner's respawn is singleFlight, so concurrent requests
            // share one attempt instead of stacking spawns.
            lastRespawnAttempt = Date.now();
            const attempt = state.respawn();
            // Defensive depth: a rejected attempt must never poison state.ready
            // for later requests — readyOrigin resolves undefined (the not-ready
            // path); the #983 failure log still comes from the awaited arm below.
            state.ready = attempt.catch(() => undefined);
            // Hold out for the IN-FLIGHT attempt under the owner's own bring-up
            // budget instead of the generic 15s readiness cap: a slow cold
            // start (#4515) must not refuse or direct-send a turn that would
            // have routed through the proxy had it waited a few seconds longer.
            // The owner's singleFlight makes concurrent requests share this one
            // attempt — no stacked spawns.
            const waitBudgetMs = state.spawnWaitMs ?? (state.readyTimeoutMs ?? 15_000);
            // #4516 observability: this wait can hold a request for the whole
            // budget (pi: ~70s) — say so BEFORE entering it, so a hung-looking
            // turn leaves a trace in bili.log instead of silence.
            logHostEvent("info", "[native-client]", `bili-native: proxy not ready — waiting up to ${Math.round(waitBudgetMs / 1000)}s for the in-flight respawn attempt before degrading this request to direct (#4516)`);
            origin = await withTimeout(attempt, waitBudgetMs);
        }
        if (origin === undefined) {
            // Bootstrap failed or timed out — NEVER break the agent: refuse
            // what provably cannot fit, send the rest direct (uncompressed),
            // and log every transition into this state (#4516).
            state.lastUnavailableReason = everHeldOrigin ? "dead" : "bootstrap-failed";
            return directSendOrRefuse(url, input, init, everHeldOrigin ? "proxy respawn failed — model requests go direct (uncompressed)" : "proxy not ready — model requests go direct (uncompressed)");
        }
        state.lastUnavailableReason = undefined;
        everHeldOrigin = true;
        // Attach mode rewrites exactly like spawn mode (#809 semantics —
        // opencode's attach probe+rewrite; the V1 fetch patch relies on it to
        // catch providers without an explicit baseURL). For dsh under the
        // `bili dsh` launcher this is doubly safe: settings-overlay URLs are
        // already `/bili/`-shaped and take the routed branch above, and
        // rewriting a raw upstream URL to the loopback proxy bypasses the
        // MITM envs entirely (an http loopback target is never proxied).
        if (url.startsWith(`${origin}/`)) {
            state.onDispatch?.(url, "self");
            // #5418: hosts that dial the proxy directly (dsh profile bundles,
            // #809 attach probes) land here already addressed — stamp + learn
            // here or their watermark channel silently never seeds.
            // Same merge discipline as the routed branch (#5813): headersFor may
            // be the sole source of the conversation header.
            const selfRouted = state.headersFor?.(url);
            const selfOutgoing = outgoingHeadersOf(input, init) ?? {};
            const selfPfExtra = pfChannel.pfRequestHeaders({ ...selfOutgoing, ...(selfRouted ?? {}) });
            const selfStamp = withHeaders(input, hoplessForLoopback(url, init), { ...(selfRouted ?? {}), ...selfPfExtra });
            const resp = await sendProxied(selfStamp.input, selfStamp.init);
            pfChannel.pfLearnStamp(outgoingHeadersOf(selfStamp.input, selfStamp.init) ?? {}, resp.status, resp.headers);
            noteDispatchMode("proxy");
            return resp;
        }
        await waitToolsGate();
        if (state.beforeSend !== undefined) {
            try {
                await state.beforeSend(url, init);
            } catch (err) {
                logHostEvent("error", "[native-client]", `bili-native: beforeSend hook failed (${err instanceof Error ? err.message : String(err)}) — request continues (#2399)`);
            }
        }
        const rewritten = `${origin}/bili/${url}`;
        const first = makeTarget(rewritten);
        state.onDispatch?.(rewritten, "rewrite");
        // #5403/#5418: same single chokepoint as the routed branch — the
        // rewrite path is where attach-mode hosts (and the V1 fetch patch)
        // ride the proxy without a settings overlay. Same merged-view fix (#5813).
        const rwRouted = state.headersFor?.(url) ?? {};
        const rwOutgoing = outgoingHeadersOf(input, init) ?? {};
        const branchExtra = { ...rwRouted, ...pfChannel.pfRequestHeaders({ ...rwOutgoing, ...rwRouted }), ...(resignExtra ?? {}) };
        captureStampedWindow(branchExtra); // #5996: remember this lane's resolved window
        try {
            const stamped = withHeaders(first, hoplessForLoopback(rewritten, init), branchExtra);
            const resp = await sendProxied(stamped.input, stamped.init);
            try {
                pfChannel.pfLearnStamp(outgoingHeadersOf(stamped.input, stamped.init) ?? {}, resp.status, resp.headers);
                state.onResponse?.(url, resp, outgoingHeadersOf(stamped.input, stamped.init));
            } catch {
                // observability hook only — never break the response
            }
            noteDispatchMode("proxy");
            return resp;
        } catch (err) {
            // The proxy can die mid-session (its parent watchdog fires when
            // the FIRST owner exits while later sessions still ride it —
            // spawned, or shared-attached via another launcher, #1130). A
            // network-level failure (undici throws TypeError) triggers one
            // recovery + one retry. A dead-closure error (#1410) is NOT a
            // proxy death — send() already exhausted every live anchor; let
            // it propagate instead of churning a healthy proxy.
            if (err instanceof TypeError && !isDeadClosureError(err)) {
                const again = await recover(origin);
                if (again !== undefined) {
                    const retriedUrl = `${again}/bili/${url}`;
                    const retried = makeTarget(retriedUrl);
                    state.onDispatch?.(retriedUrl, "retry");
                    const stamped = withHeaders(retried, hoplessForLoopback(retriedUrl, init), branchExtra);
                    const resp = await sendProxied(stamped.input, stamped.init);
                    try {
                        pfChannel.pfLearnStamp(outgoingHeadersOf(stamped.input, stamped.init) ?? {}, resp.status, resp.headers);
                        state.onResponse?.(url, resp, outgoingHeadersOf(stamped.input, stamped.init));
                    } catch {
                        // observability hook only — never break the response
                    }
                    noteDispatchMode("proxy");
                    return resp;
                }
                // No replacement available — this session runs direct for its
                // lifetime. Degrade exactly like a bootstrap failure: actually
                // send the request direct, then let the owner clear proxy-owned
                // state.
                state.lastUnavailableReason = "send-failed";
                state.onGiveUp?.();
                // #4125/#4824: same as the routed branch — the branch reason
                // stays readable after the fire; the degraded-mode tracker
                // carries the steady-state visibility.
                return directSendOrRefuse(url, input, init, "proxy respawn failed — model requests go direct (uncompressed)");
            }
            throw err;
        }
    });
    g[INTERCEPT_FLAG] = true;
    return true;
}

/** #3394: effect thunk for hosts whose plugin context can die while the module
 *  lives on (dsh deactivate/reactivate, #2082/#2101). The host runs it once per
 *  activation; the returned disposer clears the live-state slot only if THIS
 *  activation still owns it — generation match (no newer apply, including a
 *  re-activation of the same instance) AND bound-state match (no hot-reimported
 *  instance). While the slot is empty the shared chain passes through direct.
 *  The generation is captured when the host RUNS the thunk: if a host ever ran
 *  it before this activation's install, the disposer degrades to a no-op (the
 *  slot survives — routing unaffected), never to a wrong clear. */
export function liveStateSlotEffect(state: NativeInterceptState): () => (() => void) {
    return () => {
        const g = globalThis as Record<PropertyKey, unknown>;
        const seq = g[ACTIVE_STATE_SEQ];
        return () => {
            if (g[ACTIVE_STATE_SEQ] === seq && g[ACTIVE_STATE] === state) {
                delete g[ACTIVE_STATE];
                lastMissingStateLogSeq = undefined;
                logHostEvent("warn", "[native-client]", `bili-native: live-state cleared seq=${String(seq)} — model requests will direct-send until rebound`);
            }
        };
    };
}

/** Test-only: drop the patch guard so a suite can install again. The
 *  caller owns restoring globalThis.fetch. `opts.anchor` overrides the
 *  module-load anchor (#1410) for suites that simulate a foreign scope. */
export function _resetForTest(opts: { anchor?: typeof globalThis.fetch } = {}): void {
    const g = globalThis as Record<PropertyKey, unknown>;
    delete g[INTERCEPT_FLAG];
    delete g[ACTIVE_STATE];
    delete g[ACTIVE_STATE_SEQ];
    signedDirectSeen.clear();
    _resetConversationDispatchForTest();
    declaredPatterns = [];
    lastMissingStateLogSeq = Symbol("unset");
    lastKnownContextWindow = undefined;
    respawnCooldownOverrideMs = undefined;
    droppedHopsLogged.clear();
    if (noProxyBase !== undefined) {
        if (noProxyBase.upper === undefined) delete process.env.NO_PROXY;
        else process.env.NO_PROXY = noProxyBase.upper;
        if (noProxyBase.lower === undefined) delete process.env.no_proxy;
        else process.env.no_proxy = noProxyBase.lower;
        noProxyBase = undefined;
    }
    noProxyHolds.clear();
    resetFetchChainForTest(opts);
}

/** Test-only: override the #4516 cooldown-gated respawn retry cadence. */
export function _setRespawnCooldownForTest(ms: number | undefined): void {
    respawnCooldownOverrideMs = ms;
}
