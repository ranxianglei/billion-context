// restart-window.mjs — Lane R (restart-lanes.mjs) small-window policy.
// Extracted as a pure module so tests/gate-restart-window.test.ts can pin
// it without importing the lane driver (top-level env validation + workdir
// mkdir make that unsafe to import).
//
// Why (#9328): the lane gave every agent the same GATE_R_WINDOW default
// (16384), but a host whose FIXED SCAFFOLDING (system prompt + tool defs)
// plus its protected zone already exceeds the wall can never fold under it
// — the post-fold floor stays above the window, and the host's client
// classifies the next request as a context overflow. Measured on dsh:
// 17583 prompt_tokens on a restart-continuation turn at the 16384 wall
// while every upstream response was a 200 — the dsh client (pi-ai
// mapStopReason) then failed the lane with CONTEXT_WINDOW_EXCEEDED on a
// healthy restart. plugin-lanes' dshSmallWindow independently measures
// ~18k tok of dsh 0.2.x scaffolding. claude showed the same knife-edge
// earlier (Lane P lesson, plugin-lanes.mjs).
//
// The wide window stays below the ~35k-token raw corpus fiber, so the
// small-window turns still fold — Lane R's fold-state coverage survives.
export const WIDE_WINDOW = 32768;

const WIDE_FLOOR_AGENTS = new Set(["dsh", "claude"]);

// defaultWindow is the lane's GATE_R_WINDOW-tuned base for every other agent.
export const smallWindowForAgent = (agent, defaultWindow) =>
  WIDE_FLOOR_AGENTS.has(agent) ? WIDE_WINDOW : defaultWindow;
