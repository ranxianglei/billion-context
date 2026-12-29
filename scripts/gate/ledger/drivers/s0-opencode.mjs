// drivers/s0-opencode.mjs — S0 baseline-dialogue driver for opencode V1
// (native plugin lane, attach posture).
//
// Same lane-A shape as s0-dsh.mjs, re-expressed for the v1 `opencode run`
// CLI: the hermetic opencode.json loads the candidate V1 plugin and points
// the gate provider at the manual proxy through /bili/; BILLION_CONTEXT_PROXY
// pins that origin so the plugin attaches instead of self-spawning
// (opencode-native.ts: the supported attach posture — silent). Diagonal
// only: opencode V1 speaks openai-chat → the IC diagonal cells; any other EW
// is an env/config contradiction the host module refuses.
//
// One host-specific step versus s0-dsh: a throwaway warmup turn right after
// the proxy comes up absorbs the v1 one-time sqlite storage migration on a
// fresh XDG (P-lane precedent — without it the migration eats the whole t1
// turn budget in hermetic envs, r5). Output discarded, non-fatal, recorded
// as a {kind:"warmup"} scenario event.

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkOpencode, materialize, writeConfig, runSteps, turnOpencode, warmupOpencode } from "../hosts/opencode.mjs";
import { wireProbe } from "../hosts/dsh.mjs";

export const meta = {
  id: "s0-opencode",
  host: "opencode",
  scenario: "S0",
  /** S0 exercises a fold on purpose: the small-window turn must fire the
   *  compress loop and recall from folded context. */
  foldExpectation: "fold",
};

export const match = (cell) =>
  cell.host === "opencode" && cell.s === "S0" && cell.ew === cell.doorShape;

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnOpencode;
  const model = G.sglangModel;

  if (!checkOpencode()) throw new EnvBlocked(`opencode binary not available (GATE_OC1_BIN || opencode)`);

  // Wire availability up front: the gate must not paint a cell red because
  // the local upstream deployment cannot serve the cell's wire.
  if (!(await wireProbe(G.sglangUrl, model, cell.ew, 60_000)))
    throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${cell.ew}`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);

  await materialize(ctx);

  // ---- t1: BIG window, 13 chunked reads + answer S40 (protected zone) ----
  writeConfig(ctx, { window: G.bigWindow, ew: cell.ew, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (t1)");
  warmupOpencode(ctx);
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
    writeConfig(c, { window: G.smallWindow, ew: cell.ew, model });
    if (!(await c.startProxy())) throw new Error("bili proxy did not come up (shrink)");
    c.scen({ kind: "proxy-restart", window: G.smallWindow });
  };

  // ---- t5a: re-read 13 chunks (fold pressure again), expectFold ----------
  const t5aPrompt = [
    "Read the gate corpus again in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, reply with the single word DONE.",
  ].join("\n");

  const failed = await runSteps(ctx, [
    { label: "t1", prompt: t1p, start: { turn: 1, expectNoFold: true }, expected: [CODEWORDS[39]] },
    { label: "shrink", action: shrink },
    { label: "t2", prompt: `Without using any tools, answer with the exact title line of section S07 (it starts with GATE-MARK-). Nothing else.`, start: { turn: 2, expectFold: true }, expected: [CODEWORDS[6]] },
    { label: "t2b", prompt: "Reply with the single word DONE.", start: { turn: "2b", expectNoFold: true }, expected: [] },
    { label: "t5a", prompt: t5aPrompt, start: { turn: 5, expectFold: true }, expected: ["DONE"] },
    { label: "t5b", prompt: "Without using any tools, answer with BOTH section title lines, one per line: S07 first (starts with GATE-MARK-), then S40. Nothing else.", start: { turn: "5b", expectNoFold: true }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "t6", prompt: "Reply with the single word OK.", start: { turn: 6, expectNoFold: true }, expected: ["OK"] },
  ]);

  if (failed) throw new Error("S0 opencode: turn failed — see scenario.jsonl + summary.md");
  log(`S0 opencode ${cell.id} steps complete`);
}
