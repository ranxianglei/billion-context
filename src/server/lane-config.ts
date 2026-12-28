// Shared lane-config helpers — protocol-agnostic config resolution used by the
// single orchestration spine (runLane) and the relay. These used to live in
// prepare-responses.ts, which made the shared orchestration depend on a concrete
// lane file (a layering violation). They consult no wire protocol, so they belong
// here.
import type { AbsorbConfig, Config } from "acp-kernel";
import type { CompressSettings } from "../config.js";
import { resolveAbsorbSettings } from "../compress-settings.js";
import { blockOpsEnabled } from "../acp-block-ops.js";

export function effectiveAbsorbBlock(pluginMode: boolean, config: Config, baseAbsorb?: CompressSettings["absorb"]): AbsorbConfig | undefined {
    return pluginMode ? resolveAbsorbSettings(baseAbsorb) : config.absorb;
}

// #5765: plugin-mode twin of effectiveAbsorbBlock — in plugin mode the
// per-request kernel Config does not carry the host-resolved blockOps block
// (the plugin manifest resolves it from the raw host settings), so fall back
// to the raw setting; proxy mode reads the resolved per-request Config.
export function effectiveBlockOpsEnabled(pluginMode: boolean, config: Config, baseBlockOps?: CompressSettings["blockOps"]): boolean {
    return pluginMode ? baseBlockOps?.enabled === true : blockOpsEnabled(config);
}
