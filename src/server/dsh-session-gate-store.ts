/** Server-side persistence for the DSH million-context session gate (#9180).
 *
 *  One row per session in the unified session_ext namespace (#3069 v4 —
 *  host/plugin/UI substrate; rows are swept with the session by the
 *  deleteSession sweep, so a gate flag can never outlive its session):
 *
 *    key    "mc:enabled"
 *    value  false — the session opted out of compression
 *           true  — compression allowed (explicit)
 *    ABSENT    — compression allowed: the historical always-on default this
 *                feature layers an opt-out on top of. Nothing here ever
 *                flips the default (owner ruling 2026-12-24).
 *
 *  The store surface is the same synchronous SessionStore every other
 *  server-side session_ext user rides (fastpath.ts, threads-lane.ts,
 *  egress-usage.ts "usage:stats"). A legacy-only instance (no unified
 *  store) or a store error answers 503 — the plugin side fails open, which
 *  IS the historical behavior; an unavailable store must never flip the
 *  default closed.
 */
import { getStore } from "../persist.js";

export const SESSION_GATE_EXT_KEY = ["mc", "enabled"].join(":");

export type SessionGateFlag =
    | { ok: true; enabled: boolean }
    | { ok: false; error: string };

/** Route-level shape check (mirrors what validateExtKey rejects, so a bad id
 *  answers 400 and never a store error). The store trims again defensively. */
export function validGateSessionId(sessionId: string): boolean {
    const id = sessionId.trim();
    return id.length > 0 && id.length <= 256;
}

/** Absent row or any non-false value => compression allowed (open default). */
export function readSessionGateFlag(sessionId: string): SessionGateFlag {
    try {
        const value = getStore().getSessionExt(sessionId.trim(), SESSION_GATE_EXT_KEY);
        return { ok: true, enabled: value !== false };
    } catch (err) {
        return { ok: false, error: `session store unavailable: ${err instanceof Error ? err.message : String(err)}` };
    }
}

export function writeSessionGateFlag(sessionId: string, enabled: boolean): SessionGateFlag {
    try {
        getStore().setSessionExt(sessionId.trim(), SESSION_GATE_EXT_KEY, enabled);
        return { ok: true, enabled };
    } catch (err) {
        return { ok: false, error: `session store unavailable: ${err instanceof Error ? err.message : String(err)}` };
    }
}
