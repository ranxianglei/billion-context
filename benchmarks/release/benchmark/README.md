# billion-context benchmark

**用 vs 不用 billion-context 的 A/B 对照基准。** 同一个模型、同一批任务、同一套判分器,唯一变量 = 带不带 billion-context(原生 plugin)。开源、公开、可复现:克隆下来 → 一条命令重跑 → 出报告。

## 测什么(四指标)

| 指标 | 来源 |
|---|---|
| ① 任务质量 | 判分器(pass@k / 通过率 / patch 相似度) |
| ② 耗时 | wall-clock |
| ③ 调用步骤 | tool-call / step 数 |
| ④ 花费 | 上下文 tokens(模型处理总 prompt)+ 缓存命中 + 输出 tokens |

## 数据集(LME-500 + MAB;CB 已弃)

| 数据集 | 类型 | 题数 | 考什么 | runner |
|---|---|---|---|---|
| **LongMemEval-S**(LME) | 记忆问答 | 500 | 长对话历史里精准检索/推理(6 题型:单会话用户/助手/偏好、多会话、时序推理、知识更新) | `run-lme.mjs` |
| **MemoryAgentBench**(MAB) | 记忆问答 | ~500 QA(32 例) | 4 能力:精准检索/测试时学习/长程理解/冲突消解;**context 常 1-5MB(超窗口)** | `run-mab.mjs` |

> **ContextBench(CB,SWE-bench Verified)已弃用**:轻量版指标是 patch 相似度(定位+内容重叠),两臂都 >92%、无区分度,反而会被反过来打;真 SWE-bench 评分要 58 个 repo 的 docker 环境(~9GB×58),不划算。`run-cb.mjs`/`convert-cb.mjs` 保留作历史记录,CB 数据不再下载(`download-data.sh` 已去掉 CB 段),需要时可重启。
>
> **诚实定位**:LME/MAB 是记忆问答。LME 的 context(~145K)塞得进 256K 窗 → full 不崩,**full 反而赢**(压缩是净损失,-9.4 分);MAB 的 context(1-5MB)超窗 → 考 bc 的长程能力。**bc 的核心主张是「让超窗/长程任务从不可行变可行」(见 mincraft-pro 王牌:full 0/5 全瘫 vs bc 4/4 完成),不是「普遍更强」。**

## 怎么跑

### 发版前(标准 SOP)
```bash
cd benchmark
./release-bench.sh --bili-version <候选版本>   # 一条命令:建镜像→跑 LME+MAB 双臂→归档报告→更新 LATEST.md
./publish-report.sh <label> --pr               # 报告存档进仓库 reports/ + 开存档 PR(对标 gate-reports/)
```
详见根目录 `RELEASE.md`(回归判据、产物结构、报告存档、在发版流程中的位置)。

### 前置
- Docker(镜像 `bilibentmark`:node:22 + openjdk-17 + `@opencode/cli` + `billion-context`)。
- 一个 OpenAI 兼容模型端点(默认 `http://127.0.0.1:8399`,模型 `qwen4-35b-a3b`)。
- **端点别和当前活跃的 agent 会话抢同一张 GPU**(争用会让大 context prefill 慢 20× → 超时废数据)。

### 一键全跑
```bash
cd benchmark
./run-all.sh --endpoint http://127.0.0.1:8399 --n 500 --shards 4 --use-docker
# 产物:results/{lme-500,mab-500}/ + results/UNIFIED/report.{md,html}
```

### 单跑某套
```bash
# runner 在上一级(release 根目录),benchmark/ 下用 ../ 前缀:
node ../run-lme.mjs --n 500 --arm both --endpoint http://127.0.0.1:8399 --out results/lme-500 --shard 0/4
node ../run-mab.mjs --n 500 --maxq 16 --arm both --endpoint http://127.0.0.1:8399 --out results/mab-500 --shard 0/4
# 汇总报告(gen-report 在本目录;从 release 根目录跑,让 --results results 指到根下 results/):
node benchmark/gen-report.mjs --results results --out results/UNIFIED
```

### 关键参数
- `--arm both|full|bc`:`full`=直连模型(不用 bc);`bc`=带 billion-context 原生 plugin。
- `--shard k/n`:分片并行(多容器,各占唯一 `BILI_ZONE_PORT`)。
- `--endpoint` / `--model`:模型端点 / 模型名。
- **resume**:已有完整判分(`judged:true`)的题自动跳过;连接失败/未判分(`judged:false`)的题会重跑或只补判分,不会把故障当答错锁死。

## A/B 公平性(防碰瓷)
- 两臂**同喂法**:批次构造在 arm 分支外共用,两臂输入序列/调用次数/批次数完全一致(已逐题核实 nBatches 相等)。
- 两臂**同模型、同任务、同判分器**,唯一差 = bc plugin 开/关。
- 判分器对参考实现给满分、对破坏版给低分(判别力已验证)。
- 原始日志(transcript/metrics.json/call-log.json)全部落盘可复核;判分结果在 metrics.json 的 judge/correct 字段。

## 复现承诺
- 任务题面、判分器、参考实现全部入库(公开)。
- 锁模型版本 + 锁端点配置。
- 原始日志落盘可复核。
- Docker 镜像构建可复现(见 Dockerfile)。

## 目录
```
benchmark/        ← 你在这(项目门面 + 一键脚本 + 统一报告器)
  release-bench.sh 发版前 SOP 入口(建镜像→跑→归档→LATEST.md 差值)
  publish-report.sh 报告存档进仓库 reports/ + 开存档 PR(对标 gate-reports/)
  run-all.sh      一键跑 LME+MAB + 出报告
  gen-report.mjs  汇总 → report.md/html/summary.json(自动剔垃圾 run)
  render-latest.mjs 从 reports/runs/ 重渲染 LATEST.md 历史(幂等)
  README.md       本文件
run-lme.mjs       LME harness(批处理增量喂,双臂同喂)
run-mab.mjs       MAB harness(chunk 增量喂 + 逐题判分)
run-cb.mjs        CB harness(轻量 patch 比对,已弃用)
lib/              config/metrics/runner/report 公共库
tasks/            数据集 + 判分器 + 参考实现(lme/mab/mincraft;cb 保留)
results/          跑出来的结果(本地,不入库;runs/<label>/ 按版本隔离;releases/<label>/ 归档报告;LATEST.md 历史)
reports/          报告存档(入库,对标 gate-reports/:runs/<label>/ 小报告产物 + LATEST.md 历史 + findings/ 诊断)
RELEASE.md        发版 benchmark SOP(根目录)
```
