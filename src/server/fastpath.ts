// Watermark fastpath engine — RETIRED (#9435).
//
// This module used to carry the #5403/#5418 full-resend watermark engine
// (evaluateWatermarkFastpath / evaluateDeltaResend / finalizeWatermarkTurn /
// stampOnlyWatermarkTurn and the x-bili-pf-* handshake headers). Its callers
// were deleted in #9174 (the prepare-* -> lane-run.ts migration, 2026-12-24)
// and never re-wired, so the engine is dead code behind gates that are off
// everywhere (pluginFullResendWatermark 0%, pluginDeltaResend with no
// emitter — both flagged "RETIRE" in #8279 §8.2 C3/C4). This PR removes the
// engine, both rollout keys, the intro notice, the quick-switch UI and the
// engine tests.
//
// What STAYS: rekeyWindowCores (+ baseOfRawId) — the window-rekey helper the
// live egress-incremental lane (#8966) still uses via
// src/server/egress-incremental.ts. The client-side pf channel
// (src/agent/pf-channel.ts), the protocol-guard "x-bili-pf-" allowlist and
// the egress strip table are kept as inert compatibility: with no server
// stamping the client loop never arms (pfRequestHeaders returns {}).
import type { CoreMessage } from "acp-kernel";

/** #3642 identity continuity. openaiToCore mints cluster ids (base, or base_N
 * by INTRA-CALL occurrence order) and stamps wireIndex from the array position
 * it was given. The window fragment was parsed alone, so both are
 * fragment-relative: a content base that also occurs in the stashed prefix
 * would be numbered from zero here while the ledger/fold coverage expect the
 * FULL-array ordinal the legacy single parse would have minted, and the seam
 * between prefix (absolute indices) and window (0..n-1) breaks run/adjacency
 * logic at small K (the prune first-user pin extends runs on equal
 * wireIndex; with K=1 both sides read 0 and two distinct wire messages would
 * merge into one rebuilt message). Restore both:
 *  - base = id minus the _N suffix — RAW ids are `h_` + 16 sha256-hex
 *    (kernel hashId), so the strip is unambiguous; non-raw shapes pass
 *    through untouched.
 *  - wireIndex += k — exactly the index the legacy full-body parse stamped.
 */
export function rekeyWindowCores(
    cores: readonly CoreMessage[],
    k: number,
    prefix: readonly CoreMessage[],
): CoreMessage[] {
    const counts = new Map<string, number>();
    for (const c of prefix) {
        const base = baseOfRawId(c.id);
        counts.set(base, (counts.get(base) ?? 0) + 1);
    }
    const out: CoreMessage[] = [];
    for (const c of cores) {
        const base = baseOfRawId(c.id);
        const n = counts.get(base) ?? 0;
        counts.set(base, n + 1);
        const wi = (c as { wireIndex?: number }).wireIndex;
        // #9021: an ID-LESS row (base === "") must stay ID-LESS. Minting a
        // positional "_N" suffix here (e.g. "_1") leaks a HOST-LOCAL placeholder
        // past ingress: withServerRowId only rewrites "", h_ and acp_flow ids, so
        // "_1" survives into the kernel, where assignRefs keys the ref map BY ID
        // and REUSES m00006 for every later "_1" across turns — two different
        // tool results (call_t2 vs call_t4) then bind the SAME ledger row (rid 6)
        // and the armed U-gate faults. Leaving base==="" empty lets ingress stamp
        // a fresh, unique r<rid> per row (the egress plane's numbering authority).
        // Non-empty bases (content-hash clusters) keep the _N disambiguation.
        out.push({
            ...c,
            id: base === "" ? "" : (n === 0 ? base : `${base}_${n}`),
            ...(wi !== undefined ? { wireIndex: wi + k } : {}),
        } as CoreMessage);
    }
    return out;
}

function baseOfRawId(id: string): string {
    const m = /^h_[0-9a-f]{16}(?:_\d+)?$/u.exec(id);
    return m === null ? id : id.slice(0, 18);
}
