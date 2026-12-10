import { log as loggerLog } from "./logger.js";

/** #8080: a summary target that returned a deterministic (non-retryable)
 *  upstream 4xx — wrong or removed model, bad credentials — is parked for a
 *  cooldown so later batches stop re-sending it on every compress. The
 *  per-session circuit breaker (src/stream.ts) is keyed per session and trips
 *  on the TOTAL failure, so a single dead target is re-tried in every session;
 *  this quarantine is keyed per target (model@url) and process-wide, so it
 *  survives across sessions and across the per-request plan rebuild. The
 *  cooldown matches the per-session breaker (10 min) so an operator who fixes
 *  the target does not wait an epoch, and a relay that re-adds the model
 *  recovers on its own. */
const QUARANTINE_COOLDOWN_MS = 10 * 60_000;

const quarantinedUntil = new Map<string, number>();

/** Stable identity of a summary target: the model it calls at the endpoint it
 *  calls it. The URL is normalized (new URL().href) so a raw config value and
 *  the candidate's resolved plan.url key identically. Two targets with the same
 *  model at different relays — or different models at the same relay — are
 *  quarantined independently. */
export function quarantineKeyFor(model: string, url: string): string {
    let normalized: string;
    try { normalized = new URL(url).href; } catch { normalized = url; }
    return `${model}@${normalized}`;
}

/** Park a target for the cooldown after a deterministic upstream rejection.
 *  Logs once per episode: a target already inside its cooldown does not re-log,
 *  so the dead target stops spamming a warn line on every batch. */
export function recordQuarantine(key: string, model: string, reason: string): void {
    const now = Date.now();
    const activeUntil = quarantinedUntil.get(key);
    if (activeUntil !== undefined && activeUntil > now) return;
    quarantinedUntil.set(key, now + QUARANTINE_COOLDOWN_MS);
    loggerLog("warn", `[external-summary] target ${model} quarantined for ${QUARANTINE_COOLDOWN_MS / 60_000} min after a deterministic upstream rejection (${reason}); later batches will skip it`);
}

/** True while a target is inside its quarantine cooldown. Expired entries are
 *  dropped on read so the map does not grow without bound across a long-lived
 *  process. */
export function isQuarantined(key: string): boolean {
    const until = quarantinedUntil.get(key);
    if (until === undefined) return false;
    if (until <= Date.now()) { quarantinedUntil.delete(key); return false; }
    return true;
}

/** Test seam: clear all quarantines (module state persists across tests). */
export function _clearQuarantineForTest(): void {
    quarantinedUntil.clear();
}
