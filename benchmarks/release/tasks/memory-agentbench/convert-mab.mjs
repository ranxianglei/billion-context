// convert-mab.mjs — 把 MemoryAgentBench parquet 转 JSON,供 run-mab.mjs 用(镜像无 hyparquet,转换在宿主做)
// 映射:parquet {context,questions,answers,metadata{...keypoints,qa_pair_ids,source}} → JSON {context,questions,answers,keypoints,qa_pair_ids,source}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { asyncBufferFromFile, parquetReadObjects } from "../../node_modules/hyparquet/src/node.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TASKS = ["Accurate_Retrieval", "Conflict_Resolution", "Long_Range_Understanding", "Test_Time_Learning"];

for (const task of TASKS) {
  const parquetPath = join(__dirname, "data", `${task}.parquet`);
  if (!existsSync(parquetPath)) { console.error(`找不到 parquet(先跑 download-data.sh):${parquetPath}`); process.exit(1); }
  const rows = await parquetReadObjects({ file: await asyncBufferFromFile(parquetPath) });
  const out = rows.map((r) => {
    const md = r.metadata || {};
    return {
      context: r.context,
      questions: r.questions,
      answers: r.answers,
      keypoints: md.keypoints,
      qa_pair_ids: md.qa_pair_ids,
      source: md.source,
    };
  });
  const outPath = join(__dirname, "data", `${task}.json`);
  writeFileSync(outPath, JSON.stringify(out, null, 1));
  console.log(`${task}: ${out.length} 例 → ${outPath}(${(readFileSync(outPath).length / 1048576).toFixed(1)}MB)`);
}
console.log("MAB 转换完成。");