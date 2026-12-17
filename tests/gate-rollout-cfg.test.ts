import { test } from "node:test";
import assert from "node:assert";
import { gateRolloutCfg } from "../scripts/gate/rollout-cfg.mjs";

// The gate lane scripts map GATE_SNAPBASE / GATE_SNAPSHOT_RENDER /
// GATE_ENVELOPE onto the candidate's rollout feature set through
// gateRolloutCfg (scripts/gate/rollout-cfg.mjs, re-exported by
// plugin-lanes.mjs). These tests pin the env matrix — in particular that an
// EXPLICIT GATE_ENVELOPE=0/off holds the envelope off even on a snapbase run
// (the pre-envelope contrast run the gate README documents), while the unset
// case inherits the snapbase lane.
test("gateRolloutCfg: GATE_ENVELOPE explicit on/off matrix", () => {
  // [GATE_ENVELOPE, GATE_SNAPBASE, want pluginEnvelope, want egressPlane]
  const cases: Array<[string, string, boolean, boolean]> = [
    ["", "1", true, true], // unset inherits the snapbase lane
    ["", "0", false, false], // unset, no snapbase -> nothing
    ["0", "1", false, true], // explicit off beats snapbase: pre-envelope contrast run
    ["off", "1", false, true], // explicit off (word form) beats snapbase
    ["1", "0", true, true], // explicit on forces the lane (and egress)
    ["all", "0", true, true], // any other on-value forces the lane
  ];
  for (const [envl, snap, wantEnvl, wantEg] of cases) {
    process.env.GATE_ENVELOPE = envl;
    process.env.GATE_SNAPBASE = snap;
    delete process.env.GATE_SNAPSHOT_RENDER;
    const cfg = gateRolloutCfg();
    const envlOn = !!cfg.rollout?.features?.pluginEnvelope;
    const egOn = !!cfg.rollout?.features?.egressPlane;
    assert.equal(
      envlOn,
      wantEnvl,
      `GATE_ENVELOPE=${JSON.stringify(envl)} GATE_SNAPBASE=${JSON.stringify(snap)}: pluginEnvelope`,
    );
    assert.equal(
      egOn,
      wantEg,
      `GATE_ENVELOPE=${JSON.stringify(envl)} GATE_SNAPBASE=${JSON.stringify(snap)}: egressPlane`,
    );
  }
});

test("gateRolloutCfg: GATE_SNAPSHOT_RENDER is independent of the envelope lane", () => {
  process.env.GATE_ENVELOPE = "";
  process.env.GATE_SNAPBASE = "";
  process.env.GATE_SNAPSHOT_RENDER = "1";
  const cfg = gateRolloutCfg();
  assert.equal(cfg.rollout?.features?.snapshotRender, true);
  assert.equal(cfg.rollout?.features?.pluginMsgIdIncremental, true);
  assert.equal(cfg.rollout?.features?.identityChannelHarvest, true);
  assert.equal(cfg.rollout?.features?.pluginEnvelope, undefined);
  assert.equal(cfg.rollout?.features?.egressPlane, undefined);
});

test("gateRolloutCfg: all lanes off -> empty config (byte-identical gate)", () => {
  for (const k of ["GATE_ENVELOPE", "GATE_SNAPBASE", "GATE_SNAPSHOT_RENDER"])
    delete process.env[k];
  const cfg = gateRolloutCfg();
  assert.deepEqual(cfg, {});
});
