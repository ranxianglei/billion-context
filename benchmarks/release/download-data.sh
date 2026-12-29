#!/bin/bash
# download-data.sh — 拉取发版 benchmark 的数据集(HuggingFace)+ 转成 runner 能读的 JSON
#
# 两套数据(发版默认跑量 ≈ LME 500 + MAB 32 例 × 16 题):
#   ① LongMemEval-S (LME)   500 题   记忆问答     HF: xiaowu0162/longmemeval-cleaned
#   ② MemoryAgentBench (MAB) 多任务   记忆问答     HF: ai-hyz/MemoryAgentBench
#   (③ ContextBench 已弃用——patch 相似度指标无区分度;run-cb.mjs/convert-cb.mjs 保留作历史记录,数据不再下载)
#
# 用法:
#   ./download-data.sh                    # 默认从 huggingface.co 拉
#   HF_ENDPOINT=https://hf-mirror.com ./download-data.sh   # 国内走镜像
#   HTTPS_PROXY=http://你的代理:端口 ./download-data.sh      # 走代理(curl 自动读 env)
#
# 幂等:已存在且非空的文件跳过;大文件断点续传(curl -C -)。
set -euo pipefail
cd "$(dirname "$0")"

HF_ENDPOINT="${HF_ENDPOINT:-https://huggingface.co}"

fetch() {  # fetch <repo> <repo内路径> <本地目标>
  local repo="$1" rpath="$2" dest="$3"
  if [ -f "$dest" ] && [ -s "$dest" ]; then echo "  ✓ 已存在,跳过: $dest"; return 0; fi
  mkdir -p "$(dirname "$dest")"
  local url="$HF_ENDPOINT/datasets/$repo/resolve/main/$rpath"
  echo "  ↓ $repo/$rpath"
  echo "    → $dest"
  curl -fL --retry 3 --retry-delay 2 -C - -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
  echo "    ✓ $(du -h "$dest" | cut -f1)"
}

echo "=== ① LongMemEval-S(LME,500 题记忆问答)==="
fetch xiaowu0162/longmemeval-cleaned longmemeval_s_cleaned.json tasks/memory-1500/data/longmemeval_s_cleaned.json

echo "=== ② MemoryAgentBench(MAB,记忆问答多任务)==="
for t in Accurate_Retrieval Conflict_Resolution Long_Range_Understanding Test_Time_Learning; do
  fetch ai-hyz/MemoryAgentBench "data/$t-00000-of-00001.parquet" "tasks/memory-agentbench/data/$t.parquet"
done
fetch ai-hyz/MemoryAgentBench entity2id.json tasks/memory-agentbench/data/entity2id.json

echo "=== ③ parquet → JSON 转换(runner 读 JSON,镜像内无 hyparquet 故宿主转)==="
if [ ! -d node_modules/hyparquet ]; then echo "  安装 hyparquet..."; npm install hyparquet >/dev/null 2>&1; fi
node tasks/memory-agentbench/convert-mab.mjs

echo ""
echo "=== 数据就绪。下一步:./benchmark/run-all.sh(或 docker run --rm --network host ...)==="
