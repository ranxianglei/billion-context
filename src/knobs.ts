// #2030: canonical home for runtime knobs. Every knob resolves
// env var > config file > default:
//  - the ENV tier is byte-exact with the historical parsing (deployments and
//    test seams set these live after import and rely on the quirks);
//  - the FILE tier reads the JSON config file (strict typed values);
//  - defaults are unchanged from pre-#2030 behavior.
//
// Development standard (AGENTS.md "Environment Variable Discipline"): a new
// knob MUST land here with a config-file key by default. A knob may be
// env-only only when it falls into a documented necessity category — secret,
// per-process channel between bili components, third-party convention,
// bootstrap variable, or host-side posture read in a foreign process — and
// the read site must say so in a comment.
//
// Resolution happens on every call: the ENV tier is read live (deployments and
// test seams set these after import), while the FILE tier goes through
// loadConfigFile()'s content-keyed parse cache (#2078 — the old
// deliberately-uncached readFileSync+JSON.parse per call cost ~5-10 parses per
// request). The raw file text is the invalidation key, so any rewrite is
// visible on the next call — hot-reload (web-UI Apply) and file-mutating test
// seams keep working unchanged.

import path from "node:path";
import { stateDir } from "./paths.js";
import { loadConfigFile } from "./config.js";
import { log } from "./logger.js";
import { parseDurationField } from "./duration.js";
import { UPSTREAM_TIMEOUT_MS, REPLAY_MAX_ATTEMPTS, REPLAY_BASE_DELAY_MS } from "./fetch-util.js";
import { PROXY_KEEPALIVE_MAX_MS } from "./upstream-proxy.js";
import { WAL_JOURNAL_SIZE_LIMIT } from "./storage/schema.js";
import { LOG_RETENTION_BUDGET_BYTES, LOG_RETENTION_TARGET_MS } from "./log-retention.js";

/** Tiered raw number: the env var wins when SET (even empty/garbage — the
 *  caller applies the historical validation), else a finite number from the
 *  config file, else NaN (caller falls back to its default). */
function tNum(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined) return Number(envRaw);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

/** Like tNum but an empty-string env counts as UNSET (historical `if (!raw)` guards). */
function tNumLoose(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined && envRaw !== "") return Number(envRaw);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

function tInt(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined) return Number.parseInt(envRaw, 10);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

function tIntLoose(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined && envRaw !== "") return Number.parseInt(envRaw, 10);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

/** Stagger knobs: env stays raw ms (programmatic / e2e pins); the config-file
 *  value accepts either raw ms numbers or human-readable durations parsed by
 *  the shared #3619 leaf ("15m", "2d", "1d12h" — bare numbers or unknown
 *  shapes fall through as NaN so callers see "not set"). */
function staggerKnobMs(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined && envRaw !== "") return Number(envRaw);
    if (typeof fileValue === "number" && Number.isFinite(fileValue)) return fileValue;
    if (typeof fileValue === "string") {
        const ms = parseDurationField(fileValue);
        if (ms !== undefined) return ms;
    }
    return NaN;
}

function fileNetwork() {
    return loadConfigFile().network ?? {};
}

// --- network & timing (was BILI_*_MS / BILI_REPLAY_* env-only) ---

/** BILI_UPSTREAM_TIMEOUT_MS > network.upstreamTimeoutMs > 12 minutes. */
export function upstreamTimeoutMs(): number {
    const v = tNum("BILI_UPSTREAM_TIMEOUT_MS", fileNetwork().upstreamTimeoutMs);
    return Number.isInteger(v) && v > 0 ? v : UPSTREAM_TIMEOUT_MS;
}

/** BILI_UPSTREAM_FIRST_BYTE_MS > network.upstreamFirstByteMs > the RESOLVED
 *  upstreamTimeoutMs() — so unset = byte-identical to the single-phase
 *  watchdog for EVERY configuration, including deployments that raise
 *  BILI_UPSTREAM_TIMEOUT_MS above 12 min for >12-min local-model prefills
 *  (review on #5917 caught the first cut pinning the fallback to the 720000
 *  constant UPSTREAM_FIRST_BYTE_MS, which would have silently re-capped
 *  those deployments' first byte at 12 min). Phase-1 budget: request fully
 *  sent → first response byte. Bounds
 *  "upstream accepted the request but never answered" separately from mid-stream
 *  silence, which keeps the #1706/#1714 guarantee that long silent prefills are
 *  never truncated by default (#5904: a GPU-restart-cold sglang answered one
 *  fold in 73s, then accepted the next request and never answered — the turn sat
 *  silent until the client's 300s abort; the release gate sets 120000ms here to
 *  catch that wedge fast). */
export function upstreamFirstByteMs(): number {
    const v = tNum("BILI_UPSTREAM_FIRST_BYTE_MS", fileNetwork().upstreamFirstByteMs);
    return Number.isInteger(v) && v > 0 ? v : upstreamTimeoutMs();
}

/** BILI_CA_FILE > network.caFile > unset. Path to a PEM bundle of extra root CAs
 *  trusted by bili's OWN outbound upstream fetch — for security software doing
 *  HTTPS/encrypted-connection scanning (Kaspersky, enterprise DLP) or a corporate
 *  MITM proxy whose re-signed upstream cert Node's default trust (built-ins +
 *  NODE_EXTRA_CA_CERTS) rejects with SELF_SIGNED_CERT_IN_CHAIN (#3776). The PEM is
 *  MERGED with Node's built-in roots, never replacing them (#3776). */
export function upstreamCaFile(): string | undefined {
    const envRaw = process.env["BILI_CA_FILE"];
    if (envRaw !== undefined && envRaw !== "") return envRaw;
    const fileValue = fileNetwork().caFile;
    return typeof fileValue === "string" && fileValue !== "" ? fileValue : undefined;
}

/** BILI_REPLAY_RETRY_MAX > network.replayRetryMax > 3. */
export function replayMaxAttempts(): number {
    const v = tNum("BILI_REPLAY_RETRY_MAX", fileNetwork().replayRetryMax);
    return Number.isInteger(v) && v >= 1 ? v : REPLAY_MAX_ATTEMPTS;
}

/** BILI_REPLAY_RETRY_BASE_MS > network.replayRetryBaseMs > 1500. */
export function replayBaseDelayMs(): number {
    const v = tNum("BILI_REPLAY_RETRY_BASE_MS", fileNetwork().replayRetryBaseMs);
    return Number.isFinite(v) && v >= 0 ? v : REPLAY_BASE_DELAY_MS;
}

/** BILI_PREFLIGHT_EMERGENCY_DIGEST > network.emergencyDigest > false (owner decision
 *  2026-11-22: the #2383 CPU digest regime is a model-visible hard truncation —
 *  default off; "1"/"true" env or an explicit file true restores it). */
export function preflightEmergencyDigestEnabled(): boolean {
    const envRaw = process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
    if (envRaw !== undefined) return envRaw === "1" || envRaw === "true";
    return fileNetwork().emergencyDigest === true;
}

// --- #4204 egress-side 429 throttle governor ---

const THROTTLE_429_MAX_CONSECUTIVE = 5;
const THROTTLE_429_BASE_DELAY_MS = 2_000;
const THROTTLE_429_MAX_DELAY_MS = 30_000;

/** BILI_THROTTLE_429 > network.throttle429Enabled > false. The egress 429
 *  governor (#4204) is OFF by default (#6639/#5853): upstream 429s are
 *  forwarded to the client untouched — the host owns the retry decision —
 *  and bili only warns in the log. Opt in ("1"/"true" here, or
 *  network.throttle429Enabled: true) for accounts where host retry storms
 *  pin a shared concurrency-style provider limit (#4204). Read per request
 *  so the switch flips live. */
export function throttle429Enabled(): boolean {
    const envRaw = process.env.BILI_THROTTLE_429;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    return fileNetwork().throttle429Enabled === true;
}

/** BILI_THROTTLE_429_MAX_CONSECUTIVE > network.throttle429MaxConsecutive > 5.
 *  Consecutive upstream 429s before the hold turns TERMINAL (local 424 answers
 *  outside every known SDK retry set, so hosts stop re-driving). */
export function throttle429MaxConsecutive(): number {
    const v = tInt("BILI_THROTTLE_429_MAX_CONSECUTIVE", fileNetwork().throttle429MaxConsecutive);
    return Number.isInteger(v) && v >= 1 ? v : THROTTLE_429_MAX_CONSECUTIVE;
}

/** BILI_THROTTLE_429_BASE_DELAY_MS > network.throttle429BaseDelayMs > 2000. */
export function throttle429BaseDelayMs(): number {
    const v = tNum("BILI_THROTTLE_429_BASE_DELAY_MS", fileNetwork().throttle429BaseDelayMs);
    return Number.isFinite(v) && v >= 0 ? v : THROTTLE_429_BASE_DELAY_MS;
}

/** BILI_THROTTLE_429_MAX_DELAY_MS > network.throttle429MaxDelayMs > 30000. */
export function throttle429MaxDelayMs(): number {
    const v = tNum("BILI_THROTTLE_429_MAX_DELAY_MS", fileNetwork().throttle429MaxDelayMs);
    return Number.isFinite(v) && v >= 0 ? v : THROTTLE_429_MAX_DELAY_MS;
}

/** BILI_THROTTLE_429_SCOPE > network.throttle429Scope > "credential". Hold
 *  granularity for marker-less upstream 429s (#5199/#5853 decision 1, option
 *  A): "credential" keeps #5696's conservative default — an unrecognized 429
 *  body (RPM/quota text, opaque relay rewrites) holds the whole
 *  origin+credential, freezing every model behind it; "model" keys that hold
 *  by the send's request model, for gateways that front many independently
 *  limited models behind one credential (LiteLLM/one-api/opencode.ai-style
 *  relays). Recognized KeyRing/bili-relay markers keep their own semantics in
 *  both modes; requests whose model cannot be identified stay
 *  credential-wide, so worst-case protection never widens beyond legacy.
 *  Read per settlement so the switch flips live. The value match is
 *  EXACT ("model"/"credential", case-sensitive): anything else — a typo
 *  like "models" or "Model" — silently falls back to "credential" with
 *  only this warn (once per distinct misspelling) to say so. */
let warnedThrottle429ScopeValues: Set<string> | undefined;
export function throttle429Scope(): "credential" | "model" {
    const env = process.env.BILI_THROTTLE_429_SCOPE;
    const raw = env !== undefined && env !== "" ? env : fileNetwork().throttle429Scope;
    if (raw !== "model" && raw !== "credential" && raw !== "" && raw !== undefined) {
        warnedThrottle429ScopeValues ??= new Set<string>();
        if (!warnedThrottle429ScopeValues.has(raw)) {
            warnedThrottle429ScopeValues.add(raw);
            log("warn", `[knobs] network.throttle429Scope: unrecognized value ${JSON.stringify(raw)} — expected exactly "credential" or "model"; falling back to "credential" (#5199). Unrecognized values never enable model-scoped holds.`);
        }
    }
    return raw === "model" ? "model" : "credential";
}

/** BILI_MAX_SHRINK_PER_COMPRESS > network.maxShrinkPerCompress > unset (no steering). */
export function maxShrinkPerCompress(): number | undefined {
    const v = tNum("BILI_MAX_SHRINK_PER_COMPRESS", fileNetwork().maxShrinkPerCompress);
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : undefined;
}

/** BILI_REQUEST_WATCHDOG_MS > network.requestWatchdogMs > 2× upstream timeout. */
export function requestWatchdogBudgetMs(): number {
    const v = tNumLoose("BILI_REQUEST_WATCHDOG_MS", fileNetwork().requestWatchdogMs);
    return Number.isFinite(v) ? Math.floor(v) : 2 * upstreamTimeoutMs();
}

/** BILI_KEEP_ALIVE_TIMEOUT_MS > network.keepAliveTimeoutMs > 5000. */
export function keepAliveTimeoutMs(): number {
    const v = tNum("BILI_KEEP_ALIVE_TIMEOUT_MS", fileNetwork().keepAliveTimeoutMs);
    return Number.isInteger(v) && v > 0 ? v : 5_000;
}

/** BILI_CLIENT_ERROR_BACKSTOP_MS > network.clientErrorBackstopMs > 30000. */
export function clientErrorBackstopMs(): number {
    const v = tNum("BILI_CLIENT_ERROR_BACKSTOP_MS", fileNetwork().clientErrorBackstopMs);
    return Number.isInteger(v) && v >= 0 ? v : 30_000;
}

/** BILI_EXPOSURE_LOG_INTERVAL_MS > network.exposureLogIntervalMs; garbage → 3600000, 0 disables. */
export function exposureLogIntervalMs(): number {
    const v = tNum("BILI_EXPOSURE_LOG_INTERVAL_MS", fileNetwork().exposureLogIntervalMs);
    return Number.isInteger(v) ? Math.max(0, v) : 3_600_000;
}

const STREAM_KEEPALIVE_DEFAULT_MS = 15_000;

/** BILI_STREAM_KEEPALIVE_MS > network.streamKeepAliveMs > 15000 (0 disables the hold). */
export function streamKeepAliveMs(): number {
    const v = tNumLoose("BILI_STREAM_KEEPALIVE_MS", fileNetwork().streamKeepAliveMs);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : STREAM_KEEPALIVE_DEFAULT_MS;
}

const PREFLIGHT_HOLD_GRACE_DEFAULT_MS = 30_000;

/** BILI_PREFLIGHT_HOLD_MS > network.preflightHoldMs > 30000. */
export function preflightHoldGraceMs(): number {
    const v = tNumLoose("BILI_PREFLIGHT_HOLD_MS", fileNetwork().preflightHoldMs);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : PREFLIGHT_HOLD_GRACE_DEFAULT_MS;
}

/** BILI_PROXY_KEEPALIVE_MAX_MS > network.proxyKeepAliveMaxMs > 55000 (0 = one-shot connections). */
export function proxyKeepAliveMaxMs(): number {
    const v = tNum("BILI_PROXY_KEEPALIVE_MAX_MS", fileNetwork().proxyKeepAliveMaxMs);
    return Number.isFinite(v) && v < 0 ? PROXY_KEEPALIVE_MAX_MS
        : v === 0 ? 0
            : Number.isFinite(v) && v > 0 ? Math.floor(v) : PROXY_KEEPALIVE_MAX_MS;
}

const POST_RESPONSE_LINGER_MS_DEFAULT = 5_000;

/** BILI_POST_RESPONSE_LINGER_MS > network.postResponseLingerMs > 5000 (#1982
 *  post-response close linger budget; mirrors nginx lingering_time). Env tier
 *  preserves the historical parseInt parsing byte-exact: set (even empty/
 *  garbage) wins and non-numeric or non-positive values fall back to the
 *  default without consulting the file tier. */
export function postResponseLingerMs(): number {
    const v = tInt("BILI_POST_RESPONSE_LINGER_MS", fileNetwork().postResponseLingerMs);
    return Number.isFinite(v) && v > 0 ? v : POST_RESPONSE_LINGER_MS_DEFAULT;
}

/** BILI_ALLOW_PRIVATE_HTTP_PROVIDERS > network.allowPrivateHttpProviders > false
 *  (#2984 opt-in plain-HTTP trust for private-network providers; positive
 *  judgment mirrors persistZstdEnabled — only "1"/"true" enable). */
export function allowPrivateHttpProviders(): boolean {
    const envRaw = process.env.BILI_ALLOW_PRIVATE_HTTP_PROVIDERS;
    if (envRaw !== undefined) return envRaw === "1" || envRaw === "true";
    return fileNetwork().allowPrivateHttpProviders === true;
}

const MITM_HANDSHAKE_TIMEOUT_MS_DEFAULT = 10_000;

/** BILI_MITM_HANDSHAKE_TIMEOUT_MS > mitm.handshakeTimeoutMs > 10000. */
export function mitmHandshakeTimeoutMs(): number {
    const v = tInt("BILI_MITM_HANDSHAKE_TIMEOUT_MS", loadConfigFile().mitm?.handshakeTimeoutMs);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : MITM_HANDSHAKE_TIMEOUT_MS_DEFAULT;
}

// --- request-body byte budgets (#3128) ---

const DEFAULT_LIMITS_RECEIVE_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_LIMITS_DECODED_BYTES = 10 * 1024 * 1024 * 1024;
const DEFAULT_LIMITS_OUTBOUND_BYTES = 5 * 1024 * 1024 * 1024;
// #5794 → #7426: disabled by default (0 = no ingest cap, all lanes). The original
// 32 MiB cost band was a proxy for "beyond every model window", but on the re-send
// lanes (opencode/dsh re-send the ENTIRE raw ledger every turn and bili folds it)
// the RAW inbound byte count says nothing about the real (folded) context — it 413'd
// a 33.5 MB opencode turn whose folded context was tiny. So the band is OFF for all
// lanes by default (#7426, user decision). Set BILI_INGEST_BODY_BYTES /
// network.ingestBodyBytes to re-enable the #5794 cost band if a specific deployment
// hits the pre-fold parse CPU (51.2 MiB incident: 5.5–7.2 s/round, 54.6% CPU,
// 747 s event-loop FATAL).
const DEFAULT_INGEST_BODY_BYTES = 0;

/** BILI_RECEIVE_BODY_BYTES > network.receiveBodyBytes > 5 GiB. Max inbound wire bytes
 *  read into memory per request. #3128: these were hardcoded 100 MiB constants; the
 *  HTTP path now resolves them here with a 5 GiB default so multi-gigabyte single
 *  requests are accepted instead of reset. They bound SINGLE-REQUEST in-RAM buffering
 *  (~2x peak while a body is read+decoded); cross-turn history lives in SQLite and is
 *  unaffected. The Responses WebSocket lanes resolve the same budget for their wire
 *  frames, reconstructed-body admission, upstream guards and checkpoint accounting
 *  (#4804: they previously kept a fixed 100 MiB surface). */
export function limitsReceiveBytes(): number {
    const v = tInt("BILI_RECEIVE_BODY_BYTES", loadConfigFile().network?.receiveBodyBytes);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_LIMITS_RECEIVE_BYTES;
}

/** BILI_DECODED_BODY_BYTES > network.decodedBodyBytes > 10 GiB. Max DECODED bytes after
 *  content-encoding expansion (2x the receive default, mirroring the legacy decode cap). */
export function limitsDecodedBytes(): number {
    const v = tInt("BILI_DECODED_BODY_BYTES", loadConfigFile().network?.decodedBodyBytes);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_LIMITS_DECODED_BYTES;
}

/** BILI_OUTBOUND_BODY_BYTES > network.outboundBodyBytes > 5 GiB. Max rebuilt bytes forwarded upstream. */
export function limitsOutboundBytes(): number {
    const v = tInt("BILI_OUTBOUND_BODY_BYTES", loadConfigFile().network?.outboundBodyBytes);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_LIMITS_OUTBOUND_BYTES;
}

/** BILI_INGEST_BODY_BYTES > network.ingestBodyBytes > 0 (disabled). Cost band for
 *  the JSON.parse + normalization sweep AFTER decode (#5794). DISABLED by default for
 *  all lanes (#7426): on the re-send lanes (opencode/dsh) the raw inbound byte count is
 *  not a valid "beyond model window" proxy — it 413'd a 33.5 MB opencode turn whose
 *  folded context was tiny. Set BILI_INGEST_BODY_BYTES to re-enable the #5794 cost band
 *  (any parseable body over 32 MiB is ≥ ~8M tokens, beyond every real model window).
 *  0 = no ingest cap (parse-everything). */
export function limitsIngestBytes(): number {
    const v = tInt("BILI_INGEST_BODY_BYTES", loadConfigFile().network?.ingestBodyBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_INGEST_BODY_BYTES;
}

// #5000 item 2: per-upstream hard cap on the messages[] array length — a wire
// constraint no byte/token estimate expresses (the 26,903-message #5000 session
// cleared every size gate and died at the upstream). Per-UPSTREAM on purpose:
// there is no universal value, so the default is 0 = disabled; operators set
// BILI_MAX_MESSAGES / network.maxMessages to their upstream's known limit and
// over-limit bodies get an actionable 413 (restart / rewind) instead of a
// guaranteed upstream 400. Count only — it never folds.
export function limitsMaxMessages(): number {
    const v = tInt("BILI_MAX_MESSAGES", loadConfigFile().network?.maxMessages);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

// --- session persistence (was BILI_PERSIST_* env-only) ---

function filePersist() {
    return loadConfigFile().persist ?? {};
}

/** BILI_PERSIST > persist.enabled > true (any non-"0"/non-"false" env value means ON). */
export function persistEnabled(): boolean {
    const envRaw = process.env.BILI_PERSIST;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    return filePersist().enabled !== false;
}

// --- auto-mode classifier forge (#2740) ---

/** BILI_AUTO_MODE_FORGE > autoModeForge.enabled > true (#2740 owner decision:
 *  local forge ON by default — zero egress/billing for the lane; "0"/"false"
 *  restores pure passthrough for users who pay for real verdicts). */
export function autoModeForgeEnabled(): boolean {
    const envRaw = process.env.BILI_AUTO_MODE_FORGE;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    return loadConfigFile().autoModeForge?.enabled !== false;
}

// --- pi/omp plugin tool guardrails (#3066, #3331) — read in the pi/omp host
// process, so the env tier is what the launcher forwards; the FILE tier reads
// the same state dir's config the proxy reads. ---

/** BILI_GUARDRAIL_BASH_TIMEOUT > guardrails.bashTimeout > 60 (#3066 owner
 *  intent, re-affirmed in #3366: an unsupervised bash call could hang a pi
 *  session for a whole day — the host schema provides no default, so the
 *  proxy injects one). Positive N = inject N seconds as the bash `timeout`
 *  when the model omits it; 0 (or negative) disables injection for hosts
 *  that want pi-native behavior. */
export function guardrailBashTimeout(): number | undefined {
    const n = tNumLoose("BILI_GUARDRAIL_BASH_TIMEOUT", loadConfigFile().guardrails?.bashTimeout);
    if (!Number.isFinite(n)) return 60;
    return n > 0 ? Math.floor(n) : undefined; // 0 or negative = no injection
}

/** BILI_GUARDRAIL_MAX_OUTPUT_BYTES > guardrails.maxOutputBytes > 50000 (50KB). 0 disables the cap. */
export function guardrailMaxOutputBytes(): number | undefined {
    const n = tNumLoose("BILI_GUARDRAIL_MAX_OUTPUT_BYTES", loadConfigFile().guardrails?.maxOutputBytes);
    if (!Number.isFinite(n)) return 50_000;
    return n > 0 ? Math.floor(n) : undefined; // 0 or negative = no cap
}

/** BILI_GUARDRAIL_REPETITION (truthy/disabled) > guardrails.repetition > true
 *  (identical-call loop-breaker, warn 3 / abort 5). Object form is file-only.
 *  #5505: object shape { enabled?, warn?, abort?, recovery? }. */
export function guardrailRepetition(): boolean | { enabled?: boolean; warn?: number; abort?: number; recovery?: boolean } {
    const envRaw = process.env.BILI_GUARDRAIL_REPETITION;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    const val = loadConfigFile().guardrails?.repetition;
    // undefined → default on; boolean/object forms pass through untouched,
    // so a file `repetition: false` still disables the guard (#5505 review).
    return val === undefined ? true : val;
}

/** #3260 text-run breaker default: parity with pi's findDegenerateRuns minRun
 *  (200) — single exported source so runaway-guard.ts and the docs never
 *  drift apart. */
export const DEFAULT_TEXT_RUN_THRESHOLD = 200;

/** BILI_GUARDRAIL_TEXT_RUN_THRESHOLD > guardrails.textRunThreshold > 200
 *  (#3406 item 1, from the #3331 review: the output-side single-codepoint
 *  repetition breaker had no escape hatch — legit long same-char output (code
 *  comment separators, ASCII rules) got cut mid-stream, and the
 *  thinking/reasoning channels sit inside the lane too). Positive N = trip at
 *  N consecutive identical codepoints in decoded model text; 0 (or negative)
 *  disables the lane. Unlike the three guardrail knobs above this one is read
 *  in the PROXY process (the stream guard), not the pi/omp host. */
export function guardrailTextRunThreshold(): number {
    const n = tNumLoose("BILI_GUARDRAIL_TEXT_RUN_THRESHOLD", loadConfigFile().guardrails?.textRunThreshold);
    if (!Number.isFinite(n)) return DEFAULT_TEXT_RUN_THRESHOLD;
    return n > 0 ? Math.floor(n) : 0; // 0 or negative = lane off
}

/** BILI_PERSIST_ZSTD > persist.zstd > false (#1080 owner decision: plain JSON default). */
export function persistZstdEnabled(): boolean {
    const envRaw = process.env.BILI_PERSIST_ZSTD;
    if (envRaw !== undefined) return envRaw === "1" || envRaw === "true";
    return filePersist().zstd === true;
}

/** BILI_PERSIST_DEBOUNCE_MS > persist.debounceMs > 500. */
export function persistDebounceMs(): number {
    const v = tInt("BILI_PERSIST_DEBOUNCE_MS", filePersist().debounceMs);
    return Number.isFinite(v) && v >= 0 ? v : 500;
}

/** BILI_PERSIST_MAX_DELAY_MS > persist.maxDelayMs > 5000 (#6058: under sustained
 *  traffic the max-delay cap — not the debounce window — sets the session-order /
 *  prefix-affinity snapshot rewrite rate; both writers had it hardcoded at 5s). */
export function persistMaxDelayMs(): number {
    const v = tInt("BILI_PERSIST_MAX_DELAY_MS", filePersist().maxDelayMs);
    return Number.isFinite(v) && v >= 0 ? v : 5_000;
}

/** BILI_PERSIST_TAIL_TOKENS > persist.tailTokens > 16384 (0 disables message persistence). */
export function persistTailTokens(): number {
    const v = tInt("BILI_PERSIST_TAIL_TOKENS", filePersist().tailTokens);
    return Number.isFinite(v) && v >= 0 ? v : 16_384;
}

/** BILI_PERSIST_EPERM_ALERT_THRESHOLD > persist.epermAlertThreshold > 5. */
export function persistEpermAlertThreshold(): number {
    const v = tInt("BILI_PERSIST_EPERM_ALERT_THRESHOLD", filePersist().epermAlertThreshold);
    return Number.isFinite(v) && v > 0 ? v : 5;
}

/** BILI_PERSIST_EPERM_ALERT_REPEAT_MS > persist.epermAlertRepeatMs > 0 (no repeat cap). */
export function persistEpermAlertRepeatMs(): number {
    const v = tInt("BILI_PERSIST_EPERM_ALERT_REPEAT_MS", filePersist().epermAlertRepeatMs);
    return Number.isFinite(v) && v >= 0 ? v : 0;
}

// --- session pool & GC (was BILI_MAX_SESSIONS / BILI_SESSION_GC* env-only) ---

/** BILI_MAX_SESSIONS > sessions.max > 256. */
export function maxSessions(): number {
    const envRaw = process.env.BILI_MAX_SESSIONS;
    const v = envRaw !== undefined
        ? Number.parseInt(envRaw, 10)
        : (() => {
            const f = loadConfigFile().sessions?.max;
            return typeof f === "number" && Number.isFinite(f) ? f : NaN;
        })();
    return Math.max(1, v || 256);
}

/** BILI_SESSION_WARM_MAX > sessions.warmMax > 0 (#2803 bounded startup, #3050 R3 ②-0:
 *  how many most-recently-saved sessions boot hydrates before listening; 0 warms none.
 *  Default 0 — measured -151 MB RSS at boot with no traffic-facing cost: an un-warmed
 *  session pays one on-demand load (file read or unified lookup) on first touch
 *  instead. Set 8 to restore the #2803 eager warm set.) */
export function sessionWarmMax(): number {
    const v = tInt("BILI_SESSION_WARM_MAX", loadConfigFile().sessions?.warmMax);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/** BILI_SESSION_WARM_MAX_BYTES > sessions.warmMaxBytes > 64 MiB (#2803 decoded-byte
 *  budget for the boot warm set; a single file over the budget is never warmed). */
export function sessionWarmMaxBytes(): number {
    const v = tInt("BILI_SESSION_WARM_MAX_BYTES", loadConfigFile().sessions?.warmMaxBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 64 * 1024 * 1024;
}

/** BILI_SESSION_RESIDENT_MAX_BYTES > sessions.residentMaxBytes > 4 GiB (#2803 soft
 *  target for estimated resident session bytes; active/in-flight state stays pinned.
 *  #5779 raised the default from 512 MiB: single sessions routinely exceed half a
 *  GiB and ping-ponged against the old budget forever — evicted every inter-request
 *  gap, cold-loaded on every request, which under memory pressure OOM'd the decode
 *  and manufactured the .corrupt-* disk-fill loop.) */
export function sessionResidentMaxBytes(): number {
    const v = tInt("BILI_SESSION_RESIDENT_MAX_BYTES", loadConfigFile().sessions?.residentMaxBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 4 * 1024 * 1024 * 1024;
}

/** BILI_SESSION_RESIDENT_HARD_MAX_BYTES > sessions.hardMaxBytes > pool soft cap
 *  (#4788 D1-A): per-session HARD byte cap on estimated resident weight. Unlike
 *  the pool soft cap (which evicts OTHER cold sessions and exempts the only
 *  active one — structural blind spot #4788), this bounds ONE session and
 *  triggers the between-turns field drops even for an exempt/only-active
 *  session. `0` disables the cap check entirely. */
export function sessionResidentHardMaxBytes(): number {
    const v = tInt("BILI_SESSION_RESIDENT_HARD_MAX_BYTES", loadConfigFile().sessions?.hardMaxBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : sessionResidentMaxBytes();
}

interface GcSettings {
    enabled: boolean;
    maxAgeMs: number;
    maxTokens: number;
    intervalMs: number;
}

const GC_DAY_MS = 86_400_000;

/** BILI_SESSION_GC{,_MAX_AGE_DAYS,_MAX_TOKENS,_INTERVAL_MS} > sessions.gc.* > off/7d/1M/1h. */
export function gcSettings(): GcSettings {
    const gc = loadConfigFile().sessions?.gc ?? {};
    const envRaw = process.env.BILI_SESSION_GC;
    const enabled = envRaw !== undefined
        ? ["1", "true", "on"].includes(envRaw.toLowerCase())
        : gc.enabled === true;
    const ageDays = tIntLoose("BILI_SESSION_GC_MAX_AGE_DAYS", gc.maxAgeDays);
    const maxTokens = tIntLoose("BILI_SESSION_GC_MAX_TOKENS", gc.maxTokens);
    const intervalMs = tIntLoose("BILI_SESSION_GC_INTERVAL_MS", gc.intervalMs);
    return {
        enabled,
        maxAgeMs: (Number.isFinite(ageDays) && ageDays > 0 ? Math.floor(ageDays) : 7) * GC_DAY_MS,
        maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 1_000_000,
        intervalMs: Number.isFinite(intervalMs) && intervalMs > 0 ? Math.floor(intervalMs) : 3_600_000,
    };
}

// --- updater (was BILI_UPDATE_REGISTRY / BILI_UPDATE_CHECK_INTERVAL_MS env-only) ---

/** BILI_UPDATE_REGISTRY > update.registry > undefined (caller applies normalizeRegistryBase). */
export function updateRegistryBase(): string | undefined {
    const envRaw = process.env.BILI_UPDATE_REGISTRY;
    if (envRaw !== undefined && envRaw.trim().length > 0) return envRaw.trim();
    const f = loadConfigFile().update?.registry;
    return typeof f === "string" && f.trim().length > 0 ? f.trim() : undefined;
}

/** BILI_UPDATE_CHECK_INTERVAL_MS > update.checkIntervalMs > 180000. */
export function updateCheckIntervalMs(): number {
    const v = tNumLoose("BILI_UPDATE_CHECK_INTERVAL_MS", loadConfigFile().update?.checkIntervalMs);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 3 * 60 * 1000;
}

/** BILI_UPDATE_POLICY_URL > update.policyUrl > undefined (caller applies the
 *  official-repo raw default). The override exists for TESTS — the production
 *  URL is fixed to the official repo (#3619 security boundary). */
export function updatePolicyUrl(): string | undefined {
    const envRaw = process.env.BILI_UPDATE_POLICY_URL;
    if (envRaw !== undefined && envRaw.trim().length > 0) return envRaw.trim();
    const f = loadConfigFile().update?.policyUrl;
    return typeof f === "string" && f.trim().length > 0 ? f.trim() : undefined;
}

/** BILI_UPDATE_STAGGER_MIN_MS > update.staggerMinDelayMs > undefined. The
 *  undefined result means "not set locally": the caller composes with the
 *  remote policy's default window and then the built-in 15-min floor (#3619).
 *  0 is valid: it disables the delay for this machine (legacy immediate).
 *  The env var is raw ms (programmatic); the config-file value additionally
 *  accepts human-readable durations like "15m" / "1d12h" (#3619). */
export function updateStaggerMinDelayMs(): number | undefined {
    const v = staggerKnobMs("BILI_UPDATE_STAGGER_MIN_MS", loadConfigFile().update?.staggerMinDelayMs);
    return Number.isInteger(v) && v >= 0 ? Math.floor(v) : undefined;
}

/** BILI_UPDATE_STAGGER_MAX_MS > update.staggerMaxDelayMs > undefined (built-in 48 h).
 *  0 is valid: together with min 0 it restores legacy immediate upgrades.
 *  Same string-duration support as the min knob above. */
export function updateStaggerMaxDelayMs(): number | undefined {
    const v = staggerKnobMs("BILI_UPDATE_STAGGER_MAX_MS", loadConfigFile().update?.staggerMaxDelayMs);
    return Number.isInteger(v) && v >= 0 ? Math.floor(v) : undefined;
}

// --- codex / misc host-adjacent knobs ---

/** BILI_PUBLIC_SNAPSHOT_CAP_BYTES > plugin.snapshotCapBytes > 100 MiB (#2017
 *  D-B). Caps the raw wire-history snapshot retained per plugin session for
 *  the public fork API; beyond it the session fails closed (409) instead of
 *  retaining an unbounded raw copy. Default raised from 16 MiB on 2026-10-08
 *  (owner sign-off in the #2383 thread, tracked as #2394 G3): a ~20MB+
 *  serialized session — e.g. a multi-million-token dsh fork replay — must
 *  stay forkable out of the box. `0` disables retention entirely. Env tier
 *  preserves the original plugin.ts parsing byte-exact: set (even empty/garbage
 *  → Number() semantics) wins; NaN/negative falls back to the default. */
export function publicSnapshotCapBytes(): number {
    const raw = process.env.BILI_PUBLIC_SNAPSHOT_CAP_BYTES;
    const v = raw !== undefined
        ? Number(raw)
        : (() => {
            const f = loadConfigFile().plugin?.snapshotCapBytes;
            return typeof f === "number" && Number.isFinite(f) ? f : NaN;
        })();
    return Number.isFinite(v) && v >= 0 ? v : 104_857_600;
}

export type CodexCompactMode = "intercept" | "pass";

/** BILI_CODEX_COMPACT > codexCompact > "intercept". Read per-request so the kill-switch flips without a restart. */
export function codexCompactMode(): CodexCompactMode {
    const envRaw = process.env.BILI_CODEX_COMPACT;
    if (envRaw !== undefined) return envRaw.trim().toLowerCase() === "pass" ? "pass" : "intercept";
    return loadConfigFile().codexCompact === "pass" ? "pass" : "intercept";
}

/** BILI_DSH_AUTHORED_COMPACTION — #3733 bili-authored dsh client compaction.
 *  Default OFF ("0"/unset): the #1729 guard keeps refusing dsh's native
 *  compaction summarize calls, exactly as before. "1": when the session
 *  holds active fold blocks, the guard site answers the call LOCALLY with
 *  our folded snapshot (zero egress) instead of refusing — dsh records our
 *  checkpoint and its file shrinks (#3733/#3723). Read per-request so a
 *  running proxy flips without a restart. Env-only for the rollout window;
 *  the #2028-style file/web toggle follows once adopted. */
export function dshAuthoredCompactionEnabled(): boolean {
    const envRaw = process.env.BILI_DSH_AUTHORED_COMPACTION;
    if (envRaw !== undefined) return envRaw.trim() !== "0";
    // #3723/#3901 flip: ON by default since the 0.1.203 dogfood window held
    // (the guard answers locally, zero egress — the failure mode is a dsh
    // checkpoint not shrinking, never data loss). The config-file key
    // `dsh.authoredCompaction` mirrors the env; "0"/false is the escape
    // hatch back to the #1729 refusal path.
    const file = loadConfigFile().dsh?.authoredCompaction;
    if (typeof file === "boolean") return file;
    return true;
}

/** BILI_DSH_CONTEXT_TAB > dsh.contextTab > true (#4237). Whether the official
 *  dsh client registers its per-session Context tab (conversation.view slot).
 *  Default ON = today's behavior; "0"/"false" (env) or false (file) hides the
 *  top-bar entry only — compression is untouched and the ledger stays
 *  reachable through the settings section, the plugin bundle config face, the
 *  Web UI and /acp. Resolved by the host half at page-load time and shipped to
 *  the browser half via the __BILI__ snapshot / /bili/origin route. */
export function dshContextTabEnabled(): boolean {
    const envRaw = process.env.BILI_DSH_CONTEXT_TAB;
    if (envRaw !== undefined) return !(envRaw.trim() === "0" || envRaw.trim().toLowerCase() === "false");
    return loadConfigFile().dsh?.contextTab !== false;
}

/** dsh.contextTabLabel (#4237): custom label for that Context tab. File-only
 *  on purpose (#2030 env-var discipline: a display preference, not a secret /
 *  spawn channel / host posture) and settable from the Web config page. A
 *  trimmed non-empty string wins over the built-in localized label; anything
 *  else keeps it. */
export function dshContextTabLabel(): string | undefined {
    const f = loadConfigFile().dsh?.contextTabLabel;
    const s = typeof f === "string" ? f.trim() : "";
    return s.length > 0 ? s : undefined;
}

type PluginBypassOverride = "auto" | "on" | "off";

/** BILI_PLUGIN_BYPASS — operator override of the x-bili-plugin-bypass
 *  passthrough decision (#6220). Three-state, read per-request (flips live,
 *  no restart):
 *    unset / "auto"    → current behavior: the inbound header decides per request
 *    "1"/"on"/"true"   → force bypass: every inbound request is forwarded verbatim
 *    "0"/"off"/"false" → never bypass: ignore any inbound x-bili-plugin-bypass header
 *    unrecognized value → "auto" (current behavior)
 *  Env-only per the owner-approved design in #6220: the header is a wire
 *  contract stamped by hosts; the override is a per-process operator
 *  posture, not a per-route config field. */
export function pluginBypassOverride(): PluginBypassOverride {
    const raw = process.env.BILI_PLUGIN_BYPASS?.trim().toLowerCase();
    if (raw === "1" || raw === "on" || raw === "true") return "on";
    if (raw === "0" || raw === "off" || raw === "false") return "off";
    return "auto";
}

/** BILI_DECOMPRESS_TMP_CAP > decompressTmpCap > 50. */
export function decompressTmpCap(): number {
    const v = tIntLoose("BILI_DECOMPRESS_TMP_CAP", loadConfigFile().decompressTmpCap);
    return Number.isFinite(v) && v > 0 ? v : 50;
}

// --- session-metadata retention caps (compress block) ---
// These bound engine state that is rewritten as one metadata blob per save;
// all three are resolved once at import (the callers are module-level
// constants), so a config-file edit takes effect on the next start.

/** BILI_CACHE_LEDGER_LINES_MAX > compress.cacheLedgerLinesMax > 0 (unlimited).
 *  Bounds the cache-ledger `lines` window kept inside session.metadata;
 *  0 disables the cap. */
export function cacheLedgerLinesMax(): number {
    const v = tNumLoose("BILI_CACHE_LEDGER_LINES_MAX", loadConfigFile().compress?.cacheLedgerLinesMax);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/** BILI_FOLD_MAX_ORDER > compress.foldMaxOrder > 32768 (floor 1024). Cap on
 *  the persisted fold alignment backbone (foldAnchorOrder/foldPositions). */
export function foldMaxOrder(): number {
    const v = tNumLoose("BILI_FOLD_MAX_ORDER", loadConfigFile().compress?.foldMaxOrder);
    return Number.isFinite(v) ? Math.max(1024, Math.floor(v)) : 32768;
}

/** BILI_FOLD_FAST_RESEND_DELTA > compress.foldFastResendDelta > 512. Longest
 *  appended tail (wire messages) still treated as a clean resend. */
export function foldFastResendDelta(): number {
    const v = tNumLoose("BILI_FOLD_FAST_RESEND_DELTA", loadConfigFile().compress?.foldFastResendDelta);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 512;
}

// --- image rescale (#3400) ---

/** Default longest-edge target of the egress rescale pass (single source of
 *  truth; BILI_IMAGE_RESCALE_MAX_DIM overrides). */
const IMAGE_RESCALE_DEFAULT_MAX_DIM = 1600;

/** BILI_IMAGE_RESCALE > imageRescale > true. The egress image-rescale pass is
 *  ON by default (owner decision, #3400): big images are sent downscaled and
 *  the original stays in local session storage. "0"/"false" disables it
 *  (every image passes through untouched). Read per request so the switch
 *  flips without a restart. */
export function imageRescaleEnabled(): boolean {
    const envRaw = process.env.BILI_IMAGE_RESCALE;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    return loadConfigFile().imageRescale !== false;
}

/** BILI_IMAGE_RESCALE_MAX_DIM > IMAGE_RESCALE_DEFAULT_MAX_DIM. Longest-edge
 *  target of the rescale pass (fit-inside, never upscale). Env-only by design
 *  (#3400 spec): the config file carries just the on/off key. Floor 128 keeps
 *  a typo'd 0/16 from degenerating every image to an icon. */
export function imageRescaleMaxDim(): number {
    const v = tIntLoose("BILI_IMAGE_RESCALE_MAX_DIM", undefined);
    return Number.isInteger(v) && v >= 128 ? v : IMAGE_RESCALE_DEFAULT_MAX_DIM;
}

// --- diagnostics & debug surface (was ACP_DUMP_*/BILI_DUMP_*/ACP_RENDER_NONE etc.) ---

function fileDiag() {
    return loadConfigFile().diagnostics ?? {};
}

/** ACP_DUMP_BODY > diagnostics.dumpBody > false (conversation bodies leak to disk, #276). */
export function bodyDumpEnabled(): boolean {
    const envRaw = process.env.ACP_DUMP_BODY;
    if (envRaw !== undefined) return envRaw === "1";
    return fileDiag().dumpBody === true;
}

/** ACP_DUMP_REQ > diagnostics.dumpReq > true (request-side dumps ride along with body dumps). */
export function dumpReqAllowed(): boolean {
    const envRaw = process.env.ACP_DUMP_REQ;
    if (envRaw !== undefined) return envRaw !== "0";
    return fileDiag().dumpReq !== false;
}

/** ACP_RAW_DUMP_DIR > diagnostics.rawDumpDir > <state>/raw. */
export function rawDumpDir(): string {
    const envRaw = process.env.ACP_RAW_DUMP_DIR;
    if (envRaw) return envRaw;
    const f = fileDiag().rawDumpDir;
    if (typeof f === "string" && f.trim().length > 0) return f;
    return path.join(stateDir(), "raw");
}

/** BILI_DUMP_4XX > diagnostics.dump4xx > false. */
export function dump4xxEnabled(): boolean {
    const envRaw = process.env.BILI_DUMP_4XX;
    if (envRaw !== undefined) return envRaw === "1";
    return fileDiag().dump4xx === true;
}

/** ACP_DEBUG > debug > false — the existing global verbose-debug switch,
 *  resolved EXACTLY like Options.debug (src/config.ts): same expression, so
 *  the two surfaces can never disagree on any input. Reused by the
 *  pi-lane nudge debug surface (src/nudge-debug.ts / src/agent/pi.ts) so the
 *  feature rides the familiar debug switch instead of adding a knob of its
 *  own. */
export function debugEnabled(): boolean {
    return (process.env.ACP_DEBUG ?? (loadConfigFile().debug ? "1" : "0")) === "1";
}

/** BILI_DUMP_4XX_MAX_BYTES > diagnostics.dump4xxMaxBytes > 2 MiB (floor 1 KiB). */
export function dump4xxMaxBytes(): number {
    const envRaw = process.env.BILI_DUMP_4XX_MAX_BYTES;
    if (envRaw !== undefined) return Math.max(1024, Number(envRaw) || 2 * 1024 * 1024);
    const f = fileDiag().dump4xxMaxBytes;
    const n = typeof f === "number" && Number.isFinite(f) && f > 0 ? f : NaN;
    return Math.max(1024, n || 2 * 1024 * 1024);
}

/** BILI_LOG_RETENTION_HOURS > diagnostics.logRetentionHours > 48. How much
 *  wall-clock history the private log keeps before the byte budget trims it.
 *  Floor 1 h. A SET env var owns the switch even when its content is illegal
 *  (process-level convention, #2030): an unparsable value falls back to the
 *  DEFAULT, never to the file layer, so the file key cannot silently shadow it. */
function logRetentionTargetMs(): number {
    const envRaw = process.env.BILI_LOG_RETENTION_HOURS;
    const f = fileDiag().logRetentionHours;
    const fromFile = typeof f === "number" && Number.isFinite(f) && f > 0 ? f : LOG_RETENTION_TARGET_MS / 3_600_000;
    const hours = envRaw !== undefined
        ? (Number.isFinite(Number(envRaw)) && Number(envRaw) > 0 ? Number(envRaw) : LOG_RETENTION_TARGET_MS / 3_600_000)
        : fromFile;
    return Math.max(1, hours) * 3_600_000;
}

/** BILI_LOG_BUDGET_BYTES > diagnostics.logBudgetBytes > 256 MiB. HARD cap on
 *  bytes across the active log + every sealed generation — the budget wins over
 *  the target window. Floor 1 MiB so a typo cannot degenerate the log to nothing.
 *  Same set-env-owns-the-switch rule as the target above. */
function logRetentionBudgetBytes(): number {
    const envRaw = process.env.BILI_LOG_BUDGET_BYTES;
    const f = fileDiag().logBudgetBytes;
    const fromFile = typeof f === "number" && Number.isFinite(f) && f > 0 ? f : LOG_RETENTION_BUDGET_BYTES;
    const bytes = envRaw !== undefined
        ? (Number.isFinite(Number(envRaw)) && Number(envRaw) > 0 ? Number(envRaw) : LOG_RETENTION_BUDGET_BYTES)
        : fromFile;
    return Math.max(1 << 20, bytes);
}

/** The resolved retention policy snapshot the logger installs at startup. */
export function logRetentionPolicy(): { targetMs: number; budgetBytes: number } {
    return { targetMs: logRetentionTargetMs(), budgetBytes: logRetentionBudgetBytes() };
}

/** BILI_DUMP_MAX_TOTAL_BYTES > diagnostics.maxTotalBytes > off (null). Total-size cap
 *  for debug dump dirs (#2412); floor 1 MiB; 0/negative/non-numeric = off. */
export function dumpGcMaxTotalBytes(): number | null {
    const envRaw = process.env.BILI_DUMP_MAX_TOTAL_BYTES;
    if (envRaw !== undefined) {
        const v = Number(envRaw);
        return Number.isFinite(v) && v > 0 ? Math.max(1 << 20, v) : null;
    }
    const f = fileDiag().maxTotalBytes;
    if (typeof f === "number" && Number.isFinite(f) && f > 0) return Math.max(1 << 20, f);
    return null;
}

/** BILI_DUMP_MAX_AGE_DAYS > diagnostics.maxAgeDays > 3 days. Age cap for debug dump
 *  dirs (#2412; default-on 3-day retention per owner ruling 2026-12-04 — active body
 *  capture measured at ~63 GB/day can fill a disk in days, and write-only dirs have no
 *  other rotation); floor 1 h; explicit 0/negative/non-numeric in EITHER tier = off. */
export function dumpGcMaxAgeMs(): number | null {
    const envRaw = process.env.BILI_DUMP_MAX_AGE_DAYS;
    if (envRaw !== undefined) {
        const d = Number(envRaw);
        return Number.isFinite(d) && d > 0 ? Math.max(1 / 24, d) * 86_400_000 : null;
    }
    const f = fileDiag().maxAgeDays;
    if (typeof f === "number" && Number.isFinite(f)) {
        // Explicit 0/negative in the file tier = deliberate off (same contract as the env tier).
        return f > 0 ? Math.max(1 / 24, f) * 86_400_000 : null;
    }
    // A present-but-non-numeric file value kept the pre-#2412-default contract
    // (treated as off) instead of silently upgrading to the 3-day default.
    if (f !== undefined && f !== null) return null;
    return 3 * 86_400_000;
}

/** ACP_RENDER_NONE > diagnostics.renderNone > false (any non-empty env value enables). */
export function renderNone(): boolean {
    const envRaw = process.env.ACP_RENDER_NONE;
    if (envRaw !== undefined) return envRaw.length > 0;
    return fileDiag().renderNone === true;
}

/** BILI_INVARIANT_JUDGE > diagnostics.invariantJudge > true (#3938 decision ②).
 * The I1/I2 outbound-invariant judge runs as an L1 advisory on every request —
 * violations log at warn, clean verdicts at debug, traffic is never blocked.
 * "0"/"false" disarms (env precedence follows the boolean-off convention so an
 * operator can silence a noisy judge without a config edit). */
export function invariantJudgeEnabled(): boolean {
    const envRaw = process.env.BILI_INVARIANT_JUDGE;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false" || envRaw === "off");
    const f = fileDiag().invariantJudge;
    return typeof f === "boolean" ? f : true;
}

/** ACP_NO_INJECT_TOOL > diagnostics.noInjectTool > false. */
export function noInjectTool(): boolean {
    const envRaw = process.env.ACP_NO_INJECT_TOOL;
    if (envRaw !== undefined) return envRaw.length > 0;
    return fileDiag().noInjectTool === true;
}

/** ACP_NO_COMPRESS_PROMPT > diagnostics.noCompressPrompt > false. */
export function noCompressPrompt(): boolean {
    const envRaw = process.env.ACP_NO_COMPRESS_PROMPT;
    if (envRaw !== undefined) return envRaw.length > 0;
    return fileDiag().noCompressPrompt === true;
}

/** ACP_COUNT_TOKENS_PASSTHROUGH > diagnostics.countTokensPassthrough > false. */
export function countTokensPassthrough(): boolean {
    const envRaw = process.env.ACP_COUNT_TOKENS_PASSTHROUGH;
    if (envRaw !== undefined) return envRaw === "1";
    return fileDiag().countTokensPassthrough === true;
}

/** ACP_COMPRESS_PROTOCOL > diagnostics.compressProtocol > "tools". Frozen at import time by callers. */
export function forceTextProtocol(): boolean {
    const envRaw = process.env.ACP_COMPRESS_PROTOCOL;
    if (envRaw !== undefined) return envRaw === "text";
    return fileDiag().compressProtocol === "text";
}

// --- wire-compat knobs living in the existing compat block ---

/** ACP_KEEP_RESPONSE_ID > compat.keepResponseId > false. */
export function keepResponseId(): boolean {
    const envRaw = process.env.ACP_KEEP_RESPONSE_ID;
    if (envRaw !== undefined) return envRaw === "1";
    return loadConfigFile().compat?.keepResponseId === true;
}

/** BILI_NO_CACHE_CONTROL > compat.noCacheControl > false. Historical quirk preserved in the env
 *  tier: ANY non-empty value (even "0") disables stamping; the file tier is a strict boolean. */
export function noCacheControl(): boolean {
    const envRaw = process.env.BILI_NO_CACHE_CONTROL;
    if (envRaw !== undefined) return envRaw.length > 0;
    return loadConfigFile().compat?.noCacheControl === true;
}

// --- fake-completion fallback (was BILI_FAKE_COMPLETION_* env-only) ---

/** BILI_FAKE_COMPLETION_RETRIES > fakeCompletion.retries > 0 (disabled; opt-in). */
export function fakeCompletionRetries(): number {
    const v = tInt("BILI_FAKE_COMPLETION_RETRIES", loadConfigFile().fakeCompletion?.retries);
    return Number.isFinite(v) && v >= 0 ? v : 0;
}

/** BILI_FAKE_BUF_CAP > fakeCompletion.bufCapBytes > 16 MiB. */
export function fakeBufCapBytes(): number {
    const v = tInt("BILI_FAKE_BUF_CAP", loadConfigFile().fakeCompletion?.bufCapBytes);
    return Number.isFinite(v) && v > 0 ? v : 16 * 1024 * 1024;
}

/** Config-file tiers of the storage knobs (#3040): single readers so the
 *  runtime-status surface and the store constructor report exactly what the
 *  file says (moved out of persist.ts, which used to be the only home).
 *  #9812: raw value returned as-is — non-string JSON values must reach the
 *  strict resolver (report as illegal spellings, never silently dropped). */
export function fileStorageUnified(): unknown {
    return loadConfigFile().storage?.unified;
}

/** KDD #25 (discussions/7735) + the single-gate unification (discussions/7773
 *  follow-up, PR #7738): THE one "egressPlane on?" read for the whole plane —
 *  store creation (which tables a fresh DB gets), kv256, affinity retirement
 *  AND every runtime behavior (arming, frozen ingest, serving-from-log, route
 *  table persistence). featureEnabled() is NOT usable in any of them:
 *  it resolves against the install id (rolloutInstallId), whose first-call
 *  bootstrap performs the wx file race — a side effect that must not fire
 *  from inside UnifiedStore.open — and two predicates that can disagree
 *  (percent bucketing vs boolean) manufacture mixed states: a
 *  `{ percent: 100 }` config armed routing while the DDL/kv/affinity side
 *  stayed legacy. Mirrors rollout.resolveInternal's tiers minus install-id
 *  bucketing: env force ("0"/"false" = off, anything else set = on), then
 *  the explicit config boolean. DEFAULT-ON since the 2026-12-09 owner
 *  ruling: unset / `true` / an object without `enabled: false` all mean ON;
 *  only an explicit off (env "0"/"false" or config `false` / `enabled:
 *  false`) turns the plane off. The rollout percent field for egressPlane
 *  remains intentionally inert — staged GA goes through `enabled: true` /
 *  the env var, not bucketing. */
export function egressPlaneGateOn(): boolean {
    const envRaw = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    if (envRaw !== undefined) return envRaw !== "0" && envRaw !== "false";
    const raw = loadConfigFile().rollout?.features?.egressPlane;
    if (raw === false) return false;
    if (raw === true) return true;
    if (typeof raw === "object" && raw !== null) return raw.enabled !== false;
    return true;
}

/** #9882 (owner ruling 2027-01-01): the plugin hosts (opencode / dsh / pi /
 *  omp) delegate the COMPRESSION channel to the proxy — every routed request
 *  carries `x-bili-plugin-compression: proxy` (#4855 channel), so compress /
 *  decompress / search / status run server-side in the wire loop instead of
 *  the host registering a local copy of the toolset. Identity and budget
 *  stay plugin-stamped; the hosts simply stop registering the tools, which
 *  retires the dual-toolset problem (one compression path, everywhere).
 *  DEFAULT-ON: unset / `true` / an object without `enabled: false` all mean
 *  ON; only an explicit off (env "0"/"false" or config `false` /
 *  `enabled: false`) falls back to the legacy local-tool registration.
 *  Tiering mirrors egressPlaneGateOn (env force, then explicit config),
 *  minus install-id bucketing. */
export function pluginCompressionProxyEnabled(): boolean {
    const envRaw = process.env.BILI_PLUGIN_COMPRESSION_PROXY;
    if (envRaw !== undefined) return envRaw !== "0" && envRaw !== "false";
    const raw = loadConfigFile().rollout?.features?.pluginCompressionProxy;
    if (raw === false) return false;
    if (raw === true) return true;
    if (typeof raw === "object" && raw !== null) return raw.enabled !== false;
    return true;
}

/** #9484 (owner ruling 2026-12-26): the render-tag echo filter (#206 family,
 *  src/loop/tag-echo-filter.ts) is a SHAPE-GUESSING stripper — it counts
 *  quote parity and scans attribute columns for `<` to decide which spans
 *  are the model imitating render tags. Under the egress plane that guessing
 *  has no job left (the plane holds every message's exact rid and identity
 *  binding) and its false positives eat real reply bytes (#9465: a truncated
 *  real kernel-tag echo swallowed 612 chars of prose, leaving a 16-char
 *  husk). So: plane ON ⇒ the machine is DISABLED by default; this knob is
 *  the escape hatch — env BILI_ROLLOUT_TAG_ECHO_IN_EGRESS ("0"/"false"=off,
 *  anything set = on) or rollout.features.tagEchoInEgress (true/false, or
 *  {enabled: true} — an empty object stays OFF). DEFAULT is the opposite of
 *  the plane's: unset means OFF.
 *  "Res-only" holds structurally in every mode: every application site is a
 *  model-OUTPUT stream (res adapters / output rewriters); request (req)
 *  bytes are never the filter's input — render tags on req are system-stamped
 *  and exact, and the inbound raw stage keeps foreign literals byte-intact
 *  (#1357). Tiering mirrors egressPlaneGateOn (env force, then explicit
 *  config), minus install-id bucketing. */
export function tagEchoInEgress(): boolean {
    const envRaw = process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS;
    if (envRaw !== undefined) return envRaw !== "0" && envRaw !== "false";
    const raw = loadConfigFile().rollout?.features?.tagEchoInEgress;
    if (raw === false) return false;
    if (raw === true) return true;
    // review m1 (#9484): only an EXPLICIT enabled:true arms — {} /
    // {enabled: undefined} must land on the OFF default, not silently ON
    // the way egressPlaneGateOn's "!== false" reading would.
    if (typeof raw === "object" && raw !== null) return raw.enabled === true;
    return false;
}

export function fileStorageJsonWriter(): string | undefined {
    const v = loadConfigFile().storage?.jsonWriter;
    return typeof v === "string" ? v : undefined;
}

export function fileStorageAutoDownload(): boolean | undefined {
    const v = loadConfigFile().storage?.sqliteAutoDownload;
    return typeof v === "boolean" ? v : undefined;
}

export function fileStorageArchiveAfterDays(): number | undefined {
    const v = loadConfigFile().storage?.archiveAfterDays;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export function fileStorageBackend(): string | undefined {
    const v = loadConfigFile().storage?.backend;
    return typeof v === "string" ? v : undefined;
}

/** storage.mysql.dsn (#3388 step 2): the DSN for storage.backend="mysql".
 *  env BILI_MYSQL_DSN wins (resolveMysqlDsn applies the precedence). */
export function fileStorageMysqlDsn(): string | undefined {
    const v = loadConfigFile().storage?.mysql?.dsn;
    return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

export function fileStorageWalJournalSizeLimit(): number | undefined {
    const v = loadConfigFile().storage?.walJournalSizeLimitBytes;
    return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}


/** Tiered storage-migration switch (#2671): shadow | full | sqlite.
 *  Lives here per the env-var discipline — env tier BILI_STORAGE_UNIFIED
 *  (1/true = shadow, full/unified = full, sqlite = pure-sqlite; 0/false/
 *  legacy/garbage THROW per #9272) wins over the config-file `storage.unified` value (strict
 *  spellings). "sqlite" is a first-class spelling that behaves exactly like
 *  "full" for the store machinery (index is the load path, unified-first reads)
 *  but flips the `storage.jsonWriter` DEFAULT to off — the SQLite index becomes
 *  the only persistent copy (the Phase 3 #2960 jsonWriter-off posture). The
 *  absent default is pure-sqlite: after the dual-write fleet ran since #3818
 *  with digest reconciliation holding, JSON envelopes stop being written by
 *  default; explicit "full" keeps the historical #3818 semantics (dual-write
 *  by default). "legacy" (the pure-JSON lane) is RETIRED (#9272): there is no
 *  JSON-only mode anymore, so a legacy or garbage spelling refuses the lane
 *  instead of silently degrading onto one. Future spellings follow the same
 *  shape (mysql = network backend mode). */
export type StorageMode = "shadow" | "full";

/** #9272: the retired-spelling refusal. "legacy" (and the old boolean
 *  spellings that used to land on it via the garbage bucket) names a storage
 *  mode that no longer exists; a garbage spelling must not silently pick one
 *  either. Both refuse the lane with the valid options spelled out. */
function retiredStorageModeError(value: string, tier: string): Error {
    const retired = value === "legacy" || value === "0" || value === "false";
    const quoted = JSON.stringify(value);
    const what = retired
        ? `${quoted} named the retired legacy (pure-JSON) storage mode — it is gone (#9272); there is no JSON-only lane anymore`
        : `unknown ${tier} spelling ${quoted} — the retired legacy mode is not an option (#9272)`;
    return new Error(
        `[storage] ${what}. Valid choices: "shadow" (double-write dry-run), "full" (unified-first reads, dual-write), "sqlite" (pure-SQLite, no JSON envelope). Unset means the pure-SQLite default.`,
    );
}

function storageModeValueKind(value: unknown): string {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
}

/** #9812: non-string file-tier values (boolean/number/null/array/object) are
 *  illegal spellings, never "unset". Report the value KIND only — never the
 *  value itself (it may be an arbitrary object from the config file). */
function invalidFileStorageModeError(value: unknown): Error {
    const kind = storageModeValueKind(value);
    return new Error(
        `[storage] unknown storage.unified value of type ${kind} — the retired legacy mode is not an option (#9272); expected a string spelling. Valid choices: "shadow" (double-write dry-run), "full" (unified-first reads, dual-write), "sqlite" (pure-SQLite, no JSON envelope). Unset means the pure-SQLite default.`,
    );
}

/** Resolve the unified-storage level. Pure: env + file tier value in, mode
 *  out. NOT total since #9272: a retired spelling ("legacy", and the old
 *  0/false boolean legacy meaning) and a garbage spelling both THROW — the
 *  lane refuses instead of silently degrading onto a mode that no longer
 *  exists. Only full absence lands on the default. */
/** #3901/#3463: session retention window in days. Sessions whose
 *  updated_at is older than the cutoff are archived by gc() (export +
 *  tombstone + CAS release). 0 disables the age sweep entirely. env
 *  BILI_STORAGE_ARCHIVE_AFTER_DAYS > file storage.archiveAfterDays >
 *  default 365. */
export function resolveArchiveAfterDays(env: NodeJS.ProcessEnv = process.env, fileDays?: number): number {
    const raw = env.BILI_STORAGE_ARCHIVE_AFTER_DAYS?.trim();
    if (raw !== undefined && raw !== "") {
        const n = Number.parseInt(raw, 10);
        if (Number.isFinite(n) && n >= 0) return n;
    }
    if (typeof fileDays === "number" && Number.isFinite(fileDays) && fileDays >= 0) return fileDays;
    return 365;
}

function resolveFileStorageMode(fileUnified: unknown): StorageMode {
    if (fileUnified === undefined) return "full";
    if (typeof fileUnified !== "string") throw invalidFileStorageModeError(fileUnified);
    const file = fileUnified.trim().toLowerCase();
    if (file === "full" || file === "sqlite") return "full";
    if (file === "shadow") return "shadow";
    if (file) throw retiredStorageModeError(file, "storage.unified");
    return "full";
}

export function resolveStorageMode(env: NodeJS.ProcessEnv = process.env, fileUnified?: unknown): StorageMode {
    const raw = env.BILI_STORAGE_UNIFIED?.trim().toLowerCase();
    if (raw) {
        if (raw === "full" || raw === "unified" || raw === "sqlite") return "full";
        if (raw === "1" || raw === "true" || raw === "shadow") return "shadow";
        throw retiredStorageModeError(raw, "BILI_STORAGE_UNIFIED");
    }
    return resolveFileStorageMode(fileUnified);
}

/** Whether the RAW unified selection is the pure-sqlite posture: the spelling
 *  is "sqlite" (either tier) or absent everywhere (the default flipped to
 *  pure-sqlite). Explicit "full"/"shadow" are not. This — not the resolved
 *  machine mode — decides the jsonWriter default, so `full` and `sqlite` stay
 *  distinct knobs even though both resolve to the same store machinery.
 *  (#9272: garbage and retired legacy spellings never reach a resolved lane —
 *  resolveStorageMode throws on them first.) */
export function unifiedSelectionIsSqlite(env: NodeJS.ProcessEnv = process.env, fileUnified?: unknown): boolean {
    const raw = env.BILI_STORAGE_UNIFIED?.trim().toLowerCase();
    if (raw) return raw === "sqlite";
    if (fileUnified === undefined) return true;
    if (typeof fileUnified !== "string") throw invalidFileStorageModeError(fileUnified);
    const file = fileUnified.trim().toLowerCase();
    return file === "" || file === "sqlite";
}

/** Phase 3 JSON-envelope switch (#2960), tri-state: was the JSON envelope
 *  WRITER explicitly turned on or off? Env BILI_STORAGE_JSON_WRITER
 *  (0/false/off = off; 1/true/on = on) wins over the config-file
 *  `storage.jsonWriter` value (strict "off"/"on" spellings); absent or garbage
 *  = unset, so the unified selection decides the default. */
export function resolveJsonWriterChoice(env: NodeJS.ProcessEnv = process.env, fileValue?: string): "on" | "off" | "unset" {
    const raw = env.BILI_STORAGE_JSON_WRITER?.trim().toLowerCase();
    if (raw === "0" || raw === "false" || raw === "off") return "off";
    if (raw === "1" || raw === "true" || raw === "on") return "on";
    const file = fileValue?.trim().toLowerCase();
    if (file === "off") return "off";
    if (file === "on") return "on";
    return "unset";
}

/** Effective JSON-writer-off decision. Pure-sqlite selections (spelling
 *  "sqlite" or absent) DEFAULT to off — the SQLite index is the only
 *  persistent copy (reads were already unified-first since #2671; boot
 *  enumerates the index union since #2992). Explicit "full" keeps the
 *  historical #3818 dual-write default. An explicit on/off at either tier
 *  overrides the default. Only honored when the effective mode is full on the
 *  sqlite backend — under shadow the JSON file remains the sole source
 *  of truth, and the persist constructor ignores a requested off with a
 *  one-time warning. Rollback: storage.jsonWriter=on or
 *  BILI_STORAGE_JSON_WRITER=1 (index-only sessions keep loading via the boot
 *  union, and replicas/restore re-materialize envelopes). */
export function effectiveJsonWriterOff(env: NodeJS.ProcessEnv = process.env, fileValue?: string, fileUnified?: unknown): boolean {
    const choice = resolveJsonWriterChoice(env, fileValue);
    if (choice !== "unset") return choice === "off";
    return unifiedSelectionIsSqlite(env, fileUnified);
}

/** Was off REQUESTED explicitly (env spelling or file "off")? Used by the
 *  persist constructor to warn once when the request cannot take effect
 *  (shadow/network backend), distinguishing it from the
 *  pure-sqlite default being in effect. */
export function jsonWriterOffRequested(env: NodeJS.ProcessEnv = process.env, fileValue?: string): boolean {
    return resolveJsonWriterChoice(env, fileValue) === "off";
}

/** Snapshot-render SHADOW observability switch (#3756 follow-up): compute the
 *  snapshot view on every armed proxy turn WITHOUT using it (outbound bytes
 *  stay the legacy path), classify the diff against what was actually sent,
 *  and record per-session counters surfaced by the web panel + the
 *  `snapshot-shadow` diagnostics topic. This is how the fleet proves the
 *  render engine healthy BEFORE the rollout flip — the same dry-run-then-flip
 *  discipline storage used (#2815 shadow → #3818 full default).
 *  Env BILI_SNAPSHOT_SHADOW (0/false/off = off; 1/true/on = on) wins over the
 *  config-file `snapshot.shadow` boolean; absent everywhere = ON (the render
 *  lane itself stays rollout-gated at 0%, so the shadow lane is pure
 *  observation). Garbage spellings fall through to the file/default tier.
 *  Pure: env + file value in, decision out (never throws). */
export function resolveSnapshotShadow(env: NodeJS.ProcessEnv = process.env, fileShadow?: boolean): boolean {
    const raw = env.BILI_SNAPSHOT_SHADOW?.trim().toLowerCase();
    if (raw === "1" || raw === "true" || raw === "on") return true;
    if (raw === "0" || raw === "false" || raw === "off") return false;
    return typeof fileShadow === "boolean" ? fileShadow : true;
}

/** SQLite engine self-download switch (#2833): env BILI_SQLITE_AUTO_DOWNLOAD
 *  (1/true vs 0/false, strict) wins over config-file `storage.sqliteAutoDownload`
 *  (strict boolean); absent = true (enabled). Garbage env values fall through to
 *  the file/default tier rather than silently disabling the download. Pure:
 *  env + file value in, decision out (never throws). */
export function resolveSqliteAutoDownload(env: NodeJS.ProcessEnv = process.env, fileValue?: boolean): boolean {
    const raw = env.BILI_SQLITE_AUTO_DOWNLOAD?.trim().toLowerCase();
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
    return typeof fileValue === "boolean" ? fileValue : true;
}

/** #3250 WAL reclamation cap in bytes. Env
 *  BILI_STORAGE_WAL_JOURNAL_SIZE_LIMIT_BYTES (positive integer) wins over the
 *  config-file `storage.walJournalSizeLimitBytes`; a garbage/non-positive env
 *  value falls through to the file/default tier (same discipline as
 *  resolveSqliteAutoDownload — never crash boot on a typo'd knob). Pure:
 *  env + file value in, bytes out (never throws). */
export function resolveStorageWalJournalSizeLimit(env: NodeJS.ProcessEnv = process.env, fileValue?: number): number {
    const raw = env.BILI_STORAGE_WAL_JOURNAL_SIZE_LIMIT_BYTES?.trim();
    if (raw) {
        const n = Number(raw);
        if (Number.isInteger(n) && n > 0) return n;
    }
    if (typeof fileValue === "number" && Number.isInteger(fileValue) && fileValue > 0) return fileValue;
    return WAL_JOURNAL_SIZE_LIMIT;
}

