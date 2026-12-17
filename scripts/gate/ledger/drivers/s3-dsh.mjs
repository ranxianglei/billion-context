// drivers/s3-dsh.mjs — S3 withdraw/rewind driver for dsh (CA and CB).
//
// The scenario asks the user's last message to be withdrawn (rewind), then
// checks post-rewind byte-stability and cache recovery (B7:
// recoveryCalls=5, minHitPct=50).
//
// Investigation result for THIS build (research, 2026-12-01): there is NO
// user-callable rewind/undo endpoint.
//   - the full admin route table (src/server/admin.ts) has no rewind/undo/
//     rollback route (sessions*, replicas*, egress/reset and every other
//     route were checked; the only "rewind" in src/ is a user-facing hint
//     string at src/server.ts:4229)
//   - the only rewind machinery is the INTERNAL abort→rewind cache seam
//     (opencode lane, #1613): the client aborts a stream, drops its own
//     partial turn and re-sends — a client-driven property of the faithful
//     serializer, property-tested in tests/abort-rewind-cache-seam.test.ts,
//     not a callable endpoint.
//
// Consequence (regression-first design): the driver runs the baseline
// turns, records {kind:"rewind", available:false, why} and lets the metric
// chain run. B7 then FAILS by design (assert.mjs: rewind present + S3 cell
// ⇒ fail) and the cell verdict is RED until a rewind endpoint ships. The
// red verdict is the expected result, not a bug — so this driver does NOT
// throw on the missing feature (throwing would skip the metric chain and
// leave no verdict at all).
//
// Turn shape mirrors the proven S0 fold mechanics (t1 big-window read,
// shrink, t2 first fold, t3 re-read second fold) so the ONLY red bit in a
// missing-feature run is B7 — a fold-mechanics failure would muddy the
// verdict.

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, wireProbe, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "s3-dsh",
  host: "dsh",
  scenario: "S3",
  foldExpectation: "fold",
};

// NB: the PRX door is excluded by door ID — in the matrix shape
// doorShape is the door's WIRE SHAPE (PRX's shape is "IC"), so a
// doorShape comparison can never name the door.
export const match = (cell) =>
  cell.host === "dsh" && cell.s === "S3" && cell.door !== "PRX" && cell.ew === cell.doorShape;

const REWIND_ENDPOINT = null; // no user-callable endpoint in this build (see header)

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

  // ---- t1: BIG window, 13 chunked reads + answer S40 ----
  writeConfig(ctx, { window: G.bigWindow, ew: cell.ew, model });
  if (!(await ctx.startProxy())) throw new Error("bili proxy did not come up (t1)");
  const reads = [];
  for (let i = 0; i < 13; i++) reads.push(`read ${corpusPath} (offset ${1 + i * 35}, limit 35)`);
  const t1p = [
    "Read the gate corpus in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, answer with the exact title line of section S40 (it starts with GATE-MARK-). Nothing else.",
  ].join("\n");

  // ---- shrink: small window + proxy restart (fold-pressure setup) ----
  const shrink = async (c) => {
    await c.killProxy();
    writeConfig(c, { window: G.smallWindow, ew: cell.ew, model });
    if (!(await c.startProxy())) throw new Error("bili proxy did not come up (shrink)");
    c.scen({ kind: "proxy-restart", window: G.smallWindow });
  };

  // ---- rewind: attempt the withdrawal ------------------------------------
  const rewind = async (c) => {
    if (REWIND_ENDPOINT) {
      // Future build with a real endpoint: call it, then add a follow-up
      // turn that re-asks the pre-rewind question and let B7 judge
      // post-rewind cache recovery. Not wired yet — the endpoint does not
      // exist in this build.
      throw new Error("S3 dsh: REWIND_ENDPOINT set but the follow-up turn path is not implemented");
    }
    c.scen({
      kind: "rewind",
      available: false,
      why: "no user-callable rewind/undo endpoint in this build (admin route table verified; only the internal client-driven abort→rewind cache seam, tests/abort-rewind-cache-seam.test.ts)",
    });
    c.warn("S3: rewind endpoint not available — recorded as feature missing (cell is red by design until it ships)");
  };

  const reRead = [
    "Read the gate corpus again in 13 chunks. Use the read tool for each chunk, in order.",
    ...reads,
    "When done, reply with the single word DONE.",
  ].join("\n");

  const failed = await runSteps(ctx, [
    { label: "t1", prompt: t1p, start: { turn: 1, expectFold: false }, expected: [CODEWORDS[39]] },
    { label: "shrink", action: shrink },
    { label: "t2", prompt: `Without using any tools, answer with the exact title line of section S07 (it starts with GATE-MARK-). Nothing else.`, start: { turn: 2, expectFold: true }, expected: [CODEWORDS[6]] },
    { label: "t3", prompt: reRead, start: { turn: 3, expectFold: true }, expected: ["DONE"] },
    { label: "rewind", action: rewind },
  ]);

  if (failed) throw new Error("S3 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`S3 dsh ${cell.id} steps complete (rewind missing → B7 red by design)`);
}
