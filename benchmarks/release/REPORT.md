# billion-context Benchmark 交付报告

生成:2026-12-09(更新 LME-500 全量结果)| 模型:qwen4-35b-a3b(本地 sglang,256K 窗)| 运行:Docker(`--network host`)| 全部开源可复现

## 一句话结论

**在 billion-context 被设计来解决的「长程/大上下文」任务上,不带它的模型会系统性崩溃(想瘫、0 产出),带它能稳定完成(0/5 → 4/4);在上下文塞得进窗口的任务上,压缩是净损失(我们如实承认 -9.4 分)。我们不夸大,边界讲清楚。**

---

## 🎯 实验一:mincraft-pro(长程编程,主力打脸证据)

**任务**:从零用纯 Java 实现「基本复刻原版 Minecraft 核心机制」——9 大系统(物品/世界区块/地形生成/挖掘重力/流体/玩家生存/物品栏合成熔炼/生物 AI/昼夜光照存档),约 2000 行代码。判分器隐藏,78 条断言(参考实现 78/78,破坏版 75/78 证判别力)。

**A/B**:同模型 / 同任务 / 同判分器 / 同 30min 预算,唯一差别 = 带不带 billion-context。

| 指标 | full(不带 bc) | bc(带 billion-context) |
|---|---|---|
| **质量(断言通过率)** | **0%(0/5 完成)** | **96.5%(4/4 完成)** |
| 完成 run 数 | 0 / 5 | 4 / 4 |
| 耗时 | 193.7s | 1699.8s |
| 步骤 | 1.0 | 58.3 |
| 工具调用 | 0.0 | 106.8 |
| 上下文 tokens | 10927 | 3367157 |
| 输出 tokens | 0 | 82440 |
| 总 tokens | 10927 | 3449597 |

### 关键发现:full 臂「想瘫」(reasoning paralysis),不是手气差

- **full 5/5 全崩**:模型面对 2000 行大工程,一口气生成 **2.0万–3.0万 reasoning token**(含一次 64k 输出预算诊断 run,想了 30214 token 仍自行 `reason=stop`),然后 **0 输出 / 0 工具调用 / 0 行代码**直接结束。
- **64k 诊断坐实非参数问题**:把输出预算从 49152 抬到 65536,full 臂照样想瘫(reasoning 30214 < 65536,是模型自己停的)。**黑子说「调参就行」→ 实测打脸。**
- **bc 4/4 全完成**:每次真写 1600+ 行 Java(15 个文件),96.5% 断言通过。模型「小步思考、立刻动手」(每步想几十~几百 token 就调工具)。
- **机制**:首步上下文才 10927 token(远未触发压缩门控),所以这不是压缩的功劳,是 **billion-context 注入的行为引导(directive/doctrine)改变了模型的工作方式**——把「一口气想完整个工程」变成「边想边做」。
- **效应 100% 一致、无重叠**:5 次 full 全瘫,4 次 bc 全成。同模型同任务,唯一变量是带不带 bc。

> 这就是对「随便跑了下就来黑」的直接回应:在 billion-context 被设计来解决的任务类型上,不带它 = 系统性崩溃,带它 = 稳定完成。可复现、开源、判分器公开。

---

## 📊 实验二:LME-500(记忆 QA 全量,诚实边界)

**任务**:LongMemEval-S **全量**(官方公开数据,ICLR 2025 / MIT),500 题 × 双臂 = 1000 跑。每题的历史 session(~145K tokens)批处理增量喂进同一会话,末尾提问。裁判 = qwen4-35b-a3b(复刻官方 anscheck 模板,temperature=0,**严格口径「只含子集 → 判错」**)。数据干净:两臂各 500 题、**零垃圾 run**。

| 指标 | full(不带 bc) | bc(带 billion-context) |
|---|---|---|
| **准确率** | **80.8%(404/500)** | **71.4%(357/500)** |
| 平均步骤 | 7 | 10 |
| 平均上下文 tokens | 554077 | 658780 |
| 平均缓存命中 | 444855 | 380981 |
| 平均输出 tokens | 175 | 4177(24×) |
| 平均总 tokens | 554252 | 662957 |
| 平均耗时 | 28.9s | 197.9s(**6.8×**) |

按题型(full / bc):knowledge-update 72/78 vs 64/78 · multi-session 114/133 vs 90/133 · single-session-assistant 56/56 vs 52/56 · single-session-preference 26/30 vs 19/30 · single-session-user 67/70 vs 62/70 · temporal-reasoning 69/133 vs **70/133**(唯一 bc 略胜)。

### 关键发现:上下文塞得进窗口时,压缩是净损失(且显著)

- **full 赢 9.4 分(80.8% vs 71.4%)**:n=500 下差距 ≈3.5 个标准误,**统计显著、不是噪声**(之前 48 题小样本显「打平」是样本不够,全量暴露了真实差距)。
- **bc 更慢更贵**:耗时 6.8×、输出 token 24×(model-driven 压缩 = 额外 LLM 调用生成摘要)。
- **为什么**:LME-S 单题上下文 ~145K < 256K 窗,full 臂一次塞得下、不溢出;但 bc 臂仍照常压缩(145K 已超过压缩门控阈值),**压缩把精准记忆检索要用的细节压丢了** → bc 答得更差。
- **诚实结论**:**billion-context 不是万能药**。在上下文塞得进窗口的任务上,压缩是净损失(而且显著)。这条边界不回避,讲清楚反而更可辩护。

> **对 billion-context 项目的可执行反馈**:LME-500 指出一个真实改进点——加一条**「无需压缩快路径」**(上下文远低于窗口阈值、且任务不需要长程记忆时,跳过/抑制压缩),避免在轻量任务上空转还丢准确率。这正是 benchmark 该暴露的问题:「如果真有问题我们修复」。

---

## 这两个实验合起来说明什么

| | mincraft-pro(长程/超窗) | LME-500(记忆,塞得进窗) |
|---|---|---|
| full 臂 | **系统性崩溃**(想瘫 0 代码,0/5) | **赢**(80.8%,上下文不溢出) |
| bc 臂 | **稳定完成**(96.5%,4/4) | 净损失(71.4%,压缩压丢细节) |
| 结论 | bc 价值区:把不可行变可行 | bc 开销区:无溢出可防,压缩纯成本 |

**billion-context 的价值真实、但边界清晰**:在它被设计来解决的长程/超窗任务上,是「能完成 vs 崩溃」的区别(0/5 → 4/4);在上下文塞得进窗口的任务上,压缩是净损失(我们如实承认 -9.4 分,不回避)。一个开源、公开、可复现、连对自己不利的数据都如实呈现的 benchmark,才是对「为黑而黑」最有力的回应——同时这份数据也反过来指向 billion-context 一个真实改进点(无需压缩快路径)。

---

## 方法论(可复现)

- **A/B 对照**:同模型(qwen4-35b-a3b)/ 同任务 / 同判分器 / 同预算,唯一变量 = billion-context native plugin 开(bc)vs 关(full)。
- **隔离**:每 run 独立 HOME/XDG,结果可追溯(transcript + metrics + bili 日志)。
- **指标口径**:质量=判分器断言通过率;耗时=wall-clock;步骤=step 数;花费=token 用量(`contextInput = input + cache.read`,本地模型 cost=0 无定价)。
- **Docker**:`node:22-slim + openjdk-17 + @opencode/cli@2.4.5 + billion-context@0.1.219`,固定版本。
- **端点**:不同实验批次用过不同的本地推理端点(量化配置也可能不同);**每个实验内部 A/B 两臂恒同端点,对比公平**。端点间的绝对分可能略有差异,但不影响 A/B 差值结论。
- **诚实边界**:① 单一模型(mincraft-pro 5 full vs 4 bc / LME 500 题×双臂,各臂零垃圾 run),效应一致;② mincraft-pro 的 full 崩溃是「模型+缺引导」的系统行为,机制(directive 引导)是合理假设、非穷尽证明;③ LME 裁判是同一模型(对称偏差,复刻官方 anscheck 严格模板「只含子集→判错」);④ LME 上 full 赢 9.4 分(压缩在塞得进窗时是净损失),如实呈现、不回避;⑤ temporal-reasoning 是 LME 最难题型(两臂均 ~52%),是模型能力边界。

## 如何复现

```bash
# 0) 准备:构建镜像 + 下载数据集(LME/MAB 公开数据;CB 已弃)
docker build -t bilibentmark .
./download-data.sh                       # 幂等;国内可 HF_ENDPOINT=https://hf-mirror.com ./download-data.sh

# 1) 一键跑全部(LME-500 + MAB-500,断点续传,分片并行,末尾出统一报告)
./benchmark/run-all.sh --endpoint http://host:PORT --shards 4 --use-docker
#    产物:results/UNIFIED/report.md + report.html

# 2) 单跑某一类(示例:LME 分片)
docker run --rm --network host -v "$PWD/results:/bench/results" -e BILI_ZONE_PORT=19500 bilibentmark \
  node /bench/run-lme.mjs --n 500 --shard 0/4 --arm both --endpoint http://host:PORT --out /bench/results/lme-500

# 3) 长程编程王牌任务(需 Java 判分)
./docker-run.sh mincraft-pro both 1
```

报告文件:`results/mincraft-pro/report.md` · `results/lme-500/report.md` · `results/mab-500/report.md` · 统一报告 `results/UNIFIED/report.{md,html}` · 本报告 `REPORT.md`