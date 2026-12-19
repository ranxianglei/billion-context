import { loadConfigFile } from "./config.js";


/** KDD #25 (discussions/7735) + the single-gate unification (discussions/7773
 *  follow-up, PR #7738): THE one "egressPlane on?" read for the whole plane —
 *  store creation (which tables a fresh DB gets), kv256, affinity retirement
 *  AND every runtime behavior (arming, frozen ingest, serving-from-log, route
 *  table persistence). featureEnabled() is NOT usable in any of them:
 *  it resolves against the install id (rolloutInstallId), whose first-call
 *  bootstrap performs the wx file race — a side effect that must not fire
 *  from inside UnifiedStore.open — and two predicates that can disagree
 *  (percent bucketing vs boolean) manufacture mixed states: a
 *  `{ percent: 100 }` config armed routing while the DDL/kv/affinity side
 *  stayed legacy. Mirrors rollout.resolveInternal's tiers minus install-id
 *  bucketing: env force ("0"/"false" = off, anything else set = on), then
 *  the explicit config boolean. DEFAULT-ON since the 2026-12-09 owner
 *  ruling: unset / `true` / an object without `enabled: false` all mean ON;
 *  only an explicit off (env "0"/"false" or config `false` / `enabled:
 *  false`) turns the plane off. The rollout percent field for egressPlane
 *  remains intentionally inert — staged GA goes through `enabled: true` /
 *  the env var, not bucketing. */
export function egressPlaneGateOn(): boolean {
    const envRaw = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    if (envRaw !== undefined) return envRaw !== "0" && envRaw !== "false";
    const raw = loadConfigFile().rollout?.features?.egressPlane;
    if (raw === false) return false;
    if (raw === true) return true;
    if (typeof raw === "object" && raw !== null) return raw.enabled !== false;
    return true;
}
