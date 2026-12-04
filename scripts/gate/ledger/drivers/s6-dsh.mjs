// drivers/s6-dsh.mjs — S6 mid-session egress-wire-switch driver for dsh.
//
// Lane-W shape (wire-lanes.mjs) re-expressed as scenario steps for dsh: a
// long session folds on the door wire, then the session's egress wire is
// switched MID-CONVERSATION (door → ew → door), twice, and the prefix cache
// must recover after each switch (B6: ≥50% on the steady calls after the last
// switch). dsh headless spawns a FRESH process per turn (resuming via
// --session-id) and reads cordis.patch.yml at startup, so "switching the wire"
// = rewrite cordis.patch.yml's api + restart the proxy; the switch lands on the
// next turn. This is exactly the W-lane "wire lane switch" semantics
// (discussion #7439; symptom issues #6781/#7102/#6957/#4920). bili is
// wire-preserving for dsh, so the egress wire always equals the wire dsh
// currently speaks — flipping cordis's api is the whole switch.
//
// Off-diagonal only: a diagonal cell (ew === doorShape) is a no-op switch
// (t1→t4 over the SAME wire proves nothing), so match excludes it. CB only:
// mid-session wire switching depends on the egressPlane (NA2 in the matrix
// data — CA cells are N/A). PRX excluded like S4.
//
// B6 window note (assert.mjs scenarioCache): it drops the FIRST 2 calls after
// the last wire-switch event as warm-up and needs ≥2 remaining for a verdict —
// so a judgeable run needs ≥4 high-hit recall calls after the last switch. The
// brief's literal t1→t4 (single t4 recall after switch #2) would leave B6 at
// "collect"; this driver adds recall turns (t4/t5/t6 + OK t7) after switch #2,
// all pure recall (no new content) so the switched-back door prefix — still
// warm upstream — hits and B6 measures real recovery.

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, wireProbe, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "s6-dsh",
  host: "dsh",
  scenario: "S6",
  foldExpectation: "fold",
};

export const match = (cell) =>
  cell.host === "dsh" && cell.s === "S6" && cell.c === "CB" &&
  cell.door !== "PRX" && cell.ew !== cell.doorShape;

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnDsh;
  const model = G.sglangModel;
  const door = cell.doorShape; // initial wire (t1..t2)
  const target = cell.ew;       // the wire switched to mid-conversation

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);
  // BOTH target wires must be servable up front (the session runs on each); a
  // missing door is an ENV gap, not a product red (W-lane env-blocked rule).
  for (const w of [door, target])
    if (!(await wireProbe(G.sglangUrl, model, w, 60_000)))
      throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${w}`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);
  await materialize(ctx);

  const reads = [];
  for (let i = 0; i < 13; i++) reads.push(`read ${corpusPath} (offset ${1 + i * 35}, limit 35)`);
  const t1p = [
    "Read the gate corpus in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.",
  ].join("\n");
  // Pure recall turns (no new content): the folded prefix is cached upstream on
  // whatever wire the session is currently on, so these are the high-hit calls
  // B6's steady window judges on.
  const dualRecall = "Without using any tools, answer with BOTH section title lines, one per line: S07 first (starts with GATE-MARK-), then S40. Nothing else.";
  const s40Recall = "Without using any tools, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.";

  // Shrink: small window, wire stays the door (the fold happens on the door).
  const shrink = async (c) => {
    await c.killProxy();
    writeConfig(c, { window: G.smallWindow, ew: door, model });
    if (!(await c.startProxy())) throw new Error("bili proxy did not come up (shrink)");
    c.scen({ kind: "proxy-restart", window: G.smallWindow });
  };

  // One wire switch: record the wire-switch event (assert.mjs B6 keys off this
  // exact kind name), rewrite cordis.patch.yml's api + bili.json to the new
  // wire, restart the proxy, and let the switch land on the next turn.
  const switchWire = (n, from, to) => async (c) => {
    c.scen({ kind: "wire-switch", n, from, to });
    writeConfig(c, { window: G.smallWindow, ew: to, model });
    await c.killProxy();
    if (!(await c.startProxy())) throw new Error(`bili proxy did not come up (wire-switch ${n} → ${to})`);
    c.scen({ kind: "proxy-resumed", n, to });
  };

  // Initial big-window config + proxy up BEFORE t1 (same shape as s0-dsh/s4-dsh):
  // without it, t1's dsh process finds no gate provider configured and falls
  // back to the profile default (deepseek-official, no key) → instant turn
  // error (batch D rc=5, all six S6 cells in 5-6s).
  writeConfig(ctx, { window: G.bigWindow, ew: door, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (t1)");

  const failed = await runSteps(ctx, [
    { label: "t1", prompt: t1p, start: { turn: 1, expectNoFold: true }, expected: [CODEWORDS[39]] },
    { label: "shrink", action: shrink },
    { label: "t2", prompt: "Without using any tools, answer with the exact title line of section S07 (it starts with GATE-MARK-). Nothing else.", start: { turn: 2, expectFold: true }, expected: [CODEWORDS[6]] },
    { label: "switch-1", action: switchWire(1, door, target) },
    { label: "t3", prompt: dualRecall, start: { turn: 3, expectFold: false }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "switch-2", action: switchWire(2, target, door) },
    // After switch #2 the session is back on the door wire; these pure-recall
    // turns are B6's steady window (the switched-back door prefix is still warm
    // upstream — recovery, not a cold rebuild).
    { label: "t4", prompt: dualRecall, start: { turn: 4, expectFold: false }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "t5", prompt: dualRecall, start: { turn: 5, expectFold: false }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "t6", prompt: s40Recall, start: { turn: 6, expectFold: false }, expected: [CODEWORDS[39]] },
    { label: "t7", prompt: "Reply with the single word OK.", start: { turn: 7, expectFold: false }, expected: ["OK"] },
  ]);

  if (failed) throw new Error("S6 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`S6 dsh ${cell.id} steps complete`);
}
