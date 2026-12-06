// hosts/claude.mjs — claude (Claude Code) host mechanics for cell drivers.
//
// claude is a closed binary speaking the anthropic-messages (AM) wire. The
// gate drives it in PROXY mode — the shape of the P-lane recipe
// (scripts/gate/plugin-lanes.mjs, claude section): ANTHROPIC_BASE_URL points
// at the cell's bili proxy under the /bili/ tunnel, which forwards through
// the wire recorder to the real upstream. The closed binary has no plugin
// install face, so materialize only installs the candidate into a hermetic
// npm prefix; the proxy entry is the installed dist/index.js. No real
// Anthropic account is needed: the keys are dummies, the real model behind
// the proxy is the local gate deployment (GATE_SGLANG_URL).

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { log, env, sh } from "../cell-core.mjs";
import { wireProbe } from "./dsh.mjs";

export { wireProbe };

/** Binary resolution: explicit GATE_CLAUDE_BIN > PATH > known absolute path. */
export function resolveClaudeBin() {
  const onPath = (name) =>
    String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
      .some((d) => { try { return fs.statSync(path.join(d, name)).isFile(); } catch { return false; } });
  const cands = [env("GATE_CLAUDE_BIN"), "claude", "/home/dog/.local/lib/node/bin/claude"].filter(Boolean);
  for (const c of new Set(cands))
    if (c.includes("/") ? fs.existsSync(c) : onPath(c)) return c;
  return null;
}

export function checkClaude(bin) {
  return sh(bin, ["--version"], { check: false }).status === 0;
}

/** Materialize a hermetic npm install of the candidate (shared shape with
 *  hosts/omp.mjs — node npm, NOT pnpm/bun: the host CLIs are irrelevant to
 *  the install, and the candidate's dist/index.js runs under NODE via
 *  ctx.startProxy). Records the install-check scenario event (D1 evidence:
 *  real copy, not a link). Sets ctx.profileEntry. */
export function materialize(ctx) {
  const { baseDir } = ctx;
  const installDir = path.join(baseDir, "install");
  log("materializing hermetic npm install of the candidate …");
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, "package.json"),
    JSON.stringify({ name: "gate-install", private: true, dependencies: {} }, null, 2) + "\n");
  sh("npm", ["install", ctx.tarballPath, "--no-audit", "--no-fund", "--loglevel=error"],
    { cwd: installDir, env: ctx.childEnv, timeout: 300_000 });
  ctx.profileEntry = path.join(installDir, "node_modules", "billion-context", "dist", "index.js");
  if (!fs.existsSync(ctx.profileEntry)) throw new Error(`install incomplete: ${ctx.profileEntry} missing`);
  const installedV = JSON.parse(fs.readFileSync(
    path.join(installDir, "node_modules", "billion-context", "package.json"), "utf8")).version;
  let realCopy = false;
  try {
    const st = fs.lstatSync(ctx.profileEntry);
    realCopy = st.isFile() && !st.isSymbolicLink();
  } catch {}
  ctx.scen({ kind: "install-check", realCopy, version: installedV });
  log(`install: billion-context@${installedV} (realCopy=${realCopy})`);
  return installedV;
}

/** Write the bili provider config for a given window plus the claude
 *  settings.json pointing the closed CLI at the cell proxy under the /bili/
 *  tunnel. AM wire: the anthropic SDK appends /v1/messages to the base URL —
 *  NO /v1 suffix (double /v1/v1 = 404 upstream; same rule as dsh AM). The
 *  same values ride in the spawn env as well, so the routing holds even if
 *  the CLI ever ignores the settings env block. */
export function writeConfig(ctx, { window, ew, model }) {
  const baseUrl = `http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}`;
  fs.writeFileSync(ctx.biliConfig, JSON.stringify({
    providers: { [ctx.REC_URL]: { models: { [model]: { context: window, output: window === ctx.G.bigWindow ? 32768 : 4096 } } } },
    ...(ctx.egressPlane ? { rollout: { features: { egressPlane: true } } } : {}),
  }, null, 2));
  const cfgDir = path.join(ctx.baseDir, "claude-cfg");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, "settings.json"), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_API_KEY: "gate-local",
      ANTHROPIC_AUTH_TOKEN: "gate-local",
      DISABLE_AUTO_COMPACT: "1",
    },
  }, null, 2) + "\n");
  ctx.scen({ kind: "config", window, egressWire: ew, egressPlane: ctx.egressPlane });
}

function claudeEnv(ctx) {
  return {
    ...ctx.childEnv,
    CLAUDE_CONFIG_DIR: path.join(ctx.baseDir, "claude-cfg"),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}`,
    ANTHROPIC_API_KEY: "gate-local",
    ANTHROPIC_AUTH_TOKEN: "gate-local",
    DISABLE_AUTO_COMPACT: "1",
  };
}

function parseClaudeOutput(stdout) {
  const s = String(stdout);
  for (const cand of [s, s.trim(), s.slice(Math.max(0, s.indexOf("{")))]) {
    try {
      const j = JSON.parse(cand);
      if (j && typeof j === "object") return j;
    } catch {}
  }
  return null;
}

/** One headless claude turn (`claude -p --output-format json`). `--continue`
 *  from the second turn on — the P-recipe-proven continuation; the hermetic
 *  CLAUDE_CONFIG_DIR + fixed workDir make "most recent conversation in the
 *  current directory" this cell's t1 session. Writes claude-<label>.jsonl
 *  (+ .err) captures. */
export function turnClaude(ctx, label, prompt) {
  const bin = resolveClaudeBin();
  if (!bin) throw new Error("claude binary not found (GATE_CLAUDE_BIN / PATH)");
  const args = ["-p", "--output-format", "json", "--model", ctx.G.sglangModel];
  const first = ctx._claudeFirst !== false;
  ctx._claudeFirst = false;
  if (!first) args.push("--continue");
  args.push(prompt);
  const r = spawnSync(bin, args, {
    encoding: "utf8",
    // The P recipe measured a 297s small-window preflight marathon; 300s
    // SIGTERMs the CLI mid-preflight (exit 143, "summarization aborted").
    timeout: Math.max(ctx.G.turnTimeout, 600_000),
    cwd: ctx.workDir,
    env: claudeEnv(ctx),
  });
  fs.writeFileSync(path.join(ctx.baseDir, `claude-${label}.jsonl`), r.stdout || "");
  if (r.stderr) fs.writeFileSync(path.join(ctx.baseDir, `claude-${label}.err`), r.stderr);
  if (r.status !== 0 && !r.stdout)
    return { ok: false, why: `claude exited ${r.status}: ${(r.stderr || "").slice(-300)}`, final: "", sessionId: null };
  let final = "", sessionId = null, err = "";
  const j = parseClaudeOutput(r.stdout);
  if (j) {
    final = typeof j.result === "string" ? j.result : "";
    sessionId = j.session_id ?? null;
    if (j.is_error) err = `is_error (${j.subtype ?? "unknown"})`;
  } else {
    final = String(r.stdout).trim();
  }
  if (r.status !== 0 && !err)
    err = `claude exited ${r.status}${r.stderr ? ": " + String(r.stderr).slice(-200) : ""}`;
  const ok = !err && final.length > 0;
  return { ok, why: err || (ok ? "" : "empty result"), final, sessionId };
}
