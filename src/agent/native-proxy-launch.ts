// Lightweight proxy attach-or-spawn helper for thin native bundles (omp-native).
// Decouples omp-native.ts from src/launcher.ts (which pulls mitm.ts, node-forge,
// client-config.ts, config.ts, registry-snapshot.json, and kernel). The registry,
// marker, zone-port and fingerprint protocol is IMPORTED from src/instance.ts
// (never copied); only the attach decision, watcher registration and spawn are
// reimplemented here. Not ported from launcher.ts (omp-native falls back to its
// own retry/recovery): stale-predecessor rotation (#3544), wedged same-lane
// takeover (#5955), second-writer quiesce (#7156), upward adoption (#4125),
// explicit-attachUrl diagnostics (#5103), strictPort and model-map option channels.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { sessionsDir } from "../paths.js";
import { tcpConnectable } from "../liveness.js";
import {
    claimStartingMarker,
    clearStartingMarker,
    discoverLiveInstances,
    entryScriptFingerprint,
    isPidAlive,
    isProxyInstanceFile,
    lanePreferredPort,
    readProxyInstanceFile,
    readStartingMarker,
    removeStartingMarker,
    sessionsDirsDiffer,
    SPAWN_FINGERPRINT_ENV,
    writeZonePort,
    type ProxyInstanceFile,
} from "../instance.js";
import { envMillis } from "./native-bootstrap.js";
import { logHostEvent } from "./host-log.js";
import {
    parseModelMapLite,
    resolveNativeAttachExternalLite,
    resolveNativeAttachLanePriorityLite,
    resolveNativeAttachPolicyLite,
    resolveNativeAttachUrlLite,
    resolveRecordedMitmDomainsLite,
    resolveRecordedPassthroughLite,
} from "./client-config-lite.js";

export const LAUNCHER_DEFAULT_HOST = "127.0.0.1";

const HEALTH_PATH = "/__bili/health";
const HEALTH_POLL_INTERVAL_MS = 200;
const PROBE_TIMEOUT_MS = 1500;
const SPAWN_WAIT_MS = envMillis(process.env, "BILI_SPAWN_WAIT_MS", 20000);
const SLOW_START_GRACE_MS = envMillis(process.env, "BILI_SLOW_START_GRACE_MS", 40_000);
const SPAWN_BUDGET_MS = SPAWN_WAIT_MS + SLOW_START_GRACE_MS;
const STARTING_MARKER_TTL_MS = SPAWN_BUDGET_MS + 30_000;
const OWNER_HEARTBEAT_INTERVAL_MS = 5_000;
const OWNER_HEARTBEAT_POST_TIMEOUT_MS = 2_000;
const WATCHER_REG_ATTEMPTS = 3;
const WATCHER_REG_RETRY_BACKOFF_MS = 300;
const MIN_PROXY_NODE_MAJOR = 20;

interface HealthInfo {
    ok: boolean;
    pid?: number;
    instanceId?: string;
    watchdog?: { armed: boolean };
}

// Same contract as launcher.ts fetchHealthInfoDefault: the /__bili/health body is {ok: boolean, instanceId, pid, watchdog}.
async function fetchHealthInfo(origin: string): Promise<HealthInfo | undefined> {
    try {
        const res = await fetch(`${origin}${HEALTH_PATH}`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        if (!res.ok) return undefined;
        const data = await res.json() as { ok?: unknown; pid?: unknown; instanceId?: unknown; watchdog?: { armed?: unknown } };
        const info: HealthInfo = { ok: data.ok === true };
        if (typeof data.pid === "number") info.pid = data.pid;
        if (typeof data.instanceId === "string") info.instanceId = data.instanceId;
        if (data.watchdog && typeof data.watchdog === "object" && typeof data.watchdog.armed === "boolean") info.watchdog = { armed: data.watchdog.armed };
        return info;
    } catch {
        return undefined;
    }
}

async function registerWatcher(origin: string, pid: number): Promise<"ok" | "refused" | "failed"> {
    try {
        const res = await fetch(`${origin}/__bili/watcher`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ pid }),
            signal: AbortSignal.timeout(2_000),
        });
        if (!res.ok) return res.status === 409 ? "refused" : "failed";
        return "ok";
    } catch {
        return "failed";
    }
}

const OWNER_HEARTBEAT_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { origin, pid, intervalMs, timeoutMs } = workerData;
let stopped = false;
parentPort.on("message", (m) => { if (m === "stop") stopped = true; });
const beat = async () => {
    let acked = false;
    while (!stopped) {
        await new Promise((r) => { const t = setTimeout(r, intervalMs); t.unref?.(); });
        if (stopped) return;
        try {
            const res = await fetch(origin + "/__bili/watcher", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ pid, hb: true }),
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (res.ok && !acked) { acked = true; parentPort.postMessage("ack"); }
        } catch {}
    }
    parentPort.postMessage("stopped");
};
void beat();
`;

const ownerHeartbeatWorkers = new Map<string, { stop: () => void; refs: number }>();

function startOwnerHeartbeat(origin: string, pid: number): (() => void) | undefined {
    if (pid !== process.pid) return undefined;
    const existing = ownerHeartbeatWorkers.get(origin);
    if (existing !== undefined) {
        existing.refs += 1;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            existing.refs -= 1;
        };
    }
    let stopped = false;
    let worker: Worker | undefined;
    try {
        const w = new Worker(OWNER_HEARTBEAT_WORKER_SOURCE, {
            eval: true,
            workerData: { origin, pid, intervalMs: OWNER_HEARTBEAT_INTERVAL_MS, timeoutMs: OWNER_HEARTBEAT_POST_TIMEOUT_MS },
        });
        w.on("message", () => { w.unref(); });
        w.on("error", () => {});
        w.unref();
        worker = w;
    } catch {
        return undefined;
    }
    const entry = {
        refs: 1,
        stop: () => {
            if (stopped) return;
            stopped = true;
            ownerHeartbeatWorkers.delete(origin);
            try { worker?.postMessage("stop"); } catch {}
            setTimeout(() => { void worker?.terminate(); }, 50).unref?.();
        },
    };
    ownerHeartbeatWorkers.set(origin, entry);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (entry.refs <= 0) entry.stop();
    };
}

function resolveNodeRuntime(): string {
    const base = path.basename(process.execPath).toLowerCase();
    if (base === "node" || base === "node.exe") return process.execPath;
    const override = typeof process.env.BILLION_CONTEXT_NODE === "string" ? process.env.BILLION_CONTEXT_NODE.trim() : "";
    if (override.length > 0 && fs.existsSync(override)) return override;
    const exeName = process.platform === "win32" ? "node.exe" : "node";
    const candidates: string[] = [];
    for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
        candidates.push(path.join(dir, exeName));
    }
    if (process.platform !== "win32") {
        candidates.push("/usr/local/bin/node", "/usr/bin/node", "/opt/homebrew/bin/node");
    }
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        try {
            const out = execFileSync(candidate, ["--version"], { windowsHide: true, timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
            const m = /^v(\d+)\.\d+\.\d+/.exec(out.trim());
            if (m && Number(m[1]) >= MIN_PROXY_NODE_MAJOR) return candidate;
        } catch {}
    }
    if (typeof process.versions.electron === "string") return process.execPath;
    throw new Error("bili: cannot find Node >= 20 runtime to spawn proxy (set BILLION_CONTEXT_NODE)");
}

const INHERITED_PROXY_VARS = ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "no_proxy", "NO_PROXY"];
const INHERITED_LAUNCHER_CHANNELS = ["BILI_LAUNCHER_LANE", "BILI_LAUNCHER_MODEL_WINDOWS", "BILI_LAUNCHER_MODEL_MAX_OUTPUTS", "BILI_STRICT_PORT", SPAWN_FINGERPRINT_ENV];

// Same child env as launcher.ts spawn: strip proxy vars + launcher channels, forward the user's proxy as BILI_INHERITED_* (#1012).
function spawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...env };
    for (const k of [...INHERITED_PROXY_VARS, ...INHERITED_LAUNCHER_CHANNELS]) delete out[k];
    const pairs: Array<[string, string | undefined, string | undefined]> = [
        ["BILI_INHERITED_HTTP_PROXY", env.HTTP_PROXY, env.http_proxy],
        ["BILI_INHERITED_HTTPS_PROXY", env.HTTPS_PROXY, env.https_proxy],
        ["BILI_INHERITED_ALL_PROXY", env.ALL_PROXY, env.all_proxy],
        ["BILI_INHERITED_NO_PROXY", env.NO_PROXY, env.no_proxy],
    ];
    for (const [name, upper, lower] of pairs) {
        const value = (upper ?? lower ?? "").trim();
        if (value) out[name] = value;
    }
    return out;
}

function sameMap(a: Record<string, number> | undefined, b: Record<string, number>): boolean {
    const ak = Object.keys(a ?? {});
    return ak.length === Object.keys(b).length && Object.keys(b).every((k) => (a ?? {})[k] === b[k]);
}

const normalizeOrigin = (o: string): string => o.trim().replace(/\/+$/, "").toLowerCase();

export async function ensureProxyRunningLite(
    opts: { host: string; port: number; passthrough: boolean; debug: boolean; lane: string },
    deps: { scriptPath: string },
): Promise<{ origin: string; port: number }> {
    const attachExternal = resolveNativeAttachExternalLite();
    const attachPolicy = resolveNativeAttachPolicyLite();
    const attachUrl = resolveNativeAttachUrlLite();
    const foreignLanes = resolveNativeAttachLanePriorityLite();
    const codeFingerprint = entryScriptFingerprint(deps.scriptPath);
    const watchPid = process.pid;

    // Mirrors launcher.ts instanceCompatible / instanceShapeMismatch for a native lane (no caller-supplied domains/windows).
    const isCompatible = (inst: ProxyInstanceFile): boolean => {
        if (inst.codeFingerprint === undefined || inst.codeFingerprint !== codeFingerprint) return false;
        if (inst.lane !== undefined && inst.lane !== opts.lane && !foreignLanes.includes(inst.lane)) return false;
        if (inst.sessionsDir !== undefined && sessionsDirsDiffer(sessionsDir(), inst.sessionsDir)) return false;
        if (inst.host !== opts.host || inst.passthrough !== resolveRecordedPassthroughLite(opts.passthrough)) return false;
        const wantDomains = resolveRecordedMitmDomainsLite(undefined);
        if (inst.mitmDomains.length !== wantDomains.length || inst.mitmDomains.some((d, i) => d !== wantDomains[i])) return false;
        if (!sameMap(inst.modelWindows, parseModelMapLite(process.env.BILI_LAUNCHER_MODEL_WINDOWS))) return false;
        return sameMap(inst.modelMaxOutputs, parseModelMapLite(process.env.BILI_LAUNCHER_MODEL_MAX_OUTPUTS));
    };

    // Mirrors launcher.ts attachClass: own lane first, listed foreign lanes next, user zone / legacy last.
    const attachClass = (inst: ProxyInstanceFile): number => {
        if (inst.lane === opts.lane) return 0;
        if (inst.lane !== undefined) return 1 + foreignLanes.indexOf(inst.lane);
        return foreignLanes.length + 1;
    };

    const probeAndPick = async (): Promise<ProxyInstanceFile | undefined> => {
        const seen = new Map<string, ProxyInstanceFile>();
        const single = readProxyInstanceFile();
        if (isProxyInstanceFile(single)) seen.set(single.instanceId || single.origin, single);
        for (const live of discoverLiveInstances()) seen.set(live.instanceId || live.origin, live);

        const candidates = await Promise.all([...seen.values()].map(async (inst) => {
            if (!isPidAlive(inst.pid)) return undefined;
            const health = await fetchHealthInfo(inst.origin);
            if (!health || !health.ok) {
                if (health === undefined && await tcpConnectable(inst.origin)) return { inst, health: undefined };
                return undefined;
            }
            if (health.instanceId !== undefined && health.instanceId !== inst.instanceId) return undefined;
            return { inst, health };
        }));

        let best: ProxyInstanceFile | undefined;
        let bestClass = Number.MAX_SAFE_INTEGER;
        let bestStartedAt = Number.NEGATIVE_INFINITY;
        for (const c of candidates) {
            if (!c) continue;
            if (attachUrl && normalizeOrigin(c.inst.origin) !== normalizeOrigin(attachUrl)) continue;
            if (!isCompatible(c.inst)) continue;
            const armed = c.health?.watchdog?.armed === true;
            if (!attachUrl && !attachExternal && attachPolicy === "own-lane" && c.inst.lane !== opts.lane && !armed) continue;
            const userZone = c.inst.lane === undefined && c.inst.launchToken === undefined;
            if (!attachExternal && !armed && !userZone) continue;
            const cls = attachClass(c.inst);
            if (cls < bestClass || (cls === bestClass && c.inst.startedAt > bestStartedAt)) {
                best = c.inst;
                bestClass = cls;
                bestStartedAt = c.inst.startedAt;
            }
        }
        return best;
    };

    const attachTo = async (inst: ProxyInstanceFile): Promise<{ origin: string; port: number }> => {
        logHostEvent("info", "[native-client]", `bili: attaching to running proxy at ${inst.origin} (pid ${inst.pid})`);
        for (let attempt = 0; attempt < WATCHER_REG_ATTEMPTS; attempt++) {
            const reg = await registerWatcher(inst.origin, watchPid);
            if (reg !== "failed") break;
            if (attempt + 1 < WATCHER_REG_ATTEMPTS) await new Promise((r) => setTimeout(r, WATCHER_REG_RETRY_BACKOFF_MS));
        }
        startOwnerHeartbeat(inst.origin, watchPid);
        return { origin: inst.origin, port: inst.port };
    };

    const existing = await probeAndPick();
    if (existing) return attachTo(existing);

    const marker = readStartingMarker();
    if (marker) {
        if (!isPidAlive(marker.pid) || Date.now() - marker.startedAt >= STARTING_MARKER_TTL_MS) {
            removeStartingMarker();
        } else if (marker.lane === undefined || marker.lane === opts.lane) {
            const waitDeadline = Date.now() + SPAWN_BUDGET_MS;
            while (Date.now() < waitDeadline) {
                await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
                const found = await probeAndPick();
                if (found) return attachTo(found);
                const cur = readStartingMarker();
                if (!cur || !isPidAlive(cur.pid)) break;
            }
        }
    }

    // #8002: attach-only mode never spawns (same refusal as launcher.ts).
    if (attachExternal) {
        throw new Error("bili: native.attachExternal=true (or BILI_NATIVE_ATTACH_EXTERNAL=1) but no attachable bili proxy instance exists — attach-only mode refuses to spawn a session-owned proxy. Start an external proxy (e.g. bili start) and this lane will attach on its next retry; until then model traffic goes direct (uncompressed).");
    }

    const launchToken = randomUUID();
    const port = opts.port > 0 ? opts.port : lanePreferredPort(opts.lane);
    const logPath = path.join(os.tmpdir(), `bili-proxy-${port}.log`);
    const logFd = fs.openSync(logPath, "a");
    let claimed = claimStartingMarker({ token: launchToken, pid: process.pid, host: opts.host, port, startedAt: Date.now(), lane: opts.lane });
    const runtime = resolveNodeRuntime();
    let childExit: { code: number | null; signal: string | null } | undefined;
    let childError: unknown;
    const child = (() => {
        try {
            return spawn(
                runtime,
                [deps.scriptPath, "start", "--host", opts.host, "--port", String(port)],
                {
                    detached: true,
                    windowsHide: true,
                    stdio: ["ignore", logFd, logFd],
                    env: {
                        ...spawnEnv(process.env),
                        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
                        BILI_LAUNCH_TOKEN: launchToken,
                        BILI_PARENT_PID: String(watchPid),
                        BILI_LAUNCHER_LANE: opts.lane,
                        ...(codeFingerprint !== undefined ? { [SPAWN_FINGERPRINT_ENV]: codeFingerprint } : {}),
                    },
                },
            );
        } finally {
            try { fs.closeSync(logFd); } catch {}
        }
    })();
    try { child.unref?.(); } catch {}
    child.on("exit", (code, signal) => { childExit = { code, signal }; });
    child.on("error", (err) => { childError = err; });

    try {
        const deadline = Date.now() + SPAWN_BUDGET_MS;
        while (Date.now() < deadline) {
            if (childExit || childError !== undefined) break;
            await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
            const inst = readProxyInstanceFile();
            if (isProxyInstanceFile(inst) && inst.launchToken === launchToken) {
                const health = await fetchHealthInfo(inst.origin);
                if (health?.ok) {
                    writeZonePort(opts.lane, inst.port);
                    startOwnerHeartbeat(inst.origin, watchPid);
                    return { origin: inst.origin, port: inst.port };
                }
            }
            if (child.pid !== undefined) {
                const mine = discoverLiveInstances().find((e) => e.pid === child.pid);
                if (mine && (await fetchHealthInfo(mine.origin))?.ok) {
                    writeZonePort(opts.lane, mine.port);
                    startOwnerHeartbeat(mine.origin, watchPid);
                    return { origin: mine.origin, port: mine.port };
                }
            }
        }
        if (childError !== undefined) throw childError instanceof Error ? childError : new Error(String(childError));
        if (childExit) {
            const recovered = await probeAndPick();
            if (recovered) return attachTo(recovered);
            throw new Error(`bili: spawned proxy exited early (code ${String(childExit.code)}, signal ${String(childExit.signal)}; see ${logPath})`);
        }
        throw new Error(`bili: spawned proxy did not become healthy within ${SPAWN_BUDGET_MS}ms (see ${logPath})`);
    } finally {
        if (claimed) clearStartingMarker(launchToken);
    }
}
