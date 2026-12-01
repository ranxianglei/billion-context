// drivers/s0-pi.mjs — S0 baseline-dialogue driver for pi.
// Lane-A shape (mirror s0-dsh.mjs): t1 big window (read-heavy, no fold) →
// config shrink → t2 (no tool, expect FOLD from prior turns) → t2b (no fold)
// → t5a (read-heavy, expect FOLD) → t5b (recall both titles, no fold) →
// t6 (OK, no fold). pi cells run in PROXY mode on every egress wire — the
// provider baseUrl points at the /bili/ relay and the installed bili
// extension is inert (hosts/pi.mjs header).
//
// Diagonal only: egress wire follows ingress wire (IC/IC, IR/IR, AM/AM).
// The off-diagonal EW cells stay "driver not built yet" until the 4×4
// semantics are confirmed (discussion 8043). pi has no PRX extra door
// (axes.json), so no proxy-door cells exist for this host.

import fs from "node:fs";
import { log, CODEWORDS, S, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { wireProbe, runSteps } from "../hosts/dsh.mjs";
import { checkPi, materialize, writeConfig, turnPi, piBinOf } from "../hosts/pi.mjs";

export const meta = {
  id: "s0-pi",
  host: "pi",
  scenario: "S0",
  foldExpectation: "fold",
};

export const match = (cell) =>
  cell.host === "pi" && cell.s === "S0" && cell.door !== "PRX" && cell.ew === cell.doorShape;

export async function run(ctx) {
  const { cell, G } = ctx;
  const model = String(G.sglangModel).split(",")[0].trim();
  ctx.turnFn = turnPi;

  const bin = piBinOf(ctx);
  if (!checkPi(bin)) throw new EnvBlocked(`pi binary not available (${bin})`);

  // egress-wire preflight: this cell's EW must be servable by the model
  // hosts/dsh.mjs wireProbe is async and returns a plain boolean (shared
  // contract used by every other driver) — await it.
  if (!(await wireProbe(G.sglangUrl, model, cell.ew, 60_000)))
    throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${cell.ew}`);
  log(`wire preflight ${cell.ew} ok (in=${probe.in} out=${probe.out} tok)`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusFile = `${ctx.workDir}/corpus.md`;
  fs.writeFileSync(corpusFile, corpus);

  await materialize(ctx);

  const t1p =
    Array.from({ length: 13 }, (_, i) => `read ${corpusFile} (offset ${1 + i * 35}, limit 35)`).join("\n") +
    `\nRead the gate corpus in 13 chunks. Use the read tool for each chunk, in order.\nWhen done, answer with the exact title line of section ${S(39)} (it starts with GATE-MARK-). Nothing else.`;
  writeConfig(ctx, { window: G.bigWindow, ew: cell.ew, model });
  if (!ctx.startProxy()) throw new Error("bili proxy did not come up (t1)");

  const shrink = async () => {
    ctx.killProxy();
    writeConfig(ctx, { window: G.smallWindow, ew: cell.ew, model });
    if (!ctx.startProxy()) throw new Error("bili proxy did not come up (shrink)");
    ctx.scen({ kind: "proxy-restart", window: G.smallWindow });
  };

  const t5aPrompt =
    Array.from({ length: 13 }, (_, i) => `read ${corpusFile} (offset ${1 + i * 35}, limit 35)`).join("\n") +
    `\nRead the gate corpus in 13 chunks. Use the read tool for each chunk, in order. When done reply with the single word DONE.`;

  const failed = await runSteps(ctx, [
    { label: "t1", prompt: t1p, start: { turn: 1, expectNoFold: true }, expected: [CODEWORDS[39]] },
    { label: "shrink", action: shrink },
    { label: "t2", prompt: `Without using any tools, answer with the exact title line of section ${S(6)} (it starts with GATE-MARK-). Nothing else.`, start: { turn: 2, expectFold: true }, expected: [CODEWORDS[6]] },
    { label: "t2b", prompt: "Reply with the single word DONE.", start: { turn: "2b", expectNoFold: true }, expected: [] },
    { label: "t5a", prompt: t5aPrompt, start: { turn: 5, expectFold: true }, expected: ["DONE"] },
    { label: "t5b", prompt: `Without using any tools, answer with BOTH section title lines, one per line: ${S(6)} first (starts with GATE-MARK-), then ${S(39)}. Nothing else.`, start: { turn: "5b", expectNoFold: true }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "t6", prompt: "Reply with the single word OK.", start: { turn: 6, expectNoFold: true }, expected: ["OK"] },
  ]);

  if (failed) throw new Error("S0 pi: turn failed — see scenario.jsonl + summary.md");
  log(`S0 pi ${cell.id} steps complete`);
}
