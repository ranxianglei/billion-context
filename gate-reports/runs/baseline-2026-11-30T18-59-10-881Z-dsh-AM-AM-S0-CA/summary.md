# gate run — dsh-AM-AM-S0-CA

- time: 2026-11-30T18:54:35.085Z
- overall: **pass**
- summary: calls=25 folds=7 steadyHitPct=67 p50Ms=7082 maxFieldBytes=218521

## 层 D

| 断言 | 状态 | 值 |
|---|---|---|
| D2 | ✅ pass | {"egressCalls":25} |
| D3 | ✅ pass | {"toolCallsOnWire":20} |
| D4 | 🔵 collect | {"note":"pluginAgent claim parsed from bili.log in the D category build"} |
| D5 | ✅ pass | {"nudge":true,"preflight":true} · hard nudge expected when a fold was forced |
| D6 | ✅ pass | {"finals":6,"missed":[]} |
| D7 | ✅ pass | {} |
| D1 | ✅ pass | {"realCopy":true,"version":"0.1.218"} |

## 层 A

| 断言 | 状态 | 值 |
|---|---|---|
| A1 | — skip |  · no expect-no-fold turn in this run |
| A2 | ✅ pass | {"folds":7,"expectFoldTurns":2} |
| A3 | ✅ pass | {"folds":7,"multiFoldExpected":true} |
| A7 | 🔵 collect | {"shrinks":[43,38,7,72,58,66,62],"bad":[7]} |
| A9 | 🔵 collect | {"maxFoldsPerTurn":4,"limit":2} |
| A4 | — skip |  · S5-only |
| A5 | — skip |  · S5-only |
| A6 | — skip |  · S5-only |
| A8 | — skip |  · S5-only |

## 层 B

| 断言 | 状态 | 值 |
|---|---|---|
| B8 | ✅ pass | {"hitSource":"upstream-usage","hitPct":0} · new-session first call should be cold |
| B1 | ✅ pass | {"hitSource":"upstream-usage","hitPct":67,"steadyCalls":8} |
| B2 | ✅ pass | {"hitSource":"upstream-usage","lowCalls":0,"of":8,"minHitPct":0,"growthExemptPct":25} |
| B3 | ✅ pass | {"foldsChecked":7} |
| B4 | — skip |  · S4 not in this cell |
| B5 | — skip |  · S2 not in this cell |
| B6 | — skip |  · S6 not in this cell |
| B7 | — skip |  · S3 not in this cell |

## 层 G

| 断言 | 状态 | 值 |
|---|---|---|
| G1 | 🔵 collect | {"p50":7082,"p95":22070,"max":48410,"n":25} |
| G2 | 🔵 collect | {"<=8k":{"p50":7836,"n":3},"8-16k":{"p50":7082,"n":8},"16-32k":{"p50":8771,"n":13},"32-64k":{"p50":4885,"n":1}} |

## 层 H

| 断言 | 状态 | 值 |
|---|---|---|
| H3 | ✅ pass | {"maxFieldBytes":218521,"maxWhere":"/tmp/bili-cell-1796064632569/xdg/data/billion-context/ca/combined-ca.pem","dbBytes":4487684,"roots":3} |
| H4 | 🔵 collect | {"totalBytes":4710275,"files":14,"dbBytes":4487684} |
| H1 | ✅ pass | {"blocksInStorage":3} |
| H2 | 🔵 collect | {"note":"decompress byte-stability needs the storage reader API — wired in the H category build"} |
| H5 | — skip |  · S4-only |

