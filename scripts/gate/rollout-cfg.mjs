// Pure gate rollout-config mapping — no side effects (importable from tests).
// The gate lane scripts (plugin-lanes.mjs, cache-lanes.mjs, restart-lanes.mjs)
// re-export / import it; keep it free of env-exit guards and file I/O so the
// env matrix stays unit-testable (tests/gate-rollout-cfg.test.ts).

// GATE_SNAPBASE / GATE_SNAPSHOT_RENDER (#6785 verification): flip the
// candidate's new-plane rollouts LIVE through the CONFIG tier —
// rollout.features.<name>=true (a forced-on shorthand the rollout resolver
// honors above bucketing). The env tier (BILI_ROLLOUT_*) does NOT reach the
// lane proxies: cleanEnv() strips BILI_* from the spawn env by design
// (2026-11-16 gate run 3 showed snapshotRender=off(bucket) with the env set).
//
// GATE_SNAPBASE: the EGRESS op-log plane — successor of the retired snapBase
// v2 plane (bc51c9445, ruling 7439: `storage.snapBase.*` left the config
// surface, `rollout.egressPlane` is the one switch). Unset/0/off = off
// (byte-identical gate); any other value ("all" or a protocol cohort list)
// forces egressPlane=true. The egress plane has NO per-protocol cohort
// surface (one switch for all lanes, ruling 7439), so every on-value turns
// the whole plane on.
//
// (The GATE_ENVELOPE / pluginEnvelope x_bili_env lane was retired with the
// envelope wire protocol — #8994. The plugin now rides the [anchor+delta]
// incremental path under the egress plane alone; there is no separate
// envelope feature flag to force.)
// GATE_SNAPSHOT_RENDER: snapshotRender plus the msgid-plane rollouts that
// ship with this candidate (pluginMsgIdIncremental, identityChannelHarvest).
export function gateRolloutCfg() {
  const snap = String(process.env.GATE_SNAPBASE || "");
  const render = String(process.env.GATE_SNAPSHOT_RENDER || "");
  const snapOn = !!snap && snap !== "0" && snap.toLowerCase() !== "off";
  const renderOn = !!render && render !== "0" && render.toLowerCase() !== "off";
  if (!snapOn && !renderOn) return {};
  const features = {};
  if (snapOn) features.egressPlane = true;
  if (renderOn)
    Object.assign(features, {
      snapshotRender: true,
      pluginMsgIdIncremental: true,
      identityChannelHarvest: true,
    });
  return { rollout: { features } };
}
