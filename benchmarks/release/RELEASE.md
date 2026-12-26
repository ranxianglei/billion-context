# 发版前 benchmark SOP(billion-context)

**一句话:billion-context 每次发版前,跑 `benchmark/release-bench.sh`,拿到该版本的归档报告,确认记忆能力没有倒退,再合入发版。**

## 为什么需要它

功能 gate(gate:local 三车道 / gate 七车道)测的是「功能对不对」。但 billion-context 的核心卖点是**记忆/长程能力**——压缩、检索、超窗任务。这类能力没有单元测试能兜底,只能拿三方测评集(LME + MAB)量出来:

- **LME(LongMemEval-S,500 题)**:长对话历史精准检索。context ~145K,塞得进 256K 窗口 → 考「压缩别把能答的题答坏」。
- **MAB(MemoryAgentBench,32 例 × ~16 题)**:精准检索/测试时学习/长程理解/冲突消解。context 1-5MB 超窗 → 考「超窗任务从不可行变可行」。

两套都是双臂 A/B:`full`(不用 bc)vs `bc`(带 bc plugin),同模型同题同判分器,唯一变量是 plugin 开关。

## 怎么跑(一条命令)

```bash
cd benchmark

# 发版标准跑法:测候选版本(会重建镜像,把版本打进镜像 label)
./release-bench.sh --bili-version 0.1.220

# 可选参数:
#   --endpoint http://127.0.0.1:8399   模型端点(默认 8399,别和活跃 agent 会话抢同一张 GPU)
#   --model qwen4-35b-a3b              模型名
#   --n 500                            题数(默认 500 = 当前可跑全量)
#   --shards 4                         并行分片(多容器;GPU 富余时加速)
#   --label v0.1.220-rc1               归档名(默认 <版本>-<日期>)
#   --no-build                         不重建镜像,用现有的
#   --datasets lme|mab|lme,mab         只跑某套
```

首次跑会自动下载数据集(磁盘 ~470MB,`download-data.sh` 幂等)并构建镜像(~3-5min)。

## 产物(每次发版一份,永不覆盖)

| 路径 | 内容 |
|---|---|
| `results/releases/<label>/report.md` | 归档报告(总览表 + 每数据集双臂明细) |
| `results/releases/<label>/report.html` | 网页版 |
| `results/releases/<label>/summary.json` | 机器可读指标(供 diff/趋势) |
| `results/releases/<label>/meta.json` | 本次元数据(bili 版本/镜像 ID/模型/端点/规模) |
| `results/releases/LATEST.md` | 历史记录,最新在上,**自动算与上次的指标差值** |
| `results/runs/<label>/` | 原始结果(按 label 隔离;同 label 重跑 = 续跑) |

按 label 隔离是为了防混版:resume 机制会跳过已有结果的题,跨版本共用目录会让旧版本的题被跳过。

## 报告存档(每次跑完提交 PR,对标 gate-reports/)

上面 `results/releases/<label>/` 是跑批工作区的**本地产物**。要把报告**存进仓库**、形成「记忆能力随版本涨跌」的可追溯曲线,用:

```bash
./publish-report.sh <label> --pr
# 例:./publish-report.sh 0.1.220-20261215 --pr
```

它把 `results/releases/<label>/{report.md,report.html,summary.json,meta.json}` 提炼进仓库的 `benchmarks/release/reports/runs/<label>/`,重渲染 `reports/LATEST.md`(自动算与上次的差值),然后开一个存档 PR。`reports/` 目录对标 `gate-reports/`:那边存功能 gate 的报告与矩阵,这边存记忆能力 benchmark 的跑批报告。

- **入库的只有小报告产物**(每份 KB 级);原始跑批数据(transcript / oc-home 会话存储 / call-log,数百 MB)留本地 `results/runs/`,永不入库(`reports/.gitignore` 防御性排除)。
- `reports/findings/` 放诊断留档(每次跑批暴露的可疑/红格一份:数据集、臂、证据、定性、处置),对标 `gate-reports/findings/`;产品级缺陷同时开 issue,这里留一条指向它的记录。
- 存档 PR:分支 `YYYY-MM-DD_bench-report`,标题「存档 benchmark 报告:<label>」,body 带关键数 + `model: human` 行(脚本确定性生成,无模型参与)+ `no-close-object:` 行。

完整常规流程(发版前):**跑 `release-bench.sh` → 看 `results/releases/<label>/report.md` 判回归 → `publish-report.sh <label> --pr` 存档**。

## 怎么读报告(回归判据)

看 `report.md` 总览表 + `LATEST.md` 差值行:

1. **bc 臂准确率不能比上个发版版本明显下降**(同数据集同规模)。±2 分以内视为噪声波动(判分器是 LLM,有随机性);下降 >3 分要查原因(看 `results/runs/<label>/<ds>/bc/*/metrics.json` 的 judge 字段与 `call-log.json`;调用/裁判失败的题不计入分母,见 report 的「有效样本」)。
2. **full 臂是参照系**:full 大幅下降通常不是 bc 的锅,是模型端点/服务的问题(换端点重跑或查 GPU)。
3. **bc 臂耗时/ token 数**是成本指标:bc 本来就该比 full 多花(压缩、检索都是额外调用),看趋势不看绝对值。
4. **垃圾 run 已自动剔除**(steps=0 且无输出 = 超时/连接失败,不算答错);但「有效样本」数远低于预期时,说明基础设施在吞题,先修环境再下结论。
5. 历史基线(2026-12-07,v0.1.202,qwen4-35b-a3b):LME full 80.8% / bc 71.4%(500 题);MAB full 56.2% / bc 48.8%。**bc 的定位是让超窗任务可行(mincraft-pro:full 0/5 全瘫 vs bc 4/4),不是所有指标都赢 full**——LME 塞得进窗时压缩是净损失,这是已知特性,不算回归。

## 在发版流程中的位置

```
发版候选(rev/tag)
  ├─ gate:local 快速三车道(~4min)          ← 功能回归
  ├─ gate 七车道(~4-5h,可并行)             ← 完整车道
  ├─ release-bench.sh --bili-version X      ← 本 SOP:记忆能力 benchmark
  ├─ publish-report.sh <label> --pr         ← 报告存档入库(对标 gate-reports/)
  └─ release review playbook                ← 人工评审,合并留给人
```

benchmark 跑在候选 rev 上:`--bili-version` 传 npm 上已发布的候选版本号(或先 `npm pack` 本地版本装进镜像,改 Dockerfile 的 install 行)。报告链接贴进发版评审记录。

## 日常开发(非发版)

小规模验证管线用 `./docker-run.sh smoke both 1`(秒级);调数据集/判分器见 `benchmark/README.md`。