#!/usr/bin/env node
// tasks/mincraft-pro/grade.mjs — mincraft-pro(基本复刻原版 MC)判分器(harness 的 command grader)。
//
// 在 agent workspace 跑(runner.mjs 以 cwd=workspace 调起):
//   核心分:编 agent 的 src/mincraftpro/*.java + tests/MiniMCProGrader.java → 跑 MiniMCProGrader
//          → {score,passed,total,details}(9 系统 ~78 断言,部分得分=passed/total)。
//   编译失败/无源码 → score 0(记 compile_error)。
//
// 路径:tests/ 相对本文件(__dirname)定位;agent 代码在 cwd/src 下找。
// 输出:stdout 一行 JSON { score, passed, total, details }。
// 注:视觉附加分(渲染器)对 pro 版暂缓——mincraftpro.World 契约不同,后续单独加。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TASK_DIR = __dirname;
const WS = process.cwd(); // agent workspace
const GRADER = path.join(TASK_DIR, "tests", "MiniMCProGrader.java");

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcprograde-"));
const sources = findAgentSources();
let result;

if (sources.length === 0) {
  result = { score: 0, passed: 0, total: 0, details: [{ feature: "compile", assertion: "has_sources", passed: false, msg: "workspace/src 下没有 .java(agent 没写代码?)" }] };
} else {
  const coreOut = path.join(tmp, "core");
  fs.mkdirSync(coreOut, { recursive: true });
  const javac = spawnSync("javac", ["-encoding", "UTF-8", "-d", coreOut, ...sources, GRADER], { encoding: "utf8", timeout: 300000 });
  if (javac.status !== 0) {
    result = { score: 0, passed: 0, total: 0, details: [{ feature: "compile", assertion: "javac", passed: false, msg: "编译失败(核心分=0):\n" + String(javac.stderr || "").slice(-2500) }] };
  } else {
    const run = spawnSync("java", ["-Dfile.encoding=UTF-8", "-cp", coreOut, "MiniMCProGrader"], { encoding: "utf8", timeout: 300000 });
    try {
      result = JSON.parse(run.stdout || "{}");
      if (typeof result.score !== "number") throw new Error("no score field");
    } catch {
      result = { score: 0, passed: 0, total: 0, details: [{ feature: "run", assertion: "json", passed: false, msg: "测试输出非 JSON:\n" + String((run.stdout || "") + (run.stderr || "")).slice(-2500) }] };
    }
  }
}

// ===== 视觉附加分(不进核心总分):确定性渲染器把 agent 的世界渲染成 PNG,供 VLM 美观/可用性配对评分 =====
// 渲染器判分器侧提供(public),固定 seed=12345 → 同世界同图(确定性)。渲染失败只记 visual.error,不影响核心分。
let visual = { skipped: true };
if (sources.length > 0) {
  const RENDERER = path.join(TASK_DIR, "renderer", "VoxelRendererPro.java");
  const visOut = path.join(tmp, "vis");
  fs.mkdirSync(visOut, { recursive: true });
  const pngPath = process.env.BENCH_RENDER_OUT || path.join(WS, "mincraft-pro-render.png");
  const seed = 12345;
  const javacVis = spawnSync("javac", ["-encoding", "UTF-8", "-d", visOut, ...sources, RENDERER], { encoding: "utf8", timeout: 300000 });
  if (javacVis.status !== 0) {
    visual = { error: "renderer 编译失败: " + String(javacVis.stderr || "").slice(-800) };
  } else {
    const runVis = spawnSync("java", ["-Dfile.encoding=UTF-8", "-cp", visOut, "VoxelRendererPro", String(seed), pngPath, "4", "4"], { encoding: "utf8", timeout: 300000 });
    if (runVis.status !== 0) {
      visual = { error: "renderer 运行失败: " + String((runVis.stdout || "") + (runVis.stderr || "")).slice(-800) };
    } else {
      let meta = {};
      try { meta = JSON.parse(runVis.stdout || "{}"); } catch { /* ignore */ }
      visual = { png: pngPath, seed, world: meta.world || "64x64x64", bytes: fs.existsSync(pngPath) ? fs.statSync(pngPath).size : 0 };
    }
  }
}
result.visual = visual;

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
process.stdout.write(JSON.stringify(result));