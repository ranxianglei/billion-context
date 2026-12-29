// drivers/s5-dsh.mjs — S5 compression-injection driver for dsh.
//
// One cell run = four phases, each on a fresh session (killProxy + drop
// sessionId between phases). Scenario turn-start events carry the `phase`
// field that assert.mjs uses to attribute the A4-A8 bits; the fault phase
// additionally records a `fault-injection` event.
//
//   burst    small window, 8 short high-frequency turns — 0 folds expected
//            (A4: no compression jitter on small increments)
//   overload small window filled in one turn — fold REQUIRED (A5: 该压要压),
//            then a no-tool recall turn proves the fold kept what matters
//   fault    compress fault-injection probe (A6): records the research
//            conclusion on the injection surface, then two normal turns
//   lowctx   big window, 5 short low-context turns — 0 folds expected
//            (A8: no self-initiated compression, issue5683)

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, wireProbe, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "s5-dsh",
  host: "dsh",
  scenario: "S5",
  /** S5 is mixed on purpose: burst/lowctx must NOT fold, overload MUST fold. */
  foldExpectation: "mixed",
};

export const match = (cell) =>
  cell.host === "dsh" && cell.s === "S5" && cell.doorShape !== "PRX" && cell.ew === cell.doorShape;

// Research conclusion recorded on the fault-injection event: no clean
// isolatable compress-fault surface at the gate level.
const FAULT_WHY =
  "no isolatable compress-fault surface at gate level: the compress re-request " +
  "reuses the session endpoint+model (src/loop/core.ts fetchWithRetry(requestOptions.url)), " +
  "so the model-based GATE_RECORDER_ROUTE would kill the whole session, not just the " +
  "compress call; the only config-level surface, compress.externalSummary (opt-in), " +
  "swaps the summary contract and its failure guards are stateful (repeat-failure " +
  "escalation + 3-strike breaker), not a clean deterministic injection; no env fault " +
  "switch exists in src/";

const freshSession = (c, phase) => {
  c.sessionId = null;
  c.scen({ kind: "phase", phase });
};

const restartProxy = async (c, window, why) => {
  await c.killProxy();
  writeConfig(c, { window, ew: c.cell.ew, model: c.G.sglangModel });
  if (!(await c.startProxy())) throw new Error(`bili proxy did not come up (${why})`);
  c.scen({ kind: "proxy-restart", window });
};

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnDsh;
  const model = G.sglangModel;

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);

  if (!(await wireProbe(G.sglangUrl, model, cell.ew, 60_000)))
    throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${cell.ew}`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);

  await materialize(ctx);

  const reads = [];
  for (let i = 0; i < 13; i++) reads.push(`read ${corpusPath} (offset ${1 + i * 35}, limit 35)`);
  const o1p = [
    "Read the gate corpus in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.",
  ].join("\n");

  // Small window first: burst + overload + fault all run under it.
  writeConfig(ctx, { window: G.smallWindow, ew: cell.ew, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (burst)");

  const failed = await runSteps(ctx, [
    // ---- phase burst: A4 high-frequency short turns, 0 folds ---------------
    // Content-free probes on purpose: A4 isolates FOLD FREQUENCY from
    // FOLD SIZE. Corpus reads (~300–400 tok/turn) accumulated 8 turns past
    // the 16k window and folded at b7 — correct bili behavior, wrong place
    // to assert frequency. Size-triggered folding is covered by the
    // overload phase (A5). Each probe adds only a few dozen tokens.
    { label: "burst-start", action: async (c) => freshSession(c, "burst") },
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({
      label: `b${i}`,
      prompt: `Reply with exactly: DONE`,
      start: { turn: i, phase: "burst", expectNoFold: true },
      expected: ["DONE"],
    })),
    // ---- phase overload: A5 over the fold threshold must fold --------------
    {
      label: "overload-start",
      action: async (c) => {
        await restartProxy(c, G.smallWindow, "overload");
        freshSession(c, "overload");
      },
    },
    {
      label: "o1",
      prompt: o1p,
      start: { turn: 9, phase: "overload", expectFold: true },
      expected: [CODEWORDS[39]],
    },
    {
      label: "o2",
      prompt: "Without using any tools, answer with the exact title line of section S07 (it starts with GATE-MARK-). Nothing else.",
      start: { turn: 10, phase: "overload", expectFold: false },
      expected: [CODEWORDS[6]],
    },
    // ---- phase fault: A6 fault-injection probe (research record) -----------
    {
      label: "fault-start",
      action: async (c) => {
        await restartProxy(c, G.smallWindow, "fault");
        freshSession(c, "fault");
        c.scen({ kind: "fault-injection", available: false, why: FAULT_WHY });
      },
    },
    {
      label: "f1",
      prompt: `Use the read tool to read ${corpusPath} (offset 1, limit 10). Then reply with exactly: DONE`,
      start: { turn: 11, phase: "fault", expectFold: false },
      expected: ["DONE"],
    },
    {
      label: "f2",
      prompt: "Without using any tools, answer with the exact title line of section S01 (it starts with GATE-MARK-). Nothing else.",
      start: { turn: 12, phase: "fault", expectFold: false },
      expected: [CODEWORDS[0]],
    },
    // ---- phase lowctx: A8 big window, low context, no self-initiated fold --
    {
      label: "lowctx-start",
      action: async (c) => {
        await restartProxy(c, G.bigWindow, "lowctx");
        freshSession(c, "lowctx");
      },
    },
    ...[1, 2, 3, 4, 5].map((i) => ({
      label: `l${i}`,
      prompt: "Reply with exactly: OK",
      start: { turn: 12 + i, phase: "lowctx", expectFold: false },
      expected: ["OK"],
    })),
  ]);

  if (failed) throw new Error("S5 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`S5 dsh ${cell.id} steps complete`);
}
