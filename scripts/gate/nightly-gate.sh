#!/usr/bin/env bash
# nightly-gate.sh — scheduled regression smoke (#8046, user requirement 8).
#
# Runs a compact cross-host subset of the cell matrix against the local
# model and appends one TSV line per cell to gate-reports/nightly/.
# Exits 0 always (cron must not page on a red verdict — the report file IS
# the verdict); "env-blocked" lines record days the model was down.
#
# Cron (user crontab, installed 2026-12-01):
#   30 4 * * * /home/dog/tmp/biligate/scripts/gate/nightly-gate.sh >> /home/dog/tmp/biligate/gate-reports/nightly/cron.log 2>&1
#
# Env overrides (all optional):
#   GATE_SGLANG_URL (default http://127.0.0.1:8299)
#   GATE_SGLANG_MODEL (default qwen3.8-27b-w8a16)
#   GATE_PI_BIN (default /home/dog/.local/bin/pi)
#   NIGHTLY_CELLS (default "dsh-IC-IC-S0-CA dsh-IC-IC-S4-CB pi-IC-IC-S0-CA")

set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.."
export PATH="/home/dog/.local/lib/node/bin:/home/dog/.local/bin:$PATH"
export GATE_SGLANG_URL="${GATE_SGLANG_URL:-http://127.0.0.1:8299}"
export GATE_SGLANG_MODEL="${GATE_SGLANG_MODEL:-qwen3.8-27b-w8a16}"
export GATE_PI_BIN="${GATE_PI_BIN:-/home/dog/.local/bin/pi}"
CELLS="${NIGHTLY_CELLS:-dsh-IC-IC-S0-CA dsh-IC-IC-S4-CB pi-IC-IC-S0-CA}"

mkdir -p "$REPO/gate-reports/nightly"
TS="$(date -u +%Y-%m-%dT%H-%M-%SZ)"

# 1) tarball: reuse newest in repo, else build one, else skip the day.
TARBALL="$(ls -t "$REPO"/billion-context-*.tgz 2>/dev/null | head -1 || true)"
if [ -z "$TARBALL" ]; then
  if (cd "$REPO" && npm run build >/dev/null 2>&1 && npm pack --pack-destination "$REPO" >/dev/null 2>&1); then
    TARBALL="$(ls -t "$REPO"/billion-context-*.tgz | head -1)"
  fi
fi
if [ -z "$TARBALL" ] || [ ! -f "$TARBALL" ]; then
  echo "$TS no-tarball-and-build-failed env-blocked - - -" >> "$REPO/gate-reports/nightly/$TS.nightly.tsv"
  echo "nightly: no tarball and build failed — skipped" >&2
  exit 0
fi

# 2) model preflight: if the local model is down, record and move on.
if ! curl -sf -m 10 "$GATE_SGLANG_URL/v1/models" >/dev/null 2>&1; then
  echo "$TS model-down env-blocked - - -" >> "$REPO/gate-reports/nightly/$TS.nightly.tsv"
  echo "nightly: $GATE_SGLANG_URL unreachable — env blocked" >&2
  exit 0
fi

: > "$REPO/gate-reports/nightly/$TS.nightly.tsv"
for CELL in $CELLS; do
  START=$(date +%s)
  LOG="$REPO/gate-reports/nightly/$TS-$CELL.log"
  node "$REPO/scripts/gate/ledger/cell-runner.mjs" --cell "$CELL" --tarball "$TARBALL" >"$LOG" 2>&1
  RC=$?
  END=$(date +%s)
  OVERALL="crash"
  [ -n "${SCRATCH:-}" ] || true
  # pull overall from the last verdicts.json the runner printed / from log
  OVERALL="$(grep -o '"overall": *"[a-z]*"' "$LOG" | tail -1 | grep -o '[a-z]*"$' | head -1)"
  [ -z "$OVERALL" ] && OVERALL="rc$RC"
  echo "$TS $CELL $OVERALL rc=$RC $((END - START))s" >> "$REPO/gate-reports/nightly/$TS.nightly.tsv"
  echo "nightly: $CELL $OVERALL rc=$RC $((END - START))s"
done

# 3) rotate: keep the 14 most recent nightly files.
ls -1t "$REPO"/gate-reports/nightly/*.nightly.tsv 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$REPO"/gate-reports/nightly/*.log 2>/dev/null | tail -n +15 | xargs -r rm -f
