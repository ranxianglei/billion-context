// drivers/s1-dsh.mjs — S1 session-fork driver for dsh.
//
// CB cells only: the fork endpoint POST /__bili/replicas (point-fork /
// fork-to-now) only exists while the egress plane is on; CA is N-A per
// matrix na-rules (NA1).
//
// Shape: the S0 baseline (t1 big-window chunked read → shrink → t2 fold →
// t2b), then the fork:
//   - POST /__bili/replicas {sessionId: parent} → 201 pointFork {sessionId: child}
//   - a probe POST with opSeq:0 records what this build does for an earlier
//     watermark (400 in the current code: kernel-state rows exist only at
//     the current high water) — informational, never fatal
//   - the driver switches the conversation to the child id
// and proves the CHILD can recall context the PARENT gathered:
//   - t3: re-read 13 chunks in the child (second fold turn, fold pressure)
//   - t4: double recall S07 + S40 without tools — S40 was only ever read
//     by the PARENT, so recalling it in the child is the inheritance proof
//
// How the child session is picked up (research result): the session id is
// the client-provided conversation value verbatim (src/session-id.ts), so
// any request stamped x-bili-plugin-conversation: <childId> resolves to the
// forked child in bili storage. We first try the real user path (dsh
// --session-id <childId>) and fall back to a direct plugin-lane request on
// the child id when dsh does not resume it (its local session store knows
// no such session yet). Both paths exercise the same bili-side behavior:
// serving a client that knows only the conversation id.

import fs from "node:fs";
import { log, CODEWORDS, buildCorpus, EnvBlocked } from "../cell-core.mjs";
import { checkDsh, wireProbe, materialize, writeConfig, runSteps, turnDsh } from "../hosts/dsh.mjs";

export const meta = {
  id: "s1-dsh",
  host: "dsh",
  scenario: "S1",
  foldExpectation: "fold",
};

// NB: the PRX door is excluded by door ID — in the matrix shape
// doorShape is the door's WIRE SHAPE (PRX's shape is "IC"), so a
// doorShape comparison can never name the door.
export const match = (cell) =>
  cell.host === "dsh" && cell.s === "S1" && cell.door !== "PRX" &&
  cell.ew === cell.doorShape && cell.c === "CB";

async function adminPost(ctx, p, body) {
  const res = await fetch(`http://127.0.0.1:${ctx.port}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

// Direct plugin-lane request on a conversation id (fallback when dsh cannot
// resume the forked session). Same request shape as the dsh lane: the
// prefixed provider route + x-bili-plugin / x-bili-plugin-conversation.
async function pluginTurn(ctx, label, prompt, sessionId) {
  const ew = ctx.cell.ew;
  const model = ctx.G.sglangModel;
  const root = `http://127.0.0.1:${ctx.port}/bili/${ctx.REC_URL}`;
  let path;
  let body;
  const headers = {
    "content-type": "application/json",
    "x-bili-plugin": "dsh",
    "x-bili-plugin-conversation": sessionId,
    "x-acp-session": sessionId,
    "x-bili-plugin-context-window": String(ctx.G.smallWindow),
  };
  if (ew === "AM") {
    path = "/v1/messages";
    headers["x-api-key"] = "gate-cell";
    headers["anthropic-version"] = "2023-06-01";
    body = { model, max_tokens: 4096, messages: [{ role: "user", content: prompt }] };
  } else if (ew === "GA") {
    path = `/v1beta/models/${model}:generateContent`;
    body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 4096 } };
  } else if (ew === "IR") {
    path = "/v1/responses";
    body = { model, input: prompt, max_output_tokens: 4096 };
  } else {
    path = "/v1/chat/completions";
    body = { model, messages: [{ role: "user", content: prompt }], max_tokens: 4096, stream: false };
  }
  let res;
  try {
    res = await fetch(root + path, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ctx.G.turnTimeout),
    });
  } catch (e) {
    return { ok: false, why: `plugin request failed: ${e?.message ?? e}`, final: "", sessionId };
  }
  const text = await res.text();
  if (!res.ok)
    return { ok: false, why: `plugin request HTTP ${res.status}: ${text.slice(0, 300)}`, final: text.slice(0, 2000), sessionId };
  let final = text;
  try {
    const j = JSON.parse(text);
    if (ew === "AM") final = (j.content ?? []).map((b) => b.text ?? "").join("");
    else if (ew === "GA") final = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? text;
    else if (ew === "IR") final = j.output_text ?? (j.output ? JSON.stringify(j.output) : text);
    else final = j.choices?.[0]?.message?.content ?? text;
  } catch {}
  return { ok: true, why: "", final, sessionId };
}

export async function run(ctx) {
  const { G, cell, workDir } = ctx;
  ctx.turnFn = turnDsh;
  const model = G.sglangModel;

  if (!checkDsh(G.dshBin)) throw new EnvBlocked(`dsh binary not available (${G.dshBin})`);

  if (!(await wireProbe(G.sglangUrl, model, cell.ew, 60_000)))
    throw new EnvBlocked(`upstream ${G.sglangUrl} cannot serve egress wire ${cell.ew}`);

  const corpus = buildCorpus(G.corpusTokens);
  const corpusPath = `${workDir}/corpus.md`;
  import("node:fs").then(() => {});
  const fs = await import("node:fs");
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

  // ---- fork: point-fork the parent session, then switch to the child ----
  const fork = async (c) => {
    const parent = c.sessionId;
    if (!parent) throw new Error("S1 dsh: no session id before fork — parent turns did not land");
    const r = await adminPost(c, "/__bili/replicas", { sessionId: parent, label: "s1-fork" });
    if (r.status !== 201 || !r.json?.pointFork || !r.json?.sessionId) {
      c.scen({ kind: "fork", ok: false, status: r.status, body: r.text.slice(0, 400) });
      throw new Error(`S1 dsh: fork failed — POST /__bili/replicas → HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    }
    const child = r.json.sessionId;
    // Probe: earlier-watermark point fork. Current build rejects opSeq below
    // the egress high water (kernel-state rows exist only at the current
    // high water) — record the actual status, never fail the cell on it.
    const probe = await adminPost(c, "/__bili/replicas", { sessionId: parent, opSeq: 0, label: "s1-fork-probe" });
    c.scen({
      kind: "fork-probe",
      opSeq: 0,
      status: probe.status,
      note: probe.status === 400
        ? "earlier-watermark point fork unsupported in this build (kernel-state rows at current high water only) — recorded"
        : `unexpected probe status ${probe.status} — recorded`,
    });
    c.scen({
      kind: "fork",
      ok: true,
      status: 201,
      pointFork: true,
      label: "s1-fork",
      parentSession: parent,
      childSession: child,
      opSeq: r.json.opSeq ?? null,
      restoredFrom: r.json.restoredFrom ?? null,
    });
    log(`[fork] ${parent} → child ${child} (201 pointFork)`);
    c.sessionId = child;
    // Resume helper: prefer the real user path (dsh --session-id), fall back
    // to a direct plugin-lane request on the child id (dsh has no local
    // session state for the child yet).
    const plain = c.turnFn;
    c.turnFn = async (cx, label, prompt) => {
      const d = await plain(cx, label, prompt);
      if (d.ok && d.sessionId === child) return d;
      cx.warn(`[${label}] dsh did not resume fork session ${child} (ok=${d.ok}, session=${d.sessionId ?? "none"}) — direct plugin request`);
      cx.scen({ kind: "fork-resume", label, dshOk: d.ok, dshSession: d.sessionId ?? null, method: "plugin-direct" });
      return pluginTurn(cx, label, prompt, child);
    };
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
    { label: "t2b", prompt: "Reply with the single word DONE.", start: { turn: "2b", expectFold: false }, expected: [] },
    { label: "fork", action: fork },
    { label: "t3", prompt: reRead, start: { turn: 3, expectFold: true }, expected: ["DONE"] },
    { label: "t4", prompt: "Without using any tools, answer with BOTH section title lines, one per line: S07 first (starts with GATE-MARK-), then S40. Nothing else.", start: { turn: 4, expectFold: false }, expected: [CODEWORDS[6], CODEWORDS[39]] },
    { label: "t5", prompt: "Reply with the single word OK.", start: { turn: 5, expectFold: false }, expected: ["OK"] },
  ]);

  if (failed) throw new Error("S1 dsh: turn failed — see scenario.jsonl + summary.md");
  log(`S1 dsh ${cell.id} steps complete`);
}
