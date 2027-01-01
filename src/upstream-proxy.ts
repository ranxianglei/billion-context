import { execFile, execFileSync } from "node:child_process";
import net from "node:net";
import tls from "node:tls";
import { Pool, ProxyAgent } from "undici";
import type { ProviderRoutes, ProxyOptions } from "./config.js";
import { log as loggerLog } from "./logger.js";
import { maskHostInText, maskHostPortForDisplay, maskUrlForLog, maskIpsInText, maskUrlsInText, redactSecretsInText } from "./log-mask.js";
import { autoSelectFamilyAttemptTimeoutMs, upstreamTimeoutMs } from "./fetch-util.js";
import { classifyUpstreamFailure, hintWithSkippedProxy, isTlsTrustCode, redactProxyUrl, tlsTrustRemediation, type SkippedProxyInfo, type UpstreamFailureDetail } from "./upstream-fail.js";
import { upstreamCaIdentity, upstreamExtraCa } from "./upstream-ca.js";
import { proxyKeepAliveMaxMs as knobProxyKeepAliveMaxMs } from "./knobs.js";

type ParsedHttpProxy = {
    url: string;
    host: string;
    port: number;
    protocol: "http:" | "https:";
    authorization?: string;
};

export type ProxyFallbackOptions = {
    httpProxy?: string;
    httpsProxy?: string;
    allProxy?: string;
    noProxy?: string;
    biliPort?: number;
    systemProxy?: WindowsSystemProxy;
    globalSource?: "bili-env" | "web-manual" | "config" | "auto" | "direct";
    /** True only when the user EXPLICITLY set proxy mode "direct". The default
     *  unset mode also parses as "direct" but means "no preference" — in that
     *  case an empty globalProxy must fall through to env proxy discovery. */
    explicitDirect?: boolean;
    /** #2809: true only when NO proxy mode was set anywhere (unset → defaults
     *  to direct). Unlike explicitDirect (which gates the SHORT-CIRCUIT), this
     *  only arms the diagnostic peek: a fail-fast failure may name the proxy
     *  the auto chain would have picked. Egress stays direct either way. */
    defaultDirect?: boolean;
};

export type UpstreamProxyDecision = {
    proxy?: string;
    source: string;
    autoConfigUrl?: string;
    /** #2809: set when the decision is default-direct while the auto chain
     *  WOULD have picked a proxy for this host. Diagnostic-only — never read
     *  by egress decisions, only by failure renderers (log/502/alert). */
    skippedProxy?: SkippedProxyInfo;
};

type WindowsSystemProxy = {
    enabled: boolean;
    http?: string;
    https?: string;
    bypass?: string;
    autoConfigUrl?: string;
};

type UpstreamConnectionStatus = {
    url?: string;
    proxy?: string;
    connected?: boolean;
    error?: string;
    checkedAt?: string;
};

const dispatcherCache = new Map<string, ProxyAgent>();
let dispatcherCaIdentity: string | undefined;
let lastConnection: UpstreamConnectionStatus = {};
let windowsProxyCache: { at: number; value: WindowsSystemProxy } | undefined;

function defaultPort(protocol: string): number {
    return protocol === "https:" ? 443 : 80;
}

function hostIsLoopback(host: string): boolean {
    const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
    return normalized === "localhost" ||
        normalized === "0.0.0.0" ||
        normalized === "::" ||
        normalized === "::1" ||
        normalized === "0:0:0:0:0:0:0:1" ||
        normalized.startsWith("127.") ||
        normalized.startsWith("::ffff:127.") ||
        /^::ffff:7f[0-9a-f]{2}:/.test(normalized);
}

function proxyAuthorization(url: URL): string | undefined {
    if (!url.username && !url.password) return undefined;
    const username = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

export function parseHttpProxy(proxy?: string, biliPort?: number): ParsedHttpProxy | undefined {
    if (!proxy || typeof proxy !== "string" || !proxy.trim()) return undefined;
    const candidate = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(proxy.trim()) ? proxy.trim() : `http://${proxy.trim()}`;
    let url: URL;
    try {
        url = new URL(candidate);
    } catch {
        return undefined;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return undefined;
    const port = url.port ? Number.parseInt(url.port, 10) : defaultPort(url.protocol);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    if (biliPort && hostIsLoopback(url.hostname) && port === biliPort) {
        throw new Error(`upstream proxy would loop back into bili: ${redactProxyUrl(url.href)}`);
    }
    return {
        url: url.href,
        host: url.hostname.replace(/^\[|\]$/g, ""),
        port,
        protocol: url.protocol,
        ...(proxyAuthorization(url) ? { authorization: proxyAuthorization(url) } : {}),
    };
}

/** Non-http(s) scheme of a proxy value (e.g. "socks5h"), or undefined when the
 *  value is empty/unparseable/http(s). MUST stay in sync with parseHttpProxy's
 *  schemeless `http://` normalization — otherwise a bare `host:port` would be
 *  flagged unsupported while parseHttpProxy accepts it. */
export function unsupportedProxyScheme(proxy?: string): string | undefined {
    if (!proxy || typeof proxy !== "string" || !proxy.trim()) return undefined;
    const candidate = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(proxy.trim()) ? proxy.trim() : `http://${proxy.trim()}`;
    let url: URL;
    try {
        url = new URL(candidate);
    } catch {
        return undefined;
    }
    return url.protocol === "http:" || url.protocol === "https:" ? undefined : url.protocol.replace(/:$/, "");
}

const warnedUnsupportedSchemes = new Set<string>();

function warnUnsupportedScheme(source: string, value: string, scheme: string): void {
    const key = `${source}\u0000${scheme}`;
    if (warnedUnsupportedSchemes.has(key)) return;
    warnedUnsupportedSchemes.add(key);
    loggerLog("warn", `[upstream-proxy] ignoring ${source}=${redactProxyUrl(value)}: scheme "${scheme}" is not supported — only http:// and https:// proxy origins work. For Clash/mihomo, point bili at the same mixed port over http:// (e.g. http://127.0.0.1:7890).`);
}

const warnedInvalidOrigins = new Set<string>();

function warnInvalidProxyOrigin(value: string): void {
    const key = redactProxyUrl(value) ?? value;
    if (warnedInvalidOrigins.has(key)) return;
    warnedInvalidOrigins.add(key);
    loggerLog("warn", `[upstream-proxy] ignoring proxy=${key}: not a usable HTTP/HTTPS proxy origin (expected http://host:port).`);
}

export function validateHttpProxy(proxy: string | undefined, biliPort?: number): void {
    if (!proxy?.trim()) return;
    const scheme = unsupportedProxyScheme(proxy);
    if (scheme) {
        throw new Error(`upstream proxy uses unsupported scheme "${scheme}" (${redactProxyUrl(proxy)}) — only http:// and https:// proxies are supported; for Clash/mihomo use the same mixed port over http:// (e.g. http://127.0.0.1:7890)`);
    }
    if (!parseHttpProxy(proxy, biliPort)) {
        throw new Error(`upstream proxy must be an HTTP/HTTPS proxy origin: ${redactProxyUrl(proxy)}`);
    }
}

function targetUrl(upstreamUrl: string | undefined): URL | undefined {
    if (!upstreamUrl) return undefined;
    try {
        return new URL(upstreamUrl.replace(/^mitm:\/\//, "https://"));
    } catch {
        return undefined;
    }
}

function parseFallbackProxy(proxy: string | undefined, biliPort?: number): ParsedHttpProxy | undefined {
    try {
        return parseHttpProxy(proxy, biliPort);
    } catch {
        return undefined;
    }
}

type NoProxyOptions = {
    /** Windows ProxyOverride grammar (#2502): `*` entries (Clash's default
     *  bypass list is `localhost;127.*;192.168.*;…;<local>`) glob-match the hostname —
     *  `.` stays literal, `*` matches any characters. NO_PROXY lists keep their
     *  conventional grammar where `*` only appears as a standalone item. */
    windowsBypass?: boolean;
};

function wildcardHostMatch(host: string, token: string): boolean {
    const pattern = "^" + token.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$";
    return new RegExp(pattern).test(host);
}

export function matchesNoProxy(target: URL, noProxy: string | undefined, options: NoProxyOptions = {}): boolean {
    if (!noProxy) return false;
    const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const port = target.port ? Number.parseInt(target.port, 10) : defaultPort(target.protocol);
    for (const raw of noProxy.split(/[;,]/)) {
        let token = raw.trim().toLowerCase();
        if (!token) continue;
        if (token === "*") return true;
        if (token === "<local>" && !host.includes(".")) return true;
        let tokenPort: number | undefined;
        if (token.startsWith("[")) {
            const bracket = token.indexOf("]");
            if (bracket > 0 && token[bracket + 1] === ":") {
                tokenPort = Number.parseInt(token.slice(bracket + 2), 10);
                token = token.slice(1, bracket);
            } else token = token.replace(/^\[|\]$/g, "");
        } else {
            const colon = token.lastIndexOf(":");
            if (colon > 0 && token.indexOf(":") === colon && /^\d+$/.test(token.slice(colon + 1))) {
                tokenPort = Number.parseInt(token.slice(colon + 1), 10);
                token = token.slice(0, colon);
            }
        }
        if (tokenPort !== undefined && tokenPort !== port) continue;
        // URL already canonicalizes the target's IPv6 spelling. Do the same
        // for literal entries, including expanded and IPv4-embedded forms.
        if (host.includes(":") && net.isIP(token) === 6) {
            const literal = targetUrl(`http://[${token}]`);
            if (literal) token = literal.hostname.slice(1, -1);
        }
        if (options.windowsBypass && token.includes("*") && wildcardHostMatch(host, token)) return true;
        const suffix = token.startsWith("*.") ? token.slice(1) : token.startsWith(".") ? token : undefined;
        if (suffix ? host.endsWith(suffix) || host === suffix.slice(1) : host === token) return true;
    }
    return false;
}

function parseWindowsProxyServer(value: string): Pick<WindowsSystemProxy, "http" | "https"> {
    const trimmed = value.trim();
    if (!trimmed) return {};
    if (!trimmed.includes("=")) {
        const normalized = parseHttpProxy(trimmed)?.url;
        return normalized ? { http: normalized, https: normalized } : {};
    }
    const result: Pick<WindowsSystemProxy, "http" | "https"> = {};
    for (const item of trimmed.split(";")) {
        const [scheme, address] = item.split("=", 2).map((part) => part?.trim());
        const normalizedScheme = scheme?.toLowerCase();
        if ((normalizedScheme === "http" || normalizedScheme === "https") && address) {
            const normalized = parseHttpProxy(address)?.url;
            if (normalized) result[normalizedScheme] = normalized;
        }
    }
    return result;
}

function registryValue(output: string, name: string): string | undefined {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return output.match(new RegExp(`^\\s*${escaped}\\s+REG_\\w+\\s+(.+)$`, "mi"))?.[1]?.trim();
}

const registryArgs = ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"];
const registryOptions = { encoding: "utf8", windowsHide: true, timeout: 3000 } as const;
let windowsProxyPending: Promise<WindowsSystemProxy> | undefined;

function decodeWindowsSystemProxy(output: string): WindowsSystemProxy {
    const enabledRaw = registryValue(output, "ProxyEnable");
    const enabled = enabledRaw === "0x1" || enabledRaw === "1";
    const proxy = enabled ? parseWindowsProxyServer(registryValue(output, "ProxyServer") ?? "") : {};
    const bypass = registryValue(output, "ProxyOverride");
    const autoConfigUrl = registryValue(output, "AutoConfigURL");
    return { enabled, ...proxy, ...(bypass && { bypass }), ...(autoConfigUrl && { autoConfigUrl }) };
}

function cachedWindowsSystemProxy(): WindowsSystemProxy | undefined {
    if (process.platform !== "win32") return { enabled: false };
    if (windowsProxyCache && Date.now() - windowsProxyCache.at < 5000) return windowsProxyCache.value;
    return undefined;
}

function readWindowsSystemProxy(): WindowsSystemProxy {
    const cached = cachedWindowsSystemProxy();
    if (cached) return cached;
    const now = Date.now();
    let value: WindowsSystemProxy = { enabled: false };
    try {
        value = decodeWindowsSystemProxy(execFileSync("reg", registryArgs, { ...registryOptions, stdio: ["ignore", "pipe", "ignore"] }));
    } catch {
    }
    windowsProxyCache = { at: now, value };
    return value;
}

function lookupWindowsSystemProxy(): Promise<WindowsSystemProxy> {
    if (windowsProxyPending) return windowsProxyPending;
    const snapshot = windowsProxyCache;
    const at = Date.now();
    const output = new Promise<string>((resolve, reject) => {
        execFile("reg", registryArgs, registryOptions, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    // Only the OS snapshot is shared. A synchronous upgrade/CONNECT can
    // acquire a newer one before this query completes.
    windowsProxyPending = output.then(decodeWindowsSystemProxy).catch(() => ({ enabled: false })).then(value => {
        if (windowsProxyCache === snapshot) windowsProxyCache = { at, value };
        return windowsProxyCache?.value ?? value;
    }).finally(() => { windowsProxyPending = undefined; });
    return windowsProxyPending;
}

export async function httpProxyDecision(
    opts: Pick<ProxyOptions, "routes" | "proxy" | "proxyFallback" | "auxProxyFallback">,
    upstreamUrl?: string,
    auxiliary = false,
): Promise<UpstreamProxyDecision> {
    const fallback = () => auxiliary ? opts.auxProxyFallback ?? opts.proxyFallback : opts.proxyFallback;
    const known = proxyDecision(opts.routes, opts.proxy, upstreamUrl, fallback() ?? {}, cachedWindowsSystemProxy);
    if (known) return known;
    const systemProxy = await lookupWindowsSystemProxy();
    // Reload mutates routes in place. Re-evaluate the live settings after
    // the OS read so the decision and the provider lane agree.
    const current = fallback();
    return resolveProxyDecision(opts.routes, opts.proxy, upstreamUrl, { ...current, systemProxy: current?.systemProxy ?? systemProxy });
}

export function resolveProxyDecision(
    routes: ProviderRoutes,
    globalProxy: string | undefined,
    upstreamUrl: string | undefined,
    fallback: ProxyFallbackOptions = {},
): UpstreamProxyDecision {
    return proxyDecision(routes, globalProxy, upstreamUrl, fallback, readWindowsSystemProxy)!;
}

function proxyDecision(
    routes: ProviderRoutes,
    globalProxy: string | undefined,
    upstreamUrl: string | undefined,
    fallback: ProxyFallbackOptions,
    readSystem: () => WindowsSystemProxy | undefined,
): UpstreamProxyDecision | undefined {
    const target = targetUrl(upstreamUrl);
    let bestKey = "";
    if (upstreamUrl) {
        for (const key of Object.keys(routes)) {
            if (upstreamUrl === key || upstreamUrl.startsWith(key + "/")) {
                if (key.length > bestKey.length) bestKey = key;
            }
        }
    }
    if (bestKey) {
        const routeProxy = routes[bestKey].proxy;
        if (routeProxy !== undefined) {
            if (!routeProxy.trim()) return { source: "provider-direct" };
            const parsed = parseHttpProxy(routeProxy, fallback.biliPort);
            if (!parsed) throw new Error(`invalid per-URL upstream proxy for ${bestKey}: ${redactProxyUrl(routeProxy)}`);
            return { proxy: parsed.url, source: "provider" };
        }
    }
    if (globalProxy === "" && fallback.explicitDirect) {
        // #2809: unset mode defaults to direct like explicit "direct", but means
        // "no preference". Peek at what the auto chain WOULD have picked so
        // failure diagnostics can name the skipped proxy. Egress stays direct
        // either way — only the diagnostic payload changes (#346/#357 intact).
        if (!fallback.defaultDirect) return { source: "direct" };
        const peek = autoDetectProxy(target, fallback, readSystem);
        if (!peek) return undefined;
        return peek.proxy ? { source: "direct", skippedProxy: { proxy: peek.proxy, source: peek.source } } : { source: "direct" };
    }
    const explicit = parseHttpProxy(globalProxy, fallback.biliPort)?.url;
    if (explicit) return { proxy: explicit, source: fallback.globalSource ?? "global" };
    return autoDetectProxy(target, fallback, readSystem);
}

/** Auto-detect tail shared by the normal flow and the #2809 default-direct
 *  peek: NO_PROXY → env tier → Windows bypass → Windows system proxy → direct. */
function autoDetectProxy(target: URL | undefined, fallback: ProxyFallbackOptions, readSystem: () => WindowsSystemProxy | undefined): UpstreamProxyDecision | undefined {
    if (target && matchesNoProxy(target, fallback.noProxy)) return { source: "no-proxy" };
    const environmentCandidates: Array<[string, string | undefined]> = target?.protocol === "http:"
        ? [["HTTP_PROXY", fallback.httpProxy], ["ALL_PROXY", fallback.allProxy]]
        : [["HTTPS_PROXY", fallback.httpsProxy], ["HTTP_PROXY", fallback.httpProxy], ["ALL_PROXY", fallback.allProxy]];
    for (const [source, value] of environmentCandidates) {
        const parsed = parseFallbackProxy(value, fallback.biliPort);
        if (parsed) return { proxy: parsed.url, source };
        if (!value) continue;
        const scheme = unsupportedProxyScheme(value);
        if (scheme) warnUnsupportedScheme(source, value, scheme);
    }
    const system = fallback.systemProxy ?? readSystem();
    if (!system) return undefined;
    if (target && matchesNoProxy(target, system.bypass, { windowsBypass: true })) {
        return { source: "windows-bypass", ...(system.autoConfigUrl ? { autoConfigUrl: system.autoConfigUrl } : {}) };
    }
    const systemValue = target?.protocol === "http:" ? system.http : system.https ?? system.http;
    const systemScheme = unsupportedProxyScheme(systemValue);
    if (systemValue && systemScheme) warnUnsupportedScheme("windows-system", systemValue, systemScheme);
    const systemProxy = parseFallbackProxy(systemValue, fallback.biliPort)?.url;
    if (systemProxy) {
        return {
            proxy: systemProxy,
            source: "windows-system",
            ...(system.autoConfigUrl ? { autoConfigUrl: system.autoConfigUrl } : {}),
        };
    }
    return { source: "direct", ...(system.autoConfigUrl ? { autoConfigUrl: system.autoConfigUrl } : {}) };
}

export function resolveProxy(
    routes: ProviderRoutes,
    globalProxy: string | undefined,
    upstreamUrl: string | undefined,
    fallback: ProxyFallbackOptions = {},
): string | undefined {
    return resolveProxyDecision(routes, globalProxy, upstreamUrl, fallback).proxy;
}

/** Keep-alive reuse ceiling for PROXIED dispatchers (#1263): common proxies
 *  recycle idle tunnels on a 60s-ish cadence; undici honors server
 *  Keep-Alive hints up to its 600s max, so a reused-just-recycled socket is
 *  the classic "first request after idle dies with ECONNRESET" pattern.
 *  Capping our reuse window BELOW the common recycle cadence trades a few
 *  reconnects for that failure mode. Default 55s; env-tunable; 0 = uncapped
 *  (undici defaults). Read per call so tests tune it live. */
export const PROXY_KEEPALIVE_MAX_MS = 55_000;

export function proxyKeepAliveMaxMs(): number {
    return knobProxyKeepAliveMaxMs();
}

/** Proxy dispatchers carry the same timeout policy as direct ones (#551):
 *  headersTimeout/bodyTimeout on the ProxyAgent cover every origin pool it
 *  creates (undici spreads its options into the internal Agent), while the
 *  explicit factory/clientFactory set them on hops undici builds with a bare
 *  `{ connect }` option bag (proxy-side CONNECT client, HTTP/1 proxy wrapper).
 *  Proxied pools additionally cap keep-alive reuse (#1263) — see
 *  PROXY_KEEPALIVE_MAX_MS. */
export function proxyDispatcher(proxyUrl: string | undefined, timeoutMs?: number): object | undefined {
    if (!proxyUrl) return undefined;
    // Callers that hand over a RAW env value (the registry pre-warm at
    // registry.ts fetchFresh) never pass through autoDetectProxy's scheme
    // guard, so an unsupported scheme must degrade here instead of reaching
    // ProxyAgent — its constructor throws synchronously, which turned the
    // loader's memoized promise into a permanent rejection. Direct is the same
    // egress autoDetectProxy would have chosen (#346/#357 intact) and the
    // diagnostic stays identical.
    const scheme = unsupportedProxyScheme(proxyUrl);
    if (scheme) {
        warnUnsupportedScheme("proxy", proxyUrl, scheme);
        return undefined;
    }
    // A raw env value is not necessarily an absolute origin ("127.0.0.1:7890")
    // and ProxyAgent throws on that too. Normalize/validate the same way the
    // config and auto-detect paths do, and degrade instead of throwing.
    const parsed = parseHttpProxy(proxyUrl);
    if (!parsed) {
        warnInvalidProxyOrigin(proxyUrl);
        return undefined;
    }
    proxyUrl = parsed.url;
    const t = timeoutMs ?? upstreamTimeoutMs();
    const ka = proxyKeepAliveMaxMs();
    // #3776: include the CA identity in the key so a configured/rotated network.caFile rotates the cached agent.
    const caIdentity = upstreamCaIdentity();
    if (caIdentity !== dispatcherCaIdentity) {
        // Gracefully drain the old trust identity's proxy and target pools; future
        // requests use only the current identity without retaining every past Agent.
        closeProxyDispatchers();
        dispatcherCaIdentity = caIdentity;
    }
    const key = `${proxyUrl}\u0000${t}\u0000${ka}\u0000${caIdentity}`;
    let agent = dispatcherCache.get(key);
    if (!agent) {
        const withTimeouts = (options: object): object => {
            const capped: Record<string, unknown> = { ...options, headersTimeout: t, bodyTimeout: t };
            if (ka > 0) {
                capped.keepAliveTimeout = Math.min(typeof capped.keepAliveTimeout === "number" ? capped.keepAliveTimeout : ka, ka);
                capped.keepAliveMaxTimeout = ka;
            }
            return capped;
        };
        const base = {
            uri: proxyUrl,
            headersTimeout: t,
            bodyTimeout: t,
            factory: (origin: URL, options: object) => new Pool(origin, withTimeouts(options) as ConstructorParameters<typeof Pool>[1]),
            clientFactory: (origin: URL, options: object) => new Pool(origin, withTimeouts(options) as ConstructorParameters<typeof Pool>[1]),
        };
        // ProxyAgent builds separate connectors for the proxy and the tunneled
        // target; its internal connector replaces a top-level connect option.
        // Apply the configured merged trust to both TLS legs (#3776). The proxy
        // leg is the only address-selecting connect in the proxied path (the
        // tunneled target leg rides the established socket), so the Happy
        // Eyeballs per-attempt budget goes on proxyTls (#8065).
        const ca = upstreamExtraCa();
        const proxyTls = { autoSelectFamilyAttemptTimeout: autoSelectFamilyAttemptTimeoutMs(), ...(ca ? { ca } : {}) };
        const withTls = { ...base, proxyTls, ...(ca ? { requestTls: { ca } } : {}) };
        agent = ka > 0
            ? new ProxyAgent({ ...withTls, keepAliveTimeout: ka, keepAliveMaxTimeout: ka })
            : new ProxyAgent(withTls);
        dispatcherCache.set(key, agent);
    }
    return agent;
}

function closeProxyDispatchers(): void {
    for (const agent of dispatcherCache.values()) {
        try { void agent.close().catch(() => undefined); } catch { }
    }
    dispatcherCache.clear();
    dispatcherCaIdentity = undefined;
}

export function resetProxyCache(): void {
    closeProxyDispatchers();
    lastConnection = {};
}

function openProxySocket(proxy: ParsedHttpProxy): net.Socket {
    // #8065: the blind-tunnel egress is a raw connect that, like the undici
    // dispatchers, inherits Node's 250ms Happy Eyeballs per-attempt default —
    // raise it to the same floor so a slow/saturated uplink does not abandon
    // each candidate address mid-handshake.
    const attemptTimeout = autoSelectFamilyAttemptTimeoutMs();
    if (proxy.protocol === "https:") {
        const ca = upstreamExtraCa();
        // tls.connect passes autoSelectFamilyAttemptTimeout through to the
        // underlying net connect, but @types/node's ConnectionOptions does not
        // declare it — type the bag as the net-level option where the field lives.
        const opts: tls.ConnectionOptions & net.NetConnectOpts = {
            host: proxy.host,
            port: proxy.port,
            servername: net.isIP(proxy.host) ? undefined : proxy.host,
            autoSelectFamilyAttemptTimeout: attemptTimeout,
            ...(ca ? { ca } : {}),
        };
        return tls.connect(opts);
    }
    return net.connect({ port: proxy.port, host: proxy.host, autoSelectFamilyAttemptTimeout: attemptTimeout });
}

const CONNECT_TIMEOUT_MS = 10_000;

// Test seam: lets tests substitute a connect factory that never completes,
// so the direct-path timeout can be asserted in milliseconds instead of
// simulating a black-holed port (ESM namespaces are immutable — the repo's
// established _...ForTest pattern instead of module mocking).
// #8065: the default factory is the production blind-tunnel connect — raise its
// Happy Eyeballs per-attempt budget to the same floor as the undici dispatchers.
let connectFactory: (port: number, host: string) => net.Socket = (port, host) =>
    net.connect({ port, host, autoSelectFamilyAttemptTimeout: autoSelectFamilyAttemptTimeoutMs() });

export function _setConnectFactoryForTest(factory: ((port: number, host: string) => net.Socket) | undefined): void {
    connectFactory = factory ?? ((port, host) =>
        net.connect({ port, host, autoSelectFamilyAttemptTimeout: autoSelectFamilyAttemptTimeoutMs() }));
}

/** Plain (non-proxied) outbound TCP connect with a bounded handshake:
 *  a black-holed upstream (firewall drop, routing hole) must fail in seconds,
 *  not after the OS default ~127s (tcp_syn_retries). Mirrors the proxied
 *  branch's 10s handshake timeout (see #78). */
export function connectDirect(host: string, port: number, timeoutMs: number = CONNECT_TIMEOUT_MS): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = connectFactory(port, host.replace(/^\[|\]$/g, ""));
        let settled = false;
        const finishError = (error: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            reject(error);
        };
        const timer = setTimeout(() => finishError(new Error(`upstream connect ${host}:${port} timed out after ${timeoutMs}ms`)), timeoutMs);
        socket.once("error", finishError);
        socket.once("connect", () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(socket);
        });
    });
}

export function connectThroughProxy(host: string, port: number, proxyUrl: string | undefined): Promise<net.Socket> {
    if (!proxyUrl) {
        return connectDirect(host, port);
    }
    const proxy = parseHttpProxy(proxyUrl);
    if (!proxy) return Promise.reject(new Error(`invalid upstream proxy: ${redactProxyUrl(proxyUrl)}`));
    return new Promise((resolve, reject) => {
        const socket = openProxySocket(proxy);
        let settled = false;
        const closedBeforeHeaders = () => finishError(new Error(`upstream proxy CONNECT ${host}:${port} closed before response headers`));
        const finishError = (error: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.removeListener("end", closedBeforeHeaders);
            socket.removeListener("close", closedBeforeHeaders);
            socket.destroy();
            reject(error);
        };
        const timer = setTimeout(() => finishError(new Error(`upstream proxy CONNECT ${host}:${port} handshake timeout`)), CONNECT_TIMEOUT_MS);
        socket.once("error", finishError);
        socket.once("end", closedBeforeHeaders);
        socket.once("close", closedBeforeHeaders);
        const connectedEvent = proxy.protocol === "https:" ? "secureConnect" : "connect";
        socket.once(connectedEvent, () => {
            const authority = `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`;
            const headers = [
                `CONNECT ${authority} HTTP/1.1`,
                `Host: ${authority}`,
                "Proxy-Connection: Keep-Alive",
                ...(proxy.authorization ? [`Proxy-Authorization: ${proxy.authorization}`] : []),
                "",
                "",
            ];
            socket.write(headers.join("\r\n"));
            let buffer = Buffer.alloc(0);
            // Keep the socket out of flowing mode until its tunnel owner
            // attaches a reader, including bytes following the HTTP headers.
            const onReadable = () => {
                const chunk: Buffer | null = socket.read();
                if (chunk === null) return;
                buffer = Buffer.concat([buffer, chunk]);
                const end = buffer.indexOf("\r\n\r\n");
                const headerBytes = end < 0 ? buffer.length : end + 4;
                if (headerBytes > 64 * 1024) {
                    finishError(new Error("upstream proxy CONNECT response header is too large"));
                    return;
                }
                if (end < 0) return;
                socket.removeListener("readable", onReadable);
                const head = buffer.subarray(0, end).toString("latin1");
                const statusLine = head.split("\r\n", 1)[0] ?? "";
                if (!/^HTTP\/1\.[01]\s+2\d\d(?:\s|$)/.test(statusLine)) {
                    finishError(new Error(`upstream proxy CONNECT ${host}:${port} failed: ${statusLine}`));
                    return;
                }
                settled = true;
                clearTimeout(timer);
                socket.removeListener("error", finishError);
                socket.removeListener("end", closedBeforeHeaders);
                socket.removeListener("close", closedBeforeHeaders);
                const rest = buffer.subarray(end + 4);
                if (rest.length > 0) socket.unshift(rest);
                resolve(socket);
            };
            socket.on("readable", onReadable);
        });
    });
}

function errorChain(error: unknown): Array<Record<string, unknown>> {
    const chain: Array<Record<string, unknown>> = [];
    const seen = new Set<unknown>();
    // Bound both depth and visits so large or cyclic aggregates cannot flood diagnostics.
    let remaining = 32;
    let truncated = false;
    const visit = (current: unknown, depth: number): void => {
        if (remaining-- <= 0 || depth >= 8) { truncated = true; return; }
        if (!current || seen.has(current)) return;
        seen.add(current);
        if (current instanceof Error) {
            const record: Record<string, unknown> = { message: String(current.message) };
            for (const key of ["code", "errno", "syscall", "address", "port"]) {
                const value = (current as unknown as Record<string, unknown>)[key];
                if (typeof value === "string" || typeof value === "number") record[key] = value;
            }
            chain.push(record);
            if (current.cause !== undefined) visit(current.cause, depth + 1);
            if (current instanceof AggregateError && Array.isArray(current.errors)) {
                for (const child of current.errors) {
                    if (remaining <= 0) { truncated = true; break; }
                    visit(child, depth + 1);
                }
            }
        } else {
            chain.push({ message: String(current) });
        }
    };
    visit(error, 0);
    if (truncated) chain.push({ message: "[error chain truncated]" });
    return chain;
}

interface UpstreamFailureParts {
    /** Formatted one-line failure string (log line / 502 `detail` / circuit banner). */
    message: string;
    /** Machine-readable slice (#3776 sub-defect 3) surfaced in the egress 502 body. */
    detail: UpstreamFailureDetail;
}

export function describeUpstreamFailure(error: unknown, url: string, proxyUrl?: string, skipped?: SkippedProxyInfo): UpstreamFailureParts {
    const chain = errorChain(error);
    const kind = classifyUpstreamFailure(error, { viaProxy: proxyUrl !== undefined });
    const fields = ["code", "errno", "syscall", "address", "port"];
    const parts: string[] = [`kind=${kind}`];
    // Error text from undici/OS layers embeds the endpoint identity
    // ("connect ECONNREFUSED 10.0.0.5:8443", "getaddrinfo ENOTFOUND
    // relay.internal") — swap in the placeholder when the upstream is a
    // non-public host so the failure log leaks nothing either. The free-text
    // `message` stays fully masked (#255); #4254 surfaces the actionable endpoint
    // only through the structured `host` field below (loopback-exempt), so one
    // free-text message never mixes a raw host next to a masked <private-host>.
    let targetHostPort = "";
    try { targetHostPort = new URL(url).host; } catch { /* not a URL — no display host */ }
    const maskHostIn = (s: string): string => {
        try {
            s = maskHostInText(s, new URL(url).hostname);
        } catch { /* not a URL — no target host to mask */ }
        return redactSecretsInText(maskUrlsInText(maskIpsInText(s)));
    };
    let codeValue: unknown;
    for (const field of fields) {
        const value = chain.find((entry) => entry[field] !== undefined)?.[field];
        if (value !== undefined) {
            if (field === "code" && codeValue === undefined) codeValue = value;
            parts.push(`${field}=${maskHostIn(String(value))}`);
        }
    }
    const messages = chain.map((entry) => maskHostIn(String(entry.message ?? ""))).filter(Boolean);
    if (messages.length > 0) parts.push(`message=${messages.join(" <- ")}`);
    if (chain.length > 1) {
        const causes = chain.slice(1).map((entry) => Object.fromEntries(
            Object.entries(entry).map(([key, value]) => [key, typeof value === "string" ? maskHostIn(value) : value]),
        ));
        parts.push(`causes=${JSON.stringify(causes)}`);
    }
    parts.push(`url=${maskUrlForLog(url)}`);
    parts.push(`proxy=${redactProxyUrl(proxyUrl) ?? "direct"}`);
    let hint = hintWithSkippedProxy(kind, skipped);
    // #3776: only TRUST-code TLS failures (interception/MITM) get the detailed
    // remediation naming security-software HTTPS scanning — a plain protocol
    // break (EPROTO) does not. Flows to log line, 502 body, circuit banner.
    if (kind === "tls" && chain.some((entry) => isTlsTrustCode(entry.code))) {
        hint = `${hint}; ${tlsTrustRemediation()}`;
    }
    parts.push(`hint=${hint}`);
    return { message: parts.join(" "), detail: { kind, ...(codeValue !== undefined ? { code: String(codeValue) } : {}), ...(targetHostPort !== "" ? { host: maskHostPortForDisplay(targetHostPort) } : {}), hint } };
}

export function formatUpstreamError(error: unknown, url: string, proxyUrl?: string, skipped?: SkippedProxyInfo): string {
    return describeUpstreamFailure(error, url, proxyUrl, skipped).message;
}

export function recordUpstreamConnection(url: string, proxyUrl: string | undefined, error?: unknown, skipped?: SkippedProxyInfo): void {
    lastConnection = {
        url,
        proxy: redactProxyUrl(proxyUrl),
        connected: error === undefined,
        ...(error === undefined ? {} : { error: formatUpstreamError(error, url, proxyUrl, skipped) }),
        checkedAt: new Date().toISOString(),
    };
}

export function getUpstreamConnectionStatus(): UpstreamConnectionStatus {
    return { ...lastConnection };
}

export function _resetUpstreamProxyForTest(): void {
    resetProxyCache();
    lastConnection = {};
    windowsProxyCache = undefined;
    warnedUnsupportedSchemes.clear();
}
