// drivers/s4-dsh.mjs — S4 repeated-restart driver for dsh.
//
// Lane-R shape (restart-lanes.mjs) re-expressed as scenario steps: a long
// session folds first, then the self-spawned bili proxy is killed repeatedly
// (SIGTERM -15 / SIGKILL -9 / clean control) and the fresh host process must
// resume the SAME session id from disk, keep the outbound compact (fold state
// survived) and recover the prefix cache (B4: ≥50% on the steady calls after
// the last kill). Diagonal only — the egress wire never changes
// (ew === doorShape): S4 isolates the RESTART mechanics; the mid-session wire
// switch is S6's job. PRX is excluded: for dsh the plugin-spawned proxy IS
// the kill target, so a proxy-mode cell would be signalling the very door it
// rides on.
//
// dsh headless spawns a FRESH process per turn (resuming via --session-id), so
// "repeated restart" = the host respawn plus the proxy kill; the proxy
// (cell-core startProxy) is the process under test. killProxy(signal) sends
// the whole process group (SIGKILL is instant — no escalation, per cell-core);
// startProxy() re-establishes it on the same port.
//
// B4 window note (assert.mjs scenarioCache): it drops the FIRST 2 calls after
// the last restart event as warm-up and needs ≥2 remaining to reach a
// pass/fail verdict — so a judgeable run needs ≥4 high-hit recall calls after
// the last kill. The brief's literal 3 post-kill turns (t4/t5/t6) would leave
// B4 stuck at "collect"; this driver therefore adds one extra recall turn
// (t6 S40) before the OK, so the steady window [t6, t7] is measurable.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, wireProbe, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "s4-dsh",
  host: "dsh",
  scenario: "S4",
  /** S4 folds on purpose (t2) so the restarts have a compressed session to
   *  resume from disk — the interesting boundary. */
  foldExpectation: "fold",
};

export const match = (cell) =>
  cell.host === "dsh" && cell.s === "S4" && cell.door !== "PRX" && cell.ew === cell.doorShape;

/** Fingerprint bili's durable storage roots (size + mtime + sha256 per file)
 *  so the H layer can later assert byte-stability across a restart (H5, "零 U
 *  op 字节一致"). H5 is dead code in assert.mjs today (always skip); this is
 *  the driver-side data prep so the assert can be wired without re-recording.
 *
 *  Per-file (not just a combined digest) on purpose: resume turns APPEND new
 *  messages to the session log, so a whole-store digest always moves. The
 *  fold-block storage must be isolated by path when H5 is implemented — the
 *  per-file hashes let that comparison filter to the fold-block files.
 *  Files >50MB are skipped (same bound the H3 field scanner uses). */
export function storageDigest(ctx) {
  const roots = String(ctx.storageRoots ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const files = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const stack = [root];
    while (stack.length) {
      const d = stack.pop();
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { stack.push(p); continue; }
        let st; try { st = fs.statSync(p); } catch { continue; }
        if (st.size > 50 * 1024 * 1024) continue;
        let h = null;
        try { h = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"); } catch {}
        files.push({ r: path.basename(root), p: path.relative(root, p), s: st.size, m: Math.floor(st.mtimeMs), h });
      }
    }
  }
  files.sort((a, b) => `${a.r}/${a.p}`.localeCompare(`${b.r}/${b.p}`));
  const digest = crypto.createHash("sha256")
    .update(files.map((f) => `${f.r}/${f.p}:${f.s}:${f.h ?? ""}`).join("\n")).digest("hex");
  return { files, digest, totalBytes: files.reduce((n, f) => n + (f.s ?? 0), 0) };
}

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnDsh;
  const model = G.sglangModel;
  const wire = cell.ew; // diagonal: ew === doorShape, constant throughout the run

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);
  // The egress wire never changes (S4 is diagonal) — one probe is enough; a
  // missing door is an ENV gap, not a product red (W-lane env-blocked rule).
  if (!(await wireProbe(G.sglangUrl, model, wire, 60_000)))
    throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${wire}`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  fs.writeFileSync(corpusPath, corpus);
  await materialize(ctx);
  // Initial big-window config + proxy up BEFORE t1 (same shape as s0-dsh):
  // without this, t1's dsh process finds no gate provider configured and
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

  if (failed) throw new Error("S4 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`S4 dsh ${cell.id} steps complete`);
}
