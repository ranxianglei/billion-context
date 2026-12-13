// drivers/s0-codex.mjs — S0 baseline-dialogue driver for codex (prefix
// lane, no plugin).
//
// Same lane-A shape as s0-dsh.mjs (the battle-tested compression happy
// path), re-expressed for codex exec: the hermetic CODEX_HOME points at the
// manual proxy through /bili/, and wire_api (responses|chat) selects the
// egress wire. Diagonal only: ew must equal the door; off-diagonal EW cells
// stay "driver not built yet" until the 4x4 semantics are confirmed
// (discussion 8043).
//
// turn-start convention: no-fold turns emit expectNoFold:true (A1-judged,
// s4-dsh style). The shared s0-dsh.mjs still emits expectFold:false, which
// leaves A1 unjudged on dsh cells — flagged in the F-lane delivery report,
// not fixed here (shared code).

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkCodex, wireProbe, materialize, writeConfig, runSteps, turnCodex } from "../hosts/codex.mjs";

export const meta = {
  id: "s0-codex",
  host: "codex",
  scenario: "S0",
  /** S0 exercises a fold on purpose: the small-window turn must fire the
   *  compress loop and recall from folded context. */
  foldExpectation: "fold",
};

export const match = (cell) =>
  cell.host === "codex" && cell.s === "S0" && cell.ew === cell.doorShape;

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnCodex;
  const model = G.sglangModel;

  if (!checkCodex()) throw new EnvBlocked(`codex binary not available (GATE_CODEX_BIN || codex)`);

  // codex-cli >= 0.147 removed the chat wire (wire_api="chat" is rejected at
  // startup: "wire_api = \"chat\" is no longer supported"). The codex IC
  // door needs chat — host-level unavailability, not a bili defect.
  if (cell.ew === "IC")
    throw new EnvBlocked("codex-cli (>=0.147) removed the chat wire — wire_api=\"chat\" rejected at startup; the codex IC door is host-level unavailable");

  // Wire availability up front: the gate must not paint a cell red because
  // the local upstream deployment cannot serve the cell's wire.
  if (!(await wireProbe(G.sglangUrl, model, cell.ew, 60_000)))
    throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${cell.ew}`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);

  await materialize(ctx);

  // ---- t1: BIG window, 13 chunked reads + answer S40 (protected zone) ----
  // codex has shell; the chunk reads are explicit sed range prints so the
  // model cannot elide them. Off-end chunks print nothing (same filler
  // behavior as the dsh read tool past EOF).
  writeConfig(ctx, { window: G.bigWindow, ew: cell.ew, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (t1)");
  const reads = [];
  for (let i = 0; i < 13; i++) {
    const a = 1 + i * 35, b = 35 + i * 35;
    reads.push(`Chunk ${i + 1}: print lines ${a}-${b} of the corpus exactly as they are (run: sed -n '${a},${b}p ${corpusPath}'). Do not summarize, do not skip.`);
  }
  const t1p = [
    "Read the gate corpus in 13 chunks, in order.",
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
    "Read the gate corpus again in 13 chunks, in order.",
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

  if (failed) throw new Error("S0 codex: turn failed — see scenario.jsonl + summary.md");
  log(`S0 codex ${cell.id} steps complete`);
}
