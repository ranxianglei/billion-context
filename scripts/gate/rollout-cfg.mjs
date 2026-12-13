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
// GATE_ENVELOPE (owner ruling 2026-12-05): the x_bili_env lane — forces
// pluginEnvelope=true. It REQUIRES the egress plane (the envelope pins ids
// into the egress op-log ledger), so it turns egressPlane on as well.
// DEFAULTS ON whenever GATE_SNAPBASE is on — the egressplane gate exercises
// the full egress surface, envelope included (native-lane hosts with a body
// seam ride it; prefix lanes simply never attach it). GATE_ENVELOPE=0 keeps
// a snapbase run on the pre-envelope egress behavior for contrast.
// GATE_SNAPSHOT_RENDER: snapshotRender plus the msgid-plane rollouts that
// ship with this candidate (pluginMsgIdIncremental, identityChannelHarvest).
export function gateRolloutCfg() {
  const snap = String(process.env.GATE_SNAPBASE || "");
  const render = String(process.env.GATE_SNAPSHOT_RENDER || "");
  const envl = String(process.env.GATE_ENVELOPE || "");
  const snapOn = !!snap && snap !== "0" && snap.toLowerCase() !== "off";
  const renderOn = !!render && render !== "0" && render.toLowerCase() !== "off";
  // explicit on/off wins; unset inherits the egressplane lane (snapbase).
  // Explicit 0/off must hold the envelope OFF even on a snapbase run (the
  // pre-envelope contrast run) — only the unset case inherits snapbase.
  const envlOn = envl === ""
    ? snapOn
    : !(envl === "0" || envl.toLowerCase() === "off");
  if (!snapOn && !renderOn && !envlOn) return {};
  const features = {};
  if (snapOn || envlOn) features.egressPlane = true;
  if (envlOn) features.pluginEnvelope = true;
  if (renderOn)
    Object.assign(features, {
      snapshotRender: true,
      pluginMsgIdIncremental: true,
      identityChannelHarvest: true,
    });
  return { rollout: { features } };
}
