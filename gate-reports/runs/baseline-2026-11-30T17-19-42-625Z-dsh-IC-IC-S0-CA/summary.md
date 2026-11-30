# gate run — dsh-IC-IC-S0-CA

- time: 2026-11-30T17:20:37.725Z
- overall: **pass**
- summary: calls=26 folds=7 steadyHitPct=80.2 p50Ms=7172 maxFieldBytes=218521

## 层 D

| 断言 | 状态 | 值 |
|---|---|---|
| D2 | ✅ pass | {"egressCalls":26} |
| D3 | ✅ pass | {"toolCallsOnWire":19} |
| D4 | 🔵 collect | {"note":"pluginAgent claim parsed from bili.log in the D category build"} |
| D5 | ✅ pass | {"nudge":true,"preflight":true} · hard nudge expected when a fold was forced |
| D6 | ✅ pass | {"finals":6,"missed":[]} |
| D7 | ✅ pass | {} |
| D1 | ✅ pass | {"realCopy":true,"version":"0.1.218"} |

## 层 A

| 断言 | 状态 | 值 |
|---|---|---|
| A1 | ✅ pass | {"noFoldTurns":2,"foldedDuring":false} |
| A2 | ✅ pass | {"folds":7,"expectFoldTurns":2} |
| A3 | ✅ pass | {"folds":7,"multiFoldExpected":true} |
| A7 | 🔵 collect | {"shrinks":[32,31,13,7,7,83,100],"bad":[13,7,7,100]} |
| A9 | 🔵 collect | {"maxFoldsPerTurn":5,"limit":2} |
| A4 | — skip |  · S5-only |
| A5 | — skip |  · S5-only |
| A6 | — skip |  · S5-only |
| A8 | — skip |  · S5-only |

## 层 B

| 断言 | 状态 | 值 |
|---|---|---|
| B8 | ✅ pass | {"hitSource":"bililog-cacheReport","hitPct":0} · new-session first call should be cold |
| B1 | ✅ pass | {"hitSource":"bililog-cacheReport","hitPct":80.2,"steadyCalls":9} |
| B2 | ✅ pass | {"hitSource":"bililog-cacheReport","lowCalls":0,"of":9,"minHitPct":55,"growthExemptPct":25} |
| B3 | ✅ pass | {"foldsChecked":7} |
| B4 | — skip |  · S4 not in this cell |
| B5 | — skip |  · S2 not in this cell |
| B6 | — skip |  · S6 not in this cell |
| B7 | — skip |  · S3 not in this cell |

## 层 G

| 断言 | 状态 | 值 |
|---|---|---|
| G1 | 🔵 collect | {"p50":7172,"p95":73063,"max":197583,"n":26} |
| G2 | 🔵 collect | {"<=8k":{"p50":5403,"n":14},"8-16k":{"p50":22141,"n":8},"16-32k":{"p50":7172,"n":4}} |

## 层 H

| 断言 | 状态 | 值 |
|---|---|---|
| H3 | ✅ pass | {"maxFieldBytes":218521,"maxWhere":"gate-reports/runs/baseline-2026-11-30T17-19-42-625Z-dsh-IC-IC-S0-CA/xdg/data/billion-context/ca/combined-ca.pem","dbBytes":4190728,"roots":3} |
| H4 | 🔵 collect | {"totalBytes":4413319,"files":14,"dbBytes":4190728} |
| H1 | ✅ pass | {"blocksInStorage":3} |
| H2 | 🔵 collect | {"note":"decompress byte-stability needs the storage reader API — wired in the H category build"} |
| H5 | — skip |  · S4-only |

