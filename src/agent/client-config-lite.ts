// Lightweight config + client-side resign helpers for thin host bundles
// (omp-native / pi / native-intercept). Reads process.env and configFile()
// directly without importing src/config.ts (registry-snapshot.json + kernel)
// or src/persist.ts (mysql2 + sqlite store).

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as jsoncParse } from "jsonc-parser";
import { configFile, stateDir } from "../paths.js";

interface LiteFileConfig {
    debug?: unknown;
    network?: { allowPrivateHttpProviders?: unknown };
    guardrails?: { bashTimeout?: unknown; maxOutputBytes?: unknown; repetition?: unknown };
    pi?: { commands?: unknown };
    resign?: Record<string, { enabled?: unknown; passthrough?: unknown }>;
    passthrough?: unknown;
    mitm?: { enabled?: unknown; domains?: unknown };
    rollout?: unknown;
    native?: {
        attachExternal?: unknown;
        attachPolicy?: unknown;
        attachUrl?: unknown;
        attachLanePriority?: unknown;
    };
}

let cachedConfig: { path: string; raw: string; value: LiteFileConfig } | null = null;

// Name-compatible with config.loadConfigFile: the slim omp-native build aliases rollout.ts / egress-plane-gate.ts onto this module.
export const loadConfigFile = (): LiteFileConfig => readConfigJsonLite();

function readConfigJsonLite(): LiteFileConfig {
    const file = configFile();
    let raw: string;
    try {
        raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    } catch {
        cachedConfig = null;
        return {};
    }
    if (cachedConfig !== null && cachedConfig.path === file && cachedConfig.raw === raw) {
        return cachedConfig.value;
    }
    try {
        const parsed: unknown = jsoncParse(raw, undefined, { allowTrailingComma: true });
        const value = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as LiteFileConfig)
            : {};
        cachedConfig = { path: file, raw, value };
        return value;
    } catch {
        return {};
    }
}

// Mirrors config.ts resolveZonePortBase (env > 18787); src/instance.ts reaches it through the omp-native-slim ./config alias.
export function resolveZonePortBase(env: NodeJS.ProcessEnv = process.env): number {
    const fromEnv = Number.parseInt(env.BILI_ZONE_PORT ?? "", 10);
    if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536) return fromEnv;
    return 18787;
}

const splitCsvLite = (value: string | undefined): string[] => (value ? value.split(",").map((s) => s.trim()).filter((s) => s.length > 0) : []);

// Mirrors config.ts resolveRecordedMitmDomains.
export function resolveRecordedMitmDomainsLite(passed: readonly string[] | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
    const mitm = readConfigJsonLite().mitm;
    if ((env.BILI_MITM ?? (mitm?.enabled === false ? "0" : "1")) === "0") return [];
    const effective = passed && passed.length > 0 ? passed.join(",") : env.BILI_MITM_DOMAINS;
    const fromFile = Array.isArray(mitm?.domains) ? (mitm.domains as unknown[]).filter((d): d is string => typeof d === "string") : [];
    return [...new Set([...fromFile, ...splitCsvLite(effective)])];
}

// Mirrors config.ts resolveRecordedPassthrough (+ passthroughState).
export function resolveRecordedPassthroughLite(flag: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
    if (flag) return true;
    if (env.ACP_PASSTHROUGH !== undefined) return env.ACP_PASSTHROUGH === "1";
    return readConfigJsonLite().passthrough === true;
}

// Mirrors config.ts resolveNativeAttachExternal.
export function resolveNativeAttachExternalLite(env: NodeJS.ProcessEnv = process.env): boolean {
    const fromEnv = (env.BILI_NATIVE_ATTACH_EXTERNAL ?? "").trim().toLowerCase();
    if (fromEnv === "1" || fromEnv === "true") return true;
    if (fromEnv === "0" || fromEnv === "false") return false;
    return readConfigJsonLite().native?.attachExternal === true;
}

// Mirrors config.ts resolveNativeAttachPolicy.
export function resolveNativeAttachPolicyLite(env: NodeJS.ProcessEnv = process.env): "own-lane" | "global-fallback" {
    const norm = (v: unknown) => (typeof v === "string" ? v : "").trim().toLowerCase();
    const fromEnv = norm(env.BILI_NATIVE_ATTACH_POLICY);
    if (fromEnv === "global-fallback" || fromEnv === "global") return "global-fallback";
    if (fromEnv === "own-lane" || fromEnv === "ownlane" || fromEnv === "strict") return "own-lane";
    const file = norm(readConfigJsonLite().native?.attachPolicy);
    return file === "global-fallback" || file === "global" ? "global-fallback" : "own-lane";
}

// Mirrors config.ts resolveNativeAttachUrl.
export function resolveNativeAttachUrlLite(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const fromEnv = (env.BILI_MCP_PROXY ?? "").trim();
    if (fromEnv.length > 0) return fromEnv;
    const raw = readConfigJsonLite().native?.attachUrl;
    const file = (typeof raw === "string" ? raw : "").trim();
    return file.length > 0 ? file : undefined;
}

// Mirrors config.ts resolveNativeAttachLanePriority.
export function resolveNativeAttachLanePriorityLite(): string[] {
    const raw = readConfigJsonLite().native?.attachLanePriority;
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
        if (typeof item !== "string") continue;
        const t = item.trim();
        if (t.length > 0 && !out.includes(t)) out.push(t);
    }
    return out;
}

// Mirrors context-window.ts parseLauncherModelWindows / parseLauncherModelMaxOutputs (identical bodies).
export function parseModelMapLite(raw: string | undefined): Record<string, number> {
    if (!raw) return {};
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out: Record<string, number> = {};
        for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === "number" && Number.isFinite(v) && v > 0) out[id] = Math.floor(v);
        }
        return out;
    } catch {
        return {};
    }
}

function tNumLoose(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined && envRaw !== "") return Number(envRaw);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

export function allowPrivateHttpProvidersLite(): boolean {
    const envRaw = process.env.BILI_ALLOW_PRIVATE_HTTP_PROVIDERS;
    if (envRaw !== undefined) return envRaw === "1" || envRaw === "true";
    return readConfigJsonLite().network?.allowPrivateHttpProviders === true;
}

export function debugEnabledLite(): boolean {
    return (process.env.ACP_DEBUG ?? (readConfigJsonLite().debug ? "1" : "0")) === "1";
}

export function guardrailBashTimeoutLite(): number | undefined {
    const n = tNumLoose("BILI_GUARDRAIL_BASH_TIMEOUT", readConfigJsonLite().guardrails?.bashTimeout);
    if (!Number.isFinite(n)) return 60;
    return n > 0 ? Math.floor(n) : undefined;
}

export function guardrailMaxOutputBytesLite(): number | undefined {
    const n = tNumLoose("BILI_GUARDRAIL_MAX_OUTPUT_BYTES", readConfigJsonLite().guardrails?.maxOutputBytes);
    if (!Number.isFinite(n)) return 50_000;
    return n > 0 ? Math.floor(n) : undefined;
}

export function guardrailRepetitionLite(): boolean | { enabled?: boolean; warn?: number; abort?: number; recovery?: boolean } {
    const envRaw = process.env.BILI_GUARDRAIL_REPETITION;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    const val = readConfigJsonLite().guardrails?.repetition;
    if (val === undefined) return true;
    if (typeof val === "boolean") return val;
    if (val !== null && typeof val === "object" && !Array.isArray(val)) {
        return val as { enabled?: boolean; warn?: number; abort?: number; recovery?: boolean };
    }
    return true;
}

const PI_COMMAND_NAMES = ["acp", "acp-cache", "acp-rule", "acp-fleet"] as const;
const DEFAULT_PI_COMMANDS: readonly string[] = ["acp", "acp-cache"];

export function piCommandsEnabledLite(): ReadonlySet<string> {
    const raw = readConfigJsonLite().pi?.commands;
    if (raw === undefined) return new Set(DEFAULT_PI_COMMANDS);
    if (raw === false || (Array.isArray(raw) && raw.length === 0)) return new Set();
    if (raw === true) return new Set(PI_COMMAND_NAMES);
    if (Array.isArray(raw)) {
        const known = new Set<string>(PI_COMMAND_NAMES);
        const picked: string[] = [];
        for (const item of raw) {
            if (typeof item === "string" && known.has(item) && !picked.includes(item)) picked.push(item);
        }
        return new Set(picked);
    }
    return new Set(DEFAULT_PI_COMMANDS);
}

// ———— Client-side APIG / signed-request helpers (mirrors src/apig-resign.ts) ————

export const APIG_RESIGN_HEADER = "x-bili-resign";
export const APIG_RESIGN_CREDENTIAL_HEADER = "x-bili-resign-credential";
export const APIG_RESIGN_SCHEME = "sdk-hmac-sha256";

const KNOWN_SIGNATURE_SCHEMES: Record<string, { label: string; source: string }> = {
    "sdk-hmac-sha256": { label: "CodeArts APIG SDK-HMAC-SHA256", source: "#1884" },
    "aws4-hmac-sha256": { label: "AWS SigV4 (AWS4-HMAC-SHA256)", source: "AWS SigV4" },
    "hmac-sha256": { label: "generic HMAC-SHA256 authorization", source: "#1884" },
    "x-ofm-signature": { label: "dsh-our-free-model EAC gateway signature", source: "#2090" },
};

export function inboundSignedSchemeLite(headers: Record<string, string | string[] | undefined>): string | undefined {
    const auth = String(headers["authorization"] ?? "").trim();
    const token = auth.split(/\s+/)[0] ?? "";
    if (token !== "" && /hmac/i.test(token)) return token.toLowerCase();
    for (const name of Object.keys(headers).sort()) {
        const n = name.toLowerCase();
        if (n.endsWith("-signature") || n.endsWith("-content-sha256")) return n;
    }
    return undefined;
}

export function encodeApigCredentialLite(cred: { ak: string; sk: string; token?: string }): string {
    return Buffer.from(JSON.stringify({ ak: cred.ak, sk: cred.sk, token: cred.token ?? "" }), "utf8").toString("base64");
}

export function resignEnabledLite(scheme: string = APIG_RESIGN_SCHEME): boolean {
    if (process.env.BILI_RESIGN !== undefined) return process.env.BILI_RESIGN !== "0";
    const key = scheme.trim().toLowerCase();
    return readConfigJsonLite().resign?.[key]?.enabled !== false;
}

export function resignPassthroughEnabledLite(scheme: string = APIG_RESIGN_SCHEME): boolean {
    if (process.env.BILI_RESIGN_PASSTHROUGH !== undefined) {
        return process.env.BILI_RESIGN_PASSTHROUGH === "1" || process.env.BILI_RESIGN_PASSTHROUGH === "true";
    }
    const key = scheme.trim().toLowerCase();
    return readConfigJsonLite().resign?.[key]?.passthrough === true;
}

export function signedRefusalLite(scheme: string, protocol: "anthropic" | "openai"): { status: number; contentType: string; body: string } {
    const known = KNOWN_SIGNATURE_SCHEMES[scheme];
    const schemeName = known ? `${scheme} (${known.label}, ${known.source})` : scheme;
    const message = scheme === APIG_RESIGN_SCHEME
        ? `bili refused to forward this ${schemeName}-signed request: the signature covers the request body, and any rewrite (context compression) would invalidate it upstream (401 APIG.0301 / SignatureDoesNotMatch). No re-sign credential was available for this scheme. The link WORKS WITHOUT COMPRESSION if you opt in explicitly — that opt-in is the acknowledgment that this link runs uncompressed: add {"resign":{"${scheme}":{"passthrough":true}}} to the config file (${configFile()}) or set env BILI_RESIGN_PASSTHROUGH=1, then restart bili; the bili web UI (/__bili/, Configuration → Signed upstreams) lists this scheme too. Alternatively restore pre-resign handling with {"resign":{"${scheme}":{"enabled":false}}} / BILI_RESIGN=0 — the body is then rewritten and the upstream may reject it. Providing a signing credential (dsh: an enabled codearts account in jet-hub state.json via the dsh credentials service) makes bili re-sign instead of refusing.`
        : `bili refused to forward this ${schemeName}-signed request: the signature covers the request body, and any rewrite (context compression) would invalidate it upstream (401 SignatureDoesNotMatch). bili has no re-signer for this scheme yet, and by design signed requests are either RE-SIGNED+COMPRESSED or REFUSED — there is no unsigned pass-through mode, so NO configuration can make this link work (passthrough settings do not apply to this scheme). It stays unavailable until bili ships re-signing support for it. Restoring pre-resign handling with {"resign":{"${scheme}":{"enabled":false}}} / BILI_RESIGN=0 is possible, but the upstream will reject the rewritten body.`;
    if (protocol === "anthropic") {
        return { status: 403, contentType: "application/json", body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }) };
    }
    return { status: 403, contentType: "application/json", body: JSON.stringify({ error: { type: "signed_request_requires_resign", code: "bili_resign_unavailable", message, retryable: false } }) };
}

interface ResignPendingEntry {
    origin: string;
    firstSeen: string;
    lastSeen: string;
    count: number;
}

const RESIGN_PENDING_MAX_ENTRIES = 32;

function resignPendingFile(): string {
    return path.join(stateDir(), "resign-pending.json");
}

function readPendingRefusalsRaw(): Record<string, ResignPendingEntry> {
    try {
        const parsed: unknown = JSON.parse(readFileSync(resignPendingFile(), "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out: Record<string, ResignPendingEntry> = {};
        for (const [scheme, raw] of Object.entries(parsed as Record<string, unknown>)) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
            const e = raw as Record<string, unknown>;
            out[scheme] = {
                origin: typeof e["origin"] === "string" ? e["origin"] : "",
                firstSeen: typeof e["firstSeen"] === "string" ? e["firstSeen"] : new Date(0).toISOString(),
                lastSeen: typeof e["lastSeen"] === "string" ? e["lastSeen"] : new Date(0).toISOString(),
                count: typeof e["count"] === "number" && Number.isFinite(e["count"]) && e["count"] > 0 ? Math.floor(e["count"]) : 1,
            };
        }
        return out;
    } catch {
        return {};
    }
}

function writePendingRefusals(map: Record<string, ResignPendingEntry>): void {
    try {
        mkdirSync(stateDir(), { recursive: true });
        const tmp = `${resignPendingFile()}.tmp`;
        const fd = openSync(tmp, "w");
        try {
            writeFileSync(fd, JSON.stringify(map, null, 2));
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(tmp, resignPendingFile());
    } catch {
        // advisory reminder only
    }
}

export function recordSignedRefusalLite(scheme: string, url: string): void {
    const key = scheme.trim().toLowerCase();
    if (key.length === 0) return;
    let origin = "";
    try { origin = new URL(url).origin; } catch { origin = url.slice(0, 120); }
    const now = new Date().toISOString();
    const live = readPendingRefusalsRaw();
    const prev = live[key];
    live[key] = prev
        ? { origin: prev.origin || origin, firstSeen: prev.firstSeen, lastSeen: now, count: prev.count + 1 }
        : { origin, firstSeen: now, lastSeen: now, count: 1 };
    const keys = Object.keys(live);
    if (keys.length > RESIGN_PENDING_MAX_ENTRIES) {
        keys.sort((a, b) => live[a].firstSeen.localeCompare(live[b].firstSeen));
        for (const drop of keys.slice(0, keys.length - RESIGN_PENDING_MAX_ENTRIES)) delete live[drop];
    }
    writePendingRefusals(live);
}

export function clearSignedRefusalLite(scheme: string): void {
    const key = scheme.trim().toLowerCase();
    if (key.length === 0) return;
    const src = readPendingRefusalsRaw();
    if (!(key in src)) return;
    delete src[key];
    writePendingRefusals(src);
}
