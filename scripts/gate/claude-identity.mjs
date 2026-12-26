// Pure claude-lane identity minting (#9353) — no side effects, importable
// from tests (precedent: rollout-cfg.mjs). plugin-lanes.mjs carries a
// top-level env-exit guard, so lane logic that tests need lives in sibling
// pure modules with .d.mts type declarations.

// The gate Dockerfile pins claude-code 2.0.76, which predates the native
// x-claude-code-session-id header (verified against the pinned build: zero
// occurrences in cli.js; newer CLIs send it unconditionally — see
// docs/client-session-id-survey.md). The egress plane is DEFAULT-ON and
// rejects identity-less requests (#309 identity gate), so without a session
// header the WHOLE claude lane 400s before the first fold — the 2026-12-25
// wide-gate shape (t1-t4 all exit 1, fold never fires).
//
// The fix keeps the pinned CLI (the lane is tuned to 2.0.76 behaviour: the
// smallWindow derivation, the 600s turn budget, the warmup shape) and gives
// the lane the identity a newer CLI sends natively:
//   1. one UUID per lane run, minted here;
//   2. ANTHROPIC_CUSTOM_HEADERS carries `X-Claude-Code-Session-Id: <uuid>`
//      on every request — 2.0.76 honours that env (verified: the settings.json
//      env block reaches the CLI env, and all three per-turn requests — main
//      + warmup sidechains — carry the header). The plane's roster
//      (src/session-id.ts conversationHeaderSource) reads it and the #309
//      identity gate passes. On CLIs where the header is RESERVED (>=2.1.x),
//      a custom header cannot override the native one — which carries the
//      same value anyway, so the injection stays harmless/consistent.
//   3. `--session-id <uuid>` on the first turn names the transcript
//      <uuid>.jsonl with the SAME uuid. egress_flow rows key under the wire
//      header value while the review verdicts key under the transcript-scan
//      UUID (claudeTranscriptScan); minting both from one value keeps the
//      two views of the session identical, and harvest's join key
//      (x-claude-code-session-id === session id, src/identity-claude.ts)
//      lines up too.
import { randomUUID } from "node:crypto";

export function claudeLaneIdentity() {
  const sessionId = randomUUID();
  return { sessionId, customHeaders: `X-Claude-Code-Session-Id: ${sessionId}` };
}
