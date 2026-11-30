// hosts/opencode.mjs — opencode V1 native-plugin host mechanics for cell
// drivers.
//
// Local binary verified: opencode 1.14.47 = V1 (V2 is @opencode/cli@2,
// host "opencode2" — its cells stay "driver not built yet").
//
// V1 loads dist/agent/opencode-native.js as a config plugin; the plugin
// intercepts the host fetch. The ledger runs the ATTACH posture (opencode-
// native.ts: "An explicit pin to this origin (BILLION_CONTEXT_PROXY pointing
// at the proxy the URL already rides) is the supported attach posture —
// silent"): the provider baseURL already carries the /bili/ prefix AND
// BILLION_CONTEXT_PROXY pins the manual proxy, so the plugin attaches to
// our proxy instead of self-spawning one. This mirrors the dsh-ledger cell
// (plugin bundle + /bili/ URL + manual proxy).
//
// opencode run is one-shot per turn and reads its config at startup, so the
// shrink step (rewrite configs + restart proxy) needs no host-side restart.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { log, env, sh } from "../cell-core.mjs";
import { runSteps } from "./dsh.mjs";

export { runSteps };

export function checkOpencode() {
  return sh(env("GATE_OC1_BIN", "opencode"), ["--version"], { check: false }).status === 0;
}

const ocBin = () => env("GATE_OC1_BIN", "opencode");
const model = (ctx) => ctx.G.sglangModel.split(",")[0].trim();

/** Hermetic install of the candidate tarball (same pnpm-add flow as the dsh
 *  profile: hoisted linker so the installed tree is a real copy). Sets
 *  ctx.profileEntry (proxy entry) + ctx.ocPluginEntry (V1 plugin entry) and
 *  the hermetic XDG dirs (opencode.json config dir, storage under the
 *  already-hermetic XDG_DATA_HOME, writable TMPDIR — this machine's /tmp is
 *  read-only and opencode 1.14+ needs a writable one). */
export async function materialize(ctx) {
  const { G, baseDir } = ctx;
  const installDir = path.join(baseDir, "opencode-install");
  log("materializing hermetic candidate install (opencode) …");
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, "package.json"), JSON.stringify({ name: "opencode-gate-install", private: true, dependencies: {} }, null, 2) + "\n");
  fs.writeFileSync(path.join(installDir, "pnpm-workspace.yaml"), ["packages:", "  - .", "nodeLinker: hoisted", "autoInstallPeers: false", ""].join("\n"));
  sh(G.pnpmBin, ["add", `billion-context@file:${ctx.tarballPath}`, "--save-exact"], { cwd: installDir, env: ctx.childEnv, timeout: 300_000 });
  ctx.profileEntry = path.join(installDir, "node_modules", "billion-context", "dist", "index.js");
  ctx.ocPluginEntry = path.join(installDir, "node_modules", "billion-context", "dist", "agent", "opencode-native.js");
  for (const f of [ctx.profileEntry, ctx.ocPluginEntry])
    if (!fs.existsSync(f)) throw new Error(`candidate install incomplete: ${f} missing`);
  const installedV = JSON.parse(fs.readFileSync(path.join(installDir, "node_modules", "billion-context", "package.json"), "utf8")).version;
  let realCopy = false;
  try {
    const st = fs.lstatSync(ctx.profileEntry);
    realCopy = st.isFile() && !st.isSymbolicLink();
  } catch {}
  ctx.scen({ kind: "install-check", realCopy, version: installedV });
  log(`candidate install: billion-context@${installedV} (realCopy=${realCopy})`);
  ctx.ocConfigDir = path.join(baseDir, "xdg", "config", "opencode");
  ctx.ocStorageDir = path.join(baseDir, "xdg", "data", "opencode", "storage");
  ctx.ocTmpDir = path.join(baseDir, "tmp");
  for (const d of [ctx.ocConfigDir, ctx.ocTmpDir]) fs.mkdirSync(d, { recursive: true });
  ctx.ocEnv = {
    ...ctx.childEnv,
    XDG_CONFIG_HOME: path.join(baseDir, "xdg", "config"),
    // Attach posture: pin the manual proxy origin the provider URL already
    // rides (no self-spawn — native-bootstrap.ts refuses to spawn when set).
    BILLION_CONTEXT_PROXY: `http://127.0.0.1:${ctx.port}`,
    BILLION_CONTEXT_NODE: process.execPath,
    TMPDIR: ctx.ocTmpDir,
  };
  return installedV;
}

/** Write the bili provider config (window truth — the proxy re-reads it per
 *  request) + the hermetic opencode.json: gate provider pointing at the
 *  manual proxy through /bili/, the candidate V1 plugin, host compaction
 *  off (bili owns compression). V1 speaks openai-chat only → ew must be IC. */
export function writeConfig(ctx, { window, ew, model }) {
  if (ew !== "IC") throw new Error(`opencode V1 native lane speaks openai-chat only (got egress wire ${ew})`);
  fs.writeFileSync(ctx.biliConfig, JSON.stringify({
    providers: { [ctx.REC_URL]: { models: { [model]: { context: window, output: window === ctx.G.bigWindow ? 32768 : 4096 } } } },
    ...(ctx.egressPlane ? { rollout: { features: { egressPlane: true } } } : {}),
  }, null, 2));
  fs.writeFileSync(path.join(ctx.ocConfigDir, "opencode.json"), JSON.stringify({
    provider: {
      gate: {
        npm: "@ai-sdk/openai-compatible",
        name: "Gate",
        options: { baseURL: `http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}/v1`, apiKey: "gate-cell" },
        models: { [model]: { name: "Gate Model", limit: { context: window, output: window === ctx.G.bigWindow ? 32768 : 4096 } } },
      },
    },
    plugin: [ctx.ocPluginEntry],
    compaction: { auto: false },
  }, null, 2) + "\n");
  ctx.scen({ kind: "config", window, egressWire: ew, wireApi: "openai-chat", egressPlane: ctx.egressPlane });
}

/** Newest session id (ses_*.json under the hermetic storage dir), skipping
 *  the warmup's throwaway session. The v1 CLI does not print its session
 *  id — the P-lane captures it this way. */
function newestOpencodeSession(ctx) {
  const warmup = ctx.ocWarmupSids ?? new Set();
  const cands = [];
  try {
    for (const p of fs.readdirSync(ctx.ocStorageDir, { recursive: true })) {
      const b = path.basename(p);
      if (/^ses_[A-Za-z0-9_]+\.json$/.test(b) && !warmup.has(b))
        cands.push({ b, m: fs.statSync(path.join(ctx.ocStorageDir, p)).mtimeMs });
    }
  } catch {}
  cands.sort((x, y) => y.m - x.m);
  return cands[0]?.b ?? null;
}

function listOpencodeSessions(ctx) {
  try {
    return new Set(
      fs.readdirSync(ctx.ocStorageDir, { recursive: true })
        .map((p) => path.basename(p))
        .filter((b) => /^ses_[A-Za-z0-9_]+\.json$/.test(b)),
    );
  } catch {
    return new Set();
  }
}

/** Throwaway turn that absorbs the v1 one-time sqlite storage migration on
 *  a fresh XDG (P-lane precedent: in hermetic containers it eats the whole
 *  t1 turn budget and wipes the lane — r5). Output discarded, failure
 *  logged but non-fatal. Records which session the warmup created so t1's
 *  id capture skips it. */
export function warmupOpencode(ctx) {
  const { G, workDir } = ctx;
  const r = spawnSync(ocBin(), ["run", "-m", `gate/${model(ctx)}`, "--dangerously-skip-permissions", "Reply with the single word READY."], {
    encoding: "utf8", timeout: G.turnTimeout, cwd: workDir, env: ctx.ocEnv,
  });
  ctx.ocWarmupSids = listOpencodeSessions(ctx);
  ctx.scen({ kind: "warmup", ok: r.status === 0, note: "opencode v1 one-time storage migration absorber (throwaway turn, output discarded, non-fatal)" });
  log(`opencode warmup: status=${r.status} ${r.status === 0 ? "ok" : "FAILED (non-fatal — P-lane precedent)"}`);
}

/** One opencode run turn. Writes opencode-<label>.jsonl capture (plain
 *  stdout — the v1 default format is text, not JSONL) + opencode-<label>.err. */
export function turnOpencode(ctx, label, prompt) {
  const { G, baseDir, workDir } = ctx;
  const r = spawnSync(ocBin(), ["run", "-m", `gate/${model(ctx)}`, "--dangerously-skip-permissions", ...(ctx.sessionId ? ["-s", ctx.sessionId] : []), prompt], {
    encoding: "utf8", timeout: G.turnTimeout, cwd: workDir, env: ctx.ocEnv,
  });
  fs.writeFileSync(path.join(baseDir, `opencode-${label}.jsonl`), r.stdout || "");
  if (r.stderr) fs.writeFileSync(path.join(baseDir, `opencode-${label}.err`), r.stderr);
  const final = String(r.stdout ?? "");
  if (r.status !== 0)
    return { ok: false, why: `opencode exited ${r.status}: ${(r.stderr || "").slice(-300)}`, final, sessionId: null };
  const sessionId = ctx.sessionId ?? newestOpencodeSession(ctx);
  return { ok: final.trim().length > 0, why: final.trim().length > 0 ? "" : "opencode exited 0 but empty output", final, sessionId };
}
