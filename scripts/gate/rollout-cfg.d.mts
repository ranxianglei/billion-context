interface GateRolloutFeatures {
    egressPlane?: boolean;
    snapshotRender?: boolean;
    pluginMsgIdIncremental?: boolean;
    identityChannelHarvest?: boolean;
}

interface GateRolloutCfg {
    rollout?: {
        features: GateRolloutFeatures;
    };
}

export function gateRolloutCfg(): GateRolloutCfg;
