#!/usr/bin/env node
// run.mjs — billion-context benchmark 入口。
//
// 用法:
//   node run.mjs --task tasks/smoke --arm both
//   node run.mjs --task tasks/mincraft --arm bc --runs 3
//
// 选项:
//   --task <dir|id>   任务目录(含 task.json)或 tasks/ 下的 id
//   --arm <full|bc|both>  跑哪臂(默认 both)
//   --runs <N>        每臂重复次数(默认 1;多次取均值/众数看稳定性)
//   --model <id>      模型(默认读 .env BENCH_MODEL)
//   --endpoint <url>  模型端点(默认读 .env BENCH_MODEL_ENDPOINT)
//   --opencode <bin>  opencode 二进制(默认 BENCH_OPENCODE_BIN)
//   --bili <bin>      bili 二进制(默认 BENCH_BILI_BIN)
//   --out <dir>       结果根目录(默认 results/)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runArm } from "./lib/runner.mjs";
import { compare } from "./lib/report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- 读 .env(简单解析,不引依赖)---
function loadEnv() {
  const p = path.join(__dirname, ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}
loadEnv();

// --- 解析 argv ---
function parseArgs(argv) {
  const a = { arm: "both", runs: 1 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    switch (k) {
      case "--task": a.task = v; i++; break;
      case "--arm": a.arm = v; i++; break;
      case "--runs": a.runs = Number(v); i++; break;
      case "--model": a.model = v; i++; break;
      case "--endpoint": a.endpoint = v; i++; break;
      case "--opencode": a.opencode = v; i++; break;
      case "--bili": a.bili = v; i++; break;
      case "--out": a.out = v; i++; break;
      case "--timeout": a.timeout = Number(v); i++; break;
      default: break;
    }
  }
  return a;
}

const args = parseArgs(process.argv.slice(2));
if (!args.task) {
  console.error("用法: node run.mjs --task <dir|id> [--arm full|bc|both] [--runs N] ...");
  process.exit(2);
}

// 任务目录解析
const taskDir = fs.existsSync(args.task) && fs.statSync(args.task).isDirectory()
  ? path.resolve(args.task)
  : path.join(__dirname, "tasks", args.task);
const taskFile = path.join(taskDir, "task.json");
if (!fs.existsSync(taskFile)) {
  console.error(`找不到 task.json: ${taskFile}`);
  process.exit(2);
}
const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
task.id = task.id || path.basename(taskDir);
// promptFile:prompt 来自任务目录下的文件(长规格避免 JSON 转义;PROMPT.md 即公开题面)
if (task.promptFile) task.prompt = fs.readFileSync(path.join(taskDir, task.promptFile), "utf8");
// grader.cmd 占位符 __TASK_DIR__ → 实际任务目录(宿主/容器可移植)
if (task.grader && Array.isArray(task.grader.cmd)) {
  task.grader.cmd = task.grader.cmd.map((p) => String(p).replaceAll("__TASK_DIR__", taskDir));
}

const model = args.model || process.env.BENCH_MODEL || "qwen4-35b-a3b";
const modelEndpoint = args.endpoint || process.env.BENCH_MODEL_ENDPOINT || "http://127.0.0.1:8399";
const opencodeBin = args.opencode || process.env.BENCH_OPENCODE_BIN || "opencode";
const biliBin = args.bili || process.env.BENCH_BILI_BIN || "bili";
const outRoot = path.resolve(args.out || path.join(__dirname, "results"));
const arms = args.arm === "both" ? ["full", "bc"] : [args.arm];

console.log(`任务: ${task.id}  臂: ${arms.join(",")}  模型: ${model} @ ${modelEndpoint}  runs=${args.runs}`);

const allMetrics = [];
for (const arm of arms) {
  for (let r = 1; r <= args.runs; r++) {
    const runDir = path.join(outRoot, task.id, arm, `run${r}-${Date.now()}`);
    console.log(`\n===== ${task.id} / ${arm} / run${r} → ${runDir} =====`);
    try {
      const m = await runArm({
        task, arm, model, modelEndpoint, opencodeBin, biliBin,
        outDir: runDir, timeoutMs: args.timeout,
      });
      allMetrics.push(m);
    } catch (e) {
      console.error(`  失败: ${e.message}`);
      allMetrics.push({ task: task.id, arm, error: e.message, runDir });
    }
  }
}

// 汇总报告
fs.mkdirSync(outRoot, { recursive: true });
const reportFile = path.join(outRoot, task.id, "report.json");
fs.writeFileSync(reportFile, JSON.stringify({ task: task.id, model, modelEndpoint, arms, runs: args.runs, results: allMetrics }, null, 2));
console.log(`\n报告: ${reportFile}`);
try {
  const { text } = compare(allMetrics);
  console.log("\n" + text);
  fs.writeFileSync(path.join(outRoot, task.id, "report.md"), text);
} catch (e) {
  console.error(`报告生成失败: ${e.message}`);
}