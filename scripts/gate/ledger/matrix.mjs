#!/usr/bin/env node
// matrix.mjs — bili gate regression matrix engine.
//
// The matrix is DATA (gate-reports/matrix/*.json), not prose: this module
// expands the 5-tuple cells (host, ingress wire, egress wire, scenario,
// config), applies N/A rules, assigns assertion layers per cell, and renders
// the coverage table. See gate-reports/README.md and discussion 8043 (v2
// comment + count-correction comment) for the design and the counts this
// must reproduce (4×4 semantics, user-confirmed 2026-12-01, discussion 8043:
// steady-state cells run on the wire diagonal only — bili is a line-holding
// proxy, non-diagonal pairs are covered by S6 mid-session switches):
//   main hosts: 840 raw / 672 N-A / 168 valid
//   ext hosts:  ext1 20 + ext2 12 + ext3 22 = 54 valid
//               (single IC door ⇒ only ew=IC survives NA3; the interactions
//                 lane adds ext1's 2 diagonal IX cells — #8401; the
//                 claude-threads lane adds ext1's 2 diagonal AM cells —
//                 #8401 follow-up)
//   total: 1110 raw / 888 N-A / 222 valid (axes v5 — claude Message-Threads
//                 egress lane added, #8401 follow-up; v4 added the
//                 Interactions IX wire + lane, S6×IX is NA5).
//
// Usage:
//   node matrix.mjs expand [--json]      # list cells (ID lines, or JSON)
//   node matrix.mjs count                # per-host / total counts
//   node matrix.mjs layers <cellId>      # assertion IDs assigned to a cell
//   node matrix.mjs coverage [--cov f]   # render coverage.md (from cov state)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPORTS_DIR = path.resolve(HERE, "..", "..", "..", "gate-reports");
const MATRIX_DIR = path.join(REPORTS_DIR, "matrix");

export function loadMatrix() {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(MATRIX_DIR, f), "utf8"));
  return { axes: read("axes.json"), na: read("na-rules.json"), layers: read("layers.json") };
}

function doorsFor(host) {
  // A "door" = an ingress wire the host can speak; extraDoors add activation
  // variants (e.g. dsh PRX proxy mode, IC-shaped) as separate doors.
  const doors = host.ingressWires.map((w) => ({ id: w, shape: w }));
  for (const x of host.extraDoors ?? []) doors.push({ id: x.id, shape: x.shape });
  return doors;
}

function isNA(cell, naRules) {
  for (const r of naRules) {
    const w = r.where;
    const sMatch = w.S === undefined
      || (Array.isArray(w.S) ? w.S.includes(cell.s) : w.S === cell.s);
    const cMatch = w.C === undefined || w.C === cell.c;
    // wire axis: NA3/NA4 key off the diagonal relationship between the
    // door's ingress wire SHAPE (a PRX door is IC-shaped) and the egress wire.
    const diagonal = cell.doorShape === cell.ew;
    const wireMatch = w.wire === undefined
      || (w.wire === "off-diagonal" ? !diagonal : diagonal);
    // optional egress-wire key (w.ew): lets an NA rule target one specific
    // egress wire (e.g. IX, a request-shape-selected lane that is not a
    // mid-session switch target). Absent w.ew matches every wire.
    const ewMatch = w.ew === undefined || w.ew === cell.ew;
    if (sMatch && cMatch && wireMatch && ewMatch) return r.id;
  }
  return null;
}

export function expandCells(m = loadMatrix()) {
  const { axes, na } = m;
  const cells = [];
  const add = (host, door, ew, s, c) => {
    const naRule = isNA({ s, c, doorShape: door.shape, ew }, na.rules);
    cells.push({
      id: `${host.id}-${door.id}-${ew}-${s}-${c}`,
      host: host.id, tier: host.tier, door: door.id, doorShape: door.shape,
      ew, s, c, na: naRule,
    });
  };
  for (const host of axes.hosts) {
    const doors = doorsFor(host);
    if (host.tier === "main") {
      for (const door of doors)
        for (const ew of axes.egressWires)
          for (const s of axes.scenarios)
            for (const c of axes.configs) add(host, door, ew, s.id, c.id);
    } else {
      // ext hosts: S0 + S4 only, all egress wires; configs per host (ext2/
      // ext3 are C-A only until the user confirms pending question 3).
      const cs = host.configs ?? axes.configs.map((x) => x.id);
      for (const door of doors)
        for (const ew of axes.egressWires)
          for (const s of ["S0", "S4"])
            for (const c of cs) add(host, door, ew, s, c);
    }
  }
  return cells;
}

export function layersForCell(cell, m = loadMatrix()) {
  const { axes, layers } = m;
  const scen = axes.scenarios.find((s) => s.id === cell.s);
  if (!scen) throw new Error(`unknown scenario ${cell.s}`);
  const out = [];
  const push = (id) => { if (!out.includes(id)) out.push(id); };
  for (const [layerName, def] of Object.entries(layers.layerDefs)) {
    for (const a of def.perCell ?? []) push(a);
    for (const a of def.perScenario?.[cell.s] ?? []) push(a);
  }
  // D1 is per-host, not per-cell — keep it out of the per-cell layer list.
  return out.filter((a) => a !== "D1");
}

export function counts(cells = expandCells()) {
  const byTier = {};
  for (const c of cells) {
    const k = c.tier === "main" ? "main" : c.tier;
    byTier[k] ??= { total: 0, na: 0 };
    byTier[k].total++;
    if (c.na) byTier[k].na++;
  }
  return byTier;
}

// cov: { cellId: { layers: { A: { A2: "pass"|"fail"|"collect"|"warn"|"skip"|"n/a"|"blocked" } } } }
export function renderCoverage(m = loadMatrix(), cov = {}) {
  const cells = expandCells(m);
  const L = m.layers.assertions;
  // cov is nested per layer: { cell: { layers: { D: { D2: "pass" } } } };
  // the layer of an assertion is its first character (D2 → D).
  const bit = (cid, a) => cov[cid]?.layers?.[a[0]]?.[a];
  const mark = (v) =>
    v === "pass" ? "✅" : v === "fail" ? "❌" : v === "collect" ? "🔵" :
    v === "warn" ? "⚠️" : v === "n/a" ? "N/A" : v === "blocked" ? "⛔" :
    v === "skip" ? "—" : "⬜";
  const lines = [];
  lines.push("# bili gate 回归覆盖表（自动生成）");
  lines.push("");
  lines.push("> 由 `node scripts/gate/ledger/matrix.mjs coverage` 生成，勿手改。");
  lines.push("> 格 = 运行格 5 元组 (宿主, 入站wire, 出站wire, 场景, 配置)。图例: ✅ 通过 🔵 只记录 ⬜ 未跑 ❌ 红 ⛔ ENV-BLOCKED N/A 不适用。");
  lines.push("> Ⓢ = 最近一次是 Tier-1 stub 判定（canned 上游，只点机制位；模型行为位 D3/D6/G1/G2 不参与）。");
  lines.push("");
  let mainRun = 0, mainTotal = 0;
  lines.push("## 主流宿主（每宿主一节）");
  for (const host of m.axes.hosts.filter((h) => h.tier === "main")) {
    const hc = cells.filter((c) => c.host === host.id && !c.na);
    mainTotal += hc.length;
    lines.push("");
    lines.push(`### ${host.id}（${doorsFor(host).length} 门 × ${m.axes.egressWires.length} 出站 × 7 场景 × 2 配置，有效 ${hc.length} 格）`);
    lines.push("");
    lines.push("| 格 ID | 层 | 覆盖 |");
    lines.push("|---|---|---|");
    for (const c of hc) {
      const layerIds = layersForCell(c, m);
      const modeMark = cov[c.id]?.lastMode === "stub" ? " Ⓢ" : "";
      mainRun++;
      for (const a of layerIds) {
        const v = bit(c.id, a);
        lines.push(`| ${c.id}${modeMark} | ${a} (${L[a]?.desc?.slice(0, 24) ?? ""}) | ${mark(v)} |`);
      }
    }
  }
  const extCells = cells.filter((c) => c.tier !== "main" && !c.na);
  lines.push("");
  lines.push(`## 扩展宿主（${extCells.length} 格，S0+S4 × 4 出站 × 2 配置）`);
  lines.push("");
  lines.push("| 宿主 | 格数 | 已点亮断言数 |");
  lines.push("|---|---|---|");
  for (const host of m.axes.hosts.filter((h) => h.tier !== "main")) {
    const hc = extCells.filter((c) => c.host === host.id);
    const lit = hc.reduce((n, c) => n + layersForCell(c, m).filter((a) => bit(c.id, a) === "pass").length, 0);
    lines.push(`| ${host.id} (${host.tier}) | ${hc.length} | ${lit} |`);
  }
  // Count only the assertion bits each cell actually carries (verdicts may
  // carry extra skip bits outside the cell's layer list — informative, not
  // part of the coverage denominator).
  let lit = 0, all = 0;
  for (const c of cells.filter((c) => !c.na)) {
    for (const a of layersForCell(c, m)) {
      const v = bit(c.id, a);
      if (v === undefined) continue;
      all++;
      if (v === "pass") lit++;
    }
  }
  lines.push("");
  lines.push(`**格级点亮: ${lit}/${all} 已跑断言位**（全矩阵有效格 ${cells.filter((c) => !c.na).length}：主流 ${mainTotal} + 扩展 ${extCells.length}）。`);
  return lines.join("\n") + "\n";
}

// -------------------------------------------------------------------- CLI ---

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const m = loadMatrix();
  if (cmd === "expand") {
    const cells = expandCells(m);
    if (rest.includes("--json")) console.log(JSON.stringify(cells, null, 1));
    else for (const c of cells) console.log(`${c.id}${c.na ? `\tNA(${c.na})` : ""}`);
  } else if (cmd === "count") {
    console.log(JSON.stringify(counts(), null, 2));
  } else if (cmd === "layers") {
    const id = rest[0];
    const c = expandCells(m).find((x) => x.id === id);
    if (!c) { console.error(`no cell ${id}`); process.exit(2); }
    console.log(layersForCell(c, m).join("\n"));
  } else if (cmd === "coverage") {
    const i = rest.indexOf("--cov");
    const cov = i > -1 ? JSON.parse(fs.readFileSync(rest[i + 1], "utf8")) : (fs.existsSync(path.join(REPORTS_DIR, "cov.json")) ? JSON.parse(fs.readFileSync(path.join(REPORTS_DIR, "cov.json"), "utf8")) : {});
    console.log(renderCoverage(m, cov));
  } else {
    console.error("usage: matrix.mjs expand [--json] | count | layers <cellId> | coverage [--cov f]");
    process.exit(2);
  }
}
