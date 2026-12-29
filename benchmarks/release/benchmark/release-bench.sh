#!/usr/bin/env bash
# release-bench.sh — 发版前三方测评 benchmark(SOP 入口)。
#
# 定位:billion-context 每次发版前跑这个 → 得到该版本的归档报告 + LATEST.md 历史记录。
# 与 gate(功能回归)互补:gate 测「功能对不对」,benchmark 测「记忆能力涨跌」。
# 日常调参/单数据集跑法见 benchmark/README.md;本脚本只做发版 SOP 封装。
#
# 用法:
#   ./release-bench.sh                          # 镜像钉住版本, LME-500 + MAB-500, 双臂, 端点 :8399
#   ./release-bench.sh --bili-version 0.1.220   # 测候选版本(重建镜像, 版本打进镜像 label)
#   ./release-bench.sh --n 500 --shards 4       # 题数 / 并行分片
#   ./release-bench.sh --label v0.1.220-rc1     # 归档名(默认 <版本>-<日期>)
#   ./release-bench.sh --no-build               # 不重建镜像, 直接用现有 bilibentmark
#   ./release-bench.sh --datasets lme           # 只跑指定数据集
#
# 产物:
#   results/runs/<label>/{lme-500,mab-500}/     本次原始结果(按版本隔离, 同 label 重跑=续跑)
#   results/releases/<label>/report.{md,html}   归档报告 + summary.json + meta.json
#   results/releases/LATEST.md                  历史记录(最新在上, 含与上次的指标差值)
#
# 为什么按 label 隔离 results/runs/<label>:resume 机制会跳过已有 metrics.json 的题,
# 若跨版本共用目录, 旧版本的题会被跳过 → 报告混版。隔离后每个版本都是干净全量。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"

ENDPOINT="${BENCH_MODEL_ENDPOINT:-http://127.0.0.1:8399}"
MODEL="${BENCH_MODEL:-qwen4-35b-a3b}"
N="${BENCH_N:-500}"
SHARDS="${BENCH_SHARDS:-1}"
DATASETS="${BENCH_DATASETS:-lme,mab}"
LABEL=""
BILI_VERSION=""
NO_BUILD=0

while [ $# -gt 0 ]; do
  case "$1" in
    --endpoint) ENDPOINT="$2"; shift 2;;
    --model) MODEL="$2"; shift 2;;
    --n) N="$2"; shift 2;;
    --shards) SHARDS="$2"; shift 2;;
    --datasets) DATASETS="$2"; shift 2;;
    --label) LABEL="$2"; shift 2;;
    --bili-version) BILI_VERSION="$2"; shift 2;;
    --no-build) NO_BUILD=1; shift;;
    *) echo "未知参数: $1(支持 --endpoint/--model/--n/--shards/--datasets/--label/--bili-version/--no-build)"; exit 2;;
  esac
done

# 未指定 --bili-version 时,默认取仓库 package.json 的版本(在 billion-context 仓库内运行时)。
# 防「忘传版本 → 静默构建 Dockerfile 里钉的旧默认版」陷阱。找不到则留空(用 Dockerfile 默认,下面会警告)。
if [ -z "$BILI_VERSION" ]; then
  d="$ROOT"; repo_ver=""
  for _ in 1 2 3 4; do
    if [ -f "$d/package.json" ]; then
      repo_ver="$(node -p 'try{JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version||""}catch(e){""}' "$d/package.json" 2>/dev/null || true)"
      [ -n "$repo_ver" ] && break
    fi
    d="$(dirname "$d")"
  done
  if [ -n "$repo_ver" ]; then
    BILI_VERSION="$repo_ver"
    echo "未指定 --bili-version,读取仓库 package.json 版本: $BILI_VERSION"
  fi
fi

# ---------- 0. 端点健康检查 ----------
echo "==== [0/5] 检查模型端点 $ENDPOINT ===="
if ! curl -sf --max-time 10 "$ENDPOINT/v1/models" >/dev/null; then
  echo "错误:端点 $ENDPOINT 不健康(/v1/models 无响应)。先起模型服务,或 --endpoint 指到正确端点。"
  exit 1
fi
echo "端点 OK"

# ---------- 1. 镜像 ----------
echo "==== [1/5] 准备镜像 bilibentmark ===="
if [ "$NO_BUILD" = "0" ]; then
  ( cd "$ROOT" && docker build -t bilibentmark \
      ${BILI_VERSION:+--build-arg BILI_VERSION=$BILI_VERSION} \
      ${APT_MIRROR:+--build-arg APT_MIRROR=$APT_MIRROR} \
      ${NPM_REGISTRY:+--build-arg NPM_REGISTRY=$NPM_REGISTRY} . )
else
  docker image inspect bilibentmark >/dev/null 2>&1 || { echo "错误:--no-build 但镜像 bilibentmark 不存在"; exit 1; }
fi
BILI_VER_ACTUAL="$(docker inspect bilibentmark --format '{{index .Config.Labels "bili.version"}}' 2>/dev/null || true)"
[ -n "$BILI_VER_ACTUAL" ] && [ "$BILI_VER_ACTUAL" != "<no value>" ] || BILI_VER_ACTUAL="unknown"
if [ -n "$BILI_VERSION" ] && [ "$BILI_VERSION" != "$BILI_VER_ACTUAL" ]; then
  echo "⚠️ 期望版本 $BILI_VERSION ≠ 镜像 label $BILI_VER_ACTUAL:本次实际测的是镜像 label 的版本(--no-build 用了旧镜像,或构建未传 --build-arg BILI_VERSION)。"
fi
IMAGE_ID="$(docker inspect bilibentmark --format '{{.Id}}' | cut -c8-27)"
echo "billion-context 版本(镜像 label): $BILI_VER_ACTUAL  image=$IMAGE_ID"

# ---------- 2. 归档标签 ----------
if [ -z "$LABEL" ]; then
  SAFE_VER="$(printf '%s' "$BILI_VER_ACTUAL" | tr -c 'A-Za-z0-9._-' '-')"   # printf 免尾换行被 tr -c 转成 '-'(旧版 LABEL 出现双横线)
  LABEL="${SAFE_VER}-$(date +%Y%m%d)"
fi
OUT="$ROOT/results/runs/$LABEL"
REL="$ROOT/results/releases/$LABEL"
echo "==== [2/5] 本次标签: $LABEL ===="
echo "原始结果: $OUT"
echo "归档报告: $REL"

# ---------- 3. 跑 benchmark ----------
echo "==== [3/5] 跑 benchmark(datasets=$DATASETS n=$N shards=$SHARDS)===="
BENCH_OUTROOT="$OUT" "$HERE/run-all.sh" --use-docker \
  --endpoint "$ENDPOINT" --model "$MODEL" --n "$N" --shards "$SHARDS" --datasets "$DATASETS"

# ---------- 4. 归档 ----------
echo "==== [4/5] 归档报告 ===="
mkdir -p "$REL"
cp "$OUT/UNIFIED/report.md" "$OUT/UNIFIED/report.html" "$OUT/UNIFIED/summary.json" "$REL/"
META="$REL/meta.json"
node -e '
  const fs = require("fs");
  const [metaPath, label, timestamp, biliVersion, imageId, model, endpoint, n, shards, datasets] = process.argv.slice(1);
  fs.writeFileSync(metaPath, JSON.stringify({
    label, timestamp,
    bili_version: biliVersion, image_id: imageId, model, endpoint,
    n: Number(n), shards: Number(shards), datasets,
  }, null, 2) + "\n");
' "$META" "$LABEL" "$(date -u +%FT%TZ)" "$BILI_VER_ACTUAL" "$IMAGE_ID" "$MODEL" "$ENDPOINT" "$N" "$SHARDS" "$DATASETS"
echo "已归档: $REL/{report.md,report.html,summary.json,meta.json}"

# ---------- 5. LATEST.md 历史记录(含与上次差值)----------
echo "==== [5/5] 更新 results/releases/LATEST.md ===="
LATEST="$ROOT/results/releases/LATEST.md"
PREV_LABEL=""
[ -f "$ROOT/results/releases/.last" ] && PREV_LABEL="$(cat "$ROOT/results/releases/.last")"

# 从 summary.json 提取关键指标行
pick() { node -e '
  const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const ds = s.datasets.find(d => d.ds === process.argv[2]);
  if (!ds || !ds.ran) { console.log("—"); process.exit(0); }
  const arm = ds[process.argv[3]];
  if (!arm || arm.accuracy === null) { console.log("—"); process.exit(0); }
  console.log(`${arm.accuracy}% (${arm.correct}/${arm.scored})`);
' "$1" "$2" "$3"; }

DIFF_NOTE=""
if [ -n "$PREV_LABEL" ] && [ -f "$ROOT/results/releases/$PREV_LABEL/summary.json" ] && [ -f "$OUT/UNIFIED/summary.json" ]; then
  PREV_META="$ROOT/results/releases/$PREV_LABEL/meta.json"
  DIFF_NOTE="$(node -e '
    const fs = require("fs");
    const cur = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const prev = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    let pm = null;
    try { pm = JSON.parse(fs.readFileSync(process.argv[3], "utf8")); } catch {}
    let cm = null;
    try { cm = JSON.parse(fs.readFileSync(process.argv[4], "utf8")); } catch {}
    const lines = [];
    // 可比性检查:n/model/endpoint 不一致时差值仅供参考
    if (pm && cm) {
      const diffs = [];
      if (pm.n !== cm.n) diffs.push(`n ${pm.n}→${cm.n}`);
      if (pm.model !== cm.model) diffs.push(`model ${pm.model}→${cm.model}`);
      if (pm.endpoint !== cm.endpoint) diffs.push(`endpoint 变化`);
      if (diffs.length) lines.push(`⚠️ 与上次参数不同(${diffs.join(", ")}),差值仅供参考`);
    }
    for (const key of ["lme", "mab"]) {
      for (const arm of ["full", "bc"]) {
        const c = cur.datasets.find(d => d.ds === key && d.ran)?.[arm];
        const p = prev.datasets.find(d => d.ds === key && d.ran)?.[arm];
        if (!c || !p || c.accuracy === null || p.accuracy === null) continue;
        const d = +(c.accuracy - p.accuracy).toFixed(1);
        if (d === 0) lines.push(`${key}/${arm}: 持平 ${c.accuracy}%`);
        else lines.push(`${key}/${arm}: ${d > 0 ? "+" : ""}${d} 分(${p.accuracy}% → ${c.accuracy}%)`);
      }
    }
    console.log(lines.length ? lines.join(";") : "(无可对比指标)");
  ' "$OUT/UNIFIED/summary.json" "$ROOT/results/releases/$PREV_LABEL/summary.json" "$PREV_META" "$REL/meta.json" 2>/dev/null || echo "(差值计算失败)")"
fi

if [ -n "$PREV_LABEL" ]; then
  DIFF_LINE="- 与上次($PREV_LABEL)差值: ${DIFF_NOTE:-(无可对比指标)}"
else
  DIFF_LINE="- 与上次差值: 无(首次记录)"
fi

ENTRY="## $LABEL($(date +%F' '%T%z))

- billion-context: **$BILI_VER_ACTUAL**(image $IMAGE_ID)
- 模型: $MODEL @ $ENDPOINT
- 规模: n=$N shards=$SHARDS datasets=$DATASETS
- LME full: $(pick "$OUT/UNIFIED/summary.json" lme full) | LME bc: $(pick "$OUT/UNIFIED/summary.json" lme bc)
- MAB full: $(pick "$OUT/UNIFIED/summary.json" mab full) | MAB bc: $(pick "$OUT/UNIFIED/summary.json" mab bc)
$DIFF_LINE
- 报告: results/releases/$LABEL/report.md

"
if [ ! -f "$LATEST" ]; then
  printf '# billion-context 发版 benchmark 历史记录\n\n(最新在上)\n\n' > "$LATEST"
fi
TMP="$(mktemp)"
{ head -3 "$LATEST"; printf '\n'; printf '%s' "$ENTRY"; tail -n +4 "$LATEST"; } > "$TMP"
mv "$TMP" "$LATEST"
echo "$LABEL" > "$ROOT/results/releases/.last"

echo ""
echo "==== 完成 ===="
echo "报告:  $REL/report.md (网页版 report.html)"
echo "历史:  $LATEST"
echo "原始:  $OUT"