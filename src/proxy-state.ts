import { selfHealOf } from "./session-self-heal.js";
import type { Session } from "./session.js";
import type { ProxyStateValue } from "./storage/proxy-state.js";

// #9413: the proxy-state snapshot seam — the write bridge for the
// session_ext "bili:state" row (storage/proxy-state.ts owns the row; this
// module owns the sink injection, the same pattern as the egress usage
// sinks in cache-ledger.ts: the settlement path emits a snapshot of the
// proxy-owned state, server.ts wires the sink to the store, and a
// store-less backend (legacy) leaves the snapshot simply never surviving a
// restart — same as the usage stream before this plane existed).
//
// Why a snapshot and not the sessions row: the eg plane freezes the
// sessions row at bootstrap (identity-only ruling), so stats_json /
// metadata_json never carry runtime state on egress-on sessions. The
// snapshot is written on the settlement beat (settleUsageReport) and
// restored on cold load (persist.ts restoreProxyState); self-heal
// transitions ride the next settlement's snapshot, so a transition lost to
// a crash between prepare and settle only costs one re-accumulation window
// (the #3004 cap keeps the damage bounded).

// The sink contract: a snapshot value upserts the row; `null` deletes it —
// an empty snapshot must not leave a stale record behind to be restored on
// every restart (the derived row never outlives the state it mirrors).
// File-private: the seam is the only consumer of the contract.
type ProxyStateSinkFn = (sessionId: string, value: ProxyStateValue | null) => void;

let proxyStateSink: ProxyStateSinkFn | null = null;

export function setProxyStateSink(fn: ProxyStateSinkFn | null): void {
    proxyStateSink = fn;
}

/** The snapshot of the proxy-owned state worth persisting: the usage anchor
 *  (only when a real source backs it — an absent source is the legacy
 *  "untrusted" semantic and is never written) and the live self-heal
 *  record (absent when nothing is armed). */
function proxyStateOf(session: Session): ProxyStateValue {
    const value: ProxyStateValue = {};
    const src = session.stats.lastInputTokensSource;
    // Round BEFORE the positivity guard: a sub-0.5-token anchor would pass a
    // raw >0 check and then fail the storage-side integer validation on
    // every settlement (a per-session warn storm for a value that stores as
    // 0 anyway).
    const tok = Math.round(session.stats.lastInputTokens);
    if (src !== undefined && tok > 0) {
        value.anchor = { tok, src };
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
    // #9413: the snapshot row only exists for egress-on sessions — the eg
    // plane freezes the sessions row (KDD #25), so this row is the only
    // restart-survival path for the proxy-owned state there. A non-eg
    // session persists stats/metadata on the sessions row itself; writing
    // here would be read-never dead data (the restore side is eg-gated too).
    if (session.metadata?.["egressAuthority"] !== true) return;
    const value = proxyStateOf(session);
    if (Object.keys(value).length === 0) {
        // Empty snapshot = nothing to keep: no usage ever settled and no
        // self-heal is armed (or the record was cleared). Signal the DELETE
        // so a cleared self-heal record never outlives the live state and
        // gets restored on every restart (#9413 review). The delete is a
        // no-op when no row exists.
        proxyStateSink(session.id, null);
        return;
    }
    proxyStateSink(session.id, value);
}
