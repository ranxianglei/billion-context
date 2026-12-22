// drivers/s2-dsh.mjs — S2 (model-switch) driver for dsh, diagonal cells only.
//
// Shape = release-gate-local.mjs Lane B re-expressed as scenario steps:
// t1  big window — 13 chunked corpus reads + answer S40 (protected zone, no
//     fold)
//     shrink — small window + proxy restart (fold pressure)
// t2  small window — no-tools answer of S07 (the fold happens HERE, on
//     upstream 1)
//     switch — scenario "model-switch" event + bili config pointed at
//     model2 + proxy restart
// t3  no-tools answer of S07+S40 title lines — lineage proof: the NEW
//     upstream must recall the markers folded before the switch (D6), and
//     its cache must warm (B5: ≥75% steady hit after the model-switch
//     event)
// t4  one-word OK (tail call)
//
// The switch is real on the wire: the bili providers key STAYS the recorder
// (REC_URL) and only the models entry changes, so bili still sends every
// egress call to the recorder and the recorder splits the two upstreams by
// body.model (RECORDER_ROUTE, baked in from GATE_RECORDER_ROUTE at ctx
// creation — see cell-runner.mjs). Both upstreams therefore appear in one
// upstream.jsonl with a routedTo field per request.
//
// S2 needs a working second upstream. If the recorder route does not map
// model2 to a DIFFERENT relay, or the relay cannot serve the cell's egress
// wire at the path the recorder forwards, the cell is ENV-BLOCKED (⛔), not
// red — a broken relay would otherwise burn the whole run on 502s with
// useless evidence.
//
// Diagonal only: egress wire follows ingress wire (wire-preserving proxy —
// config.ts #1909). The PRX door (proxy-activated, doorShape "IC") is NOT
// driven here: its activation path is the proxy-lane story, not this one.

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, wireProbe, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "s2-dsh",
  host: "dsh",
  scenario: "S2",
  foldExpectation: "fold",
};

export const match = (cell) =>
  cell.host === "dsh" && cell.s === "S2" && cell.door !== "PRX" && cell.ew === cell.doorShape;

/** Normalize a route target to origin+path for comparison. Route specs may
 *  carry a trailing path-rewrite ("url /chat/completions") that the recorder
 *  strips before forwarding — compare only the URL part. */
const normUrl = (u) => {
  const x = new URL(String(u).split(/\s+/)[0]);
  return x.origin + (x.pathname !== "/" ? x.pathname.replace(/\/+$/, "") : "");
};

/** "m1=url1;m2=url2" → { m1: "url1", m2: "url2" } */
function parseRoute(route) {
  const out = {};
  for (const part of String(route || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnDsh;
  const model = G.sglangModel;
  const model2 = ctx.env("GATE_S2_MODEL2", "glm-5.2");
  const relayUrl = ctx.env("GATE_RELAY_URL", "http://127.0.0.1:18081");

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);

  // The recorder already started (recorderEnv is baked in at createCtx), so
  // the driver can only VERIFY the route it will get. An unmatched model
  // silently falls through to upstream 1 — the "switch" would be a no-op
  // the assertions cannot see.
  const route = parseRoute(ctx.env("GATE_RECORDER_ROUTE", ""));
  const routed = route[model2];
  if (!routed || normUrl(routed) !== normUrl(relayUrl))
    throw new EnvBlocked(
      `GATE_RECORDER_ROUTE must map "${model2}" to "${relayUrl}" (e.g. GATE_RECORDER_ROUTE='${model2}=${relayUrl}') — ` +
      `without it the recorder sends model2 back to upstream 1 and the model-switch cell measures nothing`
    );
  if (normUrl(routed) === normUrl(G.sglangUrl))
    throw new EnvBlocked(`GATE_RECORDER_ROUTE maps "${model2}" to upstream 1 (${G.sglangUrl}) — the switch must land on a different upstream`);

  // Wire availability up front, on both egress paths.
  if (!(await wireProbe(G.sglangUrl, model, cell.ew, 60_000)))
    throw new EnvBlocked(`upstream 1 ${G.sglangUrl} cannot serve egress wire ${cell.ew}`);
  // Probed exactly as the recorder will reach the relay. Two spec shapes
  // (upstream-recorder.mjs:31-45,76-79):
  //  a) "model=<url>"     — the cell's egress path (IC=/v1/chat/completions,
  //     IR=/v1/responses, AM=/v1/messages, GA=/v1beta/models/<m>:generate-
  //     Content) lands on the relay verbatim → wireProbe as before.
  //  b) "model=<url> <path>" — EVERY egress path for model2 is rewritten to
  //     <path> verbatim (query preserved). The 18081 relay serves
  //     openai-completions ONLY, so only an IC body can be served there:
  //     probe that exact path, and block non-IC wires honestly instead of
  //     burning a red run on 400 at t3.
  const rsp = routed.lastIndexOf(" ");
  const rwPath = rsp > 0 && routed.slice(rsp + 1).trim().startsWith("/") ? routed.slice(rsp + 1).trim() : null;
  if (rwPath) {
    if (cell.ew !== "IC")
      throw new EnvBlocked(
        `GATE_RECORDER_ROUTE rewrites egress for "${model2}" to ${relayUrl}${rwPath} (openai-completions relay) — ` +
        `egress wire ${cell.ew} sends a body format the relay cannot parse; S2 needs a ${cell.ew}-capable second upstream`
      );
    const t = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 60_000);
    let res;
    try {
      res = await fetch(`${relayUrl}${rwPath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: String(model2).split(",")[0].trim(), messages: [{ role: "user", content: "Reply with the single word OK." }], max_tokens: 8, temperature: 0 }),
        signal: ac.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      throw new EnvBlocked(`relay probe ${relayUrl}${rwPath} FAILED: ${e?.message ?? e}`);
    }
    clearTimeout(timer);
    if (!res.ok)
      throw new EnvBlocked(`relay ${relayUrl}${rwPath} rejected the IC probe (HTTP ${res.status}) — S2 needs a working openai-completions second upstream`);
    log(`relay IC probe ok via route rewrite (${Date.now() - t}ms)`);
  } else if (!(await wireProbe(relayUrl, model2, cell.ew, 60_000))) {
    throw new EnvBlocked(
      `second upstream ${relayUrl} cannot serve egress wire ${cell.ew} at the recorder-forwarded path — ` +
      `S2 needs a relay that answers the ${cell.ew} wire there (or a RECORDER_ROUTE entry whose URL carries the missing prefix)`
    );
  }

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);

  await materialize(ctx);

  // ---- t1: BIG window, 13 chunked reads + answer S40 (protected zone) ----
  writeConfig(ctx, { window: G.bigWindow, ew: cell.ew, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (t1)");
  const reads = [];
  for (let i = 0; i < 13; i++) reads.push(`read ${corpusPath} (offset ${1 + i * 35}, limit 35)`);
  const t1p = [
    "Read the gate corpus in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.",
  ].join("\n");

  // ---- shrink: small window + proxy restart (the fold-pressure setup) ----
  const shrink = async (c) => {
    await c.killProxy();
    writeConfig(c, { window: c.G.smallWindow, ew: c.cell.ew, model });
    if (!(await c.startProxy())) throw new Error("bili proxy did not come up (shrink)");
    c.scen({ kind: "proxy-restart", window: c.G.smallWindow });
  };

  // ---- switch: same session, second upstream ------------------------------
  // Providers key stays the REC_URL; only the models entry + the cordis
  // model change, so bili still routes everything through the recorder and
  // the recorder splits by body.model. The "model-switch" scenario event is
  // what B5 (post-switch steady cache ≥75%) keys on.
  const sw = async (c) => {
    c.scen({ kind: "model-switch", from: c.G.sglangModel, to: model2 });
    writeConfig(c, { window: c.G.smallWindow, ew: c.cell.ew, model: model2 });
    await c.killProxy();
    if (!(await c.startProxy())) throw new Error("bili proxy did not come up (model-switch)");
  };

  const failed = await runSteps(ctx, [
    {
      label: "t1",
      prompt: t1p,
      start: { turn: 1, expectNoFold: true },
      expected: [CODEWORDS[39]],
    },
    { label: "shrink", action: shrink },
    {
      label: "t2",
      prompt: "Without using any tools, answer with the exact title line of section S07 (it starts with GATE-MARK-). Nothing else.",
      start: { turn: 2, expectFold: true },
      expected: [CODEWORDS[6]],
    },
    { label: "switch", action: sw },
    {
      label: "t3",
      prompt:
        "Without reading any file again, and WITHOUT calling any tool (no search_context, no file reads, no commands — tool use invalidates the measurement): reply with the TITLE lines of section S07 and section S40, one per line, then the word DONE.",
      start: { turn: 3 },
      expected: [CODEWORDS[6], CODEWORDS[39]],
    },
    {
      label: "t4",
      prompt: "Reply with the single word OK.",
      start: { turn: 4 },
      expected: ["OK"],
    },
  ]);

  if (failed) throw new Error("S2 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`S2 dsh ${cell.id} steps complete (switched ${model} -> ${model2} @ ${relayUrl})`);
}
