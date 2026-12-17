# gate run — dsh-IC-IC-S0-CA

- time: 2026-11-30T18:50:29.281Z
- overall: **pass**
- summary: calls=13 folds=2 steadyHitPct=56.6 p50Ms=13180 maxFieldBytes=218521

## 层 D

| 断言 | 状态 | 值 |
|---|---|---|
| D2 | ✅ pass | {"egressCalls":13} |
| D3 | ✅ pass | {"toolCallsOnWire":9} |
| D4 | 🔵 collect | {"note":"pluginAgent claim parsed from bili.log in the D category build"} |
| D5 | ✅ pass | {"nudge":true,"preflight":true} · hard nudge expected when a fold was forced |
| D6 | ✅ pass | {"finals":6,"missed":[]} |
| D7 | ✅ pass | {} |
| D1 | ✅ pass | {"realCopy":true,"version":"0.1.218"} |

## 层 A

| 断言 | 状态 | 值 |
|---|---|---|
| A1 | — skip |  · no expect-no-fold turn in this run |
| A2 | ✅ pass | {"folds":2,"expectFoldTurns":2} |
| A3 | ✅ pass | {"folds":2,"multiFoldExpected":true} |
| A7 | 🔵 collect | {"shrinks":[97,91],"bad":[97,91]} |
| A9 | 🔵 collect | {"maxFoldsPerTurn":1,"limit":2} |
| A4 | — skip |  · S5-only |
| A5 | — skip |  · S5-only |
| A6 | — skip |  · S5-only |
| A8 | — skip |  · S5-only |

## 层 B

| 断言 | 状态 | 值 |
|---|---|---|
| B8 | ✅ pass | {"hitSource":"upstream-usage","hitPct":0} · new-session first call should be cold |
| B1 | ✅ pass | {"hitSource":"upstream-usage","hitPct":56.6,"steadyCalls":5} |
| B2 | ✅ pass | {"hitSource":"upstream-usage","lowCalls":0,"of":5,"minHitPct":0,"growthExemptPct":25} |
| B3 | ✅ pass | {"foldsChecked":2} |
| B4 | — skip |  · S4 not in this cell |
| B5 | — skip |  · S2 not in this cell |
| B6 | — skip |  · S6 not in this cell |
| B7 | — skip |  · S3 not in this cell |

## 层 G

| 断言 | 状态 | 值 |
|---|---|---|
| G1 | 🔵 collect | {"p50":13180,"p95":36601,"max":36601,"n":13} |
| G2 | 🔵 collect | {"<=8k":{"p50":36601,"n":2},"8-16k":{"p50":5730,"n":9},"32-64k":{"p50":20577,"n":2}} |

## 层 H

| 断言 | 状态 | 值 |
|---|---|---|
| H3 | ✅ pass | {"maxFieldBytes":218521,"maxWhere":"/tmp/bili-cell-1796064436397/xdg/data/billion-context/ca/combined-ca.pem","dbBytes":3669538,"roots":3} |
| H4 | 🔵 collect | {"totalBytes":3892129,"files":14,"dbBytes":3669538} |
| H1 | ✅ pass | {"blocksInStorage":3} |
| H2 | 🔵 collect | {"note":"decompress byte-stability needs the storage reader API — wired in the H category build"} |
| H5 | — skip |  · S4-only |

