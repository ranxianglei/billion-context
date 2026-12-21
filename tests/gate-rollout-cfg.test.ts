import { test } from "node:test";
import assert from "node:assert";
import { gateRolloutCfg } from "../scripts/gate/rollout-cfg.mjs";

// The gate lane scripts map GATE_SNAPBASE / GATE_SNAPSHOT_RENDER onto the
// candidate's rollout feature set through gateRolloutCfg
// (scripts/gate/rollout-cfg.mjs, re-exported by plugin-lanes.mjs). These
// tests pin the env matrix. (The GATE_ENVELOPE / pluginEnvelope x_bili_env
// lane was retired with the envelope wire protocol — #8994.)
test("gateRolloutCfg: GATE_SNAPBASE forces the egress plane", () => {
  const cases: Array<[string, boolean]> = [
    ["", false],
    ["0", false],
    ["off", false],
    ["1", true],
    ["all", true],
  ];
  for (const [snap, wantEg] of cases) {
    process.env.GATE_SNAPBASE = snap;
    delete process.env.GATE_SNAPSHOT_RENDER;
    const cfg = gateRolloutCfg();
    const egOn = !!cfg.rollout?.features?.egressPlane;
    assert.equal(egOn, wantEg, "GATE_SNAPBASE=" + JSON.stringify(snap) + ": egressPlane");
  }
});

test("gateRolloutCfg: GATE_SNAPSHOT_RENDER ships the msgid-plane rollouts, not the egress plane", () => {
  process.env.GATE_SNAPBASE = "";
  process.env.GATE_SNAPSHOT_RENDER = "1";
  const cfg = gateRolloutCfg();
  assert.equal(cfg.rollout?.features?.snapshotRender, true);
  assert.equal(cfg.rollout?.features?.pluginMsgIdIncremental, true);
  assert.equal(cfg.rollout?.features?.identityChannelHarvest, true);
  assert.equal(cfg.rollout?.features?.egressPlane, undefined);
});

test("gateRolloutCfg: all lanes off -> empty config (byte-identical gate)", () => {
  for (const k of ["GATE_SNAPBASE", "GATE_SNAPSHOT_RENDER"])
    delete process.env[k];
  const cfg = gateRolloutCfg();
  assert.deepEqual(cfg, {});
});
