import { test } from "node:test";
import assert from "node:assert";
import { gateRolloutCfg } from "../scripts/gate/rollout-cfg.mjs";

// The gate lane scripts map GATE_SNAPBASE / GATE_SNAPSHOT_RENDER onto the
// candidate's rollout feature set through gateRolloutCfg
// (scripts/gate/rollout-cfg.mjs, re-exported by plugin-lanes.mjs). These
// tests pin the env matrix. The x_bili_env envelope lane (GATE_ENVELOPE /
// pluginEnvelope) was retired together with the envelope wire protocol
// (#9019) — the server no longer parses it — so gateRolloutCfg no longer
// reads that env knob.
test("gateRolloutCfg: GATE_SNAPBASE on/off matrix", () => {
  // [GATE_SNAPBASE, want egressPlane]
  const cases: Array<[string, boolean]> = [
    ["", false], // unset -> no egress plane
    ["0", false], // explicit off
    ["off", false], // explicit off (word form)
    ["1", true], // on
    ["all", true], // any other on-value forces the plane on
  ];
  for (const [snap, wantEg] of cases) {
    process.env.GATE_SNAPBASE = snap;
    delete process.env.GATE_SNAPSHOT_RENDER;
    const cfg = gateRolloutCfg();
    assert.equal(
      !!cfg.rollout?.features?.egressPlane,
      wantEg,
      `GATE_SNAPBASE=${JSON.stringify(snap)}: egressPlane`,
    );
    // the retired envelope feature must never reappear (the return type no
    // longer declares it; the `in` check keeps this type-safe under strict)
    assert.equal("pluginEnvelope" in (cfg.rollout?.features ?? {}), false);
  }
});

test("gateRolloutCfg: GATE_SNAPSHOT_RENDER is independent of the egress plane", () => {
  process.env.GATE_SNAPBASE = "";
  process.env.GATE_SNAPSHOT_RENDER = "1";
  const cfg = gateRolloutCfg();
  assert.equal(cfg.rollout?.features?.snapshotRender, true);
  assert.equal(cfg.rollout?.features?.pluginMsgIdIncremental, true);
  assert.equal(cfg.rollout?.features?.identityChannelHarvest, true);
  assert.equal("pluginEnvelope" in (cfg.rollout?.features ?? {}), false);
  assert.equal(cfg.rollout?.features?.egressPlane, undefined);
});

test("gateRolloutCfg: all lanes off -> empty config (byte-identical gate)", () => {
  for (const k of ["GATE_SNAPBASE", "GATE_SNAPSHOT_RENDER"])
    delete process.env[k];
  const cfg = gateRolloutCfg();
  assert.deepEqual(cfg, {});
});
