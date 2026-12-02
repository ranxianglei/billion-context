#!/usr/bin/env node
// full-report.mjs — render the COMPLETE matrix run report (every effective
// cell with its per-bit results + timings), from the batch manifest + the
// per-cell scratch verdicts.json files.
//
// Usage:
//   node full-report.mjs --manifest /path/manifest.tsv \
//        [--stamp <label>] [--out <file>]
//
// Manifest rows: cell <TAB> rc <TAB> verdict <TAB> secs <TAB> scratch
// (append-only; last row per cell wins).
// rc: 0 pass  1 fail  2 not built  3 NA  4 env-preflight  5 crash
//
// Output: one Markdown section per scenario (S0..S6), one table per
// (host × config) group, plus grouped N/A counts and a not-run appendix.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandCells, counts, loadMatrix } from "./matrix.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = { manifests: [], stamp: null, out: null };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--manifest") a.manifests.push(argv[++i]);
    else if (k === "--stamp") a.stamp = argv[++i];
    else if (k === "--out") a.out = argv[++i];
    else throw new Error(`unknown arg ${k}`);
  }
  if (!a.manifests.length) throw new Error("usage: full-report.mjs --manifest <tsv> [--manifest <tsv> ...] [--stamp label] [--out file]");
  return a;
}

// Multiple manifests are merged in the order given: later files win per cell
// (e.g. an earlier batch's manifest followed by the resume batch's manifest).
function loadManifest(files) {
  const last = new Map();
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    for (const l of lines) {
      const [cell, rc, verdict, secsRaw, scratch] = l.split("\t");
      if (!cell) continue;
      // secs is stored as e.g. "340s" in the manifest
      const secs = Number(String(secsRaw ?? "").replace(/[^\d.]/g, "")) || 0;
      last.set(cell, { rc: Number(rc), verdict: verdict || "", secs, scratch: scratch || "" });
    }
  }
  return last;
}

function readVerdicts(scratch) {
  if (!scratch) return null;
  const f = path.join(scratch, "verdicts.json");
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; }
}

const BIT_CHAR = { pass: "✓", fail: "✗", warn: "⚠", collect: "⊙", skip: "–", blocked: "✚", red: "✗" };
const MINT_HOSTS = new Set(["dsh", "pi", "opencode", "opencode2"]);

function bitsColumn(v, layersForCell, cell) {
  const want = layersForCell(cell);
  const byLayer = {};
  for (const bit of want) {
    const L = bit[0];
    (byLayer[L] ??= []).push(bit);
  }
  const parts = [];
  for (const L of ["D", "A", "B", "G", "H"]) {
    const bits = byLayer[L];
    if (!bits) continue;
    parts.push(`${L}:${bits.map((b) => BIT_CHAR[v?.layers?.[L]?.[b]?.status] ?? "·").join("")}`);
  }
  return parts.join(" ");
}

async function main() {
  const args = parseArgs(process.argv);
  const m = loadMatrix();
  const cells = expandCells(m);
  const cnt = counts(cells);
  const man = loadManifest(args.manifests);
  const { layersForCell: lfc } = await import("./matrix.mjs");

  const eff = cells.filter((c) => !c.na);
  const na = cells.filter((c) => c.na);

  // group N/A by host × rule
  const naGroup = new Map();
  for (const c of na) {
    const k = `${c.host} · ${c.na}`;
    naGroup.set(k, (naGroup.get(k) ?? 0) + 1);
  }

  const rows = { pass: 0, fail: 0, warn: 0, blocked: 0, notbuilt: 0, prefly: 0, crash: 0, na: na.length, notrun: 0 };
  const notRun = [];
  const vCache = new Map(); // cell id -> verdicts (avoid double-reading scratch files)
  const L = [];
  let distIdx = -1;
  const push = (s = "") => L.push(s);

  const stamp = args.stamp ?? new Date().toISOString().slice(0, 16).replace("T", " ");
  push(`# bili gate 全矩阵报告 — ${stamp}`);
  push("");
  push(`> 生成: \`scripts/gate/ledger/full-report.mjs --manifest ${args.manifests.join(" --manifest ")}\`（多个 manifest 按顺序合并，每格取最后一行；scratch verdicts.json 提供逐位明细）。`);
  push(`> 模型 8299 \`qwen3.8-27b-w8a16\`（262k 窗）· 矩阵 **${cnt.main.total + cnt.ext1?.total + cnt.ext2?.total + cnt.ext3?.total} raw / ${eff.length} 有效**（主流 ${cnt.main.total - cnt.main.na} + 扩展 ${eff.length - (cnt.main.total - cnt.main.na)}）· N-A ${na.length}（4×4 保线代理裁定 NA3/NA4）。`);
  push("");
  distIdx = L.length;
  push(`__DIST__`);
  push("");
  push(`**位图例**：✓ pass · ✗ fail · ⚠ warn · ⊙ collect（观测不判）· – skip（宿主/车道不适用）· ✚ blocked（环境挡）；列 \`D:A:B:G:H\` 顺序为该格 owned bits（H 列含 H6/H7）。`);
  push(`**†** = 该格跑批早于 H6/H7 位上线且未离线重判（dsh 车道按 #8100 预期红：工具消息缺宿主 id，整 dispatch 降级 h_）。本报告已对全部存活 scratch 离线重判，† 只标记 scratch 已被清理、无法重判的格。`);
  push("");
  push(`**红灯归因**（fail 不是 ${rows.fail} 个独立 bug）：H6 红 = #8100 msgid 平面（dsh 车道工具消息缺宿主 id → 整 dispatch 降级自铸 h_，已知产品缺陷，按设计红到修复为止）；G1/G2 红 = 性能超基线 margin 1.2；A 层红多为模型行为（深 fold 后指令服从性 flaky / 不守读指令，见 findings）；其余为已知缺陷 #8061（fork 500）/#8062（撤回缺失）。逐位红位见每格"结果"列括号。`);
  push("");

  const scenNames = { S0: "S0 基准（fold 生命周期）", S1: "S1 fork", S2: "S2 切模型", S3: "S3 撤回", S4: "S4 反复 restart", S5: "S5 压缩行为", S6: "S6 会话中切 wire" };

  for (const s of ["S0", "S1", "S2", "S3", "S4", "S5", "S6"]) {
    const sc = eff.filter((c) => c.s === s);
    push(`## ${scenNames[s]}`);
    push("");
    push(`| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |`);
    push(`|---|---|---|---|---|---|---|---|---|---|---|---|`);
    for (const c of sc) {
      const e = man.get(c.id);
      if (!e) {
        rows.notrun++;
        notRun.push(c.id);
        push(`| \`${c.id}\` | ${c.doorShape}→${c.ew} | ${c.c} | ⬜ 未跑 | — | — | — | — | — | — | — | — |`);
        continue;
      }
      const v = vCache.get(c.id) ?? readVerdicts(e.scratch);
      vCache.set(c.id, v);
      let status;
      // Classify primarily by the verdict's overall (pass/warn/fail/blocked)
      // so offline re-judgements and ENV-BLOCKED cells land in the right
      // bucket; fall back to the runner rc only when no verdict exists.
      if (v?.overall === "pass") { status = "✅ pass"; rows.pass++; }
      else if (v?.overall === "warn") { status = "⚠ warn"; rows.warn++; }
      else if (v?.overall === "fail") { status = "🔴 fail"; rows.fail++; }
      else if (v?.overall === "blocked") { status = "🚫 ENV-BLOCKED"; rows.blocked++; }
      else if (e.rc === 2) { status = "⬜ not-built"; rows.notbuilt++; }
      else if (e.rc === 4) { status = "🚫 preflight"; rows.prefly++; }
      else if (e.rc === 5) { status = "💥 crash"; rows.crash++; }
      else if (e.rc === 0) { status = "✅ pass(无账本)"; rows.pass++; }
      else if (e.rc === 1) { status = "🔴 fail(无账本)"; rows.fail++; }
      else { status = `rc=${e.rc}`; rows.crash++; }
      const s0 = v?.summary ?? {};
      const g1 = v?.layers?.G?.G1?.value;
      // H6 overlay note: mint host run before the H6 bit existed in verdicts
      let dagger = "";
      if (v && MINT_HOSTS.has(c.host) && !(v.layers?.H && "H6" in v.layers.H)) dagger = " †";
      if (v) {
        const fails = [];
        for (const bit of lfc(c)) {
          const st = v.layers?.[bit[0]]?.[bit]?.status;
          if (st === "fail") fails.push(bit);
        }
        status += fails.length ? ` (${fails.join(",")})` : "";
      }
      push(`| \`${c.id}\`${dagger} | ${c.doorShape}→${c.ew} | ${c.c} | ${status} | ${v ? bitsColumn(v, lfc, c) : "—"} | ${s0.calls ?? "—"} | ${s0.folds ?? "—"} | ${s0.steadyHitPct ?? "—"} | ${s0.p50Ms ?? "—"} | ${g1?.max ?? "—"} | ${e.secs} | \`${e.scratch ? path.basename(e.scratch) : "—"}\` |`);
    }
    push("");
  }

  push(`## N-A 格（${na.length}，按宿主 × 规则）`);
  push("");
  push(`| 宿主 · 规则 | 格数 |`);
  push(`|---|---|`);
  for (const [k, n] of [...naGroup.entries()].sort()) push(`| ${k} | ${n} |`);
  push("");

  // Envelope coverage (#8117) — host-level classification from H7 verdicts:
  //   has it            = any H7 pass (client ids pinned / stage-0 anchor)
  //   has it, miswired  = any H7 fail (declared-but-broken / sent-but-rejected)
  //   lacks it          = only H7 collect (no envelope observed)
  // Executed cells only — hosts without runs are out of coverage scope here.
  const env = new Map(); // host -> { pass: [], fail: [], collect: [], skip: [], h6Fail: n, reason }
  for (const c of eff) {
    const e = man.get(c.id);
    if (!e) continue;
    const v = vCache.get(c.id);
    const h7 = v?.layers?.H?.H7;
    if (!h7 || h7.status === "blocked") continue;
    const g = env.get(c.host) ?? { pass: [], fail: [], collect: [], skip: [], h6Fail: 0, reason: "" };
    if (h7.status === "pass") g.pass.push(c.id);
    else if (h7.status === "fail") { g.fail.push(c.id); if (!g.reason) g.reason = h7.detail ?? ""; }
    else if (h7.status === "skip") g.skip.push(c.id);
    else g.collect.push(c.id);
    // Cross-ref H6: accepted-but-incomplete (ids reach storage but most rows are
    // self-derived h_) = "has the envelope, one channel wired wrong" (#8100 class).
    if (h7.status === "pass" && v?.layers?.H?.H6?.status === "fail") g.h6Fail++;
    env.set(c.host, g);
  }
  push(`## Envelope coverage（#8117，按宿主）`);
  push("");
  push("> H7 证据只取服务端（recorder 永远看不到 envelope——它在转发模型前被剥离）：客户端自铸 id 落库 egress_flow/egress_state/messages = 被接受；bili.log [msgid]/[2x2] 行检测\"发了但接不住\"（R3 identity fault / rollout off / pin rejected / stage-0 failed）。GA wire 按设计内容派生 skip（#6525 v1）。只统计已跑格；未跑宿主不在本表。");
  push("");
  push(`| 宿主 | Envelope 结论 | 依据 |`);
  push(`|---|---|---|`);
  for (const [host, g] of [...env.entries()].sort()) {
    let verdict, why;
    if (g.fail.length) { verdict = "🔴 有但接入不对（服务端拒收/信号异常）"; why = `${g.fail.length} 格 fail（${g.reason}）`; }
    else if (g.pass.length && g.h6Fail > 0) { verdict = "🟡 有但部分通道坏（#8100 类）"; why = `${g.pass.length} 格 pass，其中 ${g.h6Fail} 格 H6 红（id 落库不全：工具消息缺宿主 id → 降级 h_）`; }
    else if (g.pass.length) { verdict = "✅ 有（被接受且落库完整）"; why = `${g.pass.length} 格 pass${g.collect.length ? ` · ${g.collect.length} 格无 envelope 观察（collect）` : ""}`; }
    else if (g.collect.length === 0 && g.skip.length) { verdict = "⊝ 仅 GA wire（按设计内容派生）"; why = `${g.skip.length} 格 skip`; }
    else { verdict = "⬜ 没有（未观察到 envelope）"; why = `${g.collect.length} 格 collect${g.skip.length ? ` · ${g.skip.length} 格 skip(GA)` : ""}`; }
    push(`| ${host} | ${verdict} | ${why} |`);
  }
  push("");

  if (notRun.length) {
    push(`## 未跑有效格清单（${notRun.length}）`);
    push("");
    for (const id of notRun) push(`- \`${id}\``);
    push("");
  }

  L[distIdx] = `**结果分布**（有效格 ${eff.length}）：✅ pass ${rows.pass} · 🔴 fail ${rows.fail} · ⚠ warn ${rows.warn} · 🚫 ENV-BLOCKED ${rows.blocked} · not-built ${rows.notbuilt} · preflight ${rows.prefly} · crash ${rows.crash} · ⬜ 未跑 ${rows.notrun}`;

  const out = args.out ?? path.join(HERE, "..", "..", "..", "gate-reports", "full-matrix-report.md");
  fs.writeFileSync(out, L.join("\n"));
  console.log(`report: ${out} (${L.length} lines)`);
}

main();
