// hosts/omp.mjs — omp (oh-my-pi) host mechanics for cell drivers.
//
// omp is a pi-factory CLI (bun runtime, /home/dog/.bun/bin/omp) speaking the
// openai-completions (IC) wire — the IC door assumption in
// gate-reports/matrix/axes.json, verified against the models.yml schema
// (per-model `api:` values: openai-completions / openai-responses) and the
// real user config at /home/dog/.omp/agent/models.yml.
//
// The gate drives it in PROXY mode: models.yml's provider baseUrl points at
// the cell proxy under the /bili/ tunnel, no host-side bili extension. omp's
// real bili install face — a config.yml `extensions:` entry pointing at the
// candidate's dist/agent/omp-native.js (src/plugin-install.ts) — is the
// native plugin lane; the ledger cell deliberately uses the plain proxy
// lane: the cell owns the proxy lifecycle (killProxy/startProxy for the S0
// window shrink), and childEnv's BILI_PROVIDER_REWRITES="" disables every
// native bootstrap (src/agent/omp-native.ts planNativeOmp) anyway.
//
// Hermeticity: PI_CODING_AGENT_DIR relocates omp's config.yml + models.yml +
// session storage into the cell scratch (verified in the bundled dist); the
// real user's ~/.omp is never read or written. The omp CLI itself runs under
// bun from ~/.bun and is only ever invoked, never modified.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { log, env, sh } from "../cell-core.mjs";
import { wireProbe } from "./dsh.mjs";

export { wireProbe };

/** Binary resolution: explicit GATE_OMP_BIN > PATH > known absolute path. */
export function resolveOmpBin() {
  const onPath = (name) =>
    String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
      .some((d) => { try { return fs.statSync(path.join(d, name)).isFile(); } catch { return false; } });
  const cands = [env("GATE_OMP_BIN"), "omp", "/home/dog/.bun/bin/omp"].filter(Boolean);
  for (const c of new Set(cands))
    if (c.includes("/") ? fs.existsSync(c) : onPath(c)) return c;
  return null;
}

export function checkOmp(bin) {
  return sh(bin, ["--version"], { check: false }).status === 0;
}

/** Materialize a hermetic npm install of the candidate (shared shape with
 *  hosts/claude.mjs — node npm, NOT pnpm/bun: bun and npm stay isolated,
 *  the omp CLI runs under bun and is never touched by the install). Records
 *  the install-check scenario event (D1 evidence: real copy, not a link).
 *  Sets ctx.profileEntry. */
export function materialize(ctx) {
  const { baseDir } = ctx;
  const installDir = path.join(baseDir, "install");
  log("materializing hermetic npm install of the candidate …");
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, "package.json"),
    JSON.stringify({ name: "gate-install", private: true, dependencies: {} }, null, 2) + "\n");
  // Retry-once: under batch load npm can finish writing node_modules but
  // stall before exiting (observed 2026-12-02 S4 batch on the pi host —
  // 3/4 cells at the 300s timeout with complete trees).
  for (let attempt = 1; ; attempt++) {
    try {
      sh("npm", ["install", ctx.tarballPath, "--no-audit", "--no-fund", "--loglevel=error"],
        { cwd: installDir, env: ctx.childEnv, timeout: 300_000 });
      break;
    } catch (e) {
      if (attempt === 1) {
        log("npm install stalled (attempt 1) — retrying …");
        ctx.scen({ kind: "install-retry", step: "omp-npm-install", error: String(e.message).slice(0, 200) });
        continue;
      }
      throw e;
    }
  }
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

/** Write the bili provider config for a given window plus omp's models.yml
 *  pointing the provider at the cell proxy under the /bili/ tunnel. IC
 *  wire: the openai client appends /chat/completions to a base ending in
 *  /v1 (same suffix rule as dsh IC). models.yml's contextWindow stays at the
 *  big value — host-side informational only; the gate's window lives in the
 *  bili config (same split as dsh). The model entry mirrors the real user
 *  config for this sglang deployment class (supportsStrictTools:false). */
export function writeConfig(ctx, { window, ew, model }) {
  const baseSuffix = ew === "AM" || ew === "GA" ? "" : "/v1";
  fs.writeFileSync(ctx.biliConfig, JSON.stringify({
    providers: { [ctx.REC_URL]: { models: { [model]: { context: window, output: window === ctx.G.bigWindow ? 32768 : 4096 } } } },
    ...(ctx.egressPlane ? { rollout: { features: { egressPlane: true } } } : {}),
  }, null, 2));
  const agentDir = path.join(ctx.baseDir, "omp-agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "models.yml"), [
    "providers:",
    "  gate:",
    `    baseUrl: http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}${baseSuffix}`,
    "    apiKey: gate-local",
    "    models:",
    `      - id: "${model}"`,
    "        api: openai-completions",
    '        name: "Gate Model"',
    "        reasoning: true",
    "        supportsTools: true",
    "        input: [text]",
    "        contextWindow: 262144",
    "        maxTokens: 32768",
    "        compat:",
    "          supportsStrictTools: false",
  ].join("\n") + "\n");
  ctx.scen({ kind: "config", window, egressWire: ew, egressPlane: ctx.egressPlane });
}

/** One headless omp turn (`omp -p`, pi-factory). `--continue` from the
 *  second turn on — the hermetic PI_CODING_AGENT_DIR + fixed workDir make
 *  "previous session" this cell's t1 session (pi P-recipe continuation
 *  shape). Writes omp-<label>.txt (+ .err) captures. */
export function turnOmp(ctx, label, prompt) {
  const bin = resolveOmpBin();
  if (!bin) throw new Error("omp binary not found (GATE_OMP_BIN / PATH)");
  const args = ["-p", "--model", `gate/${ctx.G.sglangModel}`];
  const first = ctx._ompFirst !== false;
  ctx._ompFirst = false;
  if (!first) args.push("--continue");
  args.push(prompt);
  const r = spawnSync(bin, args, {
    encoding: "utf8",
    timeout: ctx.G.turnTimeout,
    cwd: ctx.workDir,
    env: { ...ctx.childEnv, PI_CODING_AGENT_DIR: path.join(ctx.baseDir, "omp-agent") },
  });
  fs.writeFileSync(path.join(ctx.baseDir, `omp-${label}.txt`), r.stdout || "");
  if (r.stderr) fs.writeFileSync(path.join(ctx.baseDir, `omp-${label}.err`), r.stderr);
  const final = String(r.stdout).trim();
  if (r.status !== 0 && !final)
    return { ok: false, why: `omp exited ${r.status}: ${(r.stderr || "").slice(-300)}`, final: "", sessionId: null };
  const ok = r.status === 0 && final.length > 0;
  return { ok, why: ok ? "" : `omp exited ${r.status}${r.stderr ? ": " + String(r.stderr).slice(-200) : ""}`, final, sessionId: null };
}
