/** Per-session million-context enablement gate for dsh hosts.
 *
 *  The gate file lives in the shared bili state dir so BOTH sides read the same
 *  bytes: the dsh host lane asks gateAllowsSession() before claiming a model
 *  request (an unclaimed request goes DIRECT, uncompressed), and the DSH host
 *  plugin serves /bili/session-gate for reads and writes.
 *
 *  Default is OPEN (mode "all") — the historical claim-everything behavior: a
 *  session rides the compressed lane unless the user switches it off from the
 *  model menu, which records the id in "excluded" WITHOUT changing the mode, so
 *  switching one session off never silently disables every other session.
 *  Operators who want the inverse can hand-seed mode "sessions" with an
 *  explicit enabled allow-list. Missing or unreadable state degrades to the
 *  open default. */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { stateDir } from "../paths.js";

export type SessionGateMode = "all" | "sessions";

export interface SessionGate {
    mode: SessionGateMode;
    /** Allow-list — only consulted in "sessions" mode. */
    enabled: string[];
    /** Deny-list — only consulted in "all" mode. A UI write toggles this list
     *  and keeps the mode, so one session switching off never collapses the
     *  global default. */
    excluded: string[];
}

interface GateFile {
    version: 1;
    mode: SessionGateMode;
    enabled: string[];
    excluded: string[];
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
    // The shipped default stays the historical claim-everything behavior: a
    // fresh machine compresses every session until the user switches one off
    // from the composer model menu. Identical under the node test runner —
    // there is no test/production fork in the default anymore.
    return { mode: "all", enabled: [], excluded: [] };
}

/** Test seam: drop the mtime cache so a suite can re-read a rewritten file. */
export function _resetSessionGateCacheForTest(): void {
    cache = undefined;
}

function copyGate(gate: SessionGate): SessionGate {
    return { mode: gate.mode, enabled: [...gate.enabled], excluded: [...gate.excluded] };
}

function parseIds(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const ids = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    return [...new Set(ids.map((v) => v.trim()))];
}

/** Normalize parsed JSON into a gate. Anything that is not a v1 document —
 *  wrong version, wrong mode — is corrupt state and degrades to the open
 *  default. A missing or non-array "excluded" reads as the empty list, so a
 *  file written before the excluded list existed stays readable. */
function normalizeGate(doc: unknown): SessionGate {
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return defaultGate();
    const rec = doc as { version?: unknown; mode?: unknown; enabled?: unknown; excluded?: unknown };
    if (rec.version !== GATE_VERSION) return defaultGate();
    if (rec.mode === "all") return { mode: "all", enabled: [], excluded: parseIds(rec.excluded) };
    if (rec.mode !== "sessions") return defaultGate();
    return { mode: "sessions", enabled: parseIds(rec.enabled), excluded: [] };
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

/** Current gate. Missing/unreadable/corrupt file => the open default.
 *  mtime-keyed cache with a 1s re-check window keeps a per-request read to one
 *  statSync per second per process while still picking up an edit within about
 *  a second. */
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

/** Enable/disable one session WITHOUT touching the global mode: in "all" mode
 *  the toggle records/clears the id in "excluded" (every other session keeps
 *  the compressed lane); in "sessions" mode it records/clears membership in
 *  the enabled allow-list. Atomic: tmp sibling + fsync + rename, so a crash
 *  mid-write leaves the previous gate intact. Throws on write failure — the
 *  caller reports it. */
export function writeSessionGate(sessionId: string, enabled: boolean): SessionGate {
    const id = sessionId.trim();
    if (id.length === 0) throw new Error("sessionId is required");
    const current = readGateFromDisk();
    let gate: SessionGate;
    if (current.mode === "all") {
        const excluded = new Set(current.excluded);
        if (enabled) excluded.delete(id);
        else excluded.add(id);
        gate = { mode: "all", enabled: [], excluded: [...excluded].sort() };
    } else {
        const enabledIds = new Set(current.enabled);
        if (enabled) enabledIds.add(id);
        else enabledIds.delete(id);
        gate = { mode: "sessions", enabled: [...enabledIds].sort(), excluded: [] };
    }
    const doc: GateFile = { version: GATE_VERSION, mode: gate.mode, enabled: gate.enabled, excluded: gate.excluded, updatedAt: Date.now() };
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
 *  session EXCEPT the ones in the excluded list (an undefined id included);
 *  "sessions" allows only listed ids — an undefined id cannot match, so an
 *  unattributed dispatch stays out. */
export function gateAllowsSession(sessionId: string | undefined): boolean {
    const gate = readSessionGate();
    if (gate.mode === "all") {
        if (sessionId === undefined) return true;
        return !gate.excluded.includes(sessionId.trim());
    }
    if (sessionId === undefined) return false;
    const id = sessionId.trim();
    return id.length > 0 && gate.enabled.includes(id);
}
