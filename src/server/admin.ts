import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { CompressionCore, Config } from "acp-kernel";
import { APIG_RESIGN_SCHEME, KNOWN_SIGNATURE_SCHEMES, readPendingRefusals, unresolvedRefusals } from "../apig-resign.js";
import { handleAcpCache, readKeySwitchStats, readModelSwitchStats, readProjSwitchStats, readPromptSwitchStats } from "../cache-ledger.js";
import type { ProxyOptions } from "../config.js";
import { loadConfigFile, loadNamedProviders, loadOptions, loadRoutes, resolveResignSettings } from "../config.js";
import { resetEgressModuleCache } from "../egress-transforms.js";
import { applyCompressSettings, listResolvedPacks, resolveCompressSurfaceDetailed } from "../compress-settings.js";
import { clearConflictEvents, summarizeConflicts } from "../conflict-watch.js";
import { cannotResolveTarget, getAdvisoryState } from "../advisory.js";
import { getResolverWedgeState } from "../resolver-wedge.js";
import { detectCostAdvisories } from "../plugin-advisory.js";
import { fetchWithTimeout } from "../fetch-util.js";
import { log as loggerLog, getLogPath, logRetentionStatus } from "../logger.js";
import { logGenerations } from "../log-retention.js";
import { getBlindTunnelStats } from "../mitm.js";
import { handlePluginAttribution, handlePluginCompact, handlePluginFork, handlePluginManifest, handlePluginRegister, handlePluginRuntimeInfo, handlePluginSessionName, handlePluginSnapshot, handlePluginStatus, handlePluginTool } from "../plugin.js";
import { parseAgentProviderReport, recordAgentProviders, agentProviderRecipes, sanitizeAgentProviderField } from "../agent-providers.js";
import { configDir, defaultLogFile } from "../paths.js";
import { getUpdateVisibility, updateBannerPayload } from "../update-notes.js";
import { clearPinAction, installVersionAction, pinCurrentAction, triggerManualCheck, updateActionsAvailable, updateStateSnapshot } from "./update-actions.js";
import { getUnrecognizedPathStats } from "./observability.js";
import { getStore } from "../persist.js";
import { EGRESS_LAST_ANCHOR_KEY } from "./egress-incremental.js";
import { readSessionGateFlag, validGateSessionId, writeSessionGateFlag } from "./dsh-session-gate-store.js";
import { BodyTooLargeError, headerValue, readBody } from "../server.js";
import { dismissHostPlugin, visibleHostPluginNotices } from "../host-plugin-notice.js";
import { dismissUpgradeNotice } from "../pck-notice.js";
import { mergedNotices, localDismissKey, localDismissMode, markInstanceDismissal } from "../announcements.js";
import { remoteAnnouncementPayloads, remoteDismissKey, remoteDismissMode } from "../remote-notices.js";
import { listSessions, memoryReport, peekSession, splitSessionWarnings, totalInFlight } from "../session.js";
import { BILI_TUNNEL_HEADER } from "../tunnel-guard.js";
import { isLoopbackAddress } from "../util.js";
import { clearUpstreamAlertsForHost, getUpstreamAlerts, getUpstreamHealthReport } from "../upstream-alerts.js";
import { pckAblations } from "../pck-probe.js";
import { formatUpstreamError, getUpstreamConnectionStatus, proxyDispatcher, recordUpstreamConnection, resetProxyCache, resolveProxyDecision } from "../upstream-proxy.js";
import { detectStaleInstall, getLastInstall } from "../update.js";
import { getPlannedUpgrade, getUpdatePolicyState } from "../update-policy.js";
import { PACKAGE_NAME, VERSION, BUILD_COMMIT } from "../version.js";
import { buildBlockContent, buildEgressFlowOp, buildEgressFlowPage, buildEgressFlowPageBefore, buildMessageContent, buildOverview, buildSessionDetail, buildSessionList, buildSessionPage, buildSessionTree, handleConfigGet, handleConfigPut, handlePackTemplatesGet, handleSummaryCredentialPut, handlePricingGet, handleUserPackDelete, handleUserPackGet, handleUserPackPut, hiddenEmptyCount, renderUI, type BlockContentView } from "../web/index.js";
import { handleChangelogGet } from "../web/changelog.js";
import { kickBlogRefresh } from "../web/blog-refresh.js";
import { handleBlogAssetGet, handleBlogGet } from "../web/blogfeed.js";
import { buildSessionReportMd, buildSessionReportSvg } from "../web/report.js";
import { queryLogFiles } from "../web/logs-query.js";
import { buildDiagnostics } from "../web/diagnostics.js";
import { FAVICON_ICO_BASE64 } from "../web/favicon.js";
import { ackSplitBrainContest, storageStatusWire } from "../storage/runtime-status.js";
import { snapshotShadowStatusWire } from "../server/snapshot-render.js";
import { attributionStatusWire } from "./attribution-status.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readLogFileLines, readLogLines } from "../log-file-lines.js";

interface AdminCtx {
    opts: ProxyOptions;
    core: CompressionCore;
    config: Config;
    log: (level: string, msg: string) => void;
    instanceId: string;
    instanceStartedAt: number;
    proxyWatchers: Set<number>;
    initialWatcherPid: number | null;
    /** #3544: last-heartbeat timestamps for hb-opted watchers (optional —
     *  absent on contexts built before #3544). */
    watcherLastSeen?: Map<number, number>;
    /** #3544: triggers the server's graceful shutdown (stale-proxy rotation);
     *  optional — absent on contexts built before #3544. */
    requestShutdown?: (reason: string) => void;
    /** #18: true once graceful shutdown (SIGTERM/rotation) has begun — the
     *  watcher heartbeat route uses this to refuse + close keep-alive conns so
     *  a live watcher cannot pin server.close()'s drain. Optional — absent on
     *  contexts built before #18. */
    isShuttingDown?: () => boolean;
    /** #2941: false until startup registration (pointer + registry entry) has
     *  completed — the bind precedes it, so health must not claim readiness
     *  before discovery can find this instance. */
    bootReady: () => boolean;
}

// #9866: a pack belongs to the user dir only when its `file:` provenance IS
// exactly `<userDir>/<name>.json` (path-normalized, so Windows separators are
// handled and a sibling dir sharing a prefix cannot match).
export function isUserPackFile(name: string, source: string, userDir: string): boolean {
    if (!source.startsWith("file:")) return false;
    const expected = path.resolve(path.join(userDir, `${name}.json`));
    return path.resolve(source.slice("file:".length)) === expected;
}

// #1537: reduce a Host-header value or a URL hostname to its bare lowercase
// name — strip a trailing :port and the [..] brackets around an IPv6 literal.
// Returns undefined for empty/unparseable input. The admin-origin gate uses it
// to match on the hostname alone (see isTrustedAdminOrigin).
function normalizeAdminHostname(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const v = value.trim().toLowerCase();
    if (!v) return undefined;
    if (v.startsWith("[")) {
        const end = v.indexOf("]");
        if (end === -1) return undefined;
        return v.slice(1, end);
    }
    // Bare IPv6 literal (no brackets): more than one colon means there is no
    // host:port split to perform — return it untouched.
    if ((v.match(/:/g) ?? []).length > 1) return v;
    const idx = v.lastIndexOf(":");
    if (idx !== -1) return v.slice(0, idx);
    return v;
}

function isTrustedAdminOrigin(origin: string | undefined, host: string | undefined, trustedHostnames: Set<string>): boolean {
    // Host must name one of OUR loopback identities regardless of whether an
    // Origin header is present. A same-origin browser GET/fetch (the DNS
    // rebinding read path: evil.com → 127.0.0.1) often carries NO Origin
    // header, so gating on Origin alone would leave config reads exposed.
    // #1537: match on the bare hostname and IGNORE the port — an SSH forward
    // (ssh -L 18787:127.0.0.1:8787) legitimately presents a different local
    // port while still arriving from loopback. The anti-rebinding property is
    // preserved because an attacker's rebound domain (evil.com) can never equal
    // a loopback NAME; only the port is relaxed.
    const hn = normalizeAdminHostname(host);
    if (!hn || !trustedHostnames.has(hn)) return false;
    if (!origin) return true; // non-browser client (curl, CLI UI) on a trusted Host
    try {
        const parsed = new URL(origin);
        // #3513 (desktop variant): the dsh desktop Electron app renders its
        // settings pane from the custom scheme origin dsh-app://app, not an
        // http origin. Browsers set the Origin header themselves — page
        // content cannot forge it — and the dsh-app scheme exists only inside
        // the dsh Electron app (a registered custom protocol), so a website
        // can never produce a request whose Origin is dsh-app://. Accepting
        // that exact origin (scheme dsh-app, hostname "app") admits the
        // desktop embed probe without weakening the anti-rebinding property:
        // rebinding attacks arrive with http/https attacker hostnames and
        // still fail the hostname check below. Any other custom scheme or a
        // different dsh-app hostname stays rejected.
        if (parsed.protocol === "dsh-app:") {
            return normalizeAdminHostname(parsed.hostname) === "app";
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        const ohn = normalizeAdminHostname(parsed.hostname);
        return ohn !== undefined && trustedHostnames.has(ohn);
    } catch {
        return false;
    }
}

/** The set of hostnames we accept on management endpoints. DNS rebinding
 *  (attacker resolves evil.com → 127.0.0.1) can make a browser request carry
 *  Origin == Host == evil.com:port and still reach loopback; only pinning the
 *  Host to a loopback NAME defeats it. #1537: the port is deliberately NOT part
 *  of the identity — SSH port-forwarding (ssh -L <local>:127.0.0.1:<remote>)
 *  changes the local port while the connection still arrives from loopback, so
 *  matching the port would reject every forwarded session. Every previously
 *  accepted Host carried a loopback hostname, so dropping the port admits no
 *  non-loopback identity. */
/** #3248: the /__bili/ gate for surfaces handled OUTSIDE handleAdminRoute
 *  (the incremental turn endpoint re-enters the proxy pipeline from
 *  handle.ts, so it cannot ride handleAdminRoute's dispatch — but it must
 *  pass the exact same loopback + trusted-origin + anti-tunnel checks).
 *  Exported for handle.ts; returns an error string, or undefined when the
 *  request may proceed. */
export function adminGateDenial(req: http.IncomingMessage, bindHost: string): string | undefined {
    if (headerValue(req, BILI_TUNNEL_HEADER) !== undefined) {
        return "management endpoints are not reachable through the bili tunnel";
    }
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
        return `management endpoints are loopback-only; access denied for ${req.socket.remoteAddress ?? "unknown"}`;
    }
    if (!isTrustedAdminOrigin(req.headers.origin, req.headers.host, adminTrustedHostnames(bindHost))) {
        return "management request origin does not match the local bili UI";
    }
    return undefined;
}

function adminTrustedHostnames(bindHost: string): Set<string> {
    const names = ["localhost", "127.0.0.1", "::1"];
    const bound = normalizeAdminHostname(bindHost);
    if (bound && bound !== "0.0.0.0" && bound !== "::" && !names.includes(bound)) {
        names.push(bound);
    }
    return new Set(names);
}

/** #3343: the management-plane prefix test — the two internal prefixes the
 *  loopback + trusted-origin + anti-tunnel gate protects (handleAdminRoute).
 *  Shared with the incremental-lane marker divert in handle.ts, which must
 *  never accept these paths: a diverted turn re-enters the pipeline carrying
 *  the ORIGINAL request URL, so an unfiltered divert hands a non-loopback
 *  caller a request onto the management prefixes. */
export function isManagementPath(url: string | undefined): boolean {
    return url !== undefined && (url === "/__bili/" || url.startsWith("/__bili/") || url === "/__acp/" || url.startsWith("/__acp/"));
}

// #2170 split-session canary: one log line per conversation base per process.
const splitWarnedBases = new Set<string>();

/** The proxy an AUX (blind-tunnel) request would take (#1012's inherited tier
 *  included), reported on health so the launcher can hand a child process the
 *  egress the user gives every other shell command. Deliberately not the
 *  model-path decision: /__bili/upstream answers for opts.upstream, where the
 *  provider route and model fallback tiers outrank the env tier and
 *  `explicitDirect` can short-circuit — a different proxy for the same
 *  instance. No target: this answers "what would ANY host resolve to".
 *  Errors resolve to null rather than failing health, which every attacher and
 *  spawn-wait keys on. */
function auxProxyShot(opts: ProxyOptions): { proxy: string | null; source: string | null } {
    try {
        const decision = resolveProxyDecision(opts.routes, opts.proxy, undefined, opts.auxProxyFallback ?? opts.proxyFallback);
        return { proxy: decision.proxy ?? null, source: decision.source };
    } catch {
        return { proxy: null, source: null };
    }
}

export async function handleAdminRoute(req: http.IncomingMessage, res: http.ServerResponse, ctx: AdminCtx): Promise<void> {
    const { opts, core, config, log, instanceId, instanceStartedAt, proxyWatchers, initialWatcherPid, watcherLastSeen, isShuttingDown } = ctx;
    // SECURITY: the /__bili/ management endpoints (config read/write, reload,
    // session stats) are privileged — a remote caller who can reach them can
    // rewrite upstream routing to exfiltrate API keys (MITM). Restrict them
    // to loopback connections. The proxy default host is 127.0.0.1 (loopback
    // only), but a user can set --host 0.0.0.0 to share the proxy on a LAN —
    // in that case we still must NOT expose management to the LAN. Only the
    // proxy /bili/ and CONNECT (model traffic) endpoints remain open to all.
    // #1073/#3245: self-addressed absolute-form requests arrive already
    // rewritten to origin form by handle() (selfAddressedLocalPath), so the
    // gates below always judge a path, never a full URL.
    const isAdminPath = isManagementPath(req.url);
    // #409: management must never be reachable THROUGH the bili tunnel, not
    // even from a loopback client: the tunnel's inner connection originates
    // from the proxy itself, so the remoteAddress gate alone is satisfied and
    // a `--host 0.0.0.0` peer could otherwise PUT /__bili/config over the
    // tunnel. forward() stamps this marker on every /bili/ absolute-URL
    // forward; clients have no legitimate reason to send it, and a spoofed
    // value only locks the spoofer out of admin paths.
    if (isAdminPath && headerValue(req, BILI_TUNNEL_HEADER) !== undefined) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "management endpoints are not reachable through the bili tunnel" }));
        return;
    }
    if (isAdminPath && !isLoopbackAddress(req.socket.remoteAddress)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "management endpoints are loopback-only; access denied for " + (req.socket.remoteAddress ?? "unknown") }));
        return;
    }
    // localPort, not opts.port: when listening on port 0 (dynamic assignment,
    // programmatic embedding, tests) the real port differs from opts.port and
    // pinning to the configured value would 403 every admin request.
    if (isAdminPath && !isTrustedAdminOrigin(req.headers.origin, req.headers.host, adminTrustedHostnames(opts.host))) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "management request origin does not match the local bili UI" }));
        return;
    }
    if (req.method === "GET" && req.url === "/__bili/stats") return sendStats(res);
    if (req.method === "GET" && req.url?.startsWith("/__bili/cache-report")) return sendCacheReport(res, req.url);
    if (req.method === "GET" && req.url?.startsWith("/__bili/session-report")) return sendSessionReport(res, req.url);
    if (req.method === "GET" && req.url === "/__bili/status") return sendStatus(res, opts, typeof req.headers.host === "string" ? req.headers.host : undefined);
    if (req.method === "GET" && req.url === "/__bili/resign") return sendResignStatus(res);
    if (req.method === "GET" && req.url === "/__bili/overview") return sendOverview(res, opts, typeof req.headers.host === "string" ? req.headers.host : undefined);
    // #5146: per-host upstream health (alerts + open circuits) for DSH's frame-level
    // banner — loopback-gated like every other /__bili/* route above. The DSH
    // renderer polls this CROSS-ORIGIN from its own web port, so echo the
    // requesting origin as ACAO exactly like the /__bili/ shell and
    // /__bili/plugin/status do: only origins the trusted-origin gate admitted
    // reach this line, and the payload is a bounded in-memory snapshot.
    if (req.method === "GET" && req.url === "/__bili/upstreams") {
        const reqOrigin = req.headers.origin;
        const headers: Record<string, string> = { "content-type": "application/json" };
        // #8791: echo the admitted Origin when present; an Origin-less request
        // (same-site cross-port browser probes — Chromium/Brave omit the
        // header there — and curl/health clients) falls back to "*", which
        // non-browser clients ignore. The loopback + Host + anti-tunnel gate
        // above already admitted this caller, so "*" withholds nothing.
        if (typeof reqOrigin === "string" && reqOrigin.length > 0) headers["access-control-allow-origin"] = reqOrigin;
        else headers["access-control-allow-origin"] = "*";
        res.writeHead(200, headers);
        res.end(JSON.stringify(getUpstreamHealthReport()));
        return;
    }
    if (req.method === "GET" && (req.url === "/__bili/sessions" || req.url?.startsWith("/__bili/sessions?"))) return sendWebSessions(res, req);
    if (req.method === "GET" && req.url?.startsWith("/__bili/logs")) return sendWebLogs(res, req);
    if (req.method === "GET" && req.url?.startsWith("/__bili/diagnostics")) return await sendDiagnostics(res, req.url);
    if (req.method === "GET" && req.url?.startsWith("/__bili/sessions/") && req.url.endsWith("/detail")) return sendWebSessionDetail(res, req.url);
    // #4173: compact fold-edge feed for the live tree thumbnail (5s client poll).
    if (req.method === "GET" && req.url?.startsWith("/__bili/sessions/") && req.url.endsWith("/tree")) return sendWebSessionTree(res, req.url);
    // #3917: one block's original text for the 压缩结构 tree — lazy per click, so
    // the detail payload never carries whole originals.
    if (req.method === "GET" && req.url !== undefined && isBlockContentPath(req.url)) return sendWebBlockContent(res, req.url);
    // #3917: one folded message's text, addressed by its mNNNNN ref — the leaf
    // rows of the tier tree fetch their bytes one click at a time.
    if (req.method === "GET" && req.url !== undefined && isSessionMessagePath(req.url)) return sendWebSessionMessage(res, req.url);
    // #9841: the egress_flow record's log view — keyset pages by op_seq
    // (metadata only) plus one op's payload/bytes on click.
    if (req.method === "GET" && req.url !== undefined && isSessionFlowPath(req.url)) return sendWebSessionFlow(res, req.url);
    if (req.method === "GET" && req.url === "/") {
        // Browser visits root → redirect to the web UI. curl / health probes
        // (Accept: */* or no Accept) still get the JSON health check so
        // existing scripts and Docker-style health probes keep working.
        const accept = req.headers.accept ?? "";
        if (accept.includes("text/html")) {
            res.writeHead(302, { location: "/__bili/" });
            res.end();
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, upstream: opts.upstream }));
        return;
    }
    // #3536/#4830: browsers probing the proxy origin for a favicon (the dsh
    // desktop settings panel frames /__bili/ and the frame fires GET
    // /favicon.ico at the ORIGIN ROOT) must be answered locally — falling
    // through to the relay rewrites the host onto the configured upstream,
    // burning a request there and logging timeouts for a static asset no model
    // client ever asks for. The panel page declares the bundled icon (page.ts)
    // so well-behaved browsers fetch it once and cache it; this route is what
    // serves those bytes (plus the backstop for probes that skip the page).
    if (req.method === "GET" && req.url?.split("?", 2)[0] === "/favicon.ico") {
        res.writeHead(200, { "content-type": "image/x-icon", "cache-control": "no-cache" });
        res.end(Buffer.from(FAVICON_ICO_BASE64, "base64"));
        return;
    }
    if (req.method === "GET" && req.url === "/__bili/health") {
        // #2941: 503 while registration is still pending — every consumer
        // (launcher spawn-wait, attach discovery, host-native respawn) keys on
        // HTTP ok, so one gate covers all of them; pre-boot the instance is
        // bound but not yet findable by name.
        if (!ctx.bootReady()) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, reason: "starting" }));
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        // #1322: watchdog state is part of the health contract — attachers and
        // operators can see whether this proxy dies with its sessions (armed)
        // or outlives them all (daemon squatting a stable port).
        const aux = auxProxyShot(opts);
        res.end(JSON.stringify({ ok: true, upstream: opts.upstream, version: VERSION, commit: BUILD_COMMIT, instanceId, pid: process.pid, startedAt: instanceStartedAt, blindTunnels: getBlindTunnelStats(), auxProxy: aux.proxy, auxProxySource: aux.source, watchdog: { armed: initialWatcherPid !== null, parentPid: initialWatcherPid ?? undefined, watchers: [...proxyWatchers] } }));
        return;
    }
    // Web config UI (served as HTML, separate from the JSON health check above).
    // #2321: the bare path also tolerates a query (?embed=1&lang=…) — the dsh
    // settings panel frames exactly this route. Every /__bili/ URL already
    // passed the loopback/trusted-origin/tunnel gates above, so nothing opens.
    if (req.method === "GET" && req.url !== undefined && (req.url === "/__bili/" || req.url.startsWith("/__bili/?"))) {
        const u = new URL(req.url, "http://localhost");
        const origin = `http://${opts.host === "0.0.0.0" ? "localhost" : opts.host}:${opts.port}`;
        // #2559: embedding hosts pin the face's palette explicitly (?theme=
        // light|dark) because app-level host themes are invisible to the
        // framed document's prefers-color-scheme.
        const rawTheme = u.searchParams.get("theme");
        const theme = rawTheme === "light" || rawTheme === "dark" ? rawTheme : undefined;
        const headers: Record<string, string> = {
            "content-type": "text/html; charset=utf-8",
            // The entire client bundle ships INLINE in this one document, so
            // without a cache directive the browser's HEURISTIC caching can pin
            // a stale build across a proxy upgrade — the user keeps loading the
            // old UI long after the server moved on (seen live: a fresh deploy
            // of new web features stayed invisible until a hard refresh).
            // Revalidating every load is fine: the shell is stateless HTML.
            "cache-control": "no-cache",
        };
        // #3xxx: the dsh settings pane's #3100 pre-flight fetches this route
        // CROSS-ORIGIN (dsh web serves the page on its own port, the proxy on
        // another — both loopback names, so isTrustedAdminOrigin above accepts
        // the request; the dsh DESKTOP app renders the pane from the custom
        // scheme origin dsh-app://app, which the gate also accepts), but a cors-mode fetch is only readable when the
        // response carries access-control-allow-origin. Without it the probe
        // rejects in the browser, the verdict never lands, and the pane stays
        // on "connecting to the bili proxy…" forever (model proxying and the
        // iframe itself keep working — only the probe is blocked). Echo the
        // requesting origin: this route serves a static HTML shell, no state,
        // and only origins the trusted-origin gate already admitted reach it.
        const reqOrigin = req.headers.origin;
        // #8791: an Origin-less request (same-site cross-port browser probes —
        // Chromium/Brave omit the header there — and curl clients) falls back
        // to "*": non-browser clients ignore it, and the gate above already
        // admitted this caller, so the header grants nothing the gate
        // withholds. Without it the browser rejects the HTML of an admitted
        // request as "Failed to fetch".
        if (typeof reqOrigin === "string" && reqOrigin.length > 0) headers["access-control-allow-origin"] = reqOrigin;
        else headers["access-control-allow-origin"] = "*";
        res.writeHead(200, headers);
        res.end(renderUI(origin, { embed: u.searchParams.get("embed") === "1", theme }));
        return;
    }
    if (req.method === "GET" && req.url === "/__bili/config") return handleConfigGet(res);
    // #4899: pricing editor data — resolved per-model prices (user overrides >
    // models.dev snapshot) for the panel's billing settings card. Read-only.
    if (req.method === "GET" && req.url === "/__bili/pricing") return handlePricingGet(res);
    // #5319 (web half): resolved prompt-pack inventory for the panel picker —
    // the project > user > shipped > builtin chain, first-wins per name.
    // Read-only; every /__bili/ URL already passed the loopback/origin gates.
    if (req.method === "GET" && req.url === "/__bili/packs") {
        const userDir = path.join(configDir(), "packs");
        const packs = listResolvedPacks()
            .map((p) => ({
                name: p.name,
                version: p.version ?? null,
                description: p.description ?? null,
                source: p.source,
                user: isUserPackFile(p.name, p.source, userDir),
            }));
        // #5328: the panel needs the user-pack dir to decide which listed
        // entries it may edit/delete; the server is the authority on it.
        // #9866: `user` is the authoritative ownership flag, so the browser
        // never has to parse source paths.
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ packs, userDir }));
        return;
    }
    // #5344: base texts for the guided pack-editor form (tri-state resolved
    // exactly like buildCompressSystemPrompt). Read-only; same gates.
    if (req.method === "GET" && req.url === "/__bili/packs/templates") return handlePackTemplatesGet(res);
    // #5328: user-dir pack management — GET/PUT/DELETE <configDir>/packs/
    // <name>.json. The route regex shapes the name to the pack-name charset
    // ([A-Za-z0-9][A-Za-z0-9._-]*) before dispatch; the handlers re-validate
    // with isValidPackName. Everything else under /__bili/ is untouched.
    const mUserPack = /^\/__bili\/packs\/user\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(req.url ?? "");
    if (mUserPack !== null && req.method === "GET") return handleUserPackGet(res, mUserPack[1]);
    if (mUserPack !== null && req.method === "PUT") return handleUserPackPut(req, res, mUserPack[1]);
    if (mUserPack !== null && req.method === "DELETE") return handleUserPackDelete(res, mUserPack[1]);
    // #3719: per-release notes for the panel's changelog section — same
    // read-only admin gating as every other /__bili/ GET above (the gates run
    // before dispatch). Always answers 200; offline degrades to empty+error.
    if (req.method === "GET" && req.url === "/__bili/changelog") return handleChangelogGet(res);
    // #4587: panel-embedded blog/articles — bundled markdown rendered server-side
    // into a JSON feed, plus its images under a guarded asset route. Read-only,
    // fail-soft, no config surface; same gating as every other /__bili/ GET above.
    if (req.method === "GET" && req.url === "/__bili/blog") {
        handleBlogGet(res);
        // #4906: opportunistically pull newer master content in the background
        // — fire-and-forget, single-flight + TTL-gated inside; this response
        // still serves the bundled floor / last good overlay instantly.
        kickBlogRefresh();
        return;
    }
    if (req.method === "GET" && req.url !== undefined && req.url.startsWith("/__bili/blog-assets/")) {
        handleBlogAssetGet(res, req.url);
        return;
    }
    // #3719: dedicated 更新/Updates tab — self-update state plus manual
    // check/install actions. Same gating as every /__bili/ route above (the
    // gates run before dispatch); an unwired process (autoUpdate off) answers
    // the state read normally and the action POSTs with fail-soft error strings.
    if (req.method === "GET" && req.url === "/__bili/update/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(await updateStateSnapshot(VERSION)));
        return;
    }
    if (req.method === "POST" && req.url === "/__bili/update/check") return handleUpdateCheck(res);
    if (req.method === "POST" && req.url === "/__bili/update/install") return handleUpdateInstall(req, res, log);
    if (req.method === "POST" && req.url === "/__bili/update/pin") return handleUpdatePin(req, res, log);
    if (req.method === "POST" && req.url === "/__bili/update/pin/clear") return handleUpdatePinClear(res, log);
    if (req.method === "PUT" && req.url === "/__bili/config") {
        return handleConfigPut(req, res, () => {
            const fresh = loadOptions();
            if (fresh.passthrough !== opts.passthrough) {
                log(
                    fresh.passthrough ? "warn" : "info",
                    `[passthrough] ${fresh.passthrough ? "compression turned OFF via web config — forwarding verbatim" : "compression re-enabled via web config"}`,
                );
            }
            opts.passthrough = fresh.passthrough;
            opts.passthroughSource = fresh.passthroughSource;
            opts.proxy = fresh.proxy;
            opts.proxyMode = fresh.proxyMode;
            opts.proxySource = fresh.proxySource;
            opts.proxyFallback = fresh.proxyFallback;
            opts.auxProxyFallback = fresh.auxProxyFallback;
            opts.compress = fresh.compress;
            opts.compat = fresh.compat;
            // #5079: routing must hot-apply too — the web switch changes it live.
            opts.promptCache = fresh.promptCache;
            resetProxyCache();
            for (const k of Object.keys(opts.routes)) delete opts.routes[k];
            Object.assign(opts.routes, loadRoutes());
            opts.namedProviders ??= {};
            for (const k of Object.keys(opts.namedProviders)) delete opts.namedProviders[k];
            Object.assign(opts.namedProviders, loadNamedProviders());
        }, opts.port);
    }
    if (req.method === "PUT" && req.url === "/__bili/external-summary/credential") return handleSummaryCredentialPut(req, res);
    if (req.method === "POST" && req.url === "/__bili/config/reload") return handleConfigReload(opts, res, log);
    // #2102: wipe the diagnostic conflict ledgers (global, or one session via
    // ?session=<id>). Loopback + trusted-origin gated like every /__bili/ path.
    if (req.method === "POST" && req.url?.startsWith("/__bili/conflicts/clear")) return handleConflictsClear(req.url, res, log);
    // #2861: silence a known host-side plugin notice for this environment.
    if (req.method === "POST" && req.url === "/__bili/host-plugins/dismiss") return handleHostPluginDismiss(req, res, log);
    // #5079: silence the prompt_cache.routing default-off upgrade notice.
    if (req.method === "POST" && req.url === "/__bili/notices/dismiss") return handleNoticeDismiss(req, res, log);
    // #5548: unified built-in notice surface (same payload as the overview field).
    if (req.method === "GET" && req.url === "/__bili/notices") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ notices: mergedNotices(process.env, remoteAnnouncementPayloads()) }, null, 2));
        return;
    }
    // #3923/#3959: dismiss the surfaced split-brain notice (body {"sessionId": string}).
    if (req.method === "POST" && req.url === "/__bili/storage/split-brain/ack") return handleSplitBrainAck(req, res, log);
    if (req.method === "GET" && req.url === "/__bili/upstream") {
        const target = opts.upstream;
        const decision = resolveProxyDecision(opts.routes, opts.proxy, target, opts.proxyFallback);
        const connection = getUpstreamConnectionStatus();
        const connectionMatchesTarget = (() => {
            if (!connection.url) return false;
            try { return new URL(connection.url).origin === new URL(target).origin; } catch { return false; }
        })();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            target,
            proxy: decision.proxy ?? null,
            source: decision.source,
            mode: opts.proxyMode ?? "auto",
            autoConfigUrl: decision.autoConfigUrl ?? null,
            connected: connectionMatchesTarget ? connection.connected : undefined,
            error: connectionMatchesTarget ? connection.error : undefined,
            checkedAt: connectionMatchesTarget ? connection.checkedAt : undefined,
            connectionUrl: connection.url,
            connectionProxy: connection.proxy,
        }));
        return;
    }
    if (req.method === "POST" && req.url === "/__bili/upstream/test") {
        const target = opts.upstream;
        const targetUrl = new URL(target).origin;
        // Keep the whole decision: #2809's skippedProxy diagnostic rides on it.
        const decision = resolveProxyDecision(opts.routes, opts.proxy, target, opts.proxyFallback);
        const proxyUrl = decision.proxy;
        try {
            const result = await fetchWithTimeout(targetUrl, {
                method: "HEAD",
                redirect: "follow",
                ...(proxyUrl ? { dispatcher: proxyDispatcher(proxyUrl, 15_000) } : {}),
            }, 15_000);
            result.clearTimer();
            recordUpstreamConnection(targetUrl, proxyUrl);
            // #1682: a successful probe clears active alerts for this host so
            // the banner reflects the fix immediately, without waiting for traffic.
            clearUpstreamAlertsForHost(targetUrl);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, status: result.response.status, target: targetUrl, proxy: proxyUrl ?? null }));
        } catch (error) {
            // #1682: probe failures deliberately do NOT feed the alert table —
            // they are user-initiated diagnostics, not live-traffic evidence.
            recordUpstreamConnection(targetUrl, proxyUrl, error, decision.skippedProxy);
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: formatUpstreamError(error, targetUrl, proxyUrl, decision.skippedProxy) }));
        }
        return;
    }

    // Cooperative plugin protocol (see src/plugin.ts + docs/plugin-protocol.md): the
    // manifest serves the exact tool schemas the wire injector uses, and the
    // tool endpoint lets an agent-side plugin execute compress/decompress/
    // search_context/acp_status against the session the plugin drives. Both
    // live under the /__bili/ loopback + trusted-origin gate above.
    if (req.method === "GET" && req.url === "/__bili/plugin/manifest") {
        // [#1271/#1278] kernelConfig carries no file/global compress settings; resolve the
        // GLOBAL view exactly like the request path does (applyCompressSettings) so every
        // opt-in tool — absorb (#1278) — is advertised exactly when the
        // operator enabled it at the global level. Unset fields floor to kernel defaults
        // inside applyCompressSettings; per-request/route overrides
        // are still enforced at execution time, so the manifest stays conservative as #1192
        // requires. Do not "simplify" this back to `config`.
        // #3243: pass the pack surface's tool descriptions too — resolved from the SAME
        // global settings (no route/model context exists at manifest time), so registered
        // tool descriptions follow the top-level promptPack while per-request system prompts
        // may still honor deeper provider/model levels.
        const packSurface = resolveCompressSurfaceDetailed(opts.compress ?? {});
        return handlePluginManifest(res, applyCompressSettings(config, opts.modelContextLimit, opts.compress, { ...agentProviderRecipes(), ...opts.namedProviders ?? {} }), packSurface.surface.toolPrompts, opts.compress?.injectTool);
    }
    if (req.method === "GET" && req.url?.split("?")[0] === "/__bili/plugin/snapshot") {
        return await handlePluginSnapshot(new URL(req.url, "http://localhost").searchParams.get("conversationId") ?? "", res);
    }
    if (req.method === "POST" && req.url === "/__bili/plugin/fork") {
        try {
            return await handlePluginFork((await readBody(req)).toString("utf8"), res);
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, code: "INVALID_REQUEST", error: String(err) }));
            return;
        }
    }
    if (req.method === "GET" && req.url?.startsWith("/__bili/plugin/status")) {
        const query = req.url.slice(req.url.indexOf("?") + 1);
        const params = new URLSearchParams(query);
        const conversationId = params.get("conversationId")?.trim() ?? "";
        if (!conversationId) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "conversationId query parameter is required" }));
            return;
        }
        // Web UI origin as the user's browser dials it: the ACTUAL bound port
        // (req.socket.localPort differs from opts.port when listening on port 0).
        const webOrigin = `http://${opts.host === "0.0.0.0" ? "localhost" : opts.host}:${req.socket?.localPort ?? opts.port}`;
        // #3862: pass the requesting origin through so the handler can echo it
        // back for cross-origin browser readers (the dsh client Context tab);
        // only origins the gate above admitted ever reach this line.
        const reqOrigin = req.headers.origin;
        return handlePluginStatus(conversationId, res, { core, config, log, webOrigin, inlineLane: opts.inlineLane === true }, params.get("fallback") === "latest", typeof reqOrigin === "string" && reqOrigin.length > 0 ? reqOrigin : undefined);
    }
    if (req.method === "POST" && req.url === "/__bili/watcher") {
        // #7: an ATTACHING claude session registers its host pid so the shared
        // proxy outlives the first spawner's exit. Only proxies started in
        // parent-watch mode (BILI_PARENT_PID) take watchers — daemons stay
        // daemons, and a rejected registration leaves behavior unchanged.
        // #18: once graceful shutdown has begun the proxy is leaving — a
        // keep-alive watcher heartbeat would otherwise pin server.close()'s
        // drain forever (the host re-pings every 5s). Refuse and close the
        // connection so the drain completes and sessions flush.
        if (isShuttingDown?.()) {
            res.writeHead(503, { "content-type": "application/json", connection: "close" });
            res.end(JSON.stringify({ ok: false, error: "proxy is shutting down" }));
            return;
        }
        try {
            const body = await readBody(req);
            // #3544: hb:true opts the registration into heartbeat liveness —
            // the watchdog may then age the pid out on SILENCE even while its
            // number still exists (recycled). Absent/false keeps legacy
            // kill-0-only semantics for old hosts.
            const parsed = JSON.parse(body.toString("utf8")) as { pid?: unknown; hb?: unknown };
            const pid = parsed.pid;
            if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "expected { pid: <integer>, hb?: true }" }));
            } else if (initialWatcherPid === null) {
                res.writeHead(409, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "watchdog not armed (no parent pid) — this proxy does not take watchers" }));
            } else {
                proxyWatchers.add(pid);
                if (parsed.hb === true) watcherLastSeen?.set(pid, Date.now());
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, watchers: proxyWatchers.size }));
            }
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    // #3544: supervised drain+exit for stale-proxy rotation. A NEWER generation
    // of the same lane asks a strictly-older resident to run its graceful
    // shutdown path (session flush + registry cleanup + port release), then
    // binds the freed port itself. Loopback-gated like every /__bili/ route;
    // the response is immediate — exit completes asynchronously (≤10s backstop).
    if (req.method === "POST" && req.url === "/__bili/shutdown") {
        ctx.requestShutdown?.("rotation-requested (#3544)");
        log("info", `[admin] POST /__bili/shutdown — graceful shutdown requested`);
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
    }
    // #3901/#3463: unified-storage GC — age-sweep archive + zero-ref
    // collection + optional vacuum. Loopback-gated like every /__bili/
    // route; 501 in legacy mode (same discipline as /__bili/replicas).
    // #3901 review: the documented form is `?vacuum=full` (docs/configuration.md /
    // issue spec), but exact-match routing dropped any query string — accept
    // both, query wins over body.
    if (req.method === "POST" && (req.url === "/__bili/storage/gc" || req.url?.startsWith("/__bili/storage/gc?"))) {
        try {
            const parsed = JSON.parse((await readBody(req)).toString("utf8")) as { archiveAfterDays?: unknown; vacuum?: unknown };
            const store = getStore();
            if (!store.replicasAvailable()) {
                res.writeHead(501, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "storage gc requires the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full (or storage.unified in the config file)" }));
                return;
            }
            const qVacuum = (() => { try { return new URL(req.url!, "http://localhost").searchParams.get("vacuum"); } catch { return null; } })();
            const vacuum = qVacuum === "full" || qVacuum === "incremental" ? qVacuum : parsed.vacuum === "full" ? "full" : parsed.vacuum === "incremental" ? "incremental" : undefined;
            // #4612: full VACUUM refuses to start while another live process
            // writes the same db (exclusive write lock across the whole
            // O(db-size) rewrite) — same preflight as the CLI lane.
            if (vacuum === "full") {
                const writer = store.unifiedActiveWriter();
                if (writer !== null) {
                    res.writeHead(409, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: `another process (pid ${writer}) is actively writing index.db — full VACUUM holds the exclusive write lock across the whole rewrite; stop the other process first or use ?vacuum=incremental`, writerPid: writer }));
                    return;
                }
            }
            const result = await store.unifiedGc({
                archiveAfterDays: typeof parsed.archiveAfterDays === "number" && Number.isFinite(parsed.archiveAfterDays) && parsed.archiveAfterDays >= 0 ? parsed.archiveAfterDays : undefined,
                vacuum,
            });
            if (!result) {
                res.writeHead(503, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "unified store unavailable mid-call" }));
                return;
            }
            log("info", `[admin] POST /__bili/storage/gc — archived=${result.archived} contentRowsDeleted=${result.contentRowsDeleted} vacuum=${vacuum ?? "none"}`);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, ...result }));
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "POST" && (req.url === "/__bili/storage/backup" || req.url?.startsWith("/__bili/storage/backup?"))) {
        // #4175: online consistent snapshot of the unified store (VACUUM
        // INTO — sqlite only, never blocks WAL writers).
        try {
            const parsed = JSON.parse((await readBody(req)).toString("utf8")) as { dst?: unknown };
            const store = getStore();
            if (!store.replicasAvailable()) {
                res.writeHead(501, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "storage backup requires the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full (or storage.unified in the config file)" }));
                return;
            }
            const dst = typeof parsed.dst === "string" && parsed.dst.length > 0 ? parsed.dst : undefined;
            const result = store.unifiedBackup(dst);
            log("info", `[admin] POST /__bili/storage/backup — ok=${result.ok} path=${result.path ?? "-"} bytes=${result.bytes ?? 0}`);
            res.writeHead(result.ok ? 200 : 409, { "content-type": "application/json" });
            res.end(JSON.stringify(result));
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/storage/restore") {
        try {
            const parsed = JSON.parse((await readBody(req)).toString("utf8")) as { sessionId?: unknown; archiveDir?: unknown };
            if (typeof parsed.sessionId !== "string" || !parsed.sessionId) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "expected { sessionId: string, archiveDir?: string }" }));
                return;
            }
            const store = getStore();
            if (!store.replicasAvailable()) {
                res.writeHead(501, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "restore requires the unified store" }));
                return;
            }
            const result = await store.unifiedRestoreArchived(parsed.sessionId, typeof parsed.archiveDir === "string" && parsed.archiveDir ? parsed.archiveDir : undefined);
            log("info", `[admin] POST /__bili/storage/restore ${parsed.sessionId} → ${JSON.stringify(result)}`);
            res.writeHead(result?.ok ? 200 : 404, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: result?.ok === true, error: result?.reason ?? (result ? undefined : "unified store unavailable") }));
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    // #6785 review: R3 breaker latch visibility + operator escape hatch.
    // A latched raw session id degrades to the legacy path PERSISTENTLY
    // (it survives restarts) and nothing else clears it — the operator
    // must be able to see which sids are stuck (and since when) and unstick
    // one that latched in error. Loopback-gated like every /__bili/ route;
    // 501 in legacy mode (same discipline as /__bili/replicas).
    if (req.method === "GET" && (req.url === "/__bili/snapshot/r3-latches" || req.url?.startsWith("/__bili/snapshot/r3-latches?"))) {
        const store = getStore();
        if (!store.replicasAvailable()) {
            res.writeHead(501, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "requires the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full (or storage.unified in the config file)" }));
            return;
        }
        const latched = store.snapR3LatchedList();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: latched.length, latched }));
        return;
    }
    if (req.method === "POST" && req.url === "/__bili/snapshot/r3-unlatch") {
        try {
            const parsed = JSON.parse((await readBody(req)).toString("utf8")) as { sessRaw?: unknown };
            if (typeof parsed.sessRaw !== "string" || parsed.sessRaw.length === 0) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "expected { sessRaw: string } — take the raw id from GET /__bili/snapshot/r3-latches" }));
                return;
            }
            const store = getStore();
            if (!store.replicasAvailable()) {
                res.writeHead(501, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "requires the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full" }));
                return;
            }
            // Clear the persisted latch row (by raw id). The in-memory R3
            // breaker went away with stage-0 (runStage0); nothing latches in
            // memory anymore, so there is no second plane to clear here.
            const ledgerId = store.snapR3LatchClear(parsed.sessRaw);
            log("info", `[admin] POST /__bili/snapshot/r3-unlatch sessRaw=${parsed.sessRaw.slice(0, 12)}… ledgerId=${ledgerId ?? "no-row"}`);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, persistedRowCleared: ledgerId !== null, ledgerId: ledgerId ?? undefined }));
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    // #7574: outbound op-log latch visibility + operator escape hatch. A
    // session whose log is this session's content authority fails EVERY turn
    // (500 egress_flow_unreadable) once the log does not replay. The latch is
    // saved with the session, so it survives restarts, and before this there
    // was no way to see which sessions are stuck or to unstick one. Same
    // shape as the R3 latch routes above: loopback-gated, 501 in legacy mode.
    if (req.method === "GET" && (req.url === "/__bili/egress/latches" || req.url?.startsWith("/__bili/egress/latches?"))) {
        const latched = listSessions()
            .filter((s) => s.metadata?.["egressFlowUnreadable"] === true)
            .map((s) => ({ sessionId: s.id, lastSeen: s.lastSeen }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: latched.length, latched }));
        return;
    }
    if (req.method === "POST" && req.url === "/__bili/egress/reset") {
        try {
            const parsed = JSON.parse((await readBody(req)).toString("utf8")) as { sessionId?: unknown };
            if (typeof parsed.sessionId !== "string" || parsed.sessionId.length === 0) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "expected { sessionId: string } — take the id from GET /__bili/egress/latches" }));
                return;
            }
            const store = getStore()?.egressOpLogStore() ?? null;
            if (!store) {
                res.writeHead(501, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "requires the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full (or storage.unified in the config file)" }));
                return;
            }
            // Drop the whole log of this session. The next turn starts a fresh
            // one from what the client sends (the turn is recorded, never
            // swapped, until the log has caught up). A session that is not
            // loaded right now clears its latch on its next turn: "latched +
            // no rows" is what the lane reads as "was reset".
            const hadLog = store.egressStateMaxSeq(parsed.sessionId) > 0;
            store.deleteEgressOps(parsed.sessionId);
            // #9496: the issued-anchor ext (egress:lastAnchorRid) names a ledger
            // row this reset just wiped. Leaving it set wedges stripping clients
            // into a permanent 500 loop (anchor-lost probe -> stale cut rid ->
            // hard fail on every retry — the reset contract "the next turn starts
            // fresh from what the client sends" is violated). A reset genuinely
            // invalidates the anchor: clear it so the next turn re-bootstraps.
            // The empty-ledger guard in tryAssembleIncrView is the backstop if
            // this delete ever fails.
            try {
                getStore()?.deleteSessionExt(parsed.sessionId, EGRESS_LAST_ANCHOR_KEY);
            } catch (extErr) {
                log("error", "[admin] egress/reset: failed to clear " + EGRESS_LAST_ANCHOR_KEY + " for session=" + parsed.sessionId.slice(0, 12) + "…: " + (extErr instanceof Error ? extErr.message : String(extErr)) + " — the empty-ledger guard in tryAssembleIncrView remains the backstop");
            }
            const live = peekSession(parsed.sessionId);
            if (live) {
                delete live.metadata["egressFlowUnreadable"];
                delete live.metadata["egressAuthority"];
            }
            log("info", `[admin] POST /__bili/egress/reset session=${parsed.sessionId.slice(0, 12)}… hadLog=${hadLog} sessionLoaded=${live !== undefined}`);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, hadLog, sessionLoaded: live !== undefined }));
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    // #2671 Phase 2: replica/checkpoint management over the unified store.
    // Loopback-gated like every /__bili/ route; 501 in legacy mode so the
    // operator knows the knob, not the URL, is what is missing.
    if (req.method === "GET" && (req.url === "/__bili/replicas" || req.url?.startsWith("/__bili/replicas?"))) return await sendReplicasList(res, req.url);
    if (req.method === "GET" && req.url === "/__bili/memory") return await sendMemoryReport(res);
    if (req.method === "POST" && req.url === "/__bili/replicas") {
        try {
            const parsed = JSON.parse((await readBody(req)).toString("utf8")) as { sessionId?: unknown; label?: unknown; pinned?: unknown; opSeq?: unknown };
            if (typeof parsed.sessionId !== "string" || !parsed.sessionId) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "expected { sessionId: string, label?: string, pinned?: boolean, opSeq?: number }" }));
                return;
            }
            const store = getStore();
            if (!store.replicasAvailable()) {
                res.writeHead(501, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "replicas require the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full (or storage.unified in the config file)" }));
                return;
            }
            // Freshest snapshot first: a resident session is force-flushed so
            // the checkpoint freezes what the caller just saw, not the last
            // debounced write.
            const resident = peekSession(parsed.sessionId);
            // #7577 D5 / review (c): egress-on sessions have no checkpoint
            // substrate — fork the session to NOW (a full, loadable copy: the
            // four egress op-log tables + the unified kernel-state rows) instead
            // of freezing a checkpoint row. op_seq is accepted for API shape;
            // only the current high water is supported (kernel-state rows only
            // exist at now — an earlier point would pair content-at-X with
            // kernel-state-at-now, which is inconsistent).
            if (resident && resident.metadata["egressAuthority"] === true) {
                // #7577 (dual clocks, owner ruling 2026-11-24): the point-fork
                // watermark is the FLOW clock — egressStateMaxSeq (egress_flow's
                // own MAX). Block rows carry their own op_seq clock plus a
                // flow_op_seq pointer, so they align to this watermark with no
                // separate high-water to chase.
                const highWater = store.egressOpLogStore()?.egressStateMaxSeq(parsed.sessionId) ?? 0;
                if (parsed.opSeq !== undefined) {
                    if (typeof parsed.opSeq !== "number" || !Number.isInteger(parsed.opSeq) || parsed.opSeq < 0) {
                        res.writeHead(400, { "content-type": "application/json" });
                        res.end(JSON.stringify({ ok: false, error: "opSeq must be a non-negative integer" }));
                        return;
                    }
                    if (parsed.opSeq < highWater) {
                        res.writeHead(400, { "content-type": "application/json" });
                        res.end(JSON.stringify({ ok: false, error: `point fork at op_seq ${parsed.opSeq} is not supported — kernel-state rows only exist at the current high water (${highWater}); earlier points need the point-reconstruction materializer (follow-up)` }));
                        return;
                    }
                }
                try {
                    const { childId, opSeq } = await store.forkEgressSnapshot(parsed.sessionId);
                    res.writeHead(201, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: true, pointFork: true, sessionId: childId, opSeq, restoredFrom: parsed.sessionId }));
                } catch (err) {
                    const msg = String(err);
                    res.writeHead(msg.includes("already exists") ? 409 : 500, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: msg }));
                }
                return;
            }
            if (resident) await store.writeNow(resident);
            try {
                const row = await store.createReplica(parsed.sessionId, {
                    label: typeof parsed.label === "string" ? parsed.label : undefined,
                    pinned: parsed.pinned === true,
                    resident,
                });
                res.writeHead(201, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, replica: serializeReplica(row) }));
            } catch (err) {
                const msg = String(err);
                // A NON-RESIDENT egress-on session reaches createReplica's
                // guard (it can only fork a resident session) — map it to a
                // load-it-first 503, not a generic 500.
                res.writeHead(msg.includes("not in the unified index") ? 404 : msg.includes("use the point-fork path") ? 503 : 500, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: msg.includes("use the point-fork path") ? `${msg} — load the session first, then POST again` : msg }));
            }
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "GET" && req.url?.startsWith("/__bili/replicas/") && !req.url.endsWith("/restore")) return await sendReplicaDetail(res, req.url);
    if (req.method === "POST" && req.url?.startsWith("/__bili/replicas/") && req.url.endsWith("/restore")) {
        try {
            const cpId = replicaIdFromUrl(req.url, "/restore");
            if (!cpId) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "expected /__bili/replicas/<cpId>/restore" }));
                return;
            }
            const store = getStore();
            if (!store.replicasAvailable()) {
                res.writeHead(501, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "replicas require the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full" }));
                return;
            }
            let newSessionId: string | undefined;
            const raw = await readBody(req);
            if (raw.byteLength > 0) {
                const parsed = JSON.parse(raw.toString("utf8")) as { sessionId?: unknown };
                if (parsed.sessionId !== undefined && (typeof parsed.sessionId !== "string" || !parsed.sessionId)) {
                    res.writeHead(400, { "content-type": "application/json" });
                    res.end(JSON.stringify({ ok: false, error: "sessionId must be a non-empty string" }));
                    return;
                }
                newSessionId = parsed.sessionId as string | undefined;
            }
            try {
                const out = await store.restoreReplica(cpId, { sessionId: newSessionId });
                res.writeHead(201, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, ...out }));
            } catch (err) {
                const msg = String(err);
                const code = msg.includes("checkpoint not found") ? 404 : msg.includes("already exists") ? 409 : 500;
                res.writeHead(code, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: msg }));
            }
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "DELETE" && req.url?.startsWith("/__bili/replicas/")) {
        const cpId = replicaIdFromUrl(req.url);
        if (!cpId) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "expected /__bili/replicas/<cpId>" }));
            return;
        }
        const store = getStore();
        if (!store.replicasAvailable()) {
            res.writeHead(501, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "replicas require the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full" }));
            return;
        }
        const deleted = await store.deleteReplica(cpId);
        res.writeHead(deleted ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: deleted, deleted }));
        return;
    }
    if (req.method === "POST" && req.url === "/__bili/plugin/tool") {
        try {
            const body = await readBody(req);
            const webOrigin = `http://${opts.host === "0.0.0.0" ? "localhost" : opts.host}:${req.socket?.localPort ?? opts.port}`;
            // #8146: the CALLER's cancellation must reach the tool execution.
            // A host-side tool timeout (the OpenCode host gives up on a slow
            // tool call) closes the request without a reply; without a signal
            // the proxy keeps summarizing for a caller that is gone — the
            // tokens are spent, the shared summary queue slot stays held, and
            // the failure the caller never saw cannot count toward the
            // consecutive-failure protection. The controller fires only on a
            // PREMATURE close (a normal reply sets writableEnded first).
            const caller = new AbortController();
            res.on("close", () => {
                if (!res.writableEnded) caller.abort();
            });
            return await handlePluginTool(body.toString("utf8"), res, { core, config, log, webOrigin, inlineLane: opts.inlineLane === true, signal: caller.signal });
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/plugin/register") {
        try {
            const body = await readBody(req);
            handlePluginRegister(body.toString("utf8"), res);
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/agent-providers") {
        // #2336 agent-registry fallback: a plugin host reports its dialing
        // recipes (key bytes resolved in the agent's memory). Names only in
        // the response — the key never crosses a log or GET surface.
        // #2585: intake is per-entry — a refused entry is logged and named in
        // the response instead of discarding the whole report.
        try {
            const body = await readBody(req);
            const report = parseAgentProviderReport(JSON.parse(body.toString("utf8")));
            recordAgentProviders(report.agent, report.registered);
            const names = Object.keys(report.registered).sort();
            log("info", `[agent-providers] ${report.agent} registered: ${names.join(", ") || "(none)"} (#2336)`);
            for (const s of report.skipped) log("warn", `[agent-providers] ${report.agent} skipped ${s.name}: ${s.reason} (this provider stays unresolved) (#2585)`);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, agent: report.agent, registered: names, skipped: report.skipped }));
            return;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log("warn", `[agent-providers] report rejected: ${sanitizeAgentProviderField(msg, 200)} (#2585)`);
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: msg }));
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/plugin/runtime-info") {
        try {
            const body = await readBody(req);
            handlePluginRuntimeInfo(body.toString("utf8"), res);
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/plugin/attribution") {
        // #3581: event-driven takeover-health report from a host plugin (refusal
        // transitions only — healthy lanes never hit this route).
        try {
            const body = await readBody(req);
            handlePluginAttribution(body.toString("utf8"), res);
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/plugin/compact") {
        try {
            const body = await readBody(req);
            handlePluginCompact(body.toString("utf8"), res);
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    if (req.method === "POST" && req.url === "/__bili/plugin/session-name") {
        // #2322: host-provided conversation name (pi /name) — becomes the
        // session's display title in the web UI (clear = empty string).
        try {
            const body = await readBody(req);
            handlePluginSessionName(body.toString("utf8"), res);
            return;
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    // #9180: per-session million-context gate (DSH host plugin). Per-session
    // rows in session_ext ("mc:enabled"); an absent row means compression is
    // allowed — the historical default, never flipped by this feature. The
    // plugin relays the DSH host UI here through the engine's own HTTP
    // surface (register.base), so every lane (inline/spawn/attach) reaches
    // the same store. 503 on a store error: the plugin fails open, which IS
    // the historical behavior.
    // The plugin GETs with ?sessionId=... always attached, so match on the
    // path only (req.url carries the query) — same discipline as the snapshot
    // route above (split("?")[0]). A bare === match would 404 every real read.
    if (req.url?.split("?")[0] === "/__bili/plugin/session-gate" && req.method === "GET") {
        const sessionId = new URL(req.url, "http://127.0.0.1").searchParams.get("sessionId") ?? "";
        if (!validGateSessionId(sessionId)) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "sessionId is required" }));
            return;
        }
        const result = readSessionGateFlag(sessionId);
        res.writeHead(result.ok ? 200 : 503, { "content-type": "application/json" });
        res.end(JSON.stringify(result.ok
            ? { ok: true, sessionId: sessionId.trim(), enabled: result.enabled }
            : { ok: false, error: result.error }));
        return;
    }
    if (req.url?.split("?")[0] === "/__bili/plugin/session-gate" && req.method === "POST") {
        try {
            const body = await readBody(req);
            let payload: unknown;
            try {
                payload = JSON.parse(body.toString("utf8"));
            } catch {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "invalid JSON body" }));
                return;
            }
            const rec = payload !== null && typeof payload === "object" ? (payload as { sessionId?: unknown; enabled?: unknown }) : undefined;
            const sessionId = rec !== undefined && typeof rec.sessionId === "string" ? rec.sessionId.trim() : "";
            if (!validGateSessionId(sessionId)) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "sessionId is required" }));
                return;
            }
            if (rec === undefined || typeof rec.enabled !== "boolean") {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "enabled must be a boolean" }));
                return;
            }
            const result = writeSessionGateFlag(sessionId, rec.enabled);
            res.writeHead(result.ok ? 200 : 503, { "content-type": "application/json" });
            res.end(JSON.stringify(result.ok
                ? { ok: true, sessionId, enabled: result.enabled }
                : { ok: false, error: result.error }));
        } catch (err) {
            res.writeHead(err instanceof BodyTooLargeError ? 413 : 400, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(err) }));
            return;
        }
    }
    // Unknown /__bili/ or /__acp/ path → 404 locally. These are bili's own
    // management prefixes; forwarding would leak the internal path to the
    // upstream (which 403s it) — #346. #3100: a frozen pre-update process 404s
    // routes that only exist in newer builds (the query-form UI route landed
    // in v0.1.189), so carry the running vs on-disk version in the body — the
    // skew becomes visible from the error itself instead of log archaeology.
    if (isAdminPath) {
        let diskVersion: string | undefined;
        let stale = false;
        try {
            ({ diskVersion, stale } = await detectStaleInstall(PACKAGE_NAME, VERSION));
        } catch {
            // fs hiccup: report the running version only, never fail the 404
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found", message: "no such management endpoint", version: VERSION, commit: BUILD_COMMIT, diskVersion, stale } }));
        return;
    }
}

function handleConfigReload(opts: ProxyOptions, res: http.ServerResponse, log: (level: string, msg: string) => void): void {
    // Hot-reload routes from the config file into the running process — no
    // restart needed. Routes and the global compress block are re-read;
    // port/host/upstream stay as-is (the listen socket is already bound).
    // Mutates opts.routes in place so all in-flight handle() closures that
    // captured `opts` see the new routes.
    const fresh = loadRoutes();
    // Clear and refill the SAME object reference so resolveUpstream/resolveContextLimit
    // (which read opts.routes) pick up the new entries without needing reassignment.
    for (const k of Object.keys(opts.routes)) delete opts.routes[k];
    Object.assign(opts.routes, fresh);
    opts.namedProviders ??= {};
    for (const k of Object.keys(opts.namedProviders)) delete opts.namedProviders[k];
    Object.assign(opts.namedProviders, loadNamedProviders());
    const reloaded = loadOptions();
    opts.compress = reloaded.compress;
    opts.compat = reloaded.compat;
    opts.imageBilling = reloaded.imageBilling;
    opts.imageTokenCap = reloaded.imageTokenCap;
    // #6003 phase 2: egress transforms are file-only, so pull them off the fresh
    // loadOptions() result (already parsed/validated) and drop the loaded-module
    // cache so a plugin's code + any added/removed entry take effect next request.
    opts.egressTransforms = reloaded.egressTransforms;
    resetEgressModuleCache();
    // Release cached ProxyAgents so agents for proxy URLs that were
    // removed/changed don't leak for the process lifetime. The next request
    // re-creates the needed agent lazily via proxyDispatcher().
    resetProxyCache();
    const names = Object.keys(fresh);
    log("info", `[acp-web] routes hot-reloaded (${names.length} providers): ${names.join(", ") || "(none)"}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, count: names.length, routes: names }));
}

function sendCacheReport(res: http.ServerResponse, url: string): void {
    const sessionParam = new URL(url, "http://localhost").searchParams.get("session");
    let sessions = listSessions();
    if (sessionParam !== null) {
        const hit = sessions.filter((s) => s.id === sessionParam);
        if (hit.length === 0) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: `unknown session: ${sessionParam}` }));
            return;
        }
        sessions = hit;
    } else {
        sessions = sessions.slice().sort((a, b) => b.lastSeen - a.lastSeen);
    }
    res.writeHead(200, { "content-type": "application/json" });
    // Same markdown the acp_cache MCP tool emits (handleAcpCache = formatCacheReport),
    // so web copy/download matches /acp-cache output exactly.
    res.end(JSON.stringify({ reports: sessions.map((s) => ({ id: s.id, report: handleAcpCache(s, { detail: "full" }).text })) }, null, 2));
}

// #2102: wipe diagnostic conflict ledgers — global, or one session via ?session=<id>.
// Gated by the /__bili/* admin gate above (loopback + trusted origin only);
// wiping loses no conversation data, only the evidence notes (#1206 design).
function handleConflictsClear(url: string, res: http.ServerResponse, log: (level: string, msg: string) => void): void {
    const sessionId = new URL(url, "http://localhost").searchParams.get("session");
    const sessions = listSessions();
    if (sessionId !== null && sessionId !== "" && !sessions.some((s) => s.id === sessionId)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${sessionId}` }, null, 2));
        return;
    }
    const cleared = clearConflictEvents(sessions, sessionId || undefined);
    log("info", `[conflict] ledger cleared via web UI: ${cleared.events} event(s) across ${cleared.sessions} session(s)${sessionId ? ` (session ${sessionId})` : ""}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, cleared }, null, 2));
}

// ---- #3719: web 更新/Updates tab actions ---------------------------------

/** POST /__bili/update/check — run ONE check-only registry pass through the
 *  shared update options (#4791): full gate ladder, structured verdict
 *  ({status, latest?, candidate?, note?}), NO download/install — installs
 *  happen on /__bili/update/install. Always HTTP 200: an unwired process
 *  answers {ok:false, error} so the panel can show the string verbatim
 *  instead of failing the fetch. */
async function handleUpdateCheck(res: http.ServerResponse): Promise<void> {
    if (!updateActionsAvailable()) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "self-update not wired in this process" }, null, 2));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await triggerManualCheck(), null, 2));
}

/** POST /__bili/update/install {"version":"x.y.z"} — pin a specific version
 *  (upgrade or rollback). Malformed JSON or a version outside plain semver
 *  characters → 400 like the other POSTs; execution always answers 200
 *  {ok, error?} with the updater's own result shape. */
async function handleUpdateInstall(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): Promise<void> {
    let rawVersion: string | undefined;
    try {
        const doc: unknown = JSON.parse((await readBody(req)).toString("utf8"));
        if (doc && typeof doc === "object" && typeof (doc as { version?: unknown })["version"] === "string") rawVersion = (doc as { version: string })["version"];
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: 'expected JSON body {"version": "<x.y.z>"}' }, null, 2));
        return;
    }
    const version = rawVersion?.trim();
    if (version === undefined || version.length === 0 || !/^[0-9A-Za-z.+-]+$/.test(version)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "version must be plain semver characters (digits, dots, +, -) only" }, null, 2));
        return;
    }
    log("info", `[update] web panel requested install ${version}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await installVersionAction(version), null, 2));
}

/** POST /__bili/update/pin {"duration":"1h"} — hold the INSTALLED version
 *  (#6804): the auto-updater keeps checking + reporting but never installs.
 *  `duration` uses the `bili pin` vocabulary ("1h"/"12h"/"1d"/"7d"/"forever");
 *  omitted/empty body = indefinite. Always HTTP 200 {ok, error?}. */
async function handleUpdatePin(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): Promise<void> {
    let duration: string | undefined;
    try {
        const raw = (await readBody(req)).toString("utf8");
        if (raw.trim().length > 0) {
            const doc: unknown = JSON.parse(raw);
            if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new Error("pin body must be a JSON object");
            const d: unknown = (doc as { duration?: unknown })["duration"];
            if (d !== undefined && typeof d !== "string") throw new Error("pin duration must be a string");
            if (typeof d === "string") duration = d;
        }
    } catch {
        // malformed body: pin is input-optional, but a GARBAGE duration (or a
        // non-object body / non-string duration) must not become "indefinite"
        // — reject it like the other POSTs.
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: 'expected JSON body {"duration": "1h" | "12h" | "1d" | "7d" | "forever"} (or no body for indefinite)' }, null, 2));
        return;
    }
    if (duration !== undefined && !/^(?:[0-9]+(?:h|d|m|s))+$|^forever$/i.test(duration.trim())) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "duration must look like 1h / 12h / 1d / 7d / forever (see `bili pin --help`)" }, null, 2));
        return;
    }
    log("info", `[update] web panel requested a pin of the installed version ${duration ? `for ${duration}` : "indefinitely"}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await pinCurrentAction(VERSION, duration), null, 2));
}

/** POST /__bili/update/pin/clear — release the local version pin (#6804).
 *  Always HTTP 200 {ok, error?}. */
async function handleUpdatePinClear(res: http.ServerResponse, log: (level: string, msg: string) => void): Promise<void> {
    log("info", `[update] web panel requested to release the version pin`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await clearPinAction(), null, 2));
}

// #2861: server-side dismissal of a host-plugin notice (body {"id": string}).
async function handleHostPluginDismiss(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): Promise<void> {
    let id = "";
    try {
        const doc: unknown = JSON.parse((await readBody(req)).toString("utf8"));
        if (doc && typeof doc === "object" && typeof (doc as { id?: unknown })["id"] === "string") id = (doc as { id: string })["id"];
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: 'expected JSON body {"id": "<notice id>"}' }, null, 2));
        return;
    }
    if (!dismissHostPlugin(id)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown host plugin notice: ${id}` }, null, 2));
        return;
    }
    log("info", `[host-plugin] notice ${id} dismissed via web UI`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }, null, 2));
}

// #5079: server-side dismissal of the pck default-off upgrade notice (body {"id": string}).
async function handleNoticeDismiss(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): Promise<void> {
    let id = "";
    try {
        const doc: unknown = JSON.parse((await readBody(req)).toString("utf8"));
        if (doc && typeof doc === "object" && typeof (doc as { id?: unknown })["id"] === "string") id = (doc as { id: string })["id"];
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: 'expected JSON body {"id": "<notice id>"}' }, null, 2));
        return;
    }
    // #5548 P2/P3 fix: persistent dismissals are stored CONTENT-ADDRESSED
    // (id@hash) exactly like the visibility gate filters on them — storing
    // the bare id landed on the builtin allowlist and 400'd every file/feed
    // dismissal (caught by live smoke test 2026-11-03).
    const localKey = localDismissKey(id);
    const remoteKey = localKey === undefined ? remoteDismissKey(id) : undefined;
    const declMode = localKey !== undefined ? localDismissMode(id) : remoteKey !== undefined ? remoteDismissMode(id) : "builtin";
    if (declMode === "always") {
        log("info", `[notices] dismiss for always-mode ${id} accepted as no-op`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }, null, 2));
        return;
    }
    if (declMode === "instance") {
        markInstanceDismissal(id);
        log("info", `[notices] instance-mode ${id} dismissed for this process`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }, null, 2));
        return;
    }
    if (!dismissUpgradeNotice(localKey ?? remoteKey ?? id)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown notice: ${id}` }, null, 2));
        return;
    }
    log("info", `[notices] notice ${id} dismissed via web UI`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }, null, 2));
}

// #3923/#3959: dismiss the surfaced split-brain notice (body {"sessionId": string}).
async function handleSplitBrainAck(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): Promise<void> {
    let sessionId = "";
    try {
        const doc: unknown = JSON.parse((await readBody(req)).toString("utf8"));
        if (doc && typeof doc === "object" && typeof (doc as { sessionId?: unknown })["sessionId"] === "string") sessionId = (doc as { sessionId: string })["sessionId"];
    } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: 'expected JSON body {"sessionId": "<session id>"}' }, null, 2));
        return;
    }
    if (!ackSplitBrainContest(sessionId)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `no surfaced split-brain entry for session: ${sessionId}` }, null, 2));
        return;
    }
    // #4626: full id — .slice(0, 8) of "session-…" renders literally "session-"
    log("info", `[storage] split-brain notice for session ${sessionId} acknowledged via web UI`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }, null, 2));
}

// ---- #2671 Phase 2: replica (checkpoint) helpers --------------------------

/** checkpoints row (snake_case) → HTTP payload (camelCase). */
function serializeReplica(row: {
    cp_id: string;
    session_id: string;
    seq_at: number;
    block_set_hash: string;
    kind: string;
    created_at: number;
    pinned: number;
    label: string | null;
}): { cpId: string; sessionId: string; seqAt: number; blockSetHash: string; kind: string; createdAt: number; pinned: boolean; label: string | null } {
    return { cpId: row.cp_id, sessionId: row.session_id, seqAt: row.seq_at, blockSetHash: row.block_set_hash, kind: row.kind, createdAt: row.created_at, pinned: row.pinned === 1, label: row.label };
}

function replicaIdFromUrl(url: string, suffix = ""): string | null {
    const id = url.slice("/__bili/replicas/".length, url.length - suffix.length);
    return id && !id.includes("/") ? decodeURIComponent(id) : null;
}

/** GET /__bili/memory — resident-pool diagnostics (#R3): process numbers plus
 * the per-session resident breakdown (lastMessages / pluginSnapshot /
 * blockContents / state / other). Read-only, loopback-gated
 * with the rest of /__bili. Top 25 sessions by bytes. */
async function sendMemoryReport(res: http.ServerResponse): Promise<void> {
    let peakRssBytes: number | null = null;
    try {
        const status = fs.readFileSync("/proc/self/status", "utf8");
        const m = status.match(/VmHWM:\s+(\d+) kB/);
        if (m) peakRssBytes = Number(m[1]) * 1024;
    } catch {
        // non-linux: peak stays null
    }
    const mu = process.memoryUsage();
    const report = memoryReport();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        ok: true,
        process: { rssBytes: mu.rss, heapUsedBytes: mu.heapUsed, heapTotalBytes: mu.heapTotal, externalBytes: mu.external, peakRssBytes },
        pool: report.pool,
        breakdown: report.breakdown,
        sessions: report.sessions.slice(0, 25),
    }, null, 2));
}

async function sendReplicasList(res: http.ServerResponse, url: string): Promise<void> {
    const store = getStore();
    if (!store.replicasAvailable()) {
        res.writeHead(501, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "replicas require the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full" }));
        return;
    }
    const q = new URL(url, "http://localhost").searchParams.get("sessionId");
    const rows = await store.listReplicas(q ?? undefined);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, replicas: rows.map(serializeReplica) }, null, 2));
}

async function sendReplicaDetail(res: http.ServerResponse, url: string): Promise<void> {
    const store = getStore();
    if (!store.replicasAvailable()) {
        res.writeHead(501, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "replicas require the unified store — start this instance with BILI_STORAGE_UNIFIED=shadow|full" }));
        return;
    }
    const cpId = replicaIdFromUrl(url);
    if (!cpId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "expected /__bili/replicas/<cpId>" }));
        return;
    }
    try {
        const row = (await store.listReplicas()).find((r) => r.cp_id === cpId);
        if (!row) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: `checkpoint not found: ${cpId}` }));
            return;
        }
        const byteLen = await store.replicaByteLen(cpId);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, replica: { ...serializeReplica(row), byteLen } }, null, 2));
    } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
}

function sendStats(res: http.ServerResponse): void {
    const all = listSessions();
    const sessions = all.map((s) => {
        const sw = readModelSwitchStats(s);
        const ks = readKeySwitchStats(s);
        const ps = readPromptSwitchStats(s);
        const js = readProjSwitchStats(s);
        return {
            id: s.id,
            protocol: s.meta.protocol,
            upstream: s.meta.upstreamOrigin,
            label: s.meta.label,
            title: s.meta.hostTitle ?? s.meta.title,
            requests: s.stats.requests,
            contextTokens: s.stats.contextTokens,
            contextTokensSource: s.stats.contextTokensSource,
            inputTokens: s.stats.inputTokens,
            cachedTokens: s.stats.cachedTokens,
            outputTokens: s.stats.outputTokens,
            cacheSamples: s.stats.cacheSamples,
            cacheHitPct: s.stats.cacheSamples > 0 && s.stats.inputTokens > 0 ? Math.round(s.stats.cachedTokens / s.stats.inputTokens * 100) : null,
            lastModel: typeof s.metadata.lastModel === "string" ? s.metadata.lastModel : undefined,
            modelSwitches: sw?.count ?? 0,
            switchMissedTokens: sw?.missedTokens ?? 0,
            keySwitches: ks?.count ?? 0,
            keySwitchMissedTokens: ks?.missedTokens ?? 0,
            promptSwitches: ps?.count ?? 0,
            promptSwitchMissedTokens: ps?.missedTokens ?? 0,
            projSwitches: js?.count ?? 0,
            projSwitchMissedTokens: js?.missedTokens ?? 0,
            // #3671 direction 4: decompress usage — the model side already sees
            // this via acp_status RETRIEVAL QUALITY (#1336); humans never did.
            // `blocks` (same definition as the web list) is the fold-count
            // denominator so the restore:fold ratio is computable from one endpoint.
            wholeBlockRestores: s.stats.wholeBlockRestores ?? 0,
            blocks: s.state.blocks.length,
            // #901: window credibility — trusted (configured/registry) window vs the
            // largest input recent successful turns actually got through. A wide gap
            // means the provider overstates its window.
            contextWindow: typeof s.metadata.effectiveContextLimit === "number" ? s.metadata.effectiveContextLimit : undefined,
            lastSeen: new Date(s.lastSeen).toISOString(),
            restored: s.restored === true,
        };
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ sessions, blindTunnels: getBlindTunnelStats(), unrecognizedPaths: getUnrecognizedPathStats(), conflicts: summarizeConflicts(all) }, null, 2));
}

/** #2152: the `advisory` field exposed by BOTH /__bili/status and /__bili/overview —
 *  computed once and shared so the two surfaces cannot drift apart again (that
 *  divergence is what left the web banner dead: overview never carried the field).
 *  null when no advisory is active; otherwise the active entry plus targetFailed
 *  (pinned target unresolvable on the registry → banner falls back to @latest). */
function currentAdvisoryPayload() {
    const adv = getAdvisoryState();
    return adv.active ? { ...adv.active, targetFailed: cannotResolveTarget(adv.lastError) } : null;
}

/** #3619: the `updatePolicy` field exposed by BOTH /__bili/status and
 *  /__bili/overview (same single-source discipline as the advisory payload):
 *  whether auto-upgrades are frozen/pinned right now, which policy source is
 *  in effect, and the staggered upgrade moment when one is pending. */
function updatePolicyPayload() {
    const st = getUpdatePolicyState();
    const planned = getPlannedUpgrade();
    return {
        source: st?.source ?? "unknown",
        fetchedAt: st?.fetchedAt !== undefined ? new Date(st.fetchedAt).toISOString() : null,
        hold: st?.doc?.hold ?? false,
        pinned: st?.doc?.pinned ?? null,
        blocked: st?.doc?.blocked ?? [],
        error: st?.error ?? null,
        plannedUpgrade: planned ? { tag: planned.tag, version: planned.version, at: new Date(planned.at).toISOString() } : null,
    };
}

/** Stale-install state for the web UI badge (#811): whether the on-disk
 *  version is newer than the running process, plus the opt-in flag state and
 *  the live in-flight request count. */
// #1870/#1977 web surface: the /acp panel and acp_status carry the critical
// update payload, but the web UI had NO update notice at all — the browser only
// had the disk-vs-running stale banner. Shared single source (the #2152
// advisory-parity lesson): one helper feeds BOTH /__bili/status and
// /__bili/overview, so the web banner's data source can never drift from the
// panel's. STRUCTURED, not a baked English sentence: the client composes the
// sentence per locale (zh/en) from kind/version/summary, and "available"
// carries the MINIMUM fixed version so every locale can say "v{version} 或更新版本 /
// v{version} or newer". null when the span is invisible (routine/recommended-
// only or clean install — silent by default, #1977).
function updateReadyPayload(): { kind: "available" | "ready"; version: string; summary: string } | null {
    return updateBannerPayload(getUpdateVisibility(VERSION));
}

// laneHost: the host:port this lane was addressed by (req.headers.host) — surfaces on
// the status/overview wires so multi-lane machines can tell instances apart.
async function sendStatus(res: http.ServerResponse, opts: ProxyOptions, laneHost?: string): Promise<void> {
    let diskVersion: string | undefined;
    let stale = false;
    let lastInstall: Awaited<ReturnType<typeof getLastInstall>>;
    try {
        ({ diskVersion, stale } = await detectStaleInstall(PACKAGE_NAME, VERSION));
        // #3754: which channel put the on-disk version there — fresh read per
        // call so installs done by other processes are visible too. Fail-open
        // inside getLastInstall (absent/corrupt → undefined).
        lastInstall = await getLastInstall();
    } catch {
        // fs hiccup: report running state only, never fail the status endpoint
    }
    res.writeHead(200, { "content-type": "application/json" });
    const splitWarnings = splitSessionWarnings(listSessions());
    for (const w of splitWarnings) {
        if (!splitWarnedBases.has(w.base)) {
            splitWarnedBases.add(w.base);
            loggerLog("warn", `split-session canary (#2170): conversation ${w.base} has live traffic under multiple session keys (design persona forks are excluded): ${w.sessions.map((s) => `${s.id} (requests=${s.requests})`).join("; ")}. For a non-persona host this is the #2165 failure shape (stolen anchor / never-compressing split) — investigate if unexpected.`);
        }
    }
    res.end(JSON.stringify({ version: VERSION, commit: BUILD_COMMIT, origin: laneHost ?? null, diskVersion, stale, lastInstall, updateReady: updateReadyPayload(), autoRestartOnUpdate: opts.autoRestartOnUpdate, advisory: currentAdvisoryPayload(), resolverWedge: getResolverWedgeState(), updatePolicy: updatePolicyPayload(), pluginAdvisories: detectCostAdvisories(process.env), inFlight: totalInFlight(), splitSessions: splitWarnings, conflicts: summarizeConflicts(listSessions()), storage: storageStatusWire(), snapshotShadow: snapshotShadowStatusWire(), attribution: attributionStatusWire() }, null, 2));
}

// #2090 plan A — read-only view backing the web UI's "Signed upstreams" card:
// every known/observed signature scheme with its current effective policy,
// plus the remembered refusals and which of them are still unresolved.
function sendResignStatus(res: http.ServerResponse): void {
    const names = new Set<string>([...Object.keys(KNOWN_SIGNATURE_SCHEMES), ...Object.keys(readPendingRefusals())]);
    const schemes: Record<string, { known?: { label: string; source: string; builtIn?: boolean }; builtIn: boolean; enabled: boolean; passthrough: boolean; passthroughApplies: boolean }> = {};
    for (const name of [...names].sort()) {
        const st = resolveResignSettings(process.env, undefined, name);
        schemes[name] = { known: KNOWN_SIGNATURE_SCHEMES[name], builtIn: name === APIG_RESIGN_SCHEME, enabled: st.enabled, passthrough: st.passthrough, passthroughApplies: name === APIG_RESIGN_SCHEME };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        builtinScheme: APIG_RESIGN_SCHEME,
        builtinCredentialSource: "dsh credentials service (jet-hub state.json) — the only scheme bili re-signs itself",
        envOverrides: { BILI_RESIGN: process.env.BILI_RESIGN ?? null, BILI_RESIGN_PASSTHROUGH: process.env.BILI_RESIGN_PASSTHROUGH ?? null },
        schemes,
        pending: readPendingRefusals(),
        unresolved: Object.keys(unresolvedRefusals()),
    }, null, 2));
}

async function sendOverview(res: http.ServerResponse, opts: ProxyOptions, laneHost?: string): Promise<void> {
    let diskVersion: string | undefined;
    let stale = false;
    let lastInstall: Awaited<ReturnType<typeof getLastInstall>>;
    try {
        ({ diskVersion, stale } = await detectStaleInstall(PACKAGE_NAME, VERSION));
        // #3754: same single-source read as sendStatus (#2152 parity).
        lastInstall = await getLastInstall();
    } catch {
        // fs hiccup: report running state only, never fail the overview endpoint
    }
    let overview;
    try {
        overview = await buildOverview();
    } catch (error) {
        loggerLog("error", `[acp-web] overview failed: ${String(error)}`);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "failed to load session data" }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        overview,
        version: VERSION,
        origin: laneHost ?? null,
        commit: BUILD_COMMIT,
        diskVersion,
        stale,
        lastInstall,
        updateReady: updateReadyPayload(),
        autoRestartOnUpdate: opts.autoRestartOnUpdate,
        advisory: currentAdvisoryPayload(),
        resolverWedge: getResolverWedgeState(),
        updatePolicy: updatePolicyPayload(),
        pluginAdvisories: detectCostAdvisories(process.env),
        hostPluginNotices: visibleHostPluginNotices(process.env),
        notices: mergedNotices(process.env, remoteAnnouncementPayloads()),
        inFlight: totalInFlight(),
        blindTunnels: getBlindTunnelStats(),
        conflicts: summarizeConflicts(listSessions()),
        passthrough: { enabled: !!opts.passthrough, source: opts.passthroughSource },
        alerts: getUpstreamAlerts(),
        pckSuppressions: pckAblations(),
        storage: storageStatusWire(),
        attribution: attributionStatusWire(),
    }, null, 2));
}

/** #3040: generic diagnostics report — copyable blob + prefilled GitHub issue
 *  link. Loopback-gated like every other /__bili/* route; never throws. */
async function sendDiagnostics(res: http.ServerResponse, url: string | null): Promise<void> {
    let topic: string | undefined;
    try {
        topic = new URL(url ?? "/__bili/diagnostics", "http://localhost").searchParams.get("topic") ?? undefined;
    } catch {
        topic = undefined;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await buildDiagnostics(topic), null, 2));
}

/** #1937：携带搜索、协议、客户端、状态或分页参数时，启用服务端筛选分页。
 *  无参数时保留原响应结构，兼容旧界面；每页最多返回 200 条。 */
async function sendWebSessions(res: http.ServerResponse, req: http.IncomingMessage): Promise<void> {
    const u = new URL(req.url ?? "/__bili/sessions", "http://localhost");
    let body: Record<string, unknown>;
    try {
        const paged =
            u.searchParams.has("page") ||
            u.searchParams.has("pageSize") ||
            u.searchParams.has("q") ||
            u.searchParams.has("protocol") ||
            u.searchParams.has("client") ||
            u.searchParams.has("state") ||
            u.searchParams.has("kind");
        if (paged) {
            const rawSize = Number(u.searchParams.get("pageSize"));
            const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(Math.floor(rawSize), 200) : 50;
            const rawPage = Number(u.searchParams.get("page"));
            const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
            const rawState = u.searchParams.get("state");
            const state = rawState === "live" || rawState === "history" ? rawState : undefined;
            const rawKind = u.searchParams.get("kind");
            const kind = rawKind === "top" || rawKind === "child" ? rawKind : undefined;
            body = {
                ...(await buildSessionPage({
                    q: u.searchParams.get("q") ?? undefined,
                    protocol: u.searchParams.get("protocol") ?? undefined,
                    client: u.searchParams.get("client") ?? undefined,
                    state,
                    kind,
                    page,
                    pageSize,
                })),
                hiddenEmpty: hiddenEmptyCount(),
            };
        } else {
            const sessions = await buildSessionList();
            body = { sessions, hiddenEmpty: hiddenEmptyCount(), total: sessions.length };
        }
    } catch (error) {
        loggerLog("error", `[acp-web] sessions list failed: ${String(error)}`);
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "failed to load session data" }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body, null, 2));
}

/** #1426 web UI run-log viewer: tail of the retained logger generations (sealed
 *  history oldest-first, then bili.log), optionally filtered by a
 *  case-insensitive substring (?q=). ?lines= caps the tail at 2000; ?raw=1
 *  streams the same tail as a .txt download. */
async function sendWebLogs(res: http.ServerResponse, req: http.IncomingMessage): Promise<void> {
    const u = new URL(req.url ?? "/__bili/logs", "http://localhost");
    const q = (u.searchParams.get("q") ?? "").trim();
    const fullDownload = u.searchParams.get("raw") === "1" && u.searchParams.get("all") === "1";
    let n = Number(u.searchParams.get("lines") ?? "500");
    if (!Number.isFinite(n) || n <= 0) n = 500;
    // The viewer and filtered download are bounded tails. Full exports stream
    // every readable retained row below instead of silently applying a tail cap.
    n = Math.min(Math.floor(n), 2000);
    // Context expansion (ctx=N rows around each hit) and time window (win=Ss
    // around [firstHit, lastHit]) — selection logic lives in web/logs-query.ts
    // (unit-tested streaming selector); win wins over ctx when both are given.
    let ctx = Number(u.searchParams.get("ctx") ?? "0");
    if (!Number.isFinite(ctx) || ctx < 0) ctx = 0;
    ctx = Math.min(Math.floor(ctx), 50);
    let win = Number(u.searchParams.get("win") ?? "0");
    if (!Number.isFinite(win) || win < 0) win = 0;
    win = Math.min(Math.floor(win), 3600);
    // Level filter — only "error" is supported; any other value is ignored.
    const level = u.searchParams.get("level") === "error" ? "error" : undefined;
    const logFile = getLogPath() ?? defaultLogFile();
    // ONE enumeration shared with every other default reader: the active file
    // plus every immutable sealed generation, oldest first.
    const existing = logGenerations(logFile).map((g) => g.path);
    const unreadable: string[] = [];
    const onReadError = (file: string, error: NodeJS.ErrnoException): void => {
        unreadable.push(file);
        process.stderr.write(`[logs] cannot read ${file}: ${error.code ?? error.message}\n`);
    };
    if (fullDownload) {
        // Probe the first complete line before sending headers, using the same
        // reader and cleanup path. Later rotation/read failures abort the body;
        // this is a best-effort traversal, never a stable snapshot.
        const readable: string[] = [];
        for (const file of existing) {
            let opened = true;
            for await (const _line of readLogFileLines(file, {
                onError: (failed, error) => { opened = false; onReadError(failed, error); },
            })) break;
            if (opened) readable.push(file);
        }
        res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": "attachment; filename=\"billion-context-full-log.txt\"",
            ...(unreadable.length > 0 ? { "x-bili-log-incomplete": String(unreadable.length) } : {}),
        });
        async function* exportedLines(): AsyncGenerator<string> {
            let first = true;
            for await (const line of readLogLines(readable)) {
                yield first ? line : "\n" + line;
                first = false;
            }
        }
        try {
            await pipeline(Readable.from(exportedLines(), { objectMode: false }), res);
        } catch (error) {
            // pipeline closes the response and source iterator. A failed body
            // must reject the download, not masquerade as a complete export.
            process.stderr.write(`[logs] full download interrupted: ${String(error)}\n`);
            res.destroy();
        }
        return;
    }
    const r = await queryLogFiles(existing, q, { ctx, winSec: win, n, level }, { onError: onReadError });
    if (u.searchParams.get("raw") === "1") {
        res.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": "attachment; filename=\"billion-context-log.txt\"",
            // A download cannot carry an inline caveat without corrupting the
            // data, so an incomplete answer is flagged in the headers instead.
            ...(unreadable.length > 0 ? { "x-bili-log-incomplete": String(unreadable.length) } : {}),
        });
        res.end(r.lines.join("\n"));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
        path: logFile,
        // Honest retention answer: which generations exist, how much history
        // they really span, and why it is short when it is. Never claims a
        // 48h window the budget did not keep.
        retention: logRetentionStatus() ?? null,
        total: r.total,
        shown: r.shown,
        omitted: r.omitted,
        lines: r.lines,
        ...(r.isMatch ? { isMatch: r.isMatch } : {}),
        ...(r.errFlags ? { errFlags: r.errFlags } : {}),
        // Non-empty means the answer covers only the readable generations; the
        // client must not present it as the whole retained history.
        ...(unreadable.length > 0 ? { unreadable } : {}),
    }, null, 2));
}

async function sendWebSessionDetail(res: http.ServerResponse, url: string): Promise<void> {
    const prefix = "/__bili/sessions/";
    const suffix = "/detail";
    let id = "";
    try {
        id = decodeURIComponent(url.slice(prefix.length, -suffix.length));
    } catch {
        // malformed percent-encoding → treat as unknown session (404 below)
    }
    const detail = await buildSessionDetail(id);
    if (!detail) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${id}` }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(detail, null, 2));
}

// #4173: minimal edge set for the tree thumbnail — see buildSessionTree.
async function sendWebSessionTree(res: http.ServerResponse, url: string): Promise<void> {
    const prefix = "/__bili/sessions/";
    const suffix = "/tree";
    let id = "";
    try {
        id = decodeURIComponent(url.slice(prefix.length, -suffix.length));
    } catch {
        // malformed percent-encoding → unknown session (404 below)
    }
    const tree = await buildSessionTree(id);
    if (!tree) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${id}` }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(tree));
}

// #3917: `/__bili/sessions/<id>/block-content?blockId=bN&view=one|full`.
const BLOCK_CONTENT_PATH = "/block-content";

function isBlockContentPath(url: string): boolean {
    const q = url.indexOf("?");
    const path = q === -1 ? url : url.slice(0, q);
    return path.startsWith("/__bili/sessions/") && path.endsWith(BLOCK_CONTENT_PATH);
}

async function sendWebBlockContent(res: http.ServerResponse, url: string): Promise<void> {
    const u = new URL(url, "http://localhost");
    const pathname = u.pathname;
    const prefix = "/__bili/sessions/";
    let id = "";
    try {
        id = decodeURIComponent(pathname.slice(prefix.length, -BLOCK_CONTENT_PATH.length));
    } catch {
        // malformed percent-encoding → unknown session below
    }
    const blockId = u.searchParams.get("blockId") ?? "";
    const view: BlockContentView = u.searchParams.get("view") === "full" ? "full" : "one";
    if (!id || !blockId) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing session id or blockId" }));
        return;
    }
    const result = await buildBlockContent(id, blockId, view);
    if (!result.ok) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: result.reason, reason: result.reason, session: id, blockId }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
}

// #9841: `/__bili/sessions/<id>/flow` — the egress_flow record's log view:
// keyset pages (metadata only) by op_seq, and one op's payload/bytes on
// click (?opSeq=N).
const SESSION_FLOW_PATH = "/flow";

function isSessionFlowPath(url: string): boolean {
    const q = url.indexOf("?");
    const path = q === -1 ? url : url.slice(0, q);
    return path.startsWith("/__bili/sessions/") && path.endsWith(SESSION_FLOW_PATH);
}

async function sendWebSessionFlow(res: http.ServerResponse, url: string): Promise<void> {
    const u = new URL(url, "http://localhost");
    const prefix = "/__bili/sessions/";
    let id = "";
    try {
        id = decodeURIComponent(u.pathname.slice(prefix.length, -SESSION_FLOW_PATH.length));
    } catch {
        // malformed percent-encoding → no session id → 400 below
    }
    if (!id) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing session id" }));
        return;
    }
    const opSeqParam = u.searchParams.get("opSeq");
    if (opSeqParam !== null) {
        const opSeq = Number(opSeqParam);
        if (!Number.isSafeInteger(opSeq) || opSeq <= 0) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "bad opSeq", session: id }));
            return;
        }
        const result = buildEgressFlowOp(id, opSeq);
        if (!result.ok || !result.op) {
            const reason = result.reason ?? "unknown-op";
            // A missing op is a 404; a store that cannot answer at all is a
            // 503 — the same split the list path makes. A DB failure must
            // not read as "no such op".
            const status = reason === "unknown-op" ? 404 : 503;
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: reason, reason, session: id, opSeq }));
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
        return;
    }
    const limitRaw = Number(u.searchParams.get("limit") ?? "200");
    const limit = Number.isSafeInteger(limitRaw) && limitRaw > 0 ? limitRaw : 200;
    // #9841 (owner ask): before=<opSeq> walks the log BACKWARDS (上一页);
    // after=<opSeq> forwards; end=1 jumps to the last page. before wins when
    // both are present (the client never sends both).
    const beforeRaw = u.searchParams.get("before");
    if (beforeRaw !== null) {
        const before = Number(beforeRaw);
        if (!Number.isSafeInteger(before) || before <= 0) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "bad before", session: id }));
            return;
        }
        const back = buildEgressFlowPageBefore(id, before, limit);
        if (!back.ok) {
            const reason = back.reason ?? "unreadable";
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: reason, reason, session: id }));
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(back));
        return;
    }
    const afterRaw = Number(u.searchParams.get("after") ?? "0");
    const after = Number.isSafeInteger(afterRaw) && afterRaw > 0 ? afterRaw : 0;
    const result = buildEgressFlowPage(id, after, limit, u.searchParams.get("end") === "1");
    if (!result.ok) {
        const reason = result.reason ?? "unreadable";
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: reason, reason, session: id }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
}

// #3917: `/__bili/sessions/<id>/message?ref=mNNNNN` — one folded message's text.
const SESSION_MESSAGE_PATH = "/message";

function isSessionMessagePath(url: string): boolean {
    const q = url.indexOf("?");
    const path = q === -1 ? url : url.slice(0, q);
    return path.startsWith("/__bili/sessions/") && path.endsWith(SESSION_MESSAGE_PATH);
}

async function sendWebSessionMessage(res: http.ServerResponse, url: string): Promise<void> {
    const u = new URL(url, "http://localhost");
    const prefix = "/__bili/sessions/";
    let id = "";
    try {
        id = decodeURIComponent(u.pathname.slice(prefix.length, -SESSION_MESSAGE_PATH.length));
    } catch {
        // malformed percent-encoding → unknown session below
    }
    const ref = u.searchParams.get("ref") ?? "";
    if (!id || !ref) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing session id or ref" }));
        return;
    }
    const result = await buildMessageContent(id, ref);
    if (!result.ok) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: result.reason, reason: result.reason, session: id, ref }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
}

async function sendSessionReport(res: http.ServerResponse, url: string): Promise<void> {
    const q = new URL(url, "http://localhost").searchParams;
    const id = q.get("session");
    if (!id) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing session" }));
        return;
    }
    const detail = await buildSessionDetail(id);
    if (!detail) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `unknown session: ${id}` }));
        return;
    }
    const opts = { mask: q.get("mask") !== "off", lang: q.get("lang") === "en" || q.get("lang") === "ko" ? String(q.get("lang")) : "zh-CN" };
    if (q.get("format") === "svg") {
        const r = buildSessionReportSvg(detail, opts);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ svg: r.svg, w: r.w, h: r.h }));
        return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ md: buildSessionReportMd(detail, opts) }));
}
