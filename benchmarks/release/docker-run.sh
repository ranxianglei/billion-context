#!/usr/bin/env bash
# 在容器内跑指定任务的 A/B(模型在宿主,--network host 让容器摸到 127.0.0.1:8399)。
# 用法: ./docker-run.sh [task] [arm] [runs]
#   task  默认 mincraft
#   arm   full | bc | both(默认 both)
#   runs  每臂次数(默认 1)
# 例:  ./docker-run.sh mincraft both 1
#       ./docker-run.sh smoke both 1
set -euo pipefail

TASK="${1:-mincraft}"
ARMS="${2:-both}"
RUNS="${3:-1}"
IMAGE="${IMAGE:-bilibentmark}"
ENDPOINT="${BENCH_MODEL_ENDPOINT:-http://127.0.0.1:8399}"
MODEL="${BENCH_MODEL:-qwen4-35b-a3b}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo ">> docker run: task=$TASK arm=$ARMS runs=$RUNS image=$IMAGE endpoint=$ENDPOINT model=$MODEL"

# 容器以 root 跑(写挂载卷→文件 root 所有),结束后 chown 回宿主用户,保证宿主可管理 results。
# 保留 run.mjs 退出码(chown 失败不影响)。
exec docker run --rm --network host \
  -e BENCH_MODEL_ENDPOINT="$ENDPOINT" \
  -e BENCH_MODEL="$MODEL" \
  -e BENCH_CHOWN_UID="$(id -u)" \
  -e BENCH_CHOWN_GID="$(id -g)" \
  -v "$HERE/results:/bench/results" \
  "$IMAGE" bash -c 'node run.mjs --task "$0" --arm "$1" --runs "$2"; rc=$?; chown -R "${BENCH_CHOWN_UID:-0}:${BENCH_CHOWN_GID:-0}" /bench/results 2>/dev/null || true; exit $rc' \
  "$TASK" "$ARMS" "$RUNS"