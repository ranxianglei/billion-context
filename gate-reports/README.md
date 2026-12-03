# gate-reports/

bili gate 完整回归的报告与矩阵数据（设计见 discussion 8043，v2 评论）。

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
node selftest-wire-matrix.mjs [--tarball p]               # 协议转换门禁: 出站线形/GA+AM 保真/#2645 pck A/B 探针；含 2 条 by-design GATE-RED（非对角出站渲染未实现，跟踪不 fail）
```

一个格的完整生命周期：`cell-runner` 驱动宿主跑场景 → recorder/bili.log/scenario 三路证据 → `ledger.mjs` 合成 run.jsonl → `assert.mjs` 按 baseline 逐层判 → `report.mjs` 出 summary.md + 点亮 cov.json 位图 + 重渲染 coverage.md。
