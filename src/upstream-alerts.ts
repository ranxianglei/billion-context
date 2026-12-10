import { isLoopbackConnectFailure } from "./fetch-util.js";
/** Upstream connection alert table (#1682).
 *
 *  A transport failure on the model-request path was previously observable
 *  only in log lines (the #1666 dead-end: user had to find and decode
 *  UND_ERR_CONNECT_TIMEOUT themselves). This module keeps a bounded,
 *  in-memory table of ACTIVE "cannot reach host" alerts, derived purely from
 *  request outcomes — no persistence, no config surface, no wire impact:
 *  process restart drops it, which is correct because it is a snapshot of
 *  NOW, not history.
 *
 *  The web UI renders whatever is here as a global banner via the existing
 *  /__bili/overview poll; nothing else consumes this table. */

import { log as loggerLog } from "./logger.js";
import { classifyUpstreamFailure, hintWithSkippedProxy, redactedSkippedProxy, skippedProxySuffix, type SkippedProxyInfo, type UpstreamFailureKind } from "./upstream-fail.js";
import { maskHostPortForLog } from "./log-mask.js";

export interface UpstreamAlert {
    kind: UpstreamFailureKind;
    /** Host[:port] the failing requests targeted — raw, because the overview
     *  endpoint that exposes this table is loopback-gated. */
    host: string;
    hint: string;
    firstSeen: number;
    lastSeen: number;
    count: number;
    /** #2809: set when the failing path ran default-direct while a proxy was
     *  available. The banner renders a LOCALIZED note from these structured
     *  fields (the client's i18n catalog owns the wording; `hint` above is
     *  the full English string for JSON consumers). Redacted. */
    skippedProxy?: string;
    skippedSource?: string;
    /** #5146: errno captured at failure time (e.g. ECONNREFUSED) — surfaces in the
     *  /__bili/upstreams report so the DSH banner can show WHY. */
    code?: string;
}

/** v1 scope (#1682): only "fundamentally cannot connect" transport failures.
 *  - client-abort: the downstream client went away — not a bili-side problem;
 *  - upstream-timeout: fired AFTER connect (headers/body idle budget) — the
 *    request may have reached the upstream, so "cannot reach" would be a lie;
 *  - unknown: unclassified — better silent than a misleading red banner. */
// Exported so the taxonomy coverage gate (tests) can assert every connect-
// stage errno lands in an alertable kind — the #2465 failure mode was exactly
// a code missing from BOTH this set and the fail-fast set at once. (#5663)
export const ALERT_KINDS: ReadonlySet<UpstreamFailureKind> = new Set([
    "connect-timeout",
    "upstream-unreachable",
    "connect-refused",
    "proxy-reset",
    "upstream-reset",
    "dns",
    "tls",
]);

const MAX_ALERTS = 32;

/** #5572: an alert row is a snapshot of NOW (#1682), so it dies when its host stops
 *  being hit-and-failing. A single stray failure against a provider that then stops
 *  being requested — a loopback shim that rebound to a fresh ephemeral port after a
 *  plugin reload, or a user-configured endpoint whose session switched models away —
 *  otherwise pins the banner forever: the dead port can never succeed again, so
 *  clearUpstreamAlertsForHost — the only other removal path — can never fire for it.
 *  Circuit half-open probes are request-driven (consulted per-request, no background
 *  timer), so an unreferenced host gets neither fresh failures nor probes. Expire rows
 *  older than this since their LAST failure; a host still actively failing refreshes
 *  lastSeen on every failing request and stays visible while genuinely down. */
const ALERT_STALE_MS = 5 * 60_000;

let alerts = new Map<string, UpstreamAlert>();

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

function keyFor(kind: UpstreamFailureKind, host: string): string {
    return kind + "\u0000" + host;
}

/** #5572: drop rows whose last failure predates `now - ALERT_STALE_MS`. Called lazily
 *  from the two read projections; sweeping ≤MAX_ALERTS entries per read is negligible.
 *  Deleting the current entry mid-iteration is defined behavior for a Map iterator. */
function pruneStaleAlerts(now: number): void {
    if (alerts.size === 0) return;
    const cutoff = now - ALERT_STALE_MS;
    for (const [key, a] of alerts) {
        if (a.lastSeen < cutoff) alerts.delete(key);
    }
}

/** #5146: pull the errno off a Node error or its cause (ECONNREFUSED, ENOTFOUND, …) so the
 *  /__bili/upstreams report can show WHY beyond the classified kind. undefined for non-errors. */
function errnoCode(error: unknown): string | undefined {
    for (let depth = 0; typeof error === "object" && error !== null && depth < 8; depth++) {
        const current = error as { code?: unknown; cause?: unknown };
        if (typeof current.code === "string" && current.code.length > 0) return current.code;
        error = current.cause;
    }
    return undefined;
}

/** Record one failed model request. Dedup key (kind, host): repeats refresh
 *  lastSeen/count only. Non-alert kinds are ignored entirely. `skipped` (#2809)
 *  rides along so the banner can name the proxy default-direct mode skipped. */
export function recordUpstreamAlert(url: string, error: unknown, viaProxy: boolean, skipped?: SkippedProxyInfo): void {
    const kind = classifyUpstreamFailure(error, { viaProxy });
    if (!ALERT_KINDS.has(kind)) return;
    const host = hostOf(url);
    const now = Date.now();
    const code = errnoCode(error);
    const key = keyFor(kind, host);
    const skippedFields = skipped ? { skippedProxy: redactedSkippedProxy(skipped), skippedSource: skipped.source } : {};
    const hint = hintWithSkippedProxy(kind, skipped);
    const existing = alerts.get(key);
    if (existing) {
        existing.lastSeen = now;
        existing.count += 1;
        existing.hint = hint;
        if (code !== undefined) existing.code = code;
        delete existing.skippedProxy;
        delete existing.skippedSource;
        Object.assign(existing, skippedFields);
        return;
    }
    if (alerts.size >= MAX_ALERTS) {
        let oldestKey: string | undefined;
        let oldestAt = Infinity;
        for (const [k, a] of alerts) {
            if (a.lastSeen < oldestAt) {
                oldestAt = a.lastSeen;
                oldestKey = k;
            }
        }
        if (oldestKey !== undefined) alerts.delete(oldestKey);
    }
    alerts.set(key, { kind, host, hint, firstSeen: now, lastSeen: now, count: 1, ...(code !== undefined ? { code } : {}), ...skippedFields });
}

/** Any resolved response to this host proves the path works again — clear ALL
 *  of its active alerts, every kind (one success disproves "unreachable"). */
export function clearUpstreamAlertsForHost(url: string): void {
    const host = hostOf(url);
    for (const [key, a] of alerts) {
        if (a.host === host) alerts.delete(key);
    }
}

/** Active alerts, most recently seen first. Always a fresh array. Prunes rows that
 *  stopped refreshing past ALERT_STALE_MS before projecting (#5572). */
export function getUpstreamAlerts(now: number = Date.now()): UpstreamAlert[] {
    pruneStaleAlerts(now);
    return [...alerts.values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

export function _resetUpstreamAlertsForTest(): void {
    alerts = new Map();
}

// ── Upstream failure circuit breaker (#3148) ──────────────────────────────
//
// The alert table above tells the WEB UI "host unreachable"; the breaker stops
// bili from AMPLIFYING the outage itself. A host-driven retry loop (dsh
// re-enters the turn after every 502) used to burn one full cold send plus the
// whole in-request retry ladder per round against a dead endpoint (observed:
// 19 rounds × 260KiB at ~12s cadence after the user's local gateway went
// down). After CIRCUIT_OPEN_AFTER consecutive FINAL pre-response failures for
// a host, further requests fail fast — zero bytes sent — with an actionable
// error naming the last failure and the next probe time. One half-open probe
// runs every CIRCUIT_PROBE_COOLDOWN_MS and closes the circuit on success
// (any resolved response, mirroring clearUpstreamAlertsForHost).
//
// Symmetric to the compress-loop breaker (stream.ts: 3 strikes, decay-based
// disarm) — deliberately NO config surface yet; knobs are owner-gated (#3148).

interface UpstreamCircuitFailure {
    viaProxy?: boolean;
    kind: string;
    detail: string;
    at: number;
    /** #5146: errno at failure time for the /__bili/upstreams report. */
    code?: string;
}

interface UpstreamCircuit {
    host: string;
    /** Consecutive FINAL pre-response failures (resets on any resolved response). */
    consecutiveFailures: number;
    openedAt: number | null;
    nextProbeAt: number | null;
    lastFailure: UpstreamCircuitFailure | null;
    /** #8173: redacted proxy that was skipped on the failures behind this
     *  circuit (upstreamProxyMode unset → default direct) — so the actionable
     *  "which proxy could have reached it" hint survives the circuit-open window,
     *  where the per-failure hint no longer reaches clients. Redacted form, same
     *  as UpstreamAlert.skippedProxy. Cleared when a failure goes via a proxy —
     *  then the lane is no longer default-direct and the hint would lie. */
    skippedProxy?: string;
    skippedSource?: string;
}

const CIRCUIT_OPEN_AFTER = 3;
let circuitProbeCooldownMs = 60_000;
const MAX_CIRCUITS = 32;

interface CircuitEntry {
    state: UpstreamCircuit;
    /** True while the single half-open probe is in flight — concurrent
     *  requests fail fast instead of stacking parallel probes. The slot is a
     *  lease that lapses one cooldown after probeAt: a claimant can be answered
     *  locally (e.g. by the #4204 429 hold) and never settle it. */
    probeInFlight: boolean;
    probeAt: number;
    /** #4254: timestamp of the last emitted per-request fail-fast [warn], used by
     *  noteCircuitFailFastLog to bound the OPEN-state log storm to one line/window. */
    lastFailFastLogAt: number;
}

let circuits = new Map<string, CircuitEntry>();

function blockReasonText(c: UpstreamCircuit, now: number): string {
    const lf = c.lastFailure
        ? ` · last failure ${c.lastFailure.kind}${c.lastFailure.detail ? ` (${c.lastFailure.detail})` : ""} @ ${new Date(c.lastFailure.at).toISOString()}`
        : "";
    const waitS = Math.max(0, Math.ceil(((c.nextProbeAt ?? now) - now) / 1000));
    // #4254: the host follows the SAME masking rule as the embedded last-failure
    // detail (both non-public → <private-host>), so one free-text message never
    // mixes a raw "127.0.0.1:7864" next to a masked <private-host>. The actionable
    // endpoint still reaches clients via the structured upstreamFailure.host field.
    // #8173: append the skipped-proxy suffix when one is recorded — the
    // fail-fast reason is the ONLY text that reaches the client while the
    // circuit is open, so the actionable hint must ride along with it.
    return `${maskHostPortForLog(c.host)}: ${c.consecutiveFailures} consecutive pre-response failures since ${new Date(c.openedAt ?? now).toISOString()}${lf}; next probe ${new Date(c.nextProbeAt ?? now).toISOString()} (~${waitS}s) — endpoint unreachable, stop resending full context${skippedProxySuffix(c.skippedProxy !== undefined ? { proxy: c.skippedProxy, source: c.skippedSource ?? "auto" } : undefined)}`;
}

/** Consult before sending to `url`. Returns undefined when the request may
 *  proceed (possibly AS the single half-open probe), or a human-readable
 *  reason when it must fail fast without contacting the endpoint. */
export function upstreamCircuitBlockReason(url: string, now: number = Date.now()): string | undefined {
    const entry = circuits.get(hostOf(url));
    if (!entry || entry.state.openedAt === null) return undefined;
    const c = entry.state;
    if (c.lastFailure && !c.lastFailure.viaProxy && isLoopbackConnectFailure(url, c.lastFailure.kind)) return undefined;
    if (now < (c.nextProbeAt ?? 0)) return blockReasonText(c, now);
    // Lease, not lock (see CircuitEntry.probeInFlight).
    if (entry.probeInFlight && now - entry.probeAt < circuitProbeCooldownMs) return blockReasonText(c, now);
    entry.probeInFlight = true;
    entry.probeAt = now;
    return undefined;
}

/** #3776 sub-defect 3: the kind of the last failure that opened a host's
 *  circuit, so the egress can surface WHY requests are failing fast (the same
 *  kind the user must fix). undefined when no open circuit / no recorded failure. */
export function upstreamCircuitLastFailureKind(url: string): string | undefined {
    const entry = circuits.get(hostOf(url));
    if (!entry || entry.state.openedAt === null) return undefined;
    return entry.state.lastFailure?.kind;
}

/** #8173: the redacted skipped proxy recorded while a host's circuit is open
 *  (undefined when closed or none recorded) — feeds the fail-fast egress hint so
 *  the actionable "which proxy was skipped" survives the circuit-open window,
 *  where the per-failure hint no longer reaches clients. */
export function upstreamCircuitSkippedProxy(url: string): SkippedProxyInfo | undefined {
    const entry = circuits.get(hostOf(url));
    if (!entry || entry.state.openedAt === null) return undefined;
    const c = entry.state;
    return c.skippedProxy !== undefined ? { proxy: c.skippedProxy, source: c.skippedSource ?? "auto" } : undefined;
}

// #4254: while a circuit stays OPEN, every blocked request would otherwise re-log
// the full errno/url/hint pair. Cap the per-request fail-fast [warn] at one line
// per window per host; state flips (OPEN/CLOSED/probe, logged at their own sites)
// stay visible, so the outage signal survives without re-amplifying the storm.
const FAIL_FAST_LOG_INTERVAL_MS = 60_000;

/** Returns true when the caller should emit the per-request fail-fast [warn] for
 *  `url` now (at most once per window per open host), false when it was already
 *  logged recently and this request's copy can stay silent. */
export function noteCircuitFailFastLog(url: string, now: number = Date.now()): boolean {
    const entry = circuits.get(hostOf(url));
    if (!entry || entry.state.openedAt === null) return true;
    if (now - entry.lastFailFastLogAt >= FAIL_FAST_LOG_INTERVAL_MS) {
        entry.lastFailFastLogAt = now;
        return true;
    }
    return false;
}

/** #4254: seconds until the next half-open probe for an OPEN circuit (undefined
 *  when closed / no scheduled probe) — feeds the egress Retry-After header so
 *  compliant hosts back off instead of resending full context. */
export function upstreamCircuitRetryAfterSeconds(url: string, now: number = Date.now()): number | undefined {
    const entry = circuits.get(hostOf(url));
    if (!entry || entry.state.openedAt === null) return undefined;
    const np = entry.state.nextProbeAt;
    if (np === null) return undefined;
    return Math.max(0, Math.ceil((np - now) / 1000));
}

/** #4254: truncate to `max` chars WITHOUT cutting inside a token — back off to the
 *  last whitespace before the cap so a pasted diagnostic never ends mid-word
 *  ("hint=TCP re…"). Falls back to a hard cut when there is no boundary in range. */
function truncateAtBoundary(s: string | undefined, max: number): string {
    if (!s) return "";
    if (s.length <= max) return s;
    const head = s.slice(0, max);
    const lastSpace = head.lastIndexOf(" ");
    return `${lastSpace > 0 ? head.slice(0, lastSpace) : head}…`;
}

/** Record one FINAL pre-response transport failure (the error escaped the
 *  in-request retry ladder). Same discipline as ALERT_KINDS: client aborts,
 *  post-connect timeouts and HTTP verdicts never COUNT toward opening — only
 *  "cannot reach" failures open the circuit. `detail` (already formatted by
 *  the caller) rides along so fail-fast errors stay actionable. While the
 *  circuit is OPEN this call is the half-open probe finishing without a
 *  response: the single-flight slot is released for ANY kind — an uncounted
 *  result (timeout/abort/unknown) proves neither liveness nor death, but
 *  holding the slot would pin the circuit open until process restart.
 *  `skipped` (#8173) is the auto-detected proxy that a default-direct failure
 *  skipped; it is stored REDACTED on the circuit so the fail-fast surfaces can
 *  name it while open, and is dropped whenever a failure goes via a proxy. */
export function recordUpstreamCircuitFailure(url: string, error: unknown, viaProxy: boolean, detail?: string, skipped?: SkippedProxyInfo): void {
    const kind = classifyUpstreamFailure(error, { viaProxy });
    const host = hostOf(url);
    const now = Date.now();
    const code = errnoCode(error);
    let entry = circuits.get(host);
    if (!entry) {
        if (!ALERT_KINDS.has(kind)) return;
        if (circuits.size >= MAX_CIRCUITS) {
            let oldestKey: string | undefined;
            let oldestAt = Infinity;
            for (const [k, e] of circuits) {
                const t = e.state.lastFailure?.at ?? e.state.openedAt ?? Infinity;
                if (t < oldestAt) {
                    oldestAt = t;
                    oldestKey = k;
                }
            }
            if (oldestKey !== undefined) circuits.delete(oldestKey);
        }
        entry = { state: { host, consecutiveFailures: 0, openedAt: null, nextProbeAt: null, lastFailure: null }, probeInFlight: false, probeAt: 0, lastFailFastLogAt: 0 };
        circuits.set(host, entry);
    }
    const c = entry.state;
    // #8173: keep the recorded skipped proxy in step with the lane — a
    // via-proxy failure means the mode moved off default-direct (the hint
    // would lie); a direct failure with a detected proxy refreshes it. A
    // direct failure with NO detected proxy keeps the last recorded one: the
    // machine's proxy is still the actionable lead.
    if (viaProxy) {
        delete c.skippedProxy;
        delete c.skippedSource;
    } else if (skipped) {
        c.skippedProxy = redactedSkippedProxy(skipped);
        c.skippedSource = skipped.source;
    }
    const shortDetail = truncateAtBoundary(detail, 240);
    if (c.openedAt !== null) {
        // Open: the half-open probe just finished without a response — release
        // the slot and re-arm the cooldown regardless of kind (see above).
        c.lastFailure = {
        kind, viaProxy, detail: shortDetail, at: now, ...(code !== undefined ? { code } : {}) };
        entry.probeInFlight = false;
        c.nextProbeAt = now + circuitProbeCooldownMs;
        loggerLog("warn", `[acp-proxy] upstream circuit probe FAILED for ${host} (${kind}) — re-armed until ${new Date(c.nextProbeAt).toISOString()} (#3148)`);
        return;
    }
    if (!ALERT_KINDS.has(kind)) return;
    c.lastFailure = {
        kind, viaProxy, detail: shortDetail, at: now, ...(code !== undefined ? { code } : {}) };
    c.consecutiveFailures += 1;
    if (c.consecutiveFailures >= CIRCUIT_OPEN_AFTER) {
        c.openedAt = now;
        c.nextProbeAt = now + circuitProbeCooldownMs;
        loggerLog("warn", `[acp-proxy] upstream circuit OPEN for ${host} after ${c.consecutiveFailures} consecutive pre-response failures (last: ${kind}) — requests to this host fail fast until a probe succeeds (next probe ${new Date(c.nextProbeAt).toISOString()}) (#3148)`);
    }
}

/** Any resolved response proves the path works again — close the circuit. */
export function recordUpstreamCircuitSuccess(url: string): void {
    const entry = circuits.get(hostOf(url));
    if (!entry) return;
    if (entry.state.openedAt !== null) {
        loggerLog("info", `[acp-proxy] upstream circuit CLOSED for ${entry.state.host} — a response arrived from the endpoint; normal retry ladder resumes (#3148)`);
    }
    circuits.delete(entry.state.host);
}

/** #6026: an OPEN circuit whose last scheduled probe lies more than
 *  ALERT_STALE_MS in the past — with no newer failure since — is history, not
 *  NOW, for REPORTING purposes only. Probes are request-driven (no background
 *  timer), so once traffic to the host stops, nextProbeAt freezes and the entry
 *  would otherwise pin every status surface forever — its only removal path is
 *  a resolved response, which an on-demand local model may never send again.
 *  The same window as the alert TTL so both tables age out together and the
 *  banner source drains as one unit. Deliberately report-only: the entry stays
 *  in the map and upstreamCircuitBlockReason keeps consulting it, so fail-fast
 *  and the half-open probe slot behave exactly as before. */
function isOpenCircuitStale(e: CircuitEntry, now: number): boolean {
    const c = e.state;
    if (c.openedAt === null) return false;
    const anchor = c.nextProbeAt ?? c.lastFailure?.at ?? c.openedAt;
    return now - anchor > ALERT_STALE_MS;
}

/** Open circuits for status surfaces (acp_status / web UI), newest first.
 *  Closed hosts keep no entry; stale idle circuits are excluded (#6026). */
export function getOpenUpstreamCircuits(now: number = Date.now()): UpstreamCircuit[] {
    return [...circuits.values()]
        .filter((e) => e.state.openedAt !== null && !isOpenCircuitStale(e, now))
        .map((e) => ({ ...e.state }))
        .sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0));
}

// #5146: the read contract behind GET /__bili/upstreams — the loopback-gated
// surface DSH's frame-level banner polls (contract settled in #4254; that PR's
// landing of this half was dropped when it closed unmerged, which is exactly
// why the shipped banner polled a route that never existed). bili is a
// transparent pipe, so this reports per HOST (the only identity it knows),
// never per conversation; DSH filters that down to the hosts its own
// conversations point at. Merges the two existing tables into one stable
// shape: the open circuit is the authoritative "currently down" signal
// (fail-fast stops minting new alerts once open), while the alert rows carry
// the actionable hint and cover the pre-circuit window. An idle open circuit —
// last scheduled probe more than ALERT_STALE_MS in the past with no newer
// failure — is excluded from this projection like any stale alert row (#6026).

export interface UpstreamHealthEntry {
    /** Host[:port] the failing traffic targeted — raw (endpoint is loopback-gated). */
    host: string;
    port: number | null;
    /** Primary failure kind: the circuit's last failure when open, else the most
     *  recently seen alert for the host. */
    kind: string;
    /** errno captured at failure time (ECONNREFUSED, …) when available. */
    code?: string;
    /** Actionable hint (most recent alert of the primary kind, else circuit detail). */
    hint?: string;
    /** Observed failure count — circuit strikes when open, else summed alert counts. */
    count: number;
    firstSeen: number;
    lastSeen: number;
    /** Present only while a circuit is OPEN; null in the alert-only window. */
    circuit: { state: "open"; nextProbeInMs: number } | null;
}

export interface UpstreamHealthReport {
    upstreams: UpstreamHealthEntry[];
}

export function getUpstreamHealthReport(now: number = Date.now()): UpstreamHealthReport {
    pruneStaleAlerts(now);
    interface Acc {
        alerts: UpstreamAlert[];
        circuit: UpstreamCircuit | null;
    }
    const byHost = new Map<string, Acc>();
    const touch = (host: string): Acc => {
        let acc = byHost.get(host);
        if (!acc) {
            acc = { alerts: [], circuit: null };
            byHost.set(host, acc);
        }
        return acc;
    };
    for (const a of alerts.values()) touch(a.host).alerts.push(a);
    for (const e of circuits.values()) {
        // #6026: report-only staleness filter — see isOpenCircuitStale.
        if (e.state.openedAt !== null && !isOpenCircuitStale(e, now)) touch(e.state.host).circuit = e.state;
    }
    const upstreams: UpstreamHealthEntry[] = [];
    for (const [host, { alerts: hostAlerts, circuit }] of byHost.entries()) {
        const latest = hostAlerts.length > 0 ? hostAlerts.reduce((m, a) => (a.lastSeen > m.lastSeen ? a : m)) : undefined;
        const kind = circuit?.lastFailure?.kind ?? latest?.kind ?? "unknown";
        const code = circuit?.lastFailure?.code ?? latest?.code;
        // #8173: while the circuit is open the per-failure hint no longer
        // reaches clients — if the circuit recorded a skipped proxy, make sure
        // the actionable suffix survives in the report hint. The alert hint may
        // already carry it (recorded via hintWithSkippedProxy) — never
        // double-append.
        let hint = latest?.hint ?? circuit?.lastFailure?.detail;
        if (circuit?.skippedProxy !== undefined) {
            const suffix = skippedProxySuffix({ proxy: circuit.skippedProxy, source: circuit.skippedSource ?? "auto" });
            if (!hint) hint = suffix.slice(2);
            else if (!hint.endsWith(suffix)) hint += suffix;
        }
        const count = circuit ? circuit.consecutiveFailures : hostAlerts.reduce((s, a) => s + a.count, 0);
        const beginTimes = [...hostAlerts.map((a) => a.firstSeen), ...(circuit ? [circuit.openedAt ?? now] : [])];
        const endTimes = [...hostAlerts.map((a) => a.lastSeen), ...(circuit ? [circuit.lastFailure?.at ?? now] : [])];
        let port: number | null = null;
        const colon = host.lastIndexOf(":");
        if (colon >= 0) {
            const p = Number(host.slice(colon + 1));
            if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
        }
        upstreams.push({
            host,
            port,
            kind,
            ...(code !== undefined ? { code } : {}),
            ...(hint !== undefined ? { hint } : {}),
            count,
            firstSeen: Math.min(...beginTimes),
            lastSeen: Math.max(...endTimes),
            circuit: circuit ? { state: "open", nextProbeInMs: Math.max(0, (circuit.nextProbeAt ?? now) - now) } : null,
        });
    }
    upstreams.sort((a, b) => b.lastSeen - a.lastSeen);
    return { upstreams };
}

export function _resetUpstreamCircuitsForTest(): void {
    circuits = new Map();
    circuitProbeCooldownMs = 60_000;
}

export function _setCircuitCooldownForTest(ms: number): void {
    circuitProbeCooldownMs = ms;
}
