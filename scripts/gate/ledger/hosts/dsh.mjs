// hosts/dsh.mjs — dsh host mechanics for cell drivers.
//
// dsh talks OpenAI-shape HTTP to bili; the egress wire is chosen by the
// cordis provider `api:` value. The dsh profile is materialized exactly like
// release-gate-local.mjs (hermetic DSH_HOME, pnpm add of the candidate
// tarball), and the candidate's dist/index.js is the proxy entry.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { log, warn, sh, EnvBlocked, inferenceProbe } from "../cell-core.mjs";

/** egress wire axis value → cordis provider api (the 4 egress protocols). */
const EW_API = {
  IC: "openai-completions",
  IR: "openai-responses",
  AM: "anthropic-messages",
  GA: "google-generative-ai",
};

/** Best-effort one-shot probe per egress wire against the raw upstream.
 *  A failing probe means the upstream deployment cannot serve that wire —
 *  the cell is ENV-BLOCKED, not red. (IC is the reference wire; the others
 *  depend on what the local server implements.) */
export async function wireProbe(baseUrl, model, ew, budgetMs) {
  const m = String(model).split(",")[0].trim();
  const t = Date.now();
  const tryBody = async (url, body, headers = {}) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), budgetMs);
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: ac.signal });
    clearTimeout(timer);
    return res;
  };
  try {
    if (ew === "IC") return await inferenceProbe(baseUrl, model, budgetMs);
    let res;
    if (ew === "IR") {
      res = await tryBody(`${baseUrl}/v1/responses`, { model: m, input: "Reply with the single word OK.", max_output_tokens: 8 });
    } else if (ew === "AM") {
      res = await tryBody(`${baseUrl}/v1/messages`, { model: m, max_tokens: 8, messages: [{ role: "user", content: "Reply with the single word OK." }] }, { "x-api-key": "gate-cell", "anthropic-version": "2023-06-01" });
    } else if (ew === "GA") {
      res = await tryBody(`${baseUrl}/v1beta/models/${encodeURIComponent(m)}:generateContent`, { contents: [{ parts: [{ text: "Reply with the single word OK." }] }] });
    } else throw new EnvBlocked(`unknown egress wire ${ew}`);
    if (!res.ok) { warn(`wire probe ${ew}: HTTP ${res.status} after ${Date.now() - t}ms`); return false; }
    log(`wire probe ${ew} ok (${Date.now() - t}ms)`);
    return true;
  } catch (e) {
    warn(`wire probe ${ew} FAILED: ${e?.message ?? e}`);
    return false;
  }
}

export function checkDsh(dshBin) {
  return sh(dshBin, ["--help"], { check: false }).status === 0;
}

/** Materialize the hermetic dsh profile "gate" with the candidate installed.
 *  Records the install-check scenario event (D1 evidence: real copy, not a
 *  link). Sets ctx.profileEntry. */
export async function materialize(ctx) {
  const { G, baseDir, profileDir } = ctx;
  log(`materializing dsh profile "gate" …`);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, "package.json"), JSON.stringify({
    name: "dsh-profile-gate", private: true, dependencies: {},
    // #8453: CB (egress-on) cells MUST load the bili bundle so the dsh-native
    // plugin stamps host msgids onto the wire. Without it dsh sends id-less
    // messages, bili's kernel mints content-hash h_ ids, and the egress_identity
    // gate (#8452) rejects every turn (cell crashes with no verdicts). CA (legacy)
    // cells keep the stock profile — the legacy identity plane tolerates the H6
    // msgid-quality red by design (ALLOWED_RED), so they do not need the plugin.
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", ...(ctx.egressPlane ? ["billion-context"] : [])] } },
  }, null, 2) + "\n");
  fs.writeFileSync(path.join(profileDir, "cordis.yml"), "[]\n");
  fs.writeFileSync(path.join(profileDir, "pnpm-workspace.yaml"), ["packages:", "  - .", "nodeLinker: hoisted", "autoInstallPeers: false", ""].join("\n"));
  const tarball = ctx.tarballPath;
  sh(G.pnpmBin, ["add", `billion-context@file:${tarball}`, "--save-exact"], { cwd: profileDir, env: ctx.childEnv, timeout: 300_000 });
  ctx.profileEntry = path.join(profileDir, "node_modules", "billion-context", "dist", "index.js");
  if (!fs.existsSync(ctx.profileEntry)) throw new Error(`profile install incomplete: ${ctx.profileEntry} missing`);
  const installedV = JSON.parse(fs.readFileSync(path.join(profileDir, "node_modules", "billion-context", "package.json"), "utf8")).version;
  let realCopy = false;
  try {
    const st = fs.lstatSync(ctx.profileEntry);
    realCopy = st.isFile() && !st.isSymbolicLink();
  } catch {}
  ctx.scen({ kind: "install-check", realCopy, version: installedV });
  log(`profile gate: billion-context@${installedV} (realCopy=${realCopy})`);
  return installedV;
}

/** Write bili provider config + the dsh cordis patch for a given window and
 *  egress wire. The bili providers key is the URL string the session routes
 *  by — it is the RECORDER here, so every egress call passes the wire-level
 *  recorder before reaching the real model. */
export function writeConfig(ctx, { window, ew, model }) {
  const api = EW_API[ew];
  if (!api) throw new Error(`no cordis api for egress wire ${ew}`);
  // dsh's client SDKs append different paths to the base URL per wire: the
  // openai chat/responses clients append /chat/completions, /responses to a
  // base that already ends in /v1; the anthropic SDK appends /v1/messages and
  // the google SDK appends /v1beta/models/... to the BARE upstream root.
  // Wrong suffix = double /v1/v1 → 404 upstream (observed on the AM wire).
  const baseSuffix = ew === "AM" || ew === "GA" ? "" : "/v1";
  fs.writeFileSync(ctx.biliConfig, JSON.stringify({
    providers: { [ctx.REC_URL]: { models: { [model]: { context: window, output: window === ctx.G.bigWindow ? 32768 : 4096 } } } },
    // Explicit, never default-dependent: #8452 flipped the egressPlane default to
    // ON (knobs.ts egressPlaneGateOn: unset → true). The CA (legacy) cells must pin
    // it OFF explicitly — omitting the key would let them silently become egress-on,
    // where the #8100 h_ fallback (a tolerated red on the legacy identity plane)
    // trips the fatal egress_identity gate and crashes the cell before it emits any
    // verdict. CB (ctx.egressPlane === true) stays on, unchanged.
    rollout: { features: { egressPlane: ctx.egressPlane } },
  }, null, 2));
  fs.writeFileSync(path.join(ctx.profileDir, "cordis.patch.yml"), [
    "- id: agent-default-model",
    "  config:",
    "    provider: bili-gate",
    `    model: "${model}"`,
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    "      bili-gate:",
    "        apiKeyEnv: BILI_GATE_KEY",
    `        baseURL: http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}${baseSuffix}`,
    `        api: ${api}`,
    "        models:",
    `          - id: "${model}"`,
    "            contextWindow: 262144",
  ].join("\n") + "\n");
  ctx.scen({ kind: "config", window, egressWire: ew, api, egressPlane: ctx.egressPlane });
}

/** One dsh headless turn. Writes dsh-<label>.jsonl capture. */
export function turnDsh(ctx, label, prompt) {
  const { G } = ctx;
  // #8453: CB (egressPlane) cells need the bili plugin loaded so dsh stamps
  // host msgids onto the wire (maybeStampEnvelopeMsgIds). The stock cell
  // disables every native bootstrap with BILI_PROVIDER_REWRITES="" (the cell
  // owns the proxy lifecycle for the S0 window shrink), which also kills the
  // plugin -> no msgids -> kernel mints content-hash h_ ids -> the #8452
  // egress_identity gate 400s every turn (cell crashes, no verdicts). An
  // EXPLICIT attach (BILLION_CONTEXT_ATTACH -> the cell's own bili proxy) lets
  // the plugin stamp + route THROUGH the cell's proxy (recorder untouched) and
  // never spawns a second one — fail-closed on proxy death, which is exactly
  // compatible with the cell's kill/start lifecycle. planNativeDsh returns
  // "off" while BILI_PROVIDER_REWRITES is *defined* (even ""), so it must be
  // removed for the attach branch to engage. CA (legacy) cells stay stock —
  // the H6 msgid-quality red is tolerated there by design (ALLOWED_RED).
  const runEnv = ctx.egressPlane
    ? (() => {
        const e = { ...ctx.childEnv };
        e.BILLION_CONTEXT_ATTACH = `http://127.0.0.1:${ctx.port}`;
        delete e.BILI_PROVIDER_REWRITES;
        return e;
      })()
    : ctx.childEnv;
  const runOnce = (sid, attempt) => {
    const r = spawnSync(G.dshBin, ["--profile", "gate", "headless", "--json", ...(sid ? ["--session-id", sid] : []), prompt], {
      encoding: "utf8", timeout: G.turnTimeout, cwd: ctx.workDir, env: runEnv,
    });
    fs.writeFileSync(path.join(ctx.baseDir, `dsh-${label}${attempt > 1 ? `-retry${attempt}` : ""}.jsonl`), r.stdout || "");
    if (r.stderr) fs.writeFileSync(path.join(ctx.baseDir, `dsh-${label}${attempt > 1 ? `-retry${attempt}` : ""}.err`), r.stderr);
    if (r.status !== 0 && !r.stdout)
      return { hard: true, why: `dsh exited ${r.status}: ${(r.stderr || "").slice(-300)}` };
    let sessionId = null, final = "", errText = "";
    for (const line of String(r.stdout).split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === "session" && e.sessionId) sessionId = e.sessionId;
        if (e.type === "final") final = e.text || "";
        if (e.type === "status" && e.phase === "turn_end" && e.reason?.kind === "error")
          errText = e.reason.error?.message || "turn error";
      } catch {}
    }
    return { hard: false, sessionId, final, errText };
  };
  let out = runOnce(ctx.sessionId, 1);
  if (out.hard) return { ok: false, why: out.why, final: "", sessionId: null };
  // One guarded retry on a whitespace-only final: the gate model (8299
  // qwen3.8-27b, reasoning) occasionally returns an empty completion — a
  // pure upstream artifact that would otherwise fail D6 recall on turns the
  // session itself served correctly. Same session; the retry's calls show
  // up in the ledger like any normal calls.
  if (!out.errText && out.final.trim() === "") {
    ctx.scen({ kind: "turn-retry", label, reason: "empty-final", attempt: 2 });
    const r2 = runOnce(out.sessionId || ctx.sessionId, 2);
    if (!r2.hard) { out = { hard: false, sessionId: r2.sessionId, final: r2.final, errText: r2.errText }; }
  }
  return { ok: !out.errText, why: out.errText, final: out.final, sessionId: out.sessionId };
}

/** Standard turn-steps loop: turn steps ({label, prompt, start, expected})
 *  plus arbitrary action steps ({label, action: async (ctx) => void}).
 *  Returns true when a turn failed. */
export async function runSteps(ctx, steps) {
  let failed = false;
  for (const st of steps) {
    if (st.action) {
      await st.action(ctx);
      continue;
    }
    ctx.scen({ kind: "turn-start", label: st.label, ...st.start });
    const t = await ctx.turnFn(ctx, st.label, st.prompt);
    ctx.sessionId = ctx.sessionId || t.sessionId;
    if (!t.ok) {
      ctx.log(`  ❌ [${st.label}] turn error: ${t.why.slice(0, 200)}`);
      ctx.scen({ kind: "final", label: st.label, text: "", ok: false, why: t.why.slice(0, 500) });
      failed = true;
      break;
    }
    const recalled = !st.expected || st.expected.every((w) => ctx.has(t.final, w));
    ctx.log(`  ${recalled ? "✅" : "❌"} [${st.label}] ${recalled ? "recall ok" : `MISSING ${st.expected.filter((w) => !ctx.has(t.final, w)).join(",")}`} final="${t.final.trim().slice(0, 70)}"`);
    ctx.scen({ kind: "final", label: st.label, text: t.final.slice(0, 4000), expected: st.expected, recalled });
  }
  return failed;
}
