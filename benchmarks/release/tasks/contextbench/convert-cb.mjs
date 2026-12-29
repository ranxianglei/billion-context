// convert-cb.mjs — 把 ContextBench(SWE-bench Verified)parquet 转 JSON,供 run-cb.mjs 用(Docker 镜像无 hyparquet)
// 用法:node convert-cb.mjs  (在 tasks/contextbench/ 下跑,或指定路径)
import { writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { asyncBufferFromFile, parquetReadObjects } from "../../node_modules/hyparquet/src/node.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const parquetPath = join(__dirname, "data", "contextbench_verified.parquet");
const outPath = join(__dirname, "data", "contextbench_verified.json");

if (!existsSync(parquetPath)) { console.error("找不到 parquet:", parquetPath); process.exit(1); }

const rows = await parquetReadObjects({ file: await asyncBufferFromFile(parquetPath) });
console.log("读 parquet 行数:", rows.length);

// 精简字段:保留评测所需,丢弃冗余
const out = rows.map((r) => ({
  instance_id: r.instance_id,
  repo: r.repo,
  language: r.language,
  base_commit: r.base_commit,
  problem_statement: r.problem_statement,
  gold_context: r.gold_context,      // JSON 字符串(相关代码段)
  patch: r.patch,                    // gold 解 diff
  test_patch: r.test_patch,          // 测试 diff
  f2p: r.f2p,                        // fail-to-pass 测试
  p2p: r.p2p,                        // pass-to-pass 测试
  source: r.source,
}));

writeFileSync(outPath, JSON.stringify(out, null, 1));
console.log(`写 ${outPath}(${out.length} 行,${(readFileSync(outPath).length / 1048576).toFixed(1)}MB)`);
// 语言分布
const lang = {};
for (const r of out) lang[r.language] = (lang[r.language] || 0) + 1;
console.log("语言分布:", JSON.stringify(lang));