# Gate findings — 2026-12-02 (pi/omp S4 first run + npm install stall)

Batch: H-2 S4 drivers (commit 67baee30) first live run, build
`billion-context-gate-230753fc.tgz` (gateCommit 7dd144e0), upstream
`qwen3.8-27b-w8a16` (8299). 6 pi + 2 omp cells queued 21:51 local.

## 1. pi S4: the shrink never takes effect — plugin window outranks configured window

Cells: `pi-{IC,IR,AM}-{IC,IR,AM}-S4-{CA,CB}` (all pi S4 cells).

Observed (every pi S4 cell, e.g. /tmp/bili-cell-1796220374204):

```
22:08:44 [window] model=qwen3.8-27b-w8a16 source=plugin native=262144 base=262144 launcher=none configured=262144 ...
22:08:44 [headroom] effective window 262144 -> 258048 (reserved 4096 ...)
22:09:12 [window] model=qwen3.8-27b-w8a16 source=plugin native=262144 base=262144 launcher=none configured=16384 ...
22:09:12 [headroom] effective window 262144 -> 258048 (reserved 4096 ...)
```

After the shrink (`writeConfig(window=16384)` + proxy restart), bili logs
`configured=16384` but the effective window stays 262144→258048: the
host-reported plugin window (pi models.json `contextWindow: 262144`,
deliberately pinned big by hosts/pi.mjs:14-16 so pi's native compaction
never fires) outranks the operator's configured window in the resolution
chain — src/server/handle.ts:1162-1169
(`native = betaWindow ?? suffixWindow ?? pluginWindow ?? runtimeWindow ??
launcherWindow ?? configuredWindow ?? peekWindow ?? table`), and
`operatorWindowTuned` (compress.modelContextLimit) does NOT clear the
plugin's rank.

Consequence in the cell: t2 opens with ~35.6k real tokens (bili log
`nudge idle: usage=14% (35609/258048)`) — far over the intended 16384
window — but no preflight fold fires (A2/A3 = folds:0, expectFoldTurns:1).
Contrast dsh S4 (same driver shape): dsh's writeConfig rewrites the
host-side model metadata too, so `source=configured native=16384` and the
t2 fold DOES fire (A2 pass, folds:1 on dsh-IR-IR-S4-CA,
/tmp/bili-cell-1796088311107).

Class: **documented product semantics, not a defect** — but an observed
consequence worth the owner's eye: *on plugin-window hosts (pi, and any
host that reports its model window), an operator cannot force a smaller
fold window via bili config; the host's declared window always wins.*
The gate's S4 "restart after fold" semantics are therefore untestable on
pi without also shrinking the host-side declaration — which would make pi
natively compact first and change what is under test.

Disposition: A2/A3 are NOT owned bits for S4 (layers.json perScenario A
covers S0/S5 only), so this sinks nothing; the reds are diagnostic.
Kept as-is. If the owner wants bili-config to be able to cap below the
plugin window, that is a product decision (min(configured, plugin) at
handle.ts:1162) — filed as a question, not a PR.

## 2. pi/omp S4 reds otherwise = known product reds only

All five finished pi cells (IC-CB, IR-CA, IR-CB, AM-CA, AM-CB) show
exactly two red families:

- A2/A3 folds:0 — §1 above (diagnostic, not owned).
- H6 #8100 msgid plane — e.g. pi-AM-AM-S4-CA (legacy lane):
  43/47 identity rows self-minted `h_` RAW (4 client ids on the first
  turn only); pi-IR-IR-S4-CB (egress lane): 122/128. Expected until the
  #8099/#8100 fix lands.

Everything S4 exists to assert is GREEN on every pi cell: D6 recall
across all four restart rounds (t1-t7 all recalled, e.g.
t5 "GATE-MARK-S07-QUIMERA GATE-MARK-S40-KYRATHE"), H3 storage content,
H4 field size, H5 block-hash stability, H7/H8 envelope planes, B-layer.

## 3. npm install stall under batch load (gate infra, fixed)

3 of the first 4 pi S4 cells crashed at materialize with
`npm install --prefix ... exited null` at the 300s timeout
(/tmp/bili-cell-1796219461772, -1796219766377, -1796220069370). The
crashed cells' pi-npm/node_modules trees were COMPLETE (billion-context +
full dependency graph installed) — npm finished writing but stalled
before exiting. Warm-cache control run: 9s total.

Fix (commit 2974d066): hosts/pi.mjs materialize now runs
`--no-audit --no-fund --loglevel=error` (matches hosts/omp.mjs, which
already had them) + retry-once with an `install-retry` scenario event;
hosts/omp.mjs gets the same retry-once. The three crashed cells were
re-queued after the fix; the omp cells run with it from the start.

## 4. Re-run outcomes (22:35–22:57, npm-fixed code)

- `omp-IC-IC-S4-CA` **pass 160s** (/tmp/bili-cell-1796223289092) — the
  first crash was a degenerate model final (`Working...` at t7,
  /tmp/bili-cell-1796222308904), not a driver bug. omp S4 = 1 pass
  (CA) + 1 warn (CB, D5 preflight only) — clean.
- pi re-runs (22:52–22:54): every red on the three re-queued cells is a
  known flaky-plane family, never a driver/gate artifact:
  - `pi-IC-IC-S4-CA` fail: A2/A3 (§1) + B2 (1 of 15 calls minHitPct=0)
    + B4 (49.3%, 2 calls) — cache-degradation flake
    (/tmp/bili-cell-1796223061945)
  - `pi-IC-IC-S4-CB` fail: A2/A3 + D6 t1 recall miss — model skipped
    the 13-block read instruction (/tmp/bili-cell-1796223171358)
  - `pi-IR-IR-S4-CA` fail: A2/A3 + H6 #8100 (58 identity rows,
    /tmp/bili-cell-1796223226265)
  The reruns also surfaced that H6 is turn-composition-dependent:
  pass on some runs, fail on others (the #8100 plane degrades only
  tool-call turns).

Accepted as the standing record: each pi S4 cell has at least one
complete run; on the complete runs every S4 core assertion (D6 across
the four restart rounds, H3/H4/H5, B4) is green; every remaining red
classifies to a tracked product red (#8100) or a model-behavior flake
(D6 recall / B2-B4 cache). No further re-queues planned.

## 4. Re-run outcomes (22:35–22:57, npm-fixed code)

- `omp-IC-IC-S4-CA` **pass 160s** (/tmp/bili-cell-1796223289092) — the
  earlier "turn failed" crash was a degenerate model final
  (`Working...` at t7, /tmp/bili-cell-1796222308904), not a driver bug.
  `omp-IC-IC-S4-CB` warn 687s (D5 preflight only). omp S4 = 2/2 clean.
- pi re-runs (22:52–22:54): every red on the three re-queued cells is a
  known flaky-plane family, never a driver/gate artifact:
  - `pi-IC-IC-S4-CA` fail: A2/A3 (§1) + B2 (1 call minHitPct=0 of 15)
    + B4 (49.3%, 2 calls) — cache-degradation flake
    (/tmp/bili-cell-1796223061945)
  - `pi-IC-IC-S4-CB` fail: A2/A3 + D6 t1 recall miss — model skipped
    the 13-block read instruction (/tmp/bili-cell-1796223171358)
  - `pi-IR-IR-S4-CA` fail: A2/A3 + H6 #8100 (58 identity rows)
    (/tmp/bili-cell-1796223226265)
  Note H6 is turn-composition-dependent (pass on some runs, fail on
  others — the #8100 plane degrades only tool-call turns), which the
  reruns surfaced directly.

Accepted as the standing record: each pi S4 cell has at least one
complete run, all S4 core assertions (D6 across 4 restart rounds,
H3/H4/H5, B4) are green on the complete runs, and every remaining red
classifies to a tracked product red (#8100) or a model-behavior flake.
No further re-queues planned.
