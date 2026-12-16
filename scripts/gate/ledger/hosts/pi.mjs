// hosts/pi.mjs — pi host mechanics for cell drivers.
//
// pi is a Node CLI (pi-stable): config lives in an agent dir (env
// PI_CODING_AGENT_DIR), providers in models.json, and its plugin surface is
// the agent-dir settings.json `packages[]` — a local directory source loads
// the package IN PLACE (package.json `pi` field → dist/agent/billion-context.js).
//
// Cell cells run pi in PROXY mode, exactly like the dsh cells: the provider
// baseUrl points at the /bili/ relay URL and the loaded bili extension stays
// inert (BILI_PROVIDER_REWRITES="" → parseProviderRewrites() returns
// undefined; no BILLION_CONTEXT_PROXY → detectProxyBase() is undefined → no
// bili tools, no fetch intercept, no compaction ownership). All model
// traffic therefore rides the wire-level recorder like every other cell.
// The host-side window stays pinned at the BIG window (the dsh cell pins
// cordis contextWindow: 262144 the same way) so pi's native compaction
// never fires — fold pressure comes from bili's window only.
//
// The turn driver is `pi -p --mode json --model gate/<model>
// [--session-id <id>] --offline <prompt>`: stdout is a JSONL stream whose
// first line is the session header {type:"session", id, …}; the final
// answer is the text parts of the LAST assistant message_end.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { log, sh } from "../cell-core.mjs";
import { wireProbe } from "./dsh.mjs";

export { wireProbe };

/** egress wire axis value → pi models.json provider api (pi-ai wire names). */
const EW_API = {
  IC: "openai-completions",
  IR: "openai-responses",
  AM: "anthropic-messages",
  GA: "google-generative-ai",
};

/** pi binary resolution (GATE_PI_BIN env, default "pi" on PATH). The shared
 *  G object carries no piBin — cell-runner.mjs is shared code — so the env
 *  knob lives here, the only per-host place that may read it. */
export const piBinOf = (ctx) => ctx.env("GATE_PI_BIN", "pi");

/** Hermetic agent dir — pi never touches ~/.pi in a cell run. */
export const piAgentDir = (ctx) => path.join(ctx.baseDir, "pi-agent");

/** npm prefix holding the candidate install (proxy entry + D1 evidence). */
const piPkgRoot = (ctx) => path.join(ctx.baseDir, "pi-npm");

/** Zero-side-effect binary probe. */
export function checkPi(bin) {
  return sh(bin, ["--version"], { check: false }).status === 0;
}

/** Materialize the hermetic pi install: `npm install --prefix <dir>
 *  <tarball>` (real copy + proxy entry), then declare the installed
 *  directory in the agent-dir settings.json `packages[]` — pi's plugin
 *  surface. Records the install-check scenario event (D1 evidence).
 *  Sets ctx.profileEntry. */
export async function materialize(ctx) {
  const pkgRoot = piPkgRoot(ctx);
  const agentDir = piAgentDir(ctx);
  log("materializing pi agent dir + npm prefix …");
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(pkgRoot, "package.json"),
    JSON.stringify({ name: "pi-gate-npm", private: true, dependencies: {} }, null, 2) + "\n");
  // Retry-once + audit/fund off: under batch load npm can finish writing
  // node_modules but stall before exiting (observed 2026-12-02 S4 batch,
  // 3/4 cells at the 300s timeout with complete trees). omp.mjs already
  // runs audit-free; the retry covers the residual hang/slow-registry case.
  for (let attempt = 1; ; attempt++) {
    try {
      ctx.sh("npm", ["install", "--prefix", pkgRoot, ctx.tarballPath, "--no-audit", "--no-fund", "--loglevel=error"],
        { cwd: pkgRoot, env: ctx.childEnv, timeout: 300_000 });
      break;
    } catch (e) {
      if (attempt === 1) {
        log("npm install stalled (attempt 1) — retrying …");
        ctx.scen({ kind: "install-retry", step: "pi-npm-install", error: String(e.message).slice(0, 200) });
        continue;
      }
      throw e;
    }
  }
  ctx.profileEntry = path.join(pkgRoot, "node_modules", "billion-context", "dist", "index.js");
  if (!fs.existsSync(ctx.profileEntry)) throw new Error(`pi install incomplete: ${ctx.profileEntry} missing`);
  const installedV = JSON.parse(fs.readFileSync(path.join(pkgRoot, "node_modules", "billion-context", "package.json"), "utf8")).version;
  fs.writeFileSync(path.join(agentDir, "settings.json"),
    JSON.stringify({ packages: [path.join(pkgRoot, "node_modules", "billion-context")] }, null, 2) + "\n");
  let realCopy = false;
  try {
    const st = fs.lstatSync(ctx.profileEntry);
    realCopy = st.isFile() && !st.isSymbolicLink();
  } catch {}
  ctx.scen({ kind: "install-check", realCopy, version: installedV });
  log(`pi gate install: billion-context@${installedV} (realCopy=${realCopy})`);
  return installedV;
}

/** Write bili config + the pi models.json provider for a given window and
 *  egress wire. The bili providers key is the recorder URL string, so every
 *  egress call passes the wire-level recorder before the real model. */
export function writeConfig(ctx, { window, ew, model }) {
  const api = EW_API[ew];
  if (!api) throw new Error(`no pi provider api for egress wire ${ew}`);
  // pi's client SDKs append different paths to the base URL per wire
  // (verified against the pi-ai bundles shipped inside pi-stable): the
  // OpenAI SDK (IC/IR) appends /chat/completions and /responses to a base
  // that already ends in /v1; the Anthropic SDK (AM) appends /v1/messages
  // to the BARE root. Wrong suffix = double /v1/v1 → 404 upstream.
  const baseSuffix = ew === "AM" || ew === "GA" ? "" : "/v1";
  fs.writeFileSync(ctx.biliConfig, JSON.stringify({
    providers: { [ctx.REC_URL]: { models: { [model]: { context: window, output: window === ctx.G.bigWindow ? 32768 : 4096 } } } },
    ...(ctx.egressPlane ? { rollout: { features: { egressPlane: true } } } : {}),
  }, null, 2));
  fs.writeFileSync(path.join(piAgentDir(ctx), "models.json"), JSON.stringify({
    providers: { gate: {
      baseUrl: `http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}${baseSuffix}`,
      api,
      apiKey: "gate-local",
      models: [{ id: model, contextWindow: ctx.G.bigWindow, maxTokens: 4096 }],
    } },
  }, null, 2));
  ctx.scen({ kind: "config", window, egressWire: ew, api, egressPlane: ctx.egressPlane });
}

/** One headless pi turn. Writes pi-<label>.jsonl capture. */
export function turnPi(ctx, label, prompt) {
  const { G } = ctx;
  const model = String(G.sglangModel).split(",")[0].trim();
  const args = ["-p", "--mode", "json", "--model", `gate/${model}`, "--offline"];
  // t1 omits --session-id (pi mints the session and the header line reports
  // its id); later turns re-attach by exact id — pi's main.js resolves an
  // existing project session by id and opens it.
  if (ctx.sessionId) args.push("--session-id", ctx.sessionId);
  args.push(prompt);
  const r = spawnSync(piBinOf(ctx), args, {
    encoding: "utf8", timeout: G.turnTimeout, cwd: ctx.workDir,
    env: {
      ...ctx.childEnv,
      PI_CODING_AGENT_DIR: piAgentDir(ctx),
      PI_OFFLINE: "1",
      // Belt-and-braces: an ambient BILLION_CONTEXT_PROXY must not arm the
      // loaded bili extension — the cell is proxy mode, full stop.
      BILLION_CONTEXT_PROXY: "",
    },
  });
  fs.writeFileSync(path.join(ctx.baseDir, `pi-${label}.jsonl`), r.stdout || "");
  if (r.stderr) fs.writeFileSync(path.join(ctx.baseDir, `pi-${label}.err`), r.stderr);
  if (r.status !== 0 && !r.stdout)
    return { ok: false, why: `pi exited ${r.status}: ${(r.stderr || "").slice(-300)}`, final: "", sessionId: null };
  let sessionId = null, final = "", errText = "";
  for (const line of String(r.stdout).split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "session" && e.id) sessionId = e.id;
      if (e.type === "message_end" && e.message?.role === "assistant") {
        final = (e.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
        if (e.message.stopReason === "error" || e.message.stopReason === "aborted")
          errText = e.message.errorMessage || `turn ${e.message.stopReason}`;
      }
    } catch {}
  }
  return { ok: !errText, why: errText, final, sessionId };
}
