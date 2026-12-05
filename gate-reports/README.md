# gate-reports/

bili gate 完整回归的报告与矩阵数据（设计见 discussion 8043，v2 评论）。

## 两级门禁模型

- **Tier 1（CI，无模型，stub 驱动）**：全部机制/协议位。上游换成 `scripts/gate/ledger/stubs/upstream.mjs`（canned 四线响应 + 前缀缓存模拟 + fault 注入 + 确定性读节拍 compress + read 计划回放），断言只读 egress 线形/存储/bili.log/recorder —— 确定、快、可进普通 CI。模型行为位（D3/D6/G1/G2）以 `--stub` 显式排除（skip 而非 fail）。
- **Tier 2（批跑/nightly，真模型）**：行为位（召回、守指令、真延迟、真缓存命中）。慢、会抖，低频跑（`nightly-gate.sh`）。

- `matrix/axes.json` — 轴取值：宿主×入站 wire 门表、4 出站 wire、7 场景、2 配置
- `matrix/na-rules.json` — 格级 N/A 裁剪规则（每条带理由）
- `matrix/layers.json` — 断言层定义（D/A/B/G/H 每格携带哪些断言、取数来源、enforced/collect）
- `baseline.json` — 阈值初值 + 来源说明（provenance）+ 格×断言覆盖位图（`cells` 由 report.mjs 写）+ **`perf` 段：每格性能基线**（p50/p95/max + 按 prompt 大小的分桶 p50，perf-baseline.mjs 建，evalG 有基线即强制）
- `cov.json` — 覆盖位图运行态（report.mjs 每格运行后更新；coverage.md 的数据源）
- `coverage.md` — 自动生成，勿手改
- `runs/` — 运行报告留档（baseline 报告提交入库；例行运行 .gitignore 掉，见下）
- `nightly/` — 定时跑批（scripts/gate/nightly-gate.sh，crontab 每日 04:30）的小 TSV 报告留档；大日志 .gitignore 掉
- `findings/` — 红格/阻塞/崩溃的诊断留档（每批次一份：单元格、证据、定性、处置；"保留红"条目是产品信号，见 2026-12-01-batchD-diagnosis.md）

## 工具（scripts/gate/ledger/）

```
node matrix.mjs expand|count|layers <cellId>|coverage    # 矩阵展开/计数/覆盖渲染
node ledger.mjs  --recorder .. --bililog .. --scenario .. --out run.jsonl --cell <id>
node assert.mjs  --ledger run.jsonl --cell <id> --baseline baseline.json [--storage dir] --out verdicts.json
node report.mjs  --verdicts verdicts.json --run-dir <dir> [--commit-report]
node cell-runner.mjs --cell dsh-IC-IC-S0-CA ...          # 分发器：按格路由到 drivers/s*-<host>.mjs
node perf-baseline.mjs --runs <dir>... [--update]        # 从已完跑构建 perf 基线（跨 run 取中位数）
node selftest.mjs                                         # 离线自检（合成数据，不碰模型）
node selftest-{pi,codexoc,claudeomp,s1s3,s2,s4s6,s5}.mjs  # 各宿主/场景 driver 自检（同样离线合成）
node selftest-envelope-gate.mjs [--tarball p]             # B-3/#8117: x_bili_env 拒收面探针（起真 bili 实例+stub 上游，不碰模型）
node selftest-dsh-extensions.mjs [--tarball p]            # B-6: dsh_* 扩展剥离/透传探针（stub 上游看转发 body，不碰模型）
node selftest-wire-matrix.mjs [--tarball p]               # 协议转换门禁: 出站线形/GA+AM 保真/#2645 pck A/B/GA stream 腿（W8）探针；含 2 条 by-design GATE-RED（非对角出站渲染未实现，跟踪不 fail）
node selftest-fault.mjs [--tarball p]                     # fault 容错族: 5xx 透传/退化轮重试(#732/#821)/延迟注入/#4124 overflow 免责/AM thinking 剥离重试(#5998)；stub 故障注入，不碰模型
node stubs/upstream.mjs --port N [--filler-tokens N ...]  # 共享 stub 上游（Tier 1 的 canned 模型）；CLI 独立运行或 import 进 cell-runner
```

Tier 1 格级跑法（stub 驱动，无模型）：`GATE_STUB=1 node cell-runner.mjs --cell dsh-AM-AM-S0-CA --tarball <p>`（S0 对角格；dsh-GA-* 门已按 axes v3 移出矩阵——宿主不会说 GA 入站）。`GATE_STUB=1` 把 cell 的上游换成一个 stub 子进程（宿主经 spawnSync 跑 turn 会冻结 cell-runner 事件循环，stub 必须独立进程；preflight 探针与 `/flush_cache` 同样落在 stub 上），并写 `stub-trace.jsonl`（逐请求决策日志：nudge 声音/压缩守卫/read 计划命中）。配套旋钮：`GATE_STUB_FILLER_TOKENS`（默认 128——canned 回复要短，长 filler 会反复重武装 50K 增长 nudge，把一次 fold 变成 nudge→fold 风暴）；`GATE_STUB_SMALL_WINDOW`（默认 65536——16K 小窗会让 shrink 后上下文静默溢出、preflight 在计划外时刻 fold；64K 高于 50K nudge 步长，折压只能来自 driver 自己制造的增长）。fold 压力由 `drivers/_stub-dsh.mjs` 的 t2/t5a 承担（IC/AM 各 40/46 次、IR 各 64/66 次 35 行分块 read——IR 单次 read 只落 ~650 token 有效内容，需更多轮次）。stub 决策纪律：**确定性读节拍 fold**——同一 turn（最后一条**带正文的**用户消息指纹为界；AM/GA 的工具结果是 role=user 但无 text 块，不算边界——否则每个 tool_result 轮都重置计数、节拍永远不触发）内已发放的 read 工具调用数 ≥ `GATE_STUB_FOLD_EVERY`（默认 24）即回 compress 工具调用、计数清零；read 计划是 prompt 里的字节序列、dsh 每条计划行恰好发一个 read（下述幂等性保证不重发），所以 fold 点在**任何机器上都落在固定计划位置**：t1（13 reads）不折（A1）、t2/t5a 各恰好折一次（A2/A3）、短 turn 零 read 不折（A1）。**刻意不依赖产品 nudge**：nudge 能否上线取决于 self-heal 闩（#4578，修复 PR #6194 open），它随轮次交错非确定触发——nudge 门控的 fold 让 t5a 的 fold 变成逐机器的掷硬币（首轮 CI 六个格全 folds=1、A2/A3 全红）；nudge 本身仍是产品侧位 D5（日志 `nudge INJECT`，与 stub 无关）。折叠范围 = 可见 ref 头部到倒数第二个（live 尾永不折；AM 无 tag 工具消息走 estEnd 跨度回退，span ≥4）；与已折区间重叠无害（KDD #12 共享 unit 投影重筛查）；历史尾部（≤2 条）带 compress 调用 = ACP loop 折后 re-request，永不双折；read 计划按 `path:offset` 全局幂等发放（fold 会裁掉历史 read 调用，按请求计数会无限重发同一 chunk 制造 nudge→fold 风暴，run5-7 实测）；历史首条 system 以 "Compression Philosophy" 开头 = 上一轮 fold 的 summary，此时只回短正文、绝不发工具调用。步骤序列与 s0-dsh.mjs 同形，expected 全空——召回位 D3/D6/G1/G2 在 `--stub` 下排除（canned 上游测不到模型脑子）。机制位（D8/D10/H1–H8/A 层 fold 机制/A11/P1/P2/B 层记账）照常 enforced；cov.json 里 stub 跑的格标 `lastMode: "stub"`，coverage.md 以 Ⓢ 与真模型判定区分。**已进普通 CI**：`ci.yml` 的 `gate-stub-cells` job（每次 push，ubuntu，无模型）跑全部 6 个 S0 对角格，入口 `node scripts/gate/ledger/stub-cells-ci.mjs`——判定策略 = 跟踪红允许清单（与 wire-matrix 探针同款纪律）：H6×3 CA 格（#8100）、IC-CB A2/A3 + 整个 B 层 B1–B7（#4578，修复 PR #6194 open——该格 nudge 被误压制、稳态窗口卡在刀刃上，B 层命中记账随之失真）允许红，清单外的红 = CI 红；允许的红变绿（对应 issue 修复后）自然放行。
一个格的完整生命周期：`cell-runner` 驱动宿主跑场景 → recorder/bili.log/scenario 三路证据 → `ledger.mjs` 合成 run.jsonl → `assert.mjs` 按 baseline 逐层判 → `report.mjs` 出 summary.md + 点亮 cov.json 位图 + 重渲染 coverage.md。

S0 对角 stub 矩阵首轮实测（2026-12-04，master 922c38ed + bili v0.1.218 tarball 5cf86515，scratch 保留 /tmp/bili-cell-final-*）：IR-CB 与 AM-CB **pass**；IC-CA / IR-CA / AM-CA 仅 H6 红（#8100 msgid 平面，已知产品缺陷）；**IC-CB 的 A2/A3 红 = 产品信号 #4578**（self-heal 误判：stub 每次紧急 nudge 都真压缩了，但折后低占用轮消费了压缩证据、不清零 idleStreak，第 5 次注入后误压制 nudge 10 分钟，t5a 整段 ARMED-SUPPRESSED——当前 master 仍复现，确定性时间线见 issue #4578 评论 2026-12-04；修复 PR #6194 open）。稳态缓存命中 59–94%（AM 93.7%，Anthropic input_tokens=new-only 语义见 #4128，stub 的 usageFor 按各线真实语义分叉）。
