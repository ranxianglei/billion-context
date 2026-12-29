// drivers/_stub-dsh.mjs — S0 driver for the Tier-1 model-free (GATE_STUB=1)
// dsh runs. The upstream is the canned stub (stubs/upstream.mjs, booted by
// cell-runner): every egress wire is served by construction, so the GA/AM
// cells that were ENV-BLOCKED on the local model (sglang serves IC only)
// finally get a real cell run.
//
// Step sequence mirrors s0-dsh.mjs (t1 → shrink → t2 → t5a → t6), with the
// fold-pressure turns sized for the stub: the stub answers chunked reads with
// real `read` tool calls (plan parsed from the prompt, argument names from
// the host's own tool declaration) and answers a bili nudge with a `compress`
// tool call over the ACP-tagged history — the plugin lane executes both
// server-side (KDD #7). Fold sources are deterministic: t2 and t5a each read
// ~40-46 chunks (≈50K tokens) of a growth file, crossing the flat-50K nudge
// step (stub-initiated compress) and/or the stub small window (product's own
// preflight overflow compress) mid-turn — either fires a fold IN the turn.
// The stub also answers the kernel's internal summary calls (compression
// system prompt) with plain summary text — never a tool call.
//
// expected: [] everywhere — recall quality (D6) is excluded by `--stub`; the
// stub's prose is canned filler, not a model answer.

import fs from "node:fs";
import { log, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "stub-dsh",
  host: "dsh",
  scenario: "S0",
  /** S0 exercises a fold on purpose (stub-driven, deterministic). */
  foldExpectation: "fold",
};

// GATE_STUB is the only switch: in stub mode this driver claims every
// non-PRX dsh S0 cell before s0-dsh.mjs does (alphabetical driver scan).
export const match = (cell) =>
  process.env.GATE_STUB === "1" &&
  cell.host === "dsh" &&
  cell.s === "S0" &&
  cell.door !== "PRX";

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  const model = G.sglangModel;

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);
  // No wireProbe: the stub serves every egress wire by construction.

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);
  // Growth file: deterministic 5000 lines (~1.9K tokens per 35-line chunk,
  // measured from run7 usage). t2/t5a read DISJOINT ranges — the stub's plan
  // issuance is a global
  // idempotent set: a re-read of an already-served chunk is not re-issued,
  // so it would not count as new growth. Each EF turn's ~75-87K of read
  // growth carries the kernel's 22.5K growth floor (minGrowthRatio 0.45 ×
  // 50K step) crossed while ≥50K of pending T1 mass accumulates, so the
  // nudge fires mid-turn and the stub's big fold harvests it (one fold per
  // EF turn).
  const corpus5Path = `${workDir}/corpus5.md`;
  fs.writeFileSync(corpus5Path,
    Array.from({ length: 5000 }, (_, i) => `EXTRA-${i % 37}-${Math.floor(i / 37)}: gate growth line ${i} (word-${(i * 7) % 97}, word-${(i * 13) % 89}).`).join("\n"));

  ctx.turnFn = turnDsh;
  await materialize(ctx);

  // ---- t1: BIG window, 13 chunked reads + final answer (no fold) ----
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

  // ---- t2 / t5a: growth-file reads (the deterministic fold pressure) ----
  // startOffset keeps the two EF turns' plans DISJOINT (the stub serves each
  // path:offset exactly once across the whole cell run).
  const growthReads = (count, startOffset) =>
    Array.from({ length: count }, (_, i) => `read ${corpus5Path} (offset ${startOffset + i * 35}, limit 35)`);
  const growthPrompt = (count, startOffset) => [
    `Read the growth corpus in ${count} chunks. Use the read tool for each chunk, in order.`,
    ...growthReads(count, startOffset),
    "When done, reply with the single word DONE.",
  ].join("\n");

  // Lane calibration: the IR (Responses) wire is more compact than IC/AM —
  // 40 reads only push the stub's meter to ~45% of the small window
  // (battery15 IR: usage=45%, pendingT1 flat 3325, no nudge, folds=0).
  // 64/66 reads reach the same emergency band IC/AM hit at 40/46.
  const ir = cell.ew === "ir";
  const failed = await runSteps(ctx, [
    { label: "t1", prompt: t1p, start: { turn: 1, expectNoFold: true }, expected: [] },
    { label: "shrink", action: shrink },
    { label: "t2", prompt: growthPrompt(ir ? 64 : 40, 1), start: { turn: 2, expectFold: true }, expected: [] },
    { label: "t2b", prompt: "Reply with the single word DONE.", start: { turn: "2b", expectNoFold: true }, expected: [] },
    { label: "t5a", prompt: growthPrompt(ir ? 66 : 46, ir ? 2451 : 1401), start: { turn: 5, expectFold: true }, expected: [] },
    { label: "t5b", prompt: "Without using any tools, answer with BOTH section title lines, one per line: S07 first (starts with GATE-MARK-), then S40. Nothing else.", start: { turn: "5b", expectNoFold: true }, expected: [] },
    { label: "t6", prompt: "Reply with the single word OK.", start: { turn: 6, expectNoFold: true }, expected: [] },
  ]);

  if (failed) throw new Error("stub S0 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`stub S0 dsh ${cell.id} steps complete`);
}
