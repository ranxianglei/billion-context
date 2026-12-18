#!/usr/bin/env bash
# publish-report.sh — 把一次 benchmark 跑批的报告存档进 reports/ 并(可选)开一个存档 PR。
#
# 定位:对标 gate 的「跑完把报告提交入库」。release-bench.sh 跑完产出 results/releases/<label>/,
# 本脚本把它提炼进仓库的 benchmarks/release/reports/runs/<label>/,重渲染 LATEST.md 历史,
# 然后开一个 PR 保存(日积月累 = 一条记忆能力随版本涨跌的可追溯曲线)。
#
# 用法:
#   ./publish-report.sh <label>                          # 存档 + 本地提交
#   ./publish-report.sh <label> --pr                     # 存档 + 提交 + 推送 + 开 PR
#   ./publish-report.sh <label> --src <dir>              # 源报告目录(默认 <harness>/results/releases/<label>)
#   ./publish-report.sh <label> --repo <dir>             # 仓库根(默认 = 本脚本所在 git 仓库根)
#   ./publish-report.sh <label> --title "<标题>"          # 自定义 PR 标题
#   ./publish-report.sh <label> --no-pr                  # 只存档 + 本地提交,不推送(默认行为)
#
# 入库的只有小报告产物(report.md/report.html/summary.json/meta.json + LATEST.md + findings/);
# 原始跑批数据(results/runs/ 下的 transcript/oc-home/call-log,数百 MB)永不入库。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"   # .../benchmarks/release/benchmark
ROOT="$(dirname "$HERE")"                              # .../benchmarks/release
REPORTS="$ROOT/reports"

LABEL=""
SRC=""
REPO=""
TITLE=""
DO_PR=0

while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC="$2"; shift 2;;
    --repo) REPO="$2"; shift 2;;
    --title) TITLE="$2"; shift 2;;
    --pr) DO_PR=1; shift;;
    --no-pr) DO_PR=0; shift;;
    -h|--help) sed -n '2,20p' "$0"; exit 0;;
    -*) echo "未知参数: $1"; exit 2;;
    *) if [ -z "$LABEL" ]; then LABEL="$1"; else echo "多余参数: $1"; exit 2; fi; shift;;
  esac
done

# label 默认:源目录名
if [ -z "$LABEL" ] && [ -n "$SRC" ]; then LABEL="$(basename "$SRC")"; fi
if [ -z "$LABEL" ]; then
  # 退回本地 .last 指针
  [ -f "$ROOT/results/releases/.last" ] && LABEL="$(cat "$ROOT/results/releases/.last")"
fi
if [ -z "$LABEL" ]; then echo "错误:未指定 label(位置参数或 --label,或 results/releases/.last 存在)"; exit 2; fi

# 源报告目录
if [ -z "$SRC" ]; then SRC="$ROOT/results/releases/$LABEL"; fi
for f in report.md summary.json meta.json; do
  [ -f "$SRC/$f" ] || { echo "错误:源目录缺 $SRC/$f"; exit 1; }
done

# 仓库根
if [ -z "$REPO" ]; then
  REPO="$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$REPO" ] || { echo "错误:无法定位仓库根(用 --repo 指定 billion-context 仓库 clone)"; exit 1; }
fi
REPORTS_IN_REPO="$REPO/benchmarks/release/reports"
[ -d "$REPORTS_IN_REPO" ] || { echo "错误:$REPORTS_IN_REPO 不存在(本脚本应在含 benchmarks/release/ 的仓库内运行,或仓库尚未含 reports/ 结构)"; exit 1; }

echo "==== [1/4] 存档报告到 reports/runs/$LABEL ===="
mkdir -p "$REPORTS_IN_REPO/runs/$LABEL"
cp "$SRC/report.md" "$SRC/summary.json" "$SRC/meta.json" "$REPORTS_IN_REPO/runs/$LABEL/"
[ -f "$SRC/report.html" ] && cp "$SRC/report.html" "$REPORTS_IN_REPO/runs/$LABEL/"
echo "已存档: $REPORTS_IN_REPO/runs/$LABEL/{report.md,report.html,summary.json,meta.json}"

echo "==== [2/4] 重渲染 LATEST.md 历史 ===="
node "$HERE/render-latest.mjs" --reports "$REPORTS_IN_REPO"

echo "==== [3/4] 提交到本地仓库 ===="
BRANCH="$(date +%F)_bench-report"
git -C "$REPO" rev-parse --verify "$BRANCH" >/dev/null 2>&1 && BRANCH="$(date +%F)_bench-report-2"
git -C "$REPO" rev-parse --verify "$BRANCH" >/dev/null 2>&1 && BRANCH="$(date +%F)_bench-report-3"
git -C "$REPO" checkout -q -b "$BRANCH"
git -C "$REPO" add benchmarks/release/reports
git -C "$REPO" -c user.name="${GIT_USER:-ranxianglei}" -c user.email="${GIT_EMAIL:-ranxianglei@gmail.com}" \
  commit -q -m "test: 存档 benchmark 报告 $LABEL(记忆能力基线)" \
  -m "release-bench.sh 跑批 → publish-report.sh 存档。数据: LME/MAB 双臂 A/B,见 reports/LATEST.md 与 runs/$LABEL/report.md。"
echo "已提交到分支 $BRANCH"

if [ "$DO_PR" = "1" ]; then
  echo "==== [4/4] 推送 + 开 PR ===="
  [ -n "$TITLE" ] || TITLE="存档 benchmark 报告:$LABEL(记忆能力基线)"
  # PR body:从 summary.json 提关键数
  BODY="$(node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const m = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8"));
    const arm = (ds, a) => { const d = s.datasets.find(x => x.ds === ds); if (!d || !d.ran) return "—"; const x = d[a]; return x && x.accuracy != null ? `${x.accuracy}% (${x.correct}/${x.scored})` : "—"; };
    console.log(`存档 **${m.label}** 的发版 benchmark 报告(v0.1.219 基线之后的存档惯例首次落地)。`);
    console.log("");
    console.log(`- billion-context: **${m.bili_version}**(image ${m.image_id})`);
    console.log(`- 模型: ${m.model} @ ${m.endpoint},n=${m.n} shards=${m.shards} datasets=${m.datasets}`);
    console.log(`- LME full: ${arm("lme","full")} | LME bc: ${arm("lme","bc")}`);
    console.log(`- MAB full: ${arm("mab","full")} | MAB bc: ${arm("mab","bc")}`);
    console.log("");
    console.log("报告产物入库(report.md/report.html/summary.json/meta.json + LATEST.md 历史);原始跑批数据留本地不入库。");
    console.log("");
    console.log("model: human");
    console.log("no-close-object: 这是 benchmark 报告存档 PR,无对应 issue。");
  ' "$SRC/summary.json" "$SRC/meta.json")"
  git -C "$REPO" push -q -u origin "$BRANCH"
  PR_URL="$(cd "$REPO" && gh pr create --title "$TITLE" --body "$BODY" --base master 2>&1 | tail -1)"
  echo "PR: $PR_URL"
else
  echo "==== [4/4] 跳过推送(--no-pr;要开 PR 加 --pr)===="
  echo "本地已提交到 $BRANCH。要推送开 PR: git -C $REPO push -u origin $BRANCH && gh pr create ..."
fi

echo ""
echo "==== 完成 ===="
echo "存档: $REPORTS_IN_REPO/runs/$LABEL/"
echo "历史: $REPORTS_IN_REPO/LATEST.md"