#!/usr/bin/env node
// tasks/mincraft/grade.mjs — mincraft 判分器(harness 的 command grader)。
//
// 在 agent workspace 跑(runner.mjs 以 cwd=workspace 调起):
//   核心分:编 agent 的 src/mincraft/*.java + tests/MiniMCGrader.java → 跑 MiniMCGrader → {score,passed,total,details}
//   视觉附加分(不进核心总分):编 renderer/VoxelRenderer.java 渲染确定性等轴测 PNG(可选;失败 visual.error)
//
// 路径:tests/ 与 renderer/ 相对本文件(__dirname)定位;agent 代码在 cwd/src 下找。
// 输出:stdout 一行 JSON { score, passed, total, details, visual }。编译失败→score 0(记 compile_error)。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TASK_DIR = __dirname;
const WS = process.cwd(); // agent workspace
const GRADER = path.join(TASK_DIR, "tests", "MiniMCGrader.java");
const RENDERER = path.join(TASK_DIR, "renderer", "VoxelRenderer.java");

function findAgentSources() {
  const root = path.join(WS, "src");
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".java")) out.push(p);
    }
  };
  walk(root);
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcgrade-"));
const sources = findAgentSources();
let result;

if (sources.length === 0) {
  result = { score: 0, passed: 0, total: 0, details: [{ feature: "compile", assertion: "has_sources", passed: false, msg: "workspace/src 下没有 .java(agent 没写代码?)" }] };
} else {
  const coreOut = path.join(tmp, "core");
  fs.mkdirSync(coreOut, { recursive: true });
  const javac = spawnSync("javac", ["-encoding", "UTF-8", "-d", coreOut, ...sources, GRADER], { encoding: "utf8", timeout: 180000 });
  if (javac.status !== 0) {
    result = { score: 0, passed: 0, total: 0, details: [{ feature: "compile", assertion: "javac", passed: false, msg: "编译失败(核心分=0):\n" + String(javac.stderr || "").slice(-1800) }] };
  } else {
    const run = spawnSync("java", ["-Dfile.encoding=UTF-8", "-cp", coreOut, "MiniMCGrader"], { encoding: "utf8", timeout: 180000 });
    try {
      result = JSON.parse(run.stdout || "{}");
      if (typeof result.score !== "number") throw new Error("no score field");
    } catch {
      result = { score: 0, passed: 0, total: 0, details: [{ feature: "run", assertion: "json", passed: false, msg: "测试输出非 JSON:\n" + String((run.stdout || "") + (run.stderr || "")).slice(-1800) }] };
    }
  }
}

// 视觉附加分(可选,不进核心总分):确定性渲染 PNG。BENCH_RENDER_OUT 指定落盘路径(默认 workspace/mincraft-render.png)。
let visual = null;
try {
  const visOut = path.join(tmp, "vis");
  fs.mkdirSync(visOut, { recursive: true });
  const vc = spawnSync("javac", ["-encoding", "UTF-8", "-d", visOut, ...sources, RENDERER], { encoding: "utf8", timeout: 180000 });
  if (vc.status !== 0) {
    visual = { error: "renderer 编译失败:" + String(vc.stderr || "").slice(-500) };
  } else {
    const pngPath = process.env.BENCH_RENDER_OUT || path.join(WS, "mincraft-render.png");
    const seed = Number(process.env.BENCH_RENDER_SEED || 12345);
    fs.mkdirSync(path.dirname(pngPath), { recursive: true });
    const vr = spawnSync("java", ["-cp", visOut, "VoxelRenderer", String(seed), pngPath], { encoding: "utf8", timeout: 180000 });
    if (vr.status === 0 && fs.existsSync(pngPath)) {
      visual = { png: pngPath, seed, bytes: fs.statSync(pngPath).size };
    } else {
      visual = { error: "渲染失败:" + String(vr.stderr || vr.stdout || "").slice(-500) };
    }
  }
} catch (e) {
  visual = { error: String(e).slice(-500) };
}
result.visual = visual;

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
process.stdout.write(JSON.stringify(result));