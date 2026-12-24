/** Per-session million-context enablement gate for dsh hosts — plugin side.
 *
 *  The source of truth is the SERVER: one row per session in the unified
 *  session_ext namespace ("mc:enabled", src/server/dsh-session-gate-store.ts).
 *  An absent row means compression allowed — the historical always-on default
 *  this feature layers an opt-out on top of; nothing here ever flips the
 *  default (owner ruling 2026-12-24). Rows are swept with the session, so a
 *  gate flag can never outlive its session.
 *
 *  This module is a cache + relay in front of that store:
 *   - gateAllowsSession() serves the synchronous hot path (the takeover gate's
 *     verdict class is synchronous by contract — #4829, native-ws-intercept
 *     compares with === false) from a per-session cache. A stale entry serves
 *     the last known value and revalidates in the background; an unreachable
 *     server degrades to the historical behavior instead of flipping the
 *     default.
 *   - writeSessionGate() (the UI's write path) mirrors the server's answer
 *     into the local cache immediately, so a session switched off goes DIRECT
 *     on its very next request — no wait for revalidation.
 *   - readSessionGateRemote() serves the UI's reads with a fresh, uncached
 *     answer (and warms the cache as it lands).
 *
 *  No local state file: every lane (inline/spawn/attach) reaches the same
 *  store through the engine's own HTTP surface (register.base).
 *
 *  Fail-open semantics (documented, not silent): first sight of a session id
 *  — nothing cached, no server answer yet — allows compression (the
 *  historical default) while the fetch is in flight. The only traffic this
 *  can touch is a headless session whose flag was set by direct DB access
 *  without a UI visit; normal flows warm the cache at UI mount and on every
 *  write.
 *
 *  No server-module imports here on purpose: this file rides the dsh host
 *  plugin bundle, which must not pull the server's storage graph. The
 *  sessionId shape check mirrors validGateSessionId() in
 *  src/server/dsh-session-gate-store.ts (non-empty trimmed, <=256 chars). */

const GATE_PATH = "/__bili/plugin/session-gate";

function validGateSessionId(sessionId: string): boolean {
    const id = sessionId.trim();
    return id.length > 0 && id.length <= 256;
}
/** How long a GOOD answer is trusted before the next revalidation. */
const CACHE_TTL_MS = 1000;
/** How long a FAILED revalidation keeps serving the last known value before
 *  the next attempt (bounds request-rate hammering of a dead server). */
const FAILED_RETRY_MS = 5000;
const GATE_FETCH_TIMEOUT_MS = 2000;

interface GateEntry {
    enabled: boolean;
    at: number;
    failed: boolean;
}

const cache = new Map<string, GateEntry>();
/** One in-flight revalidation per session — a burst of hot-path calls for an
 *  unknown id must not fan out into N identical fetches. */
const inflight = new Set<string>();
/** Bumped by the test reset: a fetch that resolves AFTER a reset must not
 *  resurrect entries into the fresh cache (test-pollution class, #1117). */
let generation = 0;

interface GateBackend {
    /** The engine's own HTTP surface (proxy origin in spawn/attach, the
     *  inline engine's loopback origin in inline mode). */
    getBase: () => string | undefined;
    fetchImpl?: typeof fetch;
}

let backend: GateBackend | undefined;

/** Wiring seam: apply() points the module at the engine's HTTP surface. */
export function configureSessionGate(config: GateBackend): void {
    backend = config;
}

/** Test seam: drop the cache, the in-flight set and the backend wiring, and
 *  invalidate every fetch still in flight. */
export function _resetSessionGateForTest(): void {
    generation += 1;
    cache.clear();
    inflight.clear();
    backend = undefined;
}

function doFetch(): typeof fetch {
    return backend?.fetchImpl ?? globalThis.fetch;
}

async function fetchGateEnabled(sessionId: string): Promise<boolean | undefined> {
    if (backend === undefined) return undefined;
    const base = backend.getBase();
    if (base === undefined) return undefined;
    try {
        const res = await doFetch()(`${base}${GATE_PATH}?sessionId=${encodeURIComponent(sessionId)}`, {
            signal: AbortSignal.timeout(GATE_FETCH_TIMEOUT_MS),
        });
        if (res.ok !== true) return undefined;
        const data = await res.json() as { ok?: unknown; enabled?: unknown };
        if (data.ok === true && typeof data.enabled === "boolean") return data.enabled;
        return undefined;
    } catch {
        return undefined;
    }
}

function revalidate(sessionId: string, entry: GateEntry | undefined, now: number): void {
    if (inflight.has(sessionId)) return;
    inflight.add(sessionId);
    const gen = generation;
    void fetchGateEnabled(sessionId).then((remote) => {
        // Check the generation first: a reset already cleared the inflight set,
        // and deleting here would drop a NEWER fetch's marker for the same sid.
        if (gen !== generation) return; // reset superseded this fetch
        inflight.delete(sessionId);
        if (remote !== undefined) {
            cache.set(sessionId, { enabled: remote, at: Date.now(), failed: false });
        } else {
            // Serve-stale on failure: keep the last known value (open when
            // nothing is known), retry at a bounded cadence instead of per
            // request.
            cache.set(sessionId, { enabled: entry?.enabled ?? true, at: now, failed: true });
        }
    });
}

/** Whether this session may ride the compressed lane. Synchronous by
 *  contract: serves the cache, fails open when nothing is known,
 *  revalidates in the background. An undefined or blank id has no session to
 *  opt out of — always allowed. */
export function gateAllowsSession(sessionId: string | undefined): boolean {
    if (sessionId === undefined) return true;
    const sid = sessionId.trim();
    if (sid.length === 0) return true;
    const now = Date.now();
    const entry = cache.get(sid);
    if (entry === undefined) {
        revalidate(sid, undefined, now);
        return true; // first sight: the historical default until the server answers
    }
    const window = entry.failed ? FAILED_RETRY_MS : CACHE_TTL_MS;
    if (now - entry.at < window) return entry.enabled;
    revalidate(sid, entry, now);
    return entry.enabled; // stale-while-revalidate
}

/** Fresh UI read: uncached server answer, warming the cache as it lands.
 *  Throws when the server is unreachable or answers an unusable body — the
 *  route turns that into a 503 for the client's degraded switch. */
export async function readSessionGateRemote(sessionId: string): Promise<boolean> {
    const sid = sessionId.trim();
    const gen = generation;
    const remote = await fetchGateEnabled(sid);
    if (remote === undefined) throw new Error("session gate source unavailable");
    if (gen === generation) cache.set(sid, { enabled: remote, at: Date.now(), failed: false });
    return remote;
}

/** Write one session's flag through the server, then mirror the confirmed
 *  answer into the local cache so the very next request honors it. Throws on
 *  failure — the route reports it (the UI shows the failure and keeps the
 *  previous state). */
export async function writeSessionGate(sessionId: string, enabled: boolean): Promise<boolean> {
    const id = sessionId.trim();
    if (!validGateSessionId(id)) throw new Error("sessionId is required");
    const gen = generation;
    if (backend === undefined) throw new Error("session gate backend not configured");
    const base = backend.getBase();
    if (base === undefined) throw new Error("bili engine not reachable");
    let res: Response;
    try {
        res = await doFetch()(`${base}${GATE_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ sessionId: id, enabled }),
            signal: AbortSignal.timeout(GATE_FETCH_TIMEOUT_MS),
        });
    } catch (err) {
        throw new Error(`session gate write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.ok !== true) throw new Error(`session gate write failed: HTTP ${res.status}`);
    let data: { ok?: unknown; enabled?: unknown };
    try {
        data = await res.json() as { ok?: unknown; enabled?: unknown };
    } catch {
        throw new Error("session gate write failed: unreadable body");
    }
    if (data.ok !== true || typeof data.enabled !== "boolean") throw new Error("session gate write failed: unexpected body");
    if (gen === generation) cache.set(id, { enabled: data.enabled, at: Date.now(), failed: false });
    return data.enabled;
}
