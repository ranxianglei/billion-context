// drivers/s0-dsh.mjs — S0 baseline-dialogue driver for dsh.
//
// Lane-A shape (the battle-tested compression happy path) re-expressed as
// scenario steps. Diagonal only: egress wire follows the ingress wire
// (wire-preserving proxy — W-lane doc + config.ts #1909); off-diagonal EW
// cells are "driver not built yet" until the 4x4 semantics are confirmed
// (discussion 8043).

import fs from "node:fs";
import { log, CODEWORDS, S, sectionTitle, buildCorpus, EnvBlocked, has } from "../cell-core.mjs";
import { checkDsh, wireProbe, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "s0-dsh",
  host: "dsh",
  scenario: "S0",
  /** S0 exercises a fold on purpose: the small-window turn must fire the
   *  compress loop and recall from folded context. */
  foldExpectation: "fold",
};

// door — not doorShape — identifies the PRX proxy door: its doorShape is
// "IC", so a doorShape comparison would be a no-op guard and the PRX
// diagonal cells would be silently claimed by this plugin-lane driver.
export const match = (cell) =>
  cell.host === "dsh" && cell.s === "S0" && cell.door !== "PRX" && cell.ew === cell.doorShape;

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnDsh;
  const model = G.sglangModel;

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);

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

  // ---- t5a: re-read 13 chunks (fold pressure again), expectFold ------------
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

  if (failed) throw new Error("S0 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`S0 dsh ${cell.id} steps complete`);
}
