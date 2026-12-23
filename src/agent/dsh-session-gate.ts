/** Per-session million-context enablement gate for dsh hosts.
 *
 *  The gate file lives in the shared bili state dir so BOTH sides read the same
 *  bytes: the dsh host lane asks gateAllowsSession() before claiming a model
 *  request (an unclaimed request goes DIRECT, uncompressed), and the DSH host
 *  plugin serves /bili/session-gate for reads and writes.
 *
 *  Default is per-session OFF (mode "sessions" with an empty list): a session
 *  only rides the compressed lane after the user enables it from the model
 *  menu. Missing or unreadable state degrades to that same empty list. */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../paths.js";

export type SessionGateMode = "all" | "sessions";

export interface SessionGate {
    mode: SessionGateMode;
    enabled: string[];
}

interface GateFile {
    version: 1;
    mode: SessionGateMode;
    enabled: string[];
    updatedAt: number;
}

const GATE_FILE = "dsh-session-gate.json";
const GATE_VERSION = 1;
const RECHECK_MS = 1000;

interface GateCache {
    mtimeMs: number;
    checkedAt: number;
    gate: SessionGate;
}

let cache: GateCache | undefined;

export function sessionGateFile(): string {
    return path.join(stateDir(), GATE_FILE);
}

function defaultGate(): SessionGate {
    // The SHIPPED default is per-session OFF: a fresh machine only compresses a
    // session after the user enables it from the composer model menu. The node
    // test runner keeps the historical claim-everything default so the lane
    // suites (dsh-native/attribution/intercept) keep exercising that path;
    // tests/dsh-session-gate.test.ts pins the production default explicitly.
    if (process.env.NODE_TEST_CONTEXT !== undefined) return { mode: "all", enabled: [] };
    return { mode: "sessions", enabled: [] };
}

/** Test seam: drop the mtime cache so a suite can re-read a rewritten file. */
export function _resetSessionGateCacheForTest(): void {
    cache = undefined;
}

function copyGate(gate: SessionGate): SessionGate {
    return { mode: gate.mode, enabled: [...gate.enabled] };
}

/** Normalize parsed JSON into a gate. Anything that is not a v1 "sessions"
 *  document — wrong version, wrong mode, non-array enabled — is corrupt state
 *  and degrades to "all". */
function normalizeGate(doc: unknown): SessionGate {
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return defaultGate();
    const rec = doc as { version?: unknown; mode?: unknown; enabled?: unknown };
    if (rec.version !== GATE_VERSION) return defaultGate();
    if (rec.mode === "all") return { mode: "all", enabled: [] };
    if (rec.mode !== "sessions") return defaultGate();
    const ids = Array.isArray(rec.enabled) ? rec.enabled.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
    return { mode: "sessions", enabled: [...new Set(ids.map((v) => v.trim()))] };
}

function readGateFromDisk(): SessionGate {
    let raw: string;
    try {
        raw = readFileSync(sessionGateFile(), "utf8");
    } catch {
        return defaultGate();
    }
    try {
        return normalizeGate(JSON.parse(raw));
    } catch {
        return defaultGate();
    }
}

/** Current gate. Missing/unreadable/corrupt file => empty "sessions" (no
 *  session allowed). mtime-keyed cache with a 1s re-check window keeps a
 *  per-request read to one statSync per second per process while still picking
 *  up an edit within about a second. */
export function readSessionGate(): SessionGate {
    const now = Date.now();
    if (cache !== undefined && now - cache.checkedAt < RECHECK_MS) return copyGate(cache.gate);
    let mtimeMs: number;
    try {
        mtimeMs = statSync(sessionGateFile()).mtimeMs;
    } catch {
        cache = { mtimeMs: -1, checkedAt: now, gate: defaultGate() };
        return defaultGate();
    }
    if (cache !== undefined && cache.mtimeMs === mtimeMs) {
        cache.checkedAt = now;
        return copyGate(cache.gate);
    }
    const gate = readGateFromDisk();
    cache = { mtimeMs, checkedAt: now, gate };
    return copyGate(gate);
}

/** Enable/disable one session. The first write pins mode "sessions" (the only
 *  way to opt out of "all"), then records this session's membership. Atomic:
 *  tmp sibling + fsync + rename, so a crash mid-write leaves the previous gate
 *  intact. Throws on write failure — the caller reports it. */
export function writeSessionGate(sessionId: string, enabled: boolean): SessionGate {
    const id = sessionId.trim();
    if (id.length === 0) throw new Error("sessionId is required");
    const current = readGateFromDisk();
    const ids = new Set(current.enabled);
    if (enabled) ids.add(id);
    else ids.delete(id);
    const gate: SessionGate = { mode: "sessions", enabled: [...ids].sort() };
    const doc: GateFile = { version: GATE_VERSION, mode: gate.mode, enabled: gate.enabled, updatedAt: Date.now() };
    const file = sessionGateFile();
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        const fd = openSync(tmp, "w");
        try {
            writeFileSync(fd, JSON.stringify(doc, null, 2) + "\n");
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(tmp, file);
    } catch (err) {
        try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
        throw err;
    }
    let mtimeMs = Date.now();
    try { mtimeMs = statSync(file).mtimeMs; } catch { /* keep the local stamp */ }
    cache = { mtimeMs, checkedAt: Date.now(), gate };
    return copyGate(gate);
}

/** Whether this session may ride the compressed lane. "all" allows every
 *  session (an undefined id included); "sessions" allows only listed ids — an
 *  undefined id cannot match, so an unattributed dispatch stays opted out. */
export function gateAllowsSession(sessionId: string | undefined): boolean {
    const gate = readSessionGate();
    if (gate.mode === "all") return true;
    if (sessionId === undefined) return false;
    const id = sessionId.trim();
    return id.length > 0 && gate.enabled.includes(id);
}
