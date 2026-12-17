# bili gate 全矩阵报告 — 2026-12-03 全矩阵（含 S4 pi/omp 窗口修复验证批 + P1/P2 门禁位）

> 生成: `scripts/gate/ledger/full-report.mjs --manifest /home/dog/tmp/batch-a/manifest.tsv --manifest /home/dog/tmp/batch-d/manifest.tsv --manifest /home/dog/tmp/batch-envelope/manifest.tsv --manifest /home/dog/tmp/batch-resume/manifest.tsv`（多个 manifest 按顺序合并，每格取最后一行；scratch verdicts.json 提供逐位明细）。
> 模型 8299 `qwen3.8-27b-w8a16`（262k 窗）· 矩阵 **872 raw / 218 有效**（主流 168 + 扩展 50，axes v3）· N-A 654（4×4 保线代理裁定 NA3/NA4）。
> **axes v3（2026-12-04）**：dsh GA 入站门移除 — dsh 0.2.0-rc.2 的 cordis SDK 无 google-generative-ai 适配器，dsh-GA 门 cell 实测崩于 `no adapter registered for provider`（此前记为 ENV-BLOCKED 系误诊，真因是宿主不会说 GA 入站）；14 格（11 对角稳态 + 3 S6 非对角）移出矩阵（本快照中它们记为 ENV-BLOCKED/preflight，即误诊记录）。下方结果分布是 2026-12-03 批跑的历史快照（按旧 232 格集计算）。

**结果分布**（有效格 232）：✅ pass 2 · 🔴 fail 47 · ⚠ warn 2 · 🚫 ENV-BLOCKED 19 · not-built 150 · preflight 7 · crash 5 · ⬜ 未跑 0

**位图例**：✓ pass · ✗ fail · ⚠ warn · ⊙ collect（观测不判）· – skip（宿主/车道不适用）· ✚ blocked（环境挡）；列 `D:A:B:G:H` 顺序为该格 owned bits（H 列含 H6/H7/H8）。
**†** = 该格跑批早于 H6/H7 位上线且未离线重判（dsh 车道按 #8100 预期红：工具消息缺宿主 id，整 dispatch 降级 h_）。本报告已对全部存活 scratch 离线重判，† 只标记 scratch 已被清理、无法重判的格。

**红灯归因**（fail 不是 0 个独立 bug）：H6 红 = #8100 msgid 平面（dsh 车道工具消息缺宿主 id → 整 dispatch 降级自铸 h_，已知产品缺陷，按设计红到修复为止）；G1/G2 红 = 性能超基线 margin 1.2；A 层红多为模型行为（深 fold 后指令服从性 flaky / 不守读指令，见 findings）；其余为已知缺陷 #8061（fork 500）/#8062（撤回缺失）。逐位红位见每格"结果"列括号。

> **构建来源 (G0)**：`86044aa01bcf` vgate-5cf86515（billion-context-gate-5cf86515.tgz · gate @5cf86515，packed ）— 5 格
> **构建来源 (G0)**：`08a096ffd7bb` vgate-230753fc（billion-context-gate-230753fc.tgz · gate @175975ae，packed ）— 2 格

## S0 基准（fold 生命周期）

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S0-CA` | IC→IC | CA | 🔴 fail (B1,G1,G2,H6) | D:✓✓⊙✓✓✓·✓ A:⊙✓✓✓⊙⊙ B:✗✓✓⊙ G:✗✗ H:✓⊙✗–✓✓⊙ P:·· | 13 | 2 | 43.4 | 12448 | 61483 | 290 | `bili-cell-1796174647600` |
| `dsh-IC-IC-S0-CB` | IC→IC | CB | 🔴 fail (A1,A2,A3,B1,B2,H6) | D:✓✓⊙✓✓✓·✓ A:⊙✗✗✗⊙⊙ B:✗✗✓⊙ G:⊙⊙ H:✓⊙✗⊙✓✓⊙ P:·· | 19 | 2 | 33.5 | 25728 | 185812 | 730 | `bili-cell-1796174931783` |
| `dsh-IR-IR-S0-CA` | IR→IR | CA | 🔴 fail (D6,A2,A3,H6) | D:✓✓⊙✓✗✓·✓ A:⊙✓✗✗⊙⊙ B:⊙⊙✓✓ G:⊙⊙ H:✓⊙✗–✓✓⊙ P:·· | 12 | 1 | — | 15042 | 25638 | 157 | `bili-cell-1796070235608` |
| `dsh-IR-IR-S0-CB` | IR→IR | CB | 🔴 fail (A1,A2,A3,H6) | D:✓✓⊙✓✓✓·✓ A:⊙✗✗✗⊙⊙ B:⊙⊙✓✓ G:⊙⊙ H:✓⊙✗–✓✓⊙ P:·· | 14 | 2 | — | 10490 | 80149 | 259 | `bili-cell-1796070393159` |
| `dsh-AM-AM-S0-CA` | AM→AM | CA | 🔴 fail (D6,A1,A2,A3,B1,G1,G2,H6) | D:✓✓⊙✓✗✓·✓ A:⊙✗✗✗⊙⊙ B:✗✓✓✓ G:✗✗ H:✓⊙✗–✓✓⊙ P:·· | 13 | 2 | 39.8 | 17071 | 309069 | 485 | `bili-cell-1796070651649` |
| `dsh-AM-AM-S0-CB` | AM→AM | CB | 🔴 fail (B1,G2,H6) | D:✓✓⊙✓✓✓·✓ A:⊙✓✓✓⊙⊙ B:✗✓✓✓ G:✓✗ H:✓⊙✗–✓✓⊙ P:·· | 20 | 2 | 42.2 | 10649 | 30019 | 227 | `bili-cell-1796071136336` |
| `dsh-GA-GA-S0-CA` | GA→GA | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚✚✚✚✚✚ B:✚✚✚✚ G:✚✚ H:✚✚✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 2 | `bili-cell-1796175661499` |
| `dsh-GA-GA-S0-CB` | GA→GA | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚✚✚✚✚✚ B:✚✚✚✚ G:✚✚ H:✚✚✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796175663900` |
| `dsh-PRX-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `dsh-PRX-IC-S0-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IC-S0-CA` | IC→IC | CA | 🔴 fail (D6,A2,A3) | D:✓✓⊙–✗✓·✓ A:⊙✓✗✗–– B:✓✓✓⊙ G:✓✓ H:✓⊙✓–✓–– P:·· | 9 | 0 | 84.4 | 5843 | 9782 | 299 | `bili-cell-1796127842065` |
| `pi-IC-IC-S0-CB` | IC→IC | CB | 🔴 fail (A2,A3,G2) | D:✓✓⊙–✓✓·✓ A:⊙✓✗✗–– B:✓✓✓⊙ G:✓✗ H:✓⊙✓⊙✓–⊙ P:·· | 23 | 0 | 92 | 2170 | 24222 | 145 | `bili-cell-1796142062796` |
| `pi-IR-IR-S0-CA` | IR→IR | CA | 🔴 fail (D6,A2,A3,B1,B2,G2,H6) | D:✓✓⊙–✗✓·✓ A:⊙✓✗✗–– B:✗✗✓⊙ G:✓✗ H:✓⊙✗–✓–– P:·· | 7 | 0 | 46.5 | 7823 | 42549 | 378 | `bili-cell-1796136922528` |
| `pi-IR-IR-S0-CB` | IR→IR | CB | 🔴 fail (D6,A2,A3,G2,H6) | D:✓✓⊙✓✗✓·✓ A:⊙✓✗✗–– B:✓✓✓⊙ G:✓✗ H:✓⊙✗–✓–– P:·· | 20 | 0 | 89 | 5015 | 37588 | 161 | `bili-cell-1796137300690` |
| `pi-AM-AM-S0-CA` | AM→AM | CA | 🔴 fail (D6,A1,A2,A3) | D:✓✓⊙–✗✓·✓ A:⊙✗✗✗⊙⊙ B:✓✓✓⊙ G:✓✓ H:✓⊙✓–✓✓⊙ P:·· | 17 | 2 | 93.1 | 9348 | 74308 | 260 | `bili-cell-1796137462251` |
| `pi-AM-AM-S0-CB` | AM→AM | CB | 🔴 fail (D6,A2,A3,G1,H6) | D:✓✓⊙–✗✓·✓ A:⊙✓✗✗–– B:✓✓✓⊙ G:✗✓ H:✓⊙✗–✓–⊙ P:·· | 10 | 0 | 75.3 | 16033 | 58526 | 197 | `bili-cell-1796137721656` |
| `codex-IR-IR-S0-CA` | IR→IR | CA | 🔴 fail (D6,A1,A2,A3) | D:✓✓⊙⚠✗✓·✓ A:⊙✗✗✗⊙⊙ B:⊙⊙✓⊙ G:⊙⊙ H:✓⊙––⊙✓⊙ P:·· | 16 | 3 | — | 15260 | 104812 | 540 | `bili-cell-1796175666378` |
| `codex-IR-IR-S0-CB` | IR→IR | CB | ⚠ warn | D:✓✓⊙⚠✓✓·✓ A:⊙✓✓✓⊙⊙ B:⊙⊙✓✓ G:⊙⊙ H:✓⊙––⊙✓⊙ P:·· | 26 | 3 | — | 14413 | 20709 | 451 | `bili-cell-1796176206356` |
| `codex-IC-IC-S0-CA` | IC→IC | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚✚✚✚✚✚ B:✚✚✚✚ G:✚✚ H:✚✚✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 2 | `bili-cell-1796199902770` |
| `codex-IC-IC-S0-CB` | IC→IC | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚✚✚✚✚✚ B:✚✚✚✚ G:✚✚ H:✚✚✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796199905109` |
| `opencode-IC-IC-S0-CA` | IC→IC | CA | 💥 crash | — | — | — | — | — | — | 305 | `bili-cell-1796209023620` |
| `opencode-IC-IC-S0-CB` | IC→IC | CB | 💥 crash | — | — | — | — | — | — | 1021 | `bili-cell-1796209326692` |
| `opencode2-IR-IR-S0-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S0-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S0-CA` | AM→AM | CA | 🚫 preflight | — | — | — | — | — | — | 30 | `—` |
| `claude-AM-AM-S0-CB` | AM→AM | CB | 🚫 preflight | — | — | — | — | — | — | 30 | `—` |
| `omp-IC-IC-S0-CA` | IC→IC | CA | 🔴 fail (A1,A2,A3,G2) | D:✓✓⊙✓✓✓·✓ A:⊙✗✗✗⊙⊙ B:✓✓✓⊙ G:✓✗ H:✓⊙––✓✓⊙ P:·· | 12 | 2 | 65.9 | 24190 | 45843 | 307 | `bili-cell-1796141282214` |
| `omp-IC-IC-S0-CB` | IC→IC | CB | ✅ pass | D:✓✓⊙✓✓✓·✓ A:⊙✓✓✓⊙⊙ B:✓✓✓⊙ G:✓✓ H:✓⊙–⊙✓✓⊙ P:·· | 24 | 3 | 71.1 | 15870 | 66109 | 429 | `bili-cell-1796141588654` |
| `zcode-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `zcode-IC-IC-S0-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `kimi-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `kimi-IC-IC-S0-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `hermes-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 1 | `—` |
| `hermes-IC-IC-S0-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `gemini-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `qwen-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `goose-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `iflow-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `antigravity-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `workbuddy-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `copilot-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `aider-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `crush-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `zed-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `jcode-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `qoder-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codebuddy-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `trae-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `mcode-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `amp-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `kiro-IC-IC-S0-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |

## S1 fork

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S1-CB` | IC→IC | CB | 💥 crash | — | — | — | — | — | — | 165 | `bili-cell-1796071363944` |
| `dsh-IR-IR-S1-CB` | IR→IR | CB | 💥 crash | — | — | — | — | — | — | 110 | `bili-cell-1796071528970` |
| `dsh-AM-AM-S1-CB` | AM→AM | CB | 💥 crash | — | — | — | — | — | — | 161 | `bili-cell-1796071639127` |
| `dsh-GA-GA-S1-CB` | GA→GA | CB | 🚫 preflight | — | — | — | — | — | — | 30 | `—` |
| `dsh-PRX-IC-S1-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IC-S1-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IR-S1-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-AM-S1-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S1-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S1-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S1-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S1-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S1-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |

## S2 切模型

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S2-CA` | IC→IC | CA | 🔴 fail (B5,H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✓✓✓⊙✗ G:✓✓ H:✓⊙✗–✓ P:·· | 43 | 25 | 84.4 | 11671 | 69079 | 700 | `bili-cell-1796101106054` |
| `dsh-IC-IC-S2-CB` | IC→IC | CB | 🔴 fail (B5,H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✓✓✓⊙✗ G:✓✓ H:✓⊙✗⊙✓ P:·· | 47 | 27 | 84.3 | 13176 | 336400 | 1088 | `bili-cell-1796101806600` |
| `dsh-IR-IR-S2-CA` | IR→IR | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 2 | `bili-cell-1796102893479` |
| `dsh-IR-IR-S2-CB` | IR→IR | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796102895990` |
| `dsh-AM-AM-S2-CA` | AM→AM | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 2 | `bili-cell-1796102898500` |
| `dsh-AM-AM-S2-CB` | AM→AM | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796102901053` |
| `dsh-GA-GA-S2-CA` | GA→GA | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 16 | `bili-cell-1796177800773` |
| `dsh-GA-GA-S2-CB` | GA→GA | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796177803203` |
| `dsh-PRX-IC-S2-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `dsh-PRX-IC-S2-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IC-S2-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IC-S2-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IR-S2-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IR-S2-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-AM-S2-CA` | AM→AM | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-AM-S2-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S2-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S2-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S2-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S2-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S2-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S2-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S2-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S2-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S2-CA` | AM→AM | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S2-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |

## S3 撤回

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S3-CA` | IC→IC | CA | 🔴 fail (D6,B7,H6) | D:✓✓⊙✓✗✓·✓ A:✓ B:✓✓✓✓✗ G:⊙⊙ H:✓⊙✗–✓ P:·· | 41 | 13 | 84.5 | 6897 | 80315 | 435 | `bili-cell-1796071815968` |
| `dsh-IC-IC-S3-CB` | IC→IC | CB | 🔴 fail (B1,B7,H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✗✓✓✓✗ G:⊙⊙ H:✓⊙✗⊙✓ P:·· | 17 | 2 | 15 | 11309 | 18252 | 188 | `bili-cell-1796072250632` |
| `dsh-IR-IR-S3-CA` | IR→IR | CA | 🔴 fail (D6,B7,G1,G2,H6) | D:✓✓⊙✓✗✓·✓ A:⊙ B:⊙⊙✓✓✗ G:✗✗ H:✓⊙✗–⊙ P:·· | 7 | 1 | — | 15862 | 22777 | 411 | `bili-cell-1796072438846` |
| `dsh-IR-IR-S3-CB` | IR→IR | CB | 🔴 fail (B7,H6) | D:✓✓⊙✓✓✓·✓ A:✓ B:⊙⊙✓✓✗ G:⊙⊙ H:✓⊙✗–✓ P:·· | 22 | 4 | — | 8553 | 41741 | 262 | `bili-cell-1796072850021` |
| `dsh-AM-AM-S3-CA` | AM→AM | CA | 🔴 fail (D6,B7,H6) | D:✓✓⊙✓✗✓·✓ A:⊙ B:✓✓✓✓✗ G:⊙⊙ H:✓⊙✗–✓ P:·· | 37 | 13 | 83.8 | 3604 | 41188 | 290 | `bili-cell-1796073112155` |
| `dsh-AM-AM-S3-CB` | AM→AM | CB | 🔴 fail (B1,B3,B7,H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✗✓✗✓✗ G:⊙⊙ H:✓⊙✗–✓ P:·· | 23 | 5 | 14 | 12031 | 33410 | 325 | `bili-cell-1796073401553` |
| `dsh-GA-GA-S3-CA` | GA→GA | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796177806224` |
| `dsh-GA-GA-S3-CB` | GA→GA | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796177808642` |
| `dsh-PRX-IC-S3-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `dsh-PRX-IC-S3-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IC-S3-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IC-S3-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IR-S3-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IR-S3-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-AM-S3-CA` | AM→AM | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-AM-S3-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S3-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S3-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S3-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S3-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S3-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S3-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S3-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S3-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S3-CA` | AM→AM | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S3-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |

## S4 反复 restart

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S4-CA` | IC→IC | CA | 🔴 fail (G2,H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:✓✗ H:✓⊙✗–✓⊙ P:·· | 12 | 1 | 66.3 | 5471 | 30319 | 164 | `bili-cell-1796087403955` |
| `dsh-IC-IC-S4-CB` | IC→IC | CB | 🔴 fail (G2,H6) | D:✓✓⊙⚠✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:✓✗ H:✓⊙✗⊙✓⊙ P:·· | 39 | 3 | 56.5 | 17654 | 75460 | 742 | `bili-cell-1796087567539` |
| `dsh-IR-IR-S4-CA` | IR→IR | CA | 🔴 fail (G2,H6) | D:✓✓⊙✓✓✓·✓ A:✓ B:⊙⊙✓⊙⊙ G:✓✗ H:✓⊙✗–✓⊙ P:·· | 13 | 1 | — | 21453 | 86241 | 349 | `bili-cell-1796088311107` |
| `dsh-IR-IR-S4-CB` | IR→IR | CB | 🔴 fail (G2,H6) | D:✓✓⊙✓✓✓·✓ A:✓ B:⊙⊙✓⊙⊙ G:✓✗ H:✓⊙✗–✓⊙ P:·· | 15 | 3 | — | 9216 | 41788 | 218 | `bili-cell-1796091619593` |
| `dsh-AM-AM-S4-CA` | AM→AM | CA | 🔴 fail (G1,G2,H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:✗✗ H:✓⊙✗–✓⊙ P:·· | 12 | 1 | 56.2 | 5949 | 44506 | 163 | `bili-cell-1796091838060` |
| `dsh-AM-AM-S4-CB` | AM→AM | CB | 🔴 fail (G2,H6) | D:✓✓⊙⚠✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:✓✗ H:✓⊙✗–✓⊙ P:·· | 39 | 3 | 56.3 | 15474 | 64894 | 625 | `bili-cell-1796092000682` |
| `dsh-GA-GA-S4-CA` | GA→GA | CA | 🚫 preflight | — | — | — | — | — | — | 30 | `—` |
| `dsh-GA-GA-S4-CB` | GA→GA | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 12 | `bili-cell-1796177851807` |
| `dsh-PRX-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `dsh-PRX-IC-S4-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 1 | `—` |
| `pi-IC-IC-S4-CA` | IC→IC | CA | 🔴 fail (H6) | D:✓✓⊙✓✓✓⊙✓ A:⊙ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙✗–✓⊙ P:·· | 14 | 3 | 79 | 8522 | 40700 | 222 | `bili-cell-1796260202147` |
| `pi-IC-IC-S4-CB` | IC→IC | CB | 🚫 preflight | — | — | — | — | — | — | 30 | `—` |
| `pi-IR-IR-S4-CA` | IR→IR | CA | 🔴 fail (D6,B1,B2,H6) | D:✓✓⊙✓✗✓✓✓ A:⊙ B:✗✗✓⊙⊙ G:⊙⊙ H:✓⊙✗–✓⊙ P:✓· | 17 | 1 | 18.2 | 23241 | 76342 | 438 | `bili-cell-1796260461295` |
| `pi-IR-IR-S4-CB` | IR→IR | CB | 🔴 fail (D6) | D:✓✓⊙–✗✓✓✓ A:⊙ B:✓✓✓⊙⊙ G:⊙⊙ H:✓⊙⊙–⊙⊙ P:✓· | 7 | 0 | 96 | 5384 | 26875 | 71 | `bili-cell-1796260891765` |
| `pi-AM-AM-S4-CA` | AM→AM | CA | 🔴 fail (H6) | D:✓✓⊙✓✓✓⊙✓ A:⊙ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙✗–✓⊙ P:✓· | 12 | 1 | 72.8 | 8809 | 45837 | 208 | `bili-cell-1796260963011` |
| `pi-AM-AM-S4-CB` | AM→AM | CB | 🔴 fail (D6) | D:✓✓⊙⚠✗✓⊙✓ A:⊙ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙⊙–⊙⊙ P:✓· | 19 | 6 | 76.5 | 12211 | 50595 | 280 | `bili-cell-1796261171168` |
| `codex-IR-IR-S4-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S4-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S4-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S4-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S4-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S4-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S4-CA` | AM→AM | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S4-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `omp-IC-IC-S4-CA` | IC→IC | CA | ✅ pass | D:✓✓⊙✓✓✓⊙✓ A:✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙––✓⊙ P:·· | 24 | 2 | 92.9 | 3611 | 33158 | 160 | `bili-cell-1796223289092` |
| `omp-IC-IC-S4-CB` | IC→IC | CB | ⚠ warn | D:✓✓⊙⚠✓✓⊙✓ A:⊙ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙–⊙✓⊙ P:·· | 68 | 44 | 94.7 | 12444 | 59660 | 793 | `bili-cell-1796221334826` |
| `zcode-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `zcode-IC-IC-S4-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `kimi-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `kimi-IC-IC-S4-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `hermes-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `hermes-IC-IC-S4-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `gemini-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `qwen-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `goose-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `iflow-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `antigravity-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `workbuddy-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `copilot-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `aider-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `crush-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `zed-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `jcode-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `qoder-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codebuddy-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 1 | `—` |
| `trae-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `mcode-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `amp-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `kiro-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |

## S5 压缩行为

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S5-CA` | IC→IC | CA | 🔴 fail (H6) | D:✓✓⊙⚠✓✓·✓ A:⊙✓✓⊙✓ B:✓✓✓⊙ G:✓✓ H:✓⊙✗–✓ P:·· | 27 | 1 | 89.4 | 2500 | 71858 | 236 | `bili-cell-1796095381479` |
| `dsh-IC-IC-S5-CB` | IC→IC | CB | 🔴 fail (H6) | D:✓✓⊙⚠✓✓·✓ A:✓✓✓⊙✓ B:✓✓✓⊙ G:✓✓ H:✓⊙✗⊙✓ P:·· | 34 | 1 | 93.5 | 2164 | 50972 | 284 | `bili-cell-1796102910528` |
| `dsh-IR-IR-S5-CA` | IR→IR | CA | 🔴 fail (H6) | D:✓✓⊙⚠✓✓·✓ A:✓✓✓⊙✓ B:⊙⊙✓⊙ G:✓✓ H:✓⊙✗–✓ P:·· | 30 | 1 | — | 2081 | 28408 | 262 | `bili-cell-1796095800401` |
| `dsh-IR-IR-S5-CB` | IR→IR | CB | 🔴 fail (G2,H6) | D:✓✓⊙⚠✓✓·✓ A:✓✓✓⊙✓ B:⊙⊙✓⊙ G:✓✗ H:✓⊙✗–✓ P:·· | 33 | 1 | — | 1407 | 78112 | 276 | `bili-cell-1796103194921` |
| `dsh-AM-AM-S5-CA` | AM→AM | CA | 🔴 fail (D6,H6) | D:✓✓⊙✓✗✓·✓ A:⊙✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙✗–✓ P:·· | 32 | 2 | 90 | 3763 | 221861 | 468 | `bili-cell-1796096419520` |
| `dsh-AM-AM-S5-CB` | AM→AM | CB | 🔴 fail (H6) | D:✓✓⊙✓✓✓·✓ A:⊙✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙✗–✓ P:·· | 39 | 4 | 90.9 | 3920 | 217665 | 574 | `bili-cell-1796096887593` |
| `dsh-GA-GA-S5-CA` | GA→GA | CA | 🚫 preflight | — | — | — | — | — | — | 30 | `—` |
| `dsh-GA-GA-S5-CB` | GA→GA | CB | 🚫 preflight | — | — | — | — | — | — | 30 | `—` |
| `dsh-PRX-IC-S5-CA` | IC→IC | CA | 🔴 fail (H6) | D:✓✓⊙⚠✓✓·✓ A:✓✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙✗–✓ P:·· | 30 | 1 | 92.6 | 2339 | 66485 | 379 | `bili-cell-1796177916479` |
| `dsh-PRX-IC-S5-CB` | IC→IC | CB | 🔴 fail (H6) | D:✓✓⊙⚠✓✓·✓ A:✓✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙✗⊙✓ P:·· | 28 | 1 | 90.8 | 1923 | 105398 | 492 | `bili-cell-1796178293673` |
| `pi-IC-IC-S5-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IC-S5-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IR-S5-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IR-S5-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-AM-S5-CA` | AM→AM | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-AM-S5-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S5-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IR-S5-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S5-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IC-S5-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S5-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IC-S5-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S5-CA` | IR→IR | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IR-S5-CB` | IR→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S5-CA` | AM→AM | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-AM-S5-CB` | AM→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |

## S6 会话中切 wire

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IR-S6-CB` | IC→IR | CB | 🔴 fail (H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙✗–✓ P:·· | 29 | 3 | 70.2 | 16287 | 135838 | 933 | `bili-cell-1796097463547` |
| `dsh-IC-AM-S6-CB` | IC→AM | CB | 🔴 fail (H6) | D:✓✓⊙⚠✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙✗–✓ P:·· | 40 | 3 | 56.3 | 16529 | 101766 | 974 | `bili-cell-1796098394520` |
| `dsh-IC-GA-S6-CB` | IC→GA | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796178786055` |
| `dsh-IR-IC-S6-CB` | IR→IC | CB | 🔴 fail (H6) | D:✓✓⊙✓✓✓·✓ A:✓ B:⊙⊙✓⊙⊙ G:⊙⊙ H:✓⊙✗⊙✓ P:·· | 25 | 3 | — | 10622 | 33908 | 294 | `bili-cell-1796099368770` |
| `dsh-IR-AM-S6-CB` | IR→AM | CB | 🔴 fail (H6) | D:✓✓⊙✓✓✓·✓ A:✓ B:⊙⊙✓✓⊙ G:⊙⊙ H:✓⊙✗–✓ P:·· | 24 | 3 | — | 15596 | 46780 | 408 | `bili-cell-1796099662639` |
| `dsh-IR-GA-S6-CB` | IR→GA | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 2 | `bili-cell-1796178788666` |
| `dsh-AM-IC-S6-CB` | AM→IC | CB | 🔴 fail (G2,H6) | D:✓✓⊙✓✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:✓✗ H:✓⊙✗⊙✓ P:·· | 35 | 3 | 65.8 | 14876 | 143200 | 960 | `bili-cell-1796100070853` |
| `dsh-AM-IR-S6-CB` | AM→IR | CB | 🔴 fail (H6) | D:✓✓⊙⚠✓✓·✓ A:⊙ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙✗–✓ P:·· | 32 | 3 | 56.3 | 10827 | 29423 | 369 | `bili-cell-1796173382005` |
| `dsh-AM-GA-S6-CB` | AM→GA | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796178791240` |
| `dsh-GA-IC-S6-CB` | GA→IC | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 3 | `bili-cell-1796178793974` |
| `dsh-GA-IR-S6-CB` | GA→IR | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 2 | `bili-cell-1796178796367` |
| `dsh-GA-AM-S6-CB` | GA→AM | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚·✚ A:✚ B:✚✚✚✚✚ G:✚✚ H:✚✚✚✚✚ P:·· | 0 | 0 | — | — | — | 2 | `bili-cell-1796178798759` |
| `dsh-PRX-IR-S6-CB` | IC→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `dsh-PRX-AM-S6-CB` | IC→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `dsh-PRX-GA-S6-CB` | IC→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-IR-S6-CB` | IC→IR | CB | ⬜ not-built | — | — | — | — | — | — | 1 | `—` |
| `pi-IC-AM-S6-CB` | IC→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IC-GA-S6-CB` | IC→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-IC-S6-CB` | IR→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-AM-S6-CB` | IR→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-IR-GA-S6-CB` | IR→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-IC-S6-CB` | AM→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-IR-S6-CB` | AM→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `pi-AM-GA-S6-CB` | AM→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-IC-S6-CB` | IR→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-AM-S6-CB` | IR→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IR-GA-S6-CB` | IR→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-IR-S6-CB` | IC→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-AM-S6-CB` | IC→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `codex-IC-GA-S6-CB` | IC→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-IR-S6-CB` | IC→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-AM-S6-CB` | IC→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode-IC-GA-S6-CB` | IC→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-IC-S6-CB` | IR→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-AM-S6-CB` | IR→AM | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `opencode2-IR-GA-S6-CB` | IR→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-IC-S6-CB` | AM→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-IR-S6-CB` | AM→IR | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `claude-AM-GA-S6-CB` | AM→GA | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |

## N-A 格（696，按宿主 × 规则）

| 宿主 · 规则 | 格数 |
|---|---|
| aider · NA3 | 6 |
| amp · NA3 | 6 |
| antigravity · NA3 | 6 |
| claude · NA1 | 4 |
| claude · NA2 | 4 |
| claude · NA3 | 33 |
| claude · NA4 | 1 |
| codebuddy · NA3 | 6 |
| codex · NA1 | 8 |
| codex · NA2 | 8 |
| codex · NA3 | 66 |
| codex · NA4 | 2 |
| copilot · NA3 | 6 |
| crush · NA3 | 6 |
| dsh · NA1 | 20 |
| dsh · NA2 | 20 |
| dsh · NA3 | 165 |
| dsh · NA4 | 5 |
| gemini · NA3 | 6 |
| goose · NA3 | 6 |
| hermes · NA3 | 12 |
| iflow · NA3 | 6 |
| jcode · NA3 | 6 |
| kimi · NA3 | 12 |
| kiro · NA3 | 6 |
| mcode · NA3 | 6 |
| omp · NA3 | 12 |
| opencode · NA1 | 4 |
| opencode · NA2 | 4 |
| opencode · NA3 | 33 |
| opencode · NA4 | 1 |
| opencode2 · NA1 | 4 |
| opencode2 · NA2 | 4 |
| opencode2 · NA3 | 33 |
| opencode2 · NA4 | 1 |
| pi · NA1 | 12 |
| pi · NA2 | 12 |
| pi · NA3 | 99 |
| pi · NA4 | 3 |
| qoder · NA3 | 6 |
| qwen · NA3 | 6 |
| trae · NA3 | 6 |
| workbuddy · NA3 | 6 |
| zcode · NA3 | 12 |
| zed · NA3 | 6 |

## Envelope coverage（#8117，按宿主，新老两代分开）

> 证据都只取服务端（两代字段都在转发模型前被剥离，recorder 永远看不到）。**H7=新 Envelope**（PR #7983 v5，body `x_bili_env`）：接受=bili.log `envelope: create/append/minimal body spliced`；reanchor/replay=设计内恢复；collect「no x_bili_env」=该宿主不 attach（缺件答案，v1 范围仅 IC wire + egress-on，当前 master 仅 pi 宿主 attach——src/agent/pi.ts:755）。**H8=旧 msgid 通道**（#5874/#5825：body `biliMsgIds`/header `x-bili-msg-ids`/loopback harvest）：客户端自铸 id 落库 + [msgid]/[2x2] 信号；GA wire 按设计内容派生 skip（#6525 v1）。只统计已跑格。

### 新 Envelope（H7，x_bili_env）

| 宿主 | 结论 | 依据 |
|---|---|---|
| codex | ⊝ 仅 out-of-scope 格（按设计 skip） | 2 格 skip |
| dsh | ⬜ 没有（未 attach 新 Envelope） | 8 格 collect · 26 格 skip |
| omp | ⬜ 没有（未 attach 新 Envelope） | 2 格 collect · 2 格 skip |
| pi | ⬜ 没有（未 attach 新 Envelope） | 1 格 collect · 10 格 skip |

### 旧 msgid 通道（H8，biliMsgIds / x-bili-msg-ids / harvest）

| 宿主 | 结论 | 依据 |
|---|---|---|
| codex | ⬜ 没有（未观察到旧通道） | 2 格 collect |
| dsh | 🟡 有但部分通道坏（#8100 类） | 33 格 pass，其中 33 格 H6 红（id 落库不全：工具消息缺宿主 id → 降级 h_） |
| omp | ✅ 有（被接受且落库完整） | 4 格 pass |
| pi | 🟡 有但部分通道坏（#8100 类） | 9 格 pass，其中 6 格 H6 红（id 落库不全：工具消息缺宿主 id → 降级 h_） |
