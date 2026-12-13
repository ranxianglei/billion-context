#!/usr/bin/env bash
# run-all.sh — 一键跑 benchmark(LME-500 + MAB;CB 已弃用——patch 相似度指标无区分度)+ 出统一报告
#
# 用法:
#   ./run-all.sh                          # 默认:LME+MAB 全跑,端点 :8399,各 1 分片
#   ./run-all.sh --endpoint http://IP:PORT --n 500 --shards 4
#   ./run-all.sh --datasets lme,mab       # 只跑指定数据集
#
# 设计:每套数据集独立 runner(run-lme/run-mab.mjs),支持 --shard 分片并行 + resume 续跑。
#   分片并行时各分片按分片号确定性分配 zone 端口基(19400+k*100)——bc 臂的 proxy 撞端口会
#   降级直连、静默退化成 full 臂,A/B 失效,所以必须每分片唯一(宿主/docker 一致)。
#   跑完调 gen-report.mjs 汇总出统一报告(UNIFIED/report.md + report.html + summary.json)。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"

ENDPOINT="${BENCH_MODEL_ENDPOINT:-${BENCH_ENDPOINT:-http://127.0.0.1:8399}}"
MODEL="${BENCH_MODEL:-qwen4-35b-a3b}"
N="${BENCH_N:-500}"
SHARDS="${BENCH_SHARDS:-1}"
MAXQ="${BENCH_MAXQ:-16}"
DATASETS="${BENCH_DATASETS:-lme,mab}"
OUTROOT="${BENCH_OUTROOT:-$ROOT/results}"
RUNNER="${BENCH_RUNNER:-node}"          # 或 docker run ... bilibentmark node
USE_DOCKER="${BENCH_USE_DOCKER:-0}"
TIMEOUT="${BENCH_TIMEOUT:-1800000}"     # 全局兜底超时(ms)
# 每数据集超时:MAB 是 agentic 慢题/巨型上下文,需 30min;LME 批短,10min 足够
declare -A DS_TIMEOUT=( [lme]=600000 [mab]=1800000 )
declare -A DS_OUT=( [lme]=lme-500 [mab]=mab-500 )

run_one() {  # run_one <script> <outsub> <shard_k> <shard_n>
  local script="$1" outsub="$2" k="$3" nn="$4"
  local out="$OUTROOT/$outsub"
  local timeout="${DS_TIMEOUT[$script]:-$TIMEOUT}"
  local maxq_arg=""
  if [ "$script" = "mab" ]; then maxq_arg="--maxq $MAXQ"; fi
  local zport=$((19400 + k * 100))   # 每分片唯一 zone 端口基(撞端口→bc 臂降级直连→退化成 full 臂)
  echo "==== [$script] shard $k/$nn → $out (endpoint=$ENDPOINT timeout=${timeout}ms zonePort=$zport) ===="
  if [ "$USE_DOCKER" = "1" ]; then
    docker rm -f "bench-$script-s$k" >/dev/null 2>&1 || true   # 清残留同名容器(守护重启/SIGKILL 孤儿),防 name already in use
    docker run --rm --network host \
      --name "bench-$script-s$k" \
      -v "$ROOT/run-$script.mjs:/bench/run-$script.mjs:ro" \
      -v "$ROOT/lib:/bench/lib:ro" \
      -v "$ROOT/tasks:/bench/tasks:ro" \
      -v "$OUTROOT:/bench/results" \
      -e BILI_ZONE_PORT="$zport" \
      bilibentmark node "run-$script.mjs" --n "$N" --arm both --endpoint "$ENDPOINT" --model "$MODEL" --out "results/$outsub" --shard "$k/$nn" --timeout "$timeout" $maxq_arg
  else
    ( cd "$ROOT" && BILI_ZONE_PORT="$zport" "$RUNNER" "run-$script.mjs" --n "$N" --arm both --endpoint "$ENDPOINT" --model "$MODEL" --out "$out" --shard "$k/$nn" --timeout "$timeout" $maxq_arg )
  fi
}

# 解析 --datasets / --endpoint 等简单覆盖
while [ $# -gt 0 ]; do
  case "$1" in
    --endpoint) ENDPOINT="$2"; shift 2;;
    --n) N="$2"; shift 2;;
    --shards) SHARDS="$2"; shift 2;;
    --datasets) DATASETS="$2"; shift 2;;
    --model) MODEL="$2"; shift 2;;
    --timeout) TIMEOUT="$2"; shift 2;;
    --maxq) MAXQ="$2"; shift 2;;
    --use-docker) USE_DOCKER=1; shift;;
    *) echo "错误:未知参数 $1(支持 --endpoint/--n/--shards/--datasets/--model/--timeout/--maxq/--use-docker)"; exit 2;;
  esac
done
case "$SHARDS" in ''|*[!0-9]*) echo "错误:--shards 必须是非负整数(得到 '$SHARDS')"; exit 2;; esac

mkdir -p "$OUTROOT"

# docker 模式:镜像不存在则自动构建(克隆即跑;国内可 APT_MIRROR=mirrors.tuna.tsinghua.edu.cn NPM_REGISTRY=https://registry.npmmirror.com)
if [ "$USE_DOCKER" = "1" ] && ! docker image inspect bilibentmark >/dev/null 2>&1; then
  echo "==== 镜像 bilibentmark 不存在,自动构建(首次约 3-5min,国内设 APT_MIRROR/NPM_REGISTRY 提速)===="
  ( cd "$ROOT" && docker build -t bilibentmark \
      ${APT_MIRROR:+--build-arg APT_MIRROR=$APT_MIRROR} \
      ${NPM_REGISTRY:+--build-arg NPM_REGISTRY=$NPM_REGISTRY} . ) \
    || { echo "错误:镜像构建失败。可手动 docker build -t bilibentmark . 后重跑"; exit 1; }
fi

IFS=',' read -ra DSLIST <<< "$DATASETS"
for ds in "${DSLIST[@]}"; do
  [[ -n "${DS_OUT[$ds]:-}" ]] || { echo "错误:未知数据集 '$ds'(可选:lme,mab;CB 已弃用)"; exit 2; }
done

# 数据缺失则自动下载+转换(克隆即跑;download-data.sh 幂等,已有跳过,国内可 HF_ENDPOINT=https://hf-mirror.com)
data_missing=0
for ds in "${DSLIST[@]}"; do
  case "$ds" in
    lme) [ -s "$ROOT/tasks/memory-1500/data/longmemeval_s_cleaned.json" ] || data_missing=1;;
    mab) [ -s "$ROOT/tasks/memory-agentbench/data/Accurate_Retrieval.json" ] || data_missing=1;;
  esac
done
if [ "$data_missing" = "1" ]; then
  echo "==== 数据集缺失,自动下载+转换(download-data.sh)===="
  if [ -f "$ROOT/download-data.sh" ]; then
    bash "$ROOT/download-data.sh" || echo "警告:自动下载失败,请手动 ./download-data.sh(国内:HF_ENDPOINT=https://hf-mirror.com ./download-data.sh)后重跑"
  else
    echo "警告:缺 download-data.sh,无法自动下载数据"
  fi
fi

for ds in "${DSLIST[@]}"; do
  outsub="${DS_OUT[$ds]}"
  if [ "$SHARDS" -le 1 ]; then
    run_one "$ds" "$outsub" 0 1
  else
    pids=()
    for ((k=0; k<SHARDS; k++)); do
      run_one "$ds" "$outsub" "$k" "$SHARDS" &
      pids+=($!)
    done
    for p in "${pids[@]}"; do wait "$p" || echo "警告:分片进程 $p 非零退出"; done
    # 注意:多分片时各 runner 各写一份 <数据集>/report.md(最后写者赢,可能只含本分片);
    # 权威汇总报告是 $OUTROOT/UNIFIED/report.* (gen-report 读全量磁盘 metrics)。
  fi
done

# docker 模式:容器以 root 写挂载卷 → 结果文件是 root 所有,宿主难清理。收尾 chown 回当前用户。
if [ "$USE_DOCKER" = "1" ] && [ "$(id -u)" != "0" ]; then
  echo "==== 修正结果文件属主(root → $(id -u):$(id -g))===="
  docker run --rm -v "$OUTROOT:/bench/results" bilibentmark \
    bash -c "chown -R $(id -u):$(id -g) /bench/results" 2>/dev/null \
    || echo "警告:chown 失败,results 下文件可能仍是 root 所有(不影响报告生成)"
fi

echo "==== 汇总统一报告 ===="
"$RUNNER" "$HERE/gen-report.mjs" --results "$OUTROOT" --out "$OUTROOT/UNIFIED"
echo "==== 完成。报告:$OUTROOT/UNIFIED/report.md (+ report.html + summary.json) ===="
