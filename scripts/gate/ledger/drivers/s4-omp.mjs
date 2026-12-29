// drivers/s4-omp.mjs — S4 repeated-restart driver for omp (oh-my-pi).
//
// Straight port of drivers/s4-dsh.mjs (same turn plan, expectations and
// scenario events — S4's assertion bits A2/B4/H5/D6 are host-agnostic).
// Only the host mechanics change:
//
// omp is a pi-factory CLI (bun runtime) driven in PROXY mode on the
// openai-completions wire (IC door, hosts/omp.mjs header); omp is IC-door
// only in axes.json, so this driver claims exactly the two IC/IC diagonal
// cells (CA + CB). turnOmp uses `--continue` from the second turn on — the
// hermetic PI_CODING_AGENT_DIR makes "previous session" this cell's t1
// session. It returns sessionId:null (pi-factory exposes no id to capture);
// runSteps' `ctx.sessionId = ctx.sessionId || t.sessionId` tolerates that.
// Continuation across proxy restarts does NOT depend on the proxy (host-side
// session in PI_CODING_AGENT_DIR), while the FOLD state lives in bili
// storage which startProxy reopens — the same two-plane split as dsh.
//
// Lane-R shape (restart-lanes.mjs) re-expressed as scenario steps: a long
// session folds first, then the self-spawned bili proxy is killed repeatedly
// (SIGTERM -15 / SIGKILL -9 / clean control) and the fresh host process must
// resume the SAME session from disk, keep the outbound compact (fold state
// survived) and recover the prefix cache (B4: ≥50% on the steady calls after
// the last kill). Diagonal only — the egress wire never changes
// (ew === doorShape): S4 isolates the RESTART mechanics; the mid-session wire
// switch is S6's job. PRX is excluded: omp has no PRX extra door (axes.json)
// and cells run proxy mode through the /bili/ relay anyway.
//
// B4 window note (assert.mjs scenarioCache): it drops the FIRST 2 calls after
// the last restart event as warm-up and needs ≥2 remaining to reach a
// pass/fail verdict — so a judgeable run needs ≥4 high-hit recall calls after
// the last kill. The brief's literal 3 post-kill turns (t4/t5/t6) would leave
// B4 stuck at "collect"; this driver therefore adds one extra recall turn
// (t6 S40) before the OK, so the steady window [t6, t7] is measurable.

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { runSteps } from "../hosts/dsh.mjs";
import { resolveOmpBin, checkOmp, materialize, writeConfig, turnOmp, wireProbe } from "../hosts/omp.mjs";
import { storageDigest } from "./s4-dsh.mjs";

export const meta = {
  id: "s4-omp",
  host: "omp",
  scenario: "S4",
  /** S4 folds on purpose (t2) so the restarts have a compressed session to
   *  resume from disk — the interesting boundary. */
  foldExpectation: "fold",
};

export const match = (cell) =>
  cell.host === "omp" && cell.s === "S4" && cell.door !== "PRX" && cell.ew === cell.doorShape;

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnOmp;
  const model = G.sglangModel;
  const wire = cell.ew; // diagonal: ew === doorShape, constant throughout the run

  const bin = resolveOmpBin();
  if (!bin) throw new EnvBlocked("omp binary not found (GATE_OMP_BIN / PATH / known absolute path)");
  if (!checkOmp(bin)) throw new EnvBlocked(`omp binary not available (${bin})`);
  // The egress wire never changes (S4 is diagonal) — one probe is enough; a
  // missing door is an ENV gap, not a product red (W-lane env-blocked rule).
  if (!(await wireProbe(G.sglangUrl, model, wire, 60_000)))
    throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${wire}`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);
  await materialize(ctx);
  // Initial big-window config + proxy up BEFORE t1 (same shape as s0-dsh):
  // without this, t1's omp process finds no gate provider configured and
  // falls back to the profile default (deepseek-official, no key) → instant
  // turn error (batch D rc=5, all six S4 cells).
  writeConfig(ctx, { window: G.bigWindow, ew: cell.ew, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (t1)");

  const reads = [];
  for (let i = 0; i < 13; i++) reads.push(`read ${corpusPath} (offset ${1 + i * 35}, limit 35)`);
  const t1p = [
    "Read the gate corpus in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.",
  ].join("\n");
  // Pure recall turns (no new content) — the folded prefix is fully cached
  // upstream, so these are the high-hit calls B4's steady window judges on.
  const dualRecall = "Without using any tools, answer with BOTH section title lines, one per line: S07 first (starts with GATE-MARK-), then S40. Nothing else.";
  const s40Recall = "Without using any tools, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.";

  const shrink = async (c) => {
    await c.killProxy();
    writeConfig(c, { window: G.smallWindow, ew: cell.ew, model });
    if (!(await c.startProxy())) throw new Error("bili proxy did not come up (shrink)");
    c.scen({ kind: "proxy-restart", window: G.smallWindow });
    // Baseline: the folded session state on disk, before any kill.
    c.scen({ kind: "storage-snapshot", n: 1, note: "post-fold, pre-kill baseline", ...storageDigest(c) });
  };

  // One kill round: record the restart event, take the proxy down with the
  // given signal, re-establish it, and fingerprint the storage afterwards so
  // H5 can compare the fold-block bytes across the resume.
  const killRound = (signal, n) => async (c) => {
    c.scen({ kind: "restart", signal, n });
    const oldPid = c.proxyPid();
    await c.killProxy(signal);
    if (!(await c.startProxy())) throw new Error(`bili proxy did not come up (restart ${n} ${signal})`);
    c.scen({ kind: "proxy-resumed", n, signal, oldPid, newPid: c.proxyPid() });
    c.scen({ kind: "storage-snapshot", n: n + 1, note: `post-resume after ${signal}`, ...storageDigest(c) });
  };

  const failed = await runSteps(ctx, [
    { label: "t1", prompt: t1p, start: { turn: 1, expectNoFold: true }, expected: [CODEWORDS[39]] },
    { label: "shrink", action: shrink },
    { label: "t2", prompt: "Without using any tools, answer with the exact title line of section S07 (it starts with GATE-MARK-). Nothing else.", start: { turn: 2, expectFold: true }, expected: [CODEWORDS[6]] },
    { label: "kill-term", action: killRound("SIGTERM", 1) },
    { label: "t3", prompt: dualRecall, start: { turn: 3, expectFold: false }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "kill-kill", action: killRound("SIGKILL", 2) },
    { label: "t4", prompt: dualRecall, start: { turn: 4, expectFold: false }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    // Clean control round: no kill — the normal path must still work after the
    // two abnormal deaths (a successful dual recall proves the session is not
    // corrupted by the kill rounds).
    { label: "clean", action: (c) => c.scen({ kind: "clean-round", n: 3, note: "no kill: normal-path control" }) },
    { label: "t5", prompt: dualRecall, start: { turn: 5, expectFold: false }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "t6", prompt: s40Recall, start: { turn: 6, expectFold: false }, expected: [CODEWORDS[39]] },
    { label: "t7", prompt: "Reply with the single word OK.", start: { turn: 7, expectFold: false }, expected: ["OK"] },
    { label: "final-snap", action: (c) => c.scen({ kind: "storage-snapshot", n: 4, note: "post clean-control round", ...storageDigest(c) }) },
  ]);

  if (failed) throw new Error("S4 omp: turn failed — see scenario.jsonl + summary.md");
  log(`S4 omp ${cell.id} steps complete`);
}
