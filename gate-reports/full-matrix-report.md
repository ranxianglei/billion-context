# bili gate 全矩阵报告 — 2026-12-01 首轮全矩阵（H6 位生效）

> 生成: `scripts/gate/ledger/full-report.mjs --manifest /home/dog/tmp/batch-d/manifest.tsv --manifest /home/dog/tmp/batch-resume/manifest.tsv`（多个 manifest 按顺序合并，每格取最后一行；scratch verdicts.json 提供逐位明细）。
> 模型 8299 `qwen3.8-27b-w8a16`（262k 窗）· 矩阵 **928 raw / 232 有效**（主流 182 + 扩展 50）· N-A 696（4×4 保线代理裁定 NA3/NA4）。

**结果分布**（有效格 232）：✅ pass 10 · 🔴 fail 23 · ⚠ warn 7 · 🚫 ENV-BLOCKED 4 · not-built 48 · preflight 0 · crash 3 · ⬜ 未跑 137

**位图例**：✓ pass · ✗ fail · ⚠ warn · ⊙ collect（观测不判）· – skip（宿主/车道不适用）· ✚ blocked（环境挡）；列 `D:A:B:G:H` 顺序为该格 owned bits。
**†** = 该格跑批早于 H6 位上线，H6 未重判（dsh 车道按 #8100 预期红：工具消息缺宿主 id，整 dispatch 降级 h_）。

## S0 基准（fold 生命周期）

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S0-CA` | IC→IC | CA | 🔴 fail (B1,G1,G2,H6) | D:✓✓⊙✓✓✓ A:✓✓✓⊙⊙ B:✗✓✓⊙ G:✗✗ H:✓⊙✗✓⊙ | 13 | 2 | 43.4 | 12448 | 61483 | 290 | `bili-cell-1796174647600` |
| `dsh-IC-IC-S0-CB` † | IC→IC | CB | 🔴 fail (D6,A1) | D:✓✓⊙✓✗✓ A:✗✓✓⊙⊙ B:✓✓✓⊙ G:⊙⊙ H:✓⊙·✓⊙ | 35 | 5 | 60.7 | 7951 | 32733 | 377 | `bili-cell-1796069858883` |
| `dsh-IR-IR-S0-CA` | IR→IR | CA | 🔴 fail (D6,A2,A3,H6) | D:✓✓⊙✓✗✓ A:✓✗✗⊙⊙ B:⊙⊙✓✓ G:⊙⊙ H:✓⊙✗✓⊙ | 12 | 1 | — | 15042 | 25638 | 157 | `bili-cell-1796070235608` |
| `dsh-IR-IR-S0-CB` | IR→IR | CB | 🔴 fail (A1,A2,A3,H6) | D:✓✓⊙✓✓✓ A:✗✗✗⊙⊙ B:⊙⊙✓✓ G:⊙⊙ H:✓⊙✗✓⊙ | 14 | 2 | — | 10490 | 80149 | 259 | `bili-cell-1796070393159` |
| `dsh-AM-AM-S0-CA` † | AM→AM | CA | 🔴 fail (D6,A1,A2,A3,B1) | D:✓✓⊙✓✗✓ A:✗✗✗⊙⊙ B:✗✓✓✓ G:⊙⊙ H:✓⊙·✓⊙ | 13 | 2 | 43.5 | 17071 | 309069 | 485 | `bili-cell-1796070651649` |
| `dsh-AM-AM-S0-CB` | AM→AM | CB | 🔴 fail (B1,G2,H6) | D:✓✓⊙✓✓✓ A:✓✓✓⊙⊙ B:✗✓✓✓ G:✓✗ H:✓⊙✗✓⊙ | 20 | 2 | 42.2 | 10649 | 30019 | 227 | `bili-cell-1796071136336` |
| `dsh-GA-GA-S0-CA` | GA→GA | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-GA-S0-CB` | GA→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S0-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S0-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S0-CA` † | IC→IC | CA | 🔴 fail (D6,A2,A3) | D:✓✓⊙–✗✓ A:✓✗✗–– B:✓✓✓⊙ G:⊙⊙ H:✓⊙·–– | 9 | 0 | 84.4 | 5843 | 9782 | 299 | `bili-cell-1796127842065` |
| `pi-IC-IC-S0-CB` | IC→IC | CB | 🔴 fail (A2,A3) | D:✓✓⊙–✓✓ A:✓✗✗–– B:✓✓✓⊙ G:⊙⊙ H:✓⊙✓–⊙ | 23 | 0 | 92 | 2170 | 24222 | 145 | `bili-cell-1796142062796` |
| `pi-IR-IR-S0-CA` † | IR→IR | CA | 🔴 fail (D6,A2,A3,B1,B2) | D:✓✓⊙–✗✓ A:✓✗✗–– B:✗✗✓⊙ G:⊙⊙ H:✓⊙·–– | 7 | 0 | 46.5 | 7823 | 42549 | 378 | `bili-cell-1796136922528` |
| `pi-IR-IR-S0-CB` † | IR→IR | CB | 🔴 fail (D6,A2,A3) | D:✓✓⊙✓✗✓ A:✓✗✗–– B:✓✓✓⊙ G:⊙⊙ H:✓⊙·–– | 20 | 0 | 89 | 5015 | 37588 | 161 | `bili-cell-1796137300690` |
| `pi-AM-AM-S0-CA` † | AM→AM | CA | 🔴 fail (D6,A1,A2,A3) | D:✓✓⊙–✗✓ A:✗✗✗⊙⊙ B:✓✓✓⊙ G:⊙⊙ H:✓⊙·✓⊙ | 17 | 2 | 93.1 | 9348 | 74308 | 260 | `bili-cell-1796137462251` |
| `pi-AM-AM-S0-CB` † | AM→AM | CB | 🔴 fail (D6,A2,A3) | D:✓✓⊙–✗✓ A:✓✗✗–– B:✓✓✓⊙ G:⊙⊙ H:✓⊙·–⊙ | 10 | 0 | 75.3 | 16033 | 58526 | 197 | `bili-cell-1796137721656` |
| `codex-IR-IR-S0-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S0-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S0-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S0-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S0-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S0-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S0-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S0-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S0-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S0-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `omp-IC-IC-S0-CA` | IC→IC | CA | 🔴 fail (A1,A2,A3) | D:✓✓⊙✓✓✓ A:✗✗✗⊙⊙ B:✓✓✓⊙ G:⊙⊙ H:✓⊙–✓⊙ | 12 | 2 | 65.9 | 24190 | 45843 | 307 | `bili-cell-1796141282214` |
| `omp-IC-IC-S0-CB` | IC→IC | CB | ✅ pass | D:✓✓⊙✓✓✓ A:✓✓✓⊙⊙ B:✓✓✓⊙ G:⊙⊙ H:✓⊙–✓⊙ | 24 | 3 | 71.1 | 15870 | 66109 | 429 | `bili-cell-1796141588654` |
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
| `dsh-GA-GA-S1-CB` | GA→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S1-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S1-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S1-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S1-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S1-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S1-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S1-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S1-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S1-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |

## S2 切模型

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S2-CA` † | IC→IC | CA | 🔴 fail (B5) | D:✓✓⊙✓✓✓ B:✓✓✓⊙✗ G:⊙⊙ H:✓⊙· | 43 | 25 | 84.4 | 11671 | 69079 | 700 | `bili-cell-1796101106054` |
| `dsh-IC-IC-S2-CB` † | IC→IC | CB | 🔴 fail (B5) | D:✓✓⊙✓✓✓ B:✓✓✓⊙✗ G:⊙⊙ H:✓⊙· | 47 | 27 | 84.3 | 13176 | 336400 | 1088 | `bili-cell-1796101806600` |
| `dsh-IR-IR-S2-CA` † | IR→IR | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚ B:✚✚✚✚✚ G:✚✚ H:✚✚· | 0 | 0 | — | — | — | 2 | `bili-cell-1796102893479` |
| `dsh-IR-IR-S2-CB` † | IR→IR | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚ B:✚✚✚✚✚ G:✚✚ H:✚✚· | 0 | 0 | — | — | — | 3 | `bili-cell-1796102895990` |
| `dsh-AM-AM-S2-CA` † | AM→AM | CA | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚ B:✚✚✚✚✚ G:✚✚ H:✚✚· | 0 | 0 | — | — | — | 2 | `bili-cell-1796102898500` |
| `dsh-AM-AM-S2-CB` † | AM→AM | CB | 🚫 ENV-BLOCKED | D:✚✚✚✚✚✚ B:✚✚✚✚✚ G:✚✚ H:✚✚· | 0 | 0 | — | — | — | 3 | `bili-cell-1796102901053` |
| `dsh-GA-GA-S2-CA` | GA→GA | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-GA-S2-CB` | GA→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S2-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S2-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S2-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S2-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S2-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S2-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S2-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S2-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S2-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S2-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S2-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S2-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S2-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S2-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S2-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S2-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S2-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S2-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |

## S3 撤回

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S3-CA` † | IC→IC | CA | 🔴 fail (D6,B7) | D:✓✓⊙✓✗✓ B:✓✓✓✓✗ G:⊙⊙ H:✓⊙· | 41 | 13 | 84.5 | 6897 | 80315 | 435 | `bili-cell-1796071815968` |
| `dsh-IC-IC-S3-CB` † | IC→IC | CB | 🔴 fail (B1,B7) | D:✓✓⊙✓✓✓ B:✗✓✓✓✗ G:⊙⊙ H:✓⊙· | 17 | 2 | 15 | 11309 | 18252 | 188 | `bili-cell-1796072250632` |
| `dsh-IR-IR-S3-CA` † | IR→IR | CA | 🔴 fail (D6,B7) | D:✓✓⊙✓✗✓ B:⊙⊙✓✓✗ G:⊙⊙ H:✓⊙· | 7 | 1 | — | 15862 | 22777 | 411 | `bili-cell-1796072438846` |
| `dsh-IR-IR-S3-CB` † | IR→IR | CB | 🔴 fail (B7) | D:✓✓⊙✓✓✓ B:⊙⊙✓✓✗ G:⊙⊙ H:✓⊙· | 22 | 4 | — | 8553 | 41741 | 262 | `bili-cell-1796072850021` |
| `dsh-AM-AM-S3-CA` † | AM→AM | CA | 🔴 fail (D6,B7) | D:✓✓⊙✓✗✓ B:✓✓✓✓✗ G:⊙⊙ H:✓⊙· | 37 | 13 | 83.8 | 3604 | 41188 | 290 | `bili-cell-1796073112155` |
| `dsh-AM-AM-S3-CB` † | AM→AM | CB | 🔴 fail (B1,B3,B7) | D:✓✓⊙✓✓✓ B:✗✓✗✓✗ G:⊙⊙ H:✓⊙· | 23 | 5 | 14 | 12031 | 33410 | 325 | `bili-cell-1796073401553` |
| `dsh-GA-GA-S3-CA` | GA→GA | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-GA-S3-CB` | GA→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S3-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S3-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S3-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S3-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S3-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S3-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S3-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S3-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S3-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S3-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S3-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S3-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S3-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S3-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S3-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S3-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S3-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S3-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |

## S4 反复 restart

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IC-S4-CA` † | IC→IC | CA | ✅ pass | D:✓✓⊙✓✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙·⊙ | 12 | 1 | 66.3 | 5471 | 30319 | 164 | `bili-cell-1796087403955` |
| `dsh-IC-IC-S4-CB` † | IC→IC | CB | ⚠ warn | D:✓✓⊙⚠✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙·⊙ | 39 | 3 | 64.5 | 17654 | 75460 | 742 | `bili-cell-1796087567539` |
| `dsh-IR-IR-S4-CA` † | IR→IR | CA | ✅ pass | D:✓✓⊙✓✓✓ B:⊙⊙✓⊙⊙ G:⊙⊙ H:✓⊙·⊙ | 13 | 1 | — | 21453 | 86241 | 349 | `bili-cell-1796088311107` |
| `dsh-IR-IR-S4-CB` † | IR→IR | CB | ✅ pass | D:✓✓⊙✓✓✓ B:⊙⊙✓⊙⊙ G:⊙⊙ H:✓⊙·⊙ | 15 | 3 | — | 9216 | 41788 | 218 | `bili-cell-1796091619593` |
| `dsh-AM-AM-S4-CA` † | AM→AM | CA | ✅ pass | D:✓✓⊙✓✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙·⊙ | 12 | 1 | 56.2 | 5949 | 44506 | 163 | `bili-cell-1796091838060` |
| `dsh-AM-AM-S4-CB` † | AM→AM | CB | ⚠ warn | D:✓✓⊙⚠✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙·⊙ | 39 | 3 | 64.7 | 15474 | 64894 | 625 | `bili-cell-1796092000682` |
| `dsh-GA-GA-S4-CA` | GA→GA | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-GA-S4-CB` | GA→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S4-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S4-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S4-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S4-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S4-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S4-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S4-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S4-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S4-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S4-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S4-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S4-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S4-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S4-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S4-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S4-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S4-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S4-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `omp-IC-IC-S4-CA` | IC→IC | CA | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
| `omp-IC-IC-S4-CB` | IC→IC | CB | ⬜ not-built | — | — | — | — | — | — | 0 | `—` |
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
| `dsh-IC-IC-S5-CA` † | IC→IC | CA | ⚠ warn | D:✓✓⊙⚠✓✓ A:✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙· | 27 | 1 | 89.4 | 2500 | 71858 | 236 | `bili-cell-1796095381479` |
| `dsh-IC-IC-S5-CB` † | IC→IC | CB | ⚠ warn | D:✓✓⊙⚠✓✓ A:✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙· | 34 | 1 | 93.5 | 2164 | 50972 | 284 | `bili-cell-1796102910528` |
| `dsh-IR-IR-S5-CA` † | IR→IR | CA | ⚠ warn | D:✓✓⊙⚠✓✓ A:✓✓⊙✓ B:⊙⊙✓⊙ G:⊙⊙ H:✓⊙· | 30 | 1 | — | 2081 | 28408 | 262 | `bili-cell-1796095800401` |
| `dsh-IR-IR-S5-CB` † | IR→IR | CB | ⚠ warn | D:✓✓⊙⚠✓✓ A:✓✓⊙✓ B:⊙⊙✓⊙ G:⊙⊙ H:✓⊙· | 33 | 1 | — | 1407 | 78112 | 276 | `bili-cell-1796103194921` |
| `dsh-AM-AM-S5-CA` † | AM→AM | CA | 🔴 fail (D6) | D:✓✓⊙✓✗✓ A:✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙· | 32 | 2 | 90 | 3763 | 221861 | 468 | `bili-cell-1796096419520` |
| `dsh-AM-AM-S5-CB` † | AM→AM | CB | ✅ pass | D:✓✓⊙✓✓✓ A:✓✓⊙✓ B:✓✓✓⊙ G:⊙⊙ H:✓⊙· | 39 | 4 | 90.9 | 3920 | 217665 | 574 | `bili-cell-1796096887593` |
| `dsh-GA-GA-S5-CA` | GA→GA | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-GA-S5-CB` | GA→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S5-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IC-S5-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S5-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IC-S5-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S5-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IR-S5-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S5-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-AM-S5-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S5-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IR-S5-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S5-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IC-S5-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S5-CA` | IC→IC | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IC-S5-CB` | IC→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S5-CA` | IR→IR | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IR-S5-CB` | IR→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S5-CA` | AM→AM | CA | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-AM-S5-CB` | AM→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |

## S6 会话中切 wire

| 格 | 入→出 | 配置 | 结果 | 逐位 (D A B G H) | 调用 | fold | 稳态% | p50 ms | 峰值 ms | 耗时 s | scratch |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `dsh-IC-IR-S6-CB` † | IC→IR | CB | ✅ pass | D:✓✓⊙✓✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙· | 29 | 3 | 70.2 | 16287 | 135838 | 933 | `bili-cell-1796097463547` |
| `dsh-IC-AM-S6-CB` † | IC→AM | CB | ⚠ warn | D:✓✓⊙⚠✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙· | 40 | 3 | 56.3 | 16529 | 101766 | 974 | `bili-cell-1796098394520` |
| `dsh-IC-GA-S6-CB` | IC→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-IR-IC-S6-CB` † | IR→IC | CB | ✅ pass | D:✓✓⊙✓✓✓ B:⊙⊙✓⊙⊙ G:⊙⊙ H:✓⊙· | 25 | 3 | — | 10622 | 33908 | 294 | `bili-cell-1796099368770` |
| `dsh-IR-AM-S6-CB` † | IR→AM | CB | ✅ pass | D:✓✓⊙✓✓✓ B:⊙⊙✓✓⊙ G:⊙⊙ H:✓⊙· | 24 | 3 | — | 15596 | 46780 | 408 | `bili-cell-1796099662639` |
| `dsh-IR-GA-S6-CB` | IR→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-AM-IC-S6-CB` † | AM→IC | CB | ✅ pass | D:✓✓⊙✓✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙· | 35 | 3 | 65.8 | 14876 | 143200 | 960 | `bili-cell-1796100070853` |
| `dsh-AM-IR-S6-CB` | AM→IR | CB | 🔴 fail (H6) | D:✓✓⊙⚠✓✓ B:✓✓✓⊙✓ G:⊙⊙ H:✓⊙✗ | 32 | 3 | 56.3 | 10827 | 29423 | 369 | `bili-cell-1796173382005` |
| `dsh-AM-GA-S6-CB` | AM→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-IC-S6-CB` | GA→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-IR-S6-CB` | GA→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-GA-AM-S6-CB` | GA→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-IR-S6-CB` | IC→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-AM-S6-CB` | IC→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `dsh-PRX-GA-S6-CB` | IC→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-IR-S6-CB` | IC→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-AM-S6-CB` | IC→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IC-GA-S6-CB` | IC→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-IC-S6-CB` | IR→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-AM-S6-CB` | IR→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-IR-GA-S6-CB` | IR→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-IC-S6-CB` | AM→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-IR-S6-CB` | AM→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `pi-AM-GA-S6-CB` | AM→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-IC-S6-CB` | IR→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-AM-S6-CB` | IR→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IR-GA-S6-CB` | IR→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-IR-S6-CB` | IC→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-AM-S6-CB` | IC→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `codex-IC-GA-S6-CB` | IC→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-IR-S6-CB` | IC→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-AM-S6-CB` | IC→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode-IC-GA-S6-CB` | IC→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-IC-S6-CB` | IR→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-AM-S6-CB` | IR→AM | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `opencode2-IR-GA-S6-CB` | IR→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-IC-S6-CB` | AM→IC | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-IR-S6-CB` | AM→IR | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |
| `claude-AM-GA-S6-CB` | AM→GA | CB | ⬜ 未跑 | — | — | — | — | — | — | — | — |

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

## 未跑有效格清单（137）

- `dsh-GA-GA-S0-CA`
- `dsh-GA-GA-S0-CB`
- `dsh-PRX-IC-S0-CA`
- `dsh-PRX-IC-S0-CB`
- `codex-IR-IR-S0-CA`
- `codex-IR-IR-S0-CB`
- `codex-IC-IC-S0-CA`
- `codex-IC-IC-S0-CB`
- `opencode-IC-IC-S0-CA`
- `opencode-IC-IC-S0-CB`
- `opencode2-IR-IR-S0-CA`
- `opencode2-IR-IR-S0-CB`
- `claude-AM-AM-S0-CA`
- `claude-AM-AM-S0-CB`
- `dsh-GA-GA-S1-CB`
- `dsh-PRX-IC-S1-CB`
- `pi-IC-IC-S1-CB`
- `pi-IR-IR-S1-CB`
- `pi-AM-AM-S1-CB`
- `codex-IR-IR-S1-CB`
- `codex-IC-IC-S1-CB`
- `opencode-IC-IC-S1-CB`
- `opencode2-IR-IR-S1-CB`
- `claude-AM-AM-S1-CB`
- `dsh-GA-GA-S2-CA`
- `dsh-GA-GA-S2-CB`
- `dsh-PRX-IC-S2-CA`
- `dsh-PRX-IC-S2-CB`
- `pi-IC-IC-S2-CA`
- `pi-IC-IC-S2-CB`
- `pi-IR-IR-S2-CA`
- `pi-IR-IR-S2-CB`
- `pi-AM-AM-S2-CA`
- `pi-AM-AM-S2-CB`
- `codex-IR-IR-S2-CA`
- `codex-IR-IR-S2-CB`
- `codex-IC-IC-S2-CA`
- `codex-IC-IC-S2-CB`
- `opencode-IC-IC-S2-CA`
- `opencode-IC-IC-S2-CB`
- `opencode2-IR-IR-S2-CA`
- `opencode2-IR-IR-S2-CB`
- `claude-AM-AM-S2-CA`
- `claude-AM-AM-S2-CB`
- `dsh-GA-GA-S3-CA`
- `dsh-GA-GA-S3-CB`
- `dsh-PRX-IC-S3-CA`
- `dsh-PRX-IC-S3-CB`
- `pi-IC-IC-S3-CA`
- `pi-IC-IC-S3-CB`
- `pi-IR-IR-S3-CA`
- `pi-IR-IR-S3-CB`
- `pi-AM-AM-S3-CA`
- `pi-AM-AM-S3-CB`
- `codex-IR-IR-S3-CA`
- `codex-IR-IR-S3-CB`
- `codex-IC-IC-S3-CA`
- `codex-IC-IC-S3-CB`
- `opencode-IC-IC-S3-CA`
- `opencode-IC-IC-S3-CB`
- `opencode2-IR-IR-S3-CA`
- `opencode2-IR-IR-S3-CB`
- `claude-AM-AM-S3-CA`
- `claude-AM-AM-S3-CB`
- `dsh-GA-GA-S4-CA`
- `dsh-GA-GA-S4-CB`
- `dsh-PRX-IC-S4-CA`
- `dsh-PRX-IC-S4-CB`
- `pi-IC-IC-S4-CA`
- `pi-IC-IC-S4-CB`
- `pi-IR-IR-S4-CA`
- `pi-IR-IR-S4-CB`
- `pi-AM-AM-S4-CA`
- `pi-AM-AM-S4-CB`
- `codex-IR-IR-S4-CA`
- `codex-IR-IR-S4-CB`
- `codex-IC-IC-S4-CA`
- `codex-IC-IC-S4-CB`
- `opencode-IC-IC-S4-CA`
- `opencode-IC-IC-S4-CB`
- `opencode2-IR-IR-S4-CA`
- `opencode2-IR-IR-S4-CB`
- `claude-AM-AM-S4-CA`
- `claude-AM-AM-S4-CB`
- `dsh-GA-GA-S5-CA`
- `dsh-GA-GA-S5-CB`
- `dsh-PRX-IC-S5-CA`
- `dsh-PRX-IC-S5-CB`
- `pi-IC-IC-S5-CA`
- `pi-IC-IC-S5-CB`
- `pi-IR-IR-S5-CA`
- `pi-IR-IR-S5-CB`
- `pi-AM-AM-S5-CA`
- `pi-AM-AM-S5-CB`
- `codex-IR-IR-S5-CA`
- `codex-IR-IR-S5-CB`
- `codex-IC-IC-S5-CA`
- `codex-IC-IC-S5-CB`
- `opencode-IC-IC-S5-CA`
- `opencode-IC-IC-S5-CB`
- `opencode2-IR-IR-S5-CA`
- `opencode2-IR-IR-S5-CB`
- `claude-AM-AM-S5-CA`
- `claude-AM-AM-S5-CB`
- `dsh-IC-GA-S6-CB`
- `dsh-IR-GA-S6-CB`
- `dsh-AM-GA-S6-CB`
- `dsh-GA-IC-S6-CB`
- `dsh-GA-IR-S6-CB`
- `dsh-GA-AM-S6-CB`
- `dsh-PRX-IR-S6-CB`
- `dsh-PRX-AM-S6-CB`
- `dsh-PRX-GA-S6-CB`
- `pi-IC-IR-S6-CB`
- `pi-IC-AM-S6-CB`
- `pi-IC-GA-S6-CB`
- `pi-IR-IC-S6-CB`
- `pi-IR-AM-S6-CB`
- `pi-IR-GA-S6-CB`
- `pi-AM-IC-S6-CB`
- `pi-AM-IR-S6-CB`
- `pi-AM-GA-S6-CB`
- `codex-IR-IC-S6-CB`
- `codex-IR-AM-S6-CB`
- `codex-IR-GA-S6-CB`
- `codex-IC-IR-S6-CB`
- `codex-IC-AM-S6-CB`
- `codex-IC-GA-S6-CB`
- `opencode-IC-IR-S6-CB`
- `opencode-IC-AM-S6-CB`
- `opencode-IC-GA-S6-CB`
- `opencode2-IR-IC-S6-CB`
- `opencode2-IR-AM-S6-CB`
- `opencode2-IR-GA-S6-CB`
- `claude-AM-IC-S6-CB`
- `claude-AM-IR-S6-CB`
- `claude-AM-GA-S6-CB`
