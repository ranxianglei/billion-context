import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import { claudeLaneIdentity } from "../scripts/gate/claude-identity.mjs";

// #9353: the claude gate lane must carry a conversation identity on the wire.
// The gate Dockerfile pins claude-code 2.0.76, which predates the native
// x-claude-code-session-id header (verified against the pinned build: zero
// occurrences in cli.js); the egress plane is DEFAULT-ON and rejects
// identity-less requests (#309 identity gate), so the WHOLE lane 400s before
// the first fold (2026-12-25 wide-gate: t1-t4 all exit 1, fold never fires).
// The fix mints ONE UUID per lane run and carries it two ways:
//   - ANTHROPIC_CUSTOM_HEADERS: the wire identity on every request (the
//     settings.json env block reaches the CLI env — verified against 2.0.76);
//   - --session-id on the first turn: the transcript file <uuid>.jsonl, so
//     egress_flow rows (keyed under the wire header), the review verdict's
//     transcript scan (claudeTranscriptScan), and harvest's join key all see
//     the SAME session.
// These tests pin the helper contract, both call sites, and the cross-file
// invariants (server roster + harvest join key read the exact header name),
// plus the negative side (no identity-less --continue on the first turn; no
// --session-id on resumed turns).

const SRC = fs.readFileSync(new URL("../scripts/gate/plugin-lanes.mjs", import.meta.url), "utf8");

// v4 UUID shape — claude's --session-id demands a valid UUID and the lane's
// transcript scanner (UUID_RE in plugin-lanes.mjs) only accepts this shape.
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test("claudeLaneIdentity mints a v4 UUID + the exact wire header (#9353)", () => {
  const id = claudeLaneIdentity();
  assert.match(id.sessionId, UUID_V4_RE, "sessionId must be a v4 UUID (--session-id and the transcript scan both require it)");
  // UUID_V4_RE carries /i (the transcript scanner is case-insensitive), so
  // pin the lowercase form randomUUID() actually emits — an uppercase
  // regression would diverge the transcript filename from the wire header.
  assert.equal(id.sessionId, id.sessionId.toLowerCase(), "minted UUID must be lowercase (transcript filename parity)");
  assert.equal(id.customHeaders, `X-Claude-Code-Session-Id: ${id.sessionId}`);
});

test("claudeLaneIdentity mints a FRESH identity per lane run", () => {
  const a = claudeLaneIdentity();
  const b = claudeLaneIdentity();
  assert.notEqual(a.sessionId, b.sessionId, "two lane runs must not share a session id");
  assert.equal(a.customHeaders, `X-Claude-Code-Session-Id: ${a.sessionId}`);
});

test("plugin-lanes imports the identity helper from the pure module", () => {
  assert.match(SRC, /import \{ claudeLaneIdentity \} from "\.\/claude-identity\.mjs";/);
  assert.match(SRC, /ctx\.claudeIdentity = claudeLaneIdentity\(\);/);
  assert.match(SRC, /ANTHROPIC_CUSTOM_HEADERS: ctx\.claudeIdentity\.customHeaders/);
});

test("claude turn() mints --session-id on the first t1 only, resumes on the retry and after", () => {
  // The identity header lives in cfgDir/settings.json, which the CLI reads
  // ONLY when CLAUDE_CONFIG_DIR points there — break this pairing and the
  // lane silently 400s again (the original #9353 bug) with tests green.
  // Pin the ctx.env line specifically: the looser /CLAUDE_CONFIG_DIR: cfgDir/
  // would also match the proxyEnv line and stay green when ctx.env loses it.
  assert.match(SRC, /ctx\.env = \{ \.\.\.ctx\.baseEnv, CLAUDE_CONFIG_DIR: cfgDir,/);
  // The driver's bounded t1 retry re-calls turn(..., "t1") after a low-scoring
  // first attempt. The transcript already exists by then, and 2.0.76 rejects a
  // duplicate --session-id ("Session ID ... is already in use", exit 1 —
  // verified against the pinned build), so the retry must RESUME, not re-mint.
  assert.match(SRC, /ctx\.claudeSessionMinted = false;/, "setup must initialize the mint flag");
  assert.match(SRC, /if \(tag === "t1" && !ctx\.claudeSessionMinted\) \{\s*\n\s*ctx\.claudeSessionMinted = true;\s*\n\s*args\.push\("--session-id", ctx\.claudeIdentity\.sessionId\);\s*\n\s*\} else \{\s*\n\s*args\.push\("--continue"\);\s*\n\s*\}/,
    "first t1 mints, retry + later turns resume");
  // negative: the old identity-less shape (t1 fresh WITHOUT --session-id) must not come back
  assert.doesNotMatch(SRC, /if \(tag !== "t1"\) args\.push\("--continue"\);/);
});

test("claudereview turn() passes --session-id on rv1 only", () => {
  assert.match(SRC, /if \(first\) args\.push\("--session-id", ctx\.claudeIdentity\.sessionId\);\s*\n\s*else args\.push\("--continue"\);/);
});

test("exactly two --session-id call sites (claude t1 + review rv1)", () => {
  const hits = SRC.match(/args\.push\("--session-id", ctx\.claudeIdentity\.sessionId\)/g) || [];
  assert.equal(hits.length, 2, `expected exactly 2 --session-id call sites, found ${hits.length}`);
});

test("the container gate ships the identity module (Dockerfile COPY + LIVE_FILES)", () => {
  // plugin-lanes.mjs imports ./claude-identity.mjs — the container gate runs
  // from /gate-tools (COPY'd, not cloned), so a missing COPY line breaks the
  // import inside the image (#9422 precedent: eg-fold-coverage.mjs had to be
  // wired into both lists the same way).
  const dockerfile = fs.readFileSync(new URL("../scripts/gate/Dockerfile", import.meta.url), "utf8");
  const copyLine = dockerfile.split("\n").find((l) => l.startsWith("COPY ") && l.includes("plugin-lanes.mjs"));
  assert.ok(copyLine && copyLine.split(/\s+/).includes("claude-identity.mjs"),
    "Dockerfile COPY must include claude-identity.mjs — the container import would fail otherwise");
  const gate = fs.readFileSync(new URL("../scripts/gate/bili-gate.sh", import.meta.url), "utf8");
  const live = /LIVE_FILES="([^"]+)"/.exec(gate);
  assert.ok(live && live[1].split(/\s+/).includes("claude-identity.mjs"),
    "LIVE_FILES must include claude-identity.mjs (stale-image guard)");
});

test("lane R's claude carries the same identity injection (#9353 mirror)", () => {
  // restart-lanes.mjs runs the SAME claude-code 2.0.76 behind the SAME egress
  // identity gate whenever GATE_AGENTS_R falls back to GATE_AGENTS with claude
  // in it (restart-lanes.mjs AGENTS fallback + entrypoint.sh GATE_AGENTS_R
  // chain) — the identical identity-less shape 400s the whole lane there too.
  const RL = fs.readFileSync(new URL("../scripts/gate/restart-lanes.mjs", import.meta.url), "utf8");
  assert.match(RL, /import \{ claudeLaneIdentity \} from "\.\/claude-identity\.mjs";/);
  assert.match(RL, /claudeIdentity = claudeLaneIdentity\(\);/);
  assert.match(RL, /ANTHROPIC_CUSTOM_HEADERS: claudeIdentity\.customHeaders/);
  assert.match(RL, /if \(claudeTurns === 0\) args\.push\("--session-id", claudeIdentity\.sessionId\);\s*\n\s*else args\.push\("--continue"\);/,
    "first turn mints --session-id, later turns resume (2.0.76 rejects a duplicate --session-id)");
  // negative: the old identity-less shape must not come back
  assert.doesNotMatch(RL, /if \(claudeTurns > 0\) args\.push\("--continue"\);/);
  // The in-turn empty-reply retry must NOT re-pass --session-id (2.0.76
  // exits 1 on a duplicate): it rebuilds the args and resumes with --continue.
  assert.match(RL, /const retryArgs = agent === "claude" && args\.includes\("--session-id"\)\s*\n\s*\? \["-p", "--continue", args\[args\.length - 1\]\]\s*\n\s*: args;/);
  assert.match(RL, /r = sh\(bin, retryArgs,/);
});

test("the server roster + harvest join key read the exact header the lane injects", () => {
  // src/session-id.ts conversationHeaderSource — the #309 identity gate's roster.
  const ses = fs.readFileSync(new URL("../src/session-id.ts", import.meta.url), "utf8");
  assert.ok(ses.includes('"x-claude-code-session-id"'), "roster must contain x-claude-code-session-id");
  // src/identity-claude.ts harvest join key — same header, UUID equality.
  const harvest = fs.readFileSync(new URL("../src/identity-claude.ts", import.meta.url), "utf8");
  assert.ok(harvest.includes('"x-claude-code-session-id"'), "harvest join key must be x-claude-code-session-id");
});
