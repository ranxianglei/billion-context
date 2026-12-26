import type { SqliteDatabase } from "./driver.js";

// #9413: the proxy-state snapshot row — session_ext "bili:state".
//
// The eg plane freezes the sessions row at bootstrap (KDD #25 identity-only
// ruling: the row carries identity, never runtime state), so the PROXY-owned
// session state that normally rides stats_json / metadata_json never reaches
// disk on egress-on sessions:
//   - the usage anchor (stats.lastInputTokens / lastInputTokensSource) —
//     every restart cold-loaded baseline 0 and nudges graded against 0 until
//     the first usage report landed (#9413 incident: 8 generations, anchor 0
//     at every cold load while the live value sat at 454K);
//   - the self-heal record (metadata.selfHeal, #499) — every restart
//     re-accumulated the suppress-nudge window from scratch, so the #3004
//     wall-clock cap never had a "since" to measure against across
//     generations.
// This row is the bounded materialized snapshot of exactly those two fields,
// written on the settlement beat (same sink-injection pattern as
// "usage:stats" in egress-usage.ts) and restored on cold load (persist.ts).
//
// Same degradation class as the usage stats row: the live session is truth,
// the row is a derived fast read — a write failure degrades the row (warn
// once per session), never the request; a damaged row degrades to "no
// restore" with a warn, never a failed load. No fork copy: the anchor is
// this session's own wire reality, a child re-derives its own from its own
// traffic.

export const PROXY_STATE_KEY = "bili:state";
/** Self-imposed budget, same discipline as usage:stats (1024): the row
 *  stays human-greppable and bounded. The payload is two small records —
 *  512 chars is generous. */
export const PROXY_STATE_MAX_CHARS = 512;

export type ProxyAnchorSrc = "usage" | "estimate" | "overflow-arm";

export interface ProxyAnchorState {
    /** stats.lastInputTokens at the last settlement that carried one. */
    tok: number;
    /** stats.lastInputTokensSource — the #857 provenance; an absent source
     *  is the legacy "untrusted" semantic and is NEVER written here. */
    src: ProxyAnchorSrc;
}

/** Structural twin of the session-self-heal record (session.metadata
 *  .selfHeal = { detected, action, since }); typed locally so the storage
 *  layer keeps no dependency on the proxy layer. */
export interface ProxySelfHealView {
    detected: string;
    action: string;
    since: number;
}

export interface ProxyStateValue {
    anchor?: ProxyAnchorState;
    selfHeal?: ProxySelfHealView;
}

function fail(msg: string): never {
    throw new Error(`proxy-state: ${msg}`);
}

function validAnchor(v: unknown): v is ProxyAnchorState {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const rec = v as Record<string, unknown>;
    if (typeof rec["tok"] !== "number" || !Number.isInteger(rec["tok"]) || rec["tok"] <= 0) return false;
    return rec["src"] === "usage" || rec["src"] === "estimate" || rec["src"] === "overflow-arm";
}

function validSelfHeal(v: unknown): v is ProxySelfHealView {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const rec = v as Record<string, unknown>;
    return typeof rec["detected"] === "string" && typeof rec["action"] === "string" && typeof rec["since"] === "number" && Number.isFinite(rec["since"]);
}

/** Serialize + validate: the value must be a non-empty ProxyStateValue with
 *  well-formed fields (unknown fields are corruption — this row has exactly
 *  one writer). Enforces the 512-char budget (throw — callers decide whether
 *  to degrade). */
export function proxyStateJson(value: ProxyStateValue): string {
    if (value === null || typeof value !== "object" || Array.isArray(value)) fail("value must be an object");
    const keys = Object.keys(value);
    if (keys.length === 0) fail("empty value — nothing to snapshot");
    for (const k of keys) {
        if (k !== "anchor" && k !== "selfHeal") fail(`unknown field "${k}" — the row shape is owned by this writer`);
    }
    if (value.anchor !== undefined && !validAnchor(value.anchor)) fail("anchor must be { tok: positive integer, src: usage|estimate|overflow-arm }");
    if (value.selfHeal !== undefined && !validSelfHeal(value.selfHeal)) fail("selfHeal must be { detected: string, action: string, since: number }");
    const json = JSON.stringify(value);
    if (json.length > PROXY_STATE_MAX_CHARS) {
        fail(`value exceeds ${PROXY_STATE_MAX_CHARS} chars (${json.length}) — the live session is truth; trim the fields, never the budget`);
    }
    return json;
}

export function readProxyState(db: SqliteDatabase, sessionId: string): ProxyStateValue | null {
    const row = db
        .prepare("SELECT value_json FROM session_ext WHERE session_id = ? AND key = ?")
        .get(sessionId, PROXY_STATE_KEY) as { value_json: string } | null | undefined;
    if (!row) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(row.value_json);
    } catch {
        fail(`stored row is not valid JSON for session=${sessionId}`);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail(`stored row is not a JSON object for session=${sessionId}`);
    const obj = parsed as Record<string, unknown>;
    const out: ProxyStateValue = {};
    if (obj["anchor"] !== undefined) {
        if (!validAnchor(obj["anchor"])) fail(`stored anchor is malformed for session=${sessionId}`);
        out.anchor = obj["anchor"];
    }
    if (obj["selfHeal"] !== undefined) {
        if (!validSelfHeal(obj["selfHeal"])) fail(`stored selfHeal is malformed for session=${sessionId}`);
        out.selfHeal = obj["selfHeal"];
    }
    if (Object.keys(out).length === 0) fail(`stored row carries no fields for session=${sessionId}`);
    return out;
}

export function writeProxyState(db: SqliteDatabase, sessionId: string, value: ProxyStateValue): void {
    const json = proxyStateJson(value);
    db.prepare(
        "INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (session_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    ).run(sessionId, PROXY_STATE_KEY, json, Date.now());
}

/** Best-effort write for the hot path (settlement): the live session already
 *  holds the truth — a row failure must not kill the request. Warns once PER
 *  SESSION (same discipline as writeUsageStatsBestEffort). */
const stateWarned = new Set<string>();
const STATE_WARNED_CAP = 4096;
export function writeProxyStateBestEffort(db: SqliteDatabase, sessionId: string, value: ProxyStateValue, log: (msg: string) => void): boolean {
    try {
        writeProxyState(db, sessionId, value);
        return true;
    } catch (err) {
        if (!stateWarned.has(sessionId)) {
            if (stateWarned.size >= STATE_WARNED_CAP) stateWarned.clear();
            stateWarned.add(sessionId);
            log(`[storage] proxy-state row for session=${sessionId} not written (${err instanceof Error ? err.message : String(err)}) — the live session keeps the truth; the snapshot row stays stale until a successful write`);
        }
        return false;
    }
}
