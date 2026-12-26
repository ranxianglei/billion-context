import { selfHealOf } from "./session-self-heal.js";
import type { Session } from "./session.js";
import type { ProxyStateValue } from "./storage/proxy-state.js";

// #9413: the proxy-state snapshot seam — the write bridge for the
// session_ext "bili:state" row (storage/proxy-state.ts owns the row; this
// module owns the sink injection, the same pattern as the egress usage
// sinks in cache-ledger.ts: the settlement path emits a snapshot of the
// proxy-owned state, server.ts wires the sink to the store, and a null sink
// (legacy backend) means the snapshot simply never survives a restart —
// same as the usage stream before this plane existed).
//
// Why a snapshot and not the sessions row: the eg plane freezes the
// sessions row at bootstrap (identity-only ruling), so stats_json /
// metadata_json never carry runtime state on egress-on sessions. The
// snapshot is written on the settlement beat (settleUsageReport) and
// restored on cold load (persist.ts restoreProxyState); self-heal
// transitions ride the next settlement's snapshot, so a transition lost to
// a crash between prepare and settle only costs one re-accumulation window
// (the #3004 cap keeps the damage bounded).

export type ProxyStateSink = (sessionId: string, value: ProxyStateValue) => void;

let proxyStateSink: ProxyStateSink | null = null;

export function setProxyStateSink(fn: ProxyStateSink | null): void {
    proxyStateSink = fn;
}

/** The snapshot of the proxy-owned state worth persisting: the usage anchor
 *  (only when a real source backs it — an absent source is the legacy
 *  "untrusted" semantic and is never written) and the live self-heal
 *  record (absent when nothing is armed). */
export function proxyStateOf(session: Session): ProxyStateValue {
    const value: ProxyStateValue = {};
    const src = session.stats.lastInputTokensSource;
    if (src !== undefined && session.stats.lastInputTokens > 0) {
        value.anchor = { tok: Math.round(session.stats.lastInputTokens), src };
    }
    const heal = selfHealOf(session);
    if (heal !== undefined) value.selfHeal = heal;
    return value;
}

/** Emit the current snapshot from the settlement path. The caller wraps the
 *  call in the same degradation class as the usage stats sink: the live
 *  session is truth, the derived row never gates the request. */
export function emitProxyState(session: Session): void {
    if (!proxyStateSink) return;
    const value = proxyStateOf(session);
    // Nothing to snapshot (no usage ever settled, no self-heal armed): there
    // is no row to keep fresh either, so stay quiet — an empty value would
    // fail the storage-side "empty value — nothing to snapshot" validation
    // and warn on every settlement of a session that legitimately has no
    // proxy-owned state yet.
    if (Object.keys(value).length === 0) return;
    proxyStateSink(session.id, value);
}
