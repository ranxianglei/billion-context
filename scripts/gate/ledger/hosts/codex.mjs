// hosts/codex.mjs — codex host mechanics for cell drivers.
//
// codex is a PREFIX lane (no plugin): the hermetic CODEX_HOME points at the
// manually started bili proxy through the /bili/<recorder> URL, exactly like
// the P-lane codex recipe (scripts/gate/plugin-lanes.mjs). The host's
// `wire_api` selects the egress wire — the two codex doors:
//   IR → wire_api "responses" (POST <base>/responses)
//   IC → wire_api "chat"      (POST <base>/chat/completions)
// Both append to a base that already ends in /v1.
//
// Turns are `codex exec` (non-interactive). `resume --last` inside the
// hermetic CODEX_HOME chains turns (codex keeps sessions in $CODEX_HOME, so
// chaining is hermetic per cell). The window truth lives in bili's own
// config (the proxy re-reads it per request); model_context_window in
// config.toml only keeps codex's own compaction estimate in step with the
// gate's window.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { log, env, sh } from "../cell-core.mjs";
import { wireProbe, runSteps } from "./dsh.mjs";

export { wireProbe, runSteps };

/** egress wire axis value → codex `wire_api` (the 2 codex doors). */
export const WIRE_API = { IR: "responses", IC: "chat" };

export function checkCodex() {
  return sh(env("GATE_CODEX_BIN", "codex"), ["--version"], { check: false }).status === 0;
}

/** Hermetic install of the candidate tarball (same pnpm-add flow as the dsh
 *  profile: hoisted linker so the installed tree is a real copy, not a
 *  symlink into the pnpm store). Sets ctx.profileEntry (the proxy entry the
 *  manual proxy runs). */
export async function materialize(ctx) {
  const { G, baseDir } = ctx;
  const installDir = path.join(baseDir, "codex-install");
  log("materializing hermetic candidate install (codex) …");
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, "package.json"), JSON.stringify({ name: "codex-gate-install", private: true, dependencies: {} }, null, 2) + "\n");
  fs.writeFileSync(path.join(installDir, "pnpm-workspace.yaml"), ["packages:", "  - .", "nodeLinker: hoisted", "autoInstallPeers: false", ""].join("\n"));
  sh(G.pnpmBin, ["add", `billion-context@file:${ctx.tarballPath}`, "--save-exact"], { cwd: installDir, env: ctx.childEnv, timeout: 300_000 });
  ctx.profileEntry = path.join(installDir, "node_modules", "billion-context", "dist", "index.js");
  if (!fs.existsSync(ctx.profileEntry)) throw new Error(`candidate install incomplete: ${ctx.profileEntry} missing`);
  const installedV = JSON.parse(fs.readFileSync(path.join(installDir, "node_modules", "billion-context", "package.json"), "utf8")).version;
  let realCopy = false;
  try {
    const st = fs.lstatSync(ctx.profileEntry);
    realCopy = st.isFile() && !st.isSymbolicLink();
  } catch {}
  ctx.scen({ kind: "install-check", realCopy, version: installedV });
  log(`candidate install: billion-context@${installedV} (realCopy=${realCopy})`);
  return installedV;
}

/** Write the bili provider config (window truth — the proxy re-reads it per
 *  request) + the hermetic codex config.toml pointing at the manual proxy
 *  through the /bili/ URL. */
export function writeConfig(ctx, { window, ew, model }) {
  const wireApi = WIRE_API[ew];
  if (!wireApi) throw new Error(`codex has no wire_api for egress wire ${ew} (IR/IC only)`);
  fs.writeFileSync(ctx.biliConfig, JSON.stringify({
    providers: { [ctx.REC_URL]: { models: { [model]: { context: window, output: window === ctx.G.bigWindow ? 32768 : 4096 } } } },
    ...(ctx.egressPlane ? { rollout: { features: { egressPlane: true } } } : {}),
  }, null, 2));
  ctx.codexHome = path.join(ctx.baseDir, "codex-home");
  fs.mkdirSync(ctx.codexHome, { recursive: true });
  fs.writeFileSync(path.join(ctx.codexHome, "config.toml"), [
    `model = "${model}"`,
    `model_provider = "gate"`,
    `model_context_window = ${window}`,
    `sandbox_mode = "danger-full-access"`,
    "",
    "[model_providers.gate]",
    `name = "Gate"`,
    `base_url = "http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}/v1"`,
    `wire_api = "${wireApi}"`,
    `env_key = "GATE_UPSTREAM_KEY"`,
    "",
  ].join("\n"));
  ctx.scen({ kind: "config", window, egressWire: ew, wireApi, egressPlane: ctx.egressPlane });
}

/** One codex exec turn. Writes codex-<label>.jsonl (the --json event
 *  stream) + codex-<label>.err + codex-<label>.lastmsg. The last agent
 *  message comes from the --output-last-message file (authoritative); the
 *  JSONL stream is best-effort session-id capture only. Turn chaining uses
 *  the hermetic `resume --last` (turn-count driven, not id driven — the
 *  --json event shape is version-dependent and never load-bearing here). */
export function turnCodex(ctx, label, prompt) {
  const { G, baseDir, workDir } = ctx;
  const bin = env("GATE_CODEX_BIN", "codex");
  const lastMsg = path.join(baseDir, `codex-${label}.lastmsg`);
  const tmpdir = path.join(baseDir, "tmp");
  fs.mkdirSync(tmpdir, { recursive: true });
  const resume = (ctx.codexTurns ?? 0) > 0;
  ctx.codexTurns = (ctx.codexTurns ?? 0) + 1;
  const args = [
    "exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--json",
    "-o", lastMsg,
    ...(resume ? ["resume", "--last"] : []),
    prompt,
  ];
  const r = spawnSync(bin, args, {
    encoding: "utf8", timeout: G.turnTimeout, cwd: workDir,
    env: { ...ctx.childEnv, CODEX_HOME: ctx.codexHome, GATE_UPSTREAM_KEY: "gate-cell", RUST_LOG: "error", TMPDIR: tmpdir },
  });
  fs.writeFileSync(path.join(baseDir, `codex-${label}.jsonl`), r.stdout || "");
  if (r.stderr) fs.writeFileSync(path.join(baseDir, `codex-${label}.err`), r.stderr);
  let sessionId = null, final = "";
  for (const line of String(r.stdout).split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const e = JSON.parse(line);
      if (!sessionId && typeof (e.thread_id ?? e.session_id) === "string") sessionId = e.thread_id ?? e.session_id;
      if (e.type === "item.completed" && e.item?.type === "agent_message" && e.item.text) final = e.item.text;
    } catch {}
  }
  try {
    const f = fs.readFileSync(lastMsg, "utf8");
    if (f.trim()) final = f;
  } catch {}
  if (r.status !== 0)
    return { ok: false, why: `codex exited ${r.status}: ${(r.stderr || "").slice(-300)}`, final, sessionId };
  return { ok: final.trim().length > 0, why: final.trim().length > 0 ? "" : "codex exited 0 but no final message", final, sessionId };
}
