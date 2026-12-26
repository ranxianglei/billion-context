# billion-context benchmark

用**开源、公开、可复现**的方式回答一个问题:**billion-context 到底有没有用?**

不靠嘴炮、不靠随手一跑。同一模型、同一任务、同一判分器,跑两臂 A/B:

- **`full` 臂** = 不用 billion-context(agent 直连模型,上下文不压缩)。
- **`bc` 臂** = 用 billion-context(opencode2 native plugin 开启,长会话自动压缩折叠)。

对比四个硬指标:**① 任务质量 ② 耗时 ③ 调用步骤 ④ 花费**。真有问题就修,没问题就拿数据说话。

> **与仓库现有 `benchmarks/third-party-1500/` 报告的关系**:那份报告(DeepSeek V4.1 Flash、5 臂含 3 条 RAG、真美元成本)是**官方多臂对比战绩**,但只有结果、没有 harness 代码,**不可复现**。本 benchmark 是它的**互补**而非替代:① **全本地、Docker 克隆即跑**(qwen4-35b-a3b,零 API、零密钥,任何人拉镜像即可验证);② 补上报告没有的**长程 agentic 任务证据**(mincraft-pro:`full` 5/5 全瘫 0 行代码 vs `bc` 4/4 完成 96%)。两者模型/臂数/成本口径不同,互为补充。

---

## 为什么这么设计

市面上质疑 billion-context 的声音,多数是"随手跑一下"得到的,没有对照、不可复现。这个 benchmark 的原则:

1. **A/B 唯一变量**:两臂除了"billion-context plugin 开/关",其他全相同(同模型、同任务、同判分器、同 Java/运行时版本、同超时)。
2. **指标对齐公开学术/业界口径**:质量用判分器通过率(对标 SWE-bench 的 pass@k)、耗时=wall-clock、步骤=agent 轮数、花费=模型实际处理的 token 量(本地模型无定价,token 即算力代理)。
3. **全程留原始日志**:每次 run 的完整 JSONL transcript、metrics、grade 输出都落盘,可复查、可复跑。
4. **版本固定**:模型、opencode、billion-context 版本写死在 Dockerfile,任何人拉镜像就能复现。

---

## 四个指标怎么来的

| 指标 | 来源 | 说明 |
|---|---|---|
| **任务质量** | 判分器(grader) | 每个任务自带客观判分器,输出 `score/total`。质量 = 通过率。 |
| **耗时** | harness 量的 wall-clock | 从 spawn 到 agent 结束的真实时间。 |
| **调用步骤** | JSONL 里 `step_finish` 事件数 | agent 跑了多少轮(每轮 = 一次模型调用 + 工具执行)。 |
| **花费** | token 用量 | 见下方 token 语义。本地模型 `cost=0`,故以 token 计。 |

### ⚠ token 语义(实测确认,重要)

opencode 的 `step_finish.tokens` 把 prompt 拆成两块:

- `tokens.input` = **未缓存**的 prompt tokens
- `tokens.cache.read` = **缓存命中**的 prompt tokens

**模型实际处理的总上下文 = `input + cache.read`**(不是裸 `input`)。

实测:同一个 7060-token 的 prompt,冷跑 `input=7060 cache.read=0`,热跑 `input=788 cache.read=6272`——裸 `input` 在热跑时会严重低估(788 vs 真实 7060)。所以本 benchmark 的"花费/上下文"一律用 **`contextInput = input + cache.read`**。压缩(billion-context)主攻的正是这个总量:长会话下让它不随步数线性爆炸。

---

## A/B 两臂到底差在哪

两臂都用 **opencode2** 跑任务,provider 都直连同一个模型端点(如 `http://127.0.0.1:8399/v1`)。唯一差别:

- **`full` 臂**:opencode 配置里**不加载** billion-context plugin。
- **`bc` 臂**:opencode 配置里**加载** billion-context native plugin(`dist/agent/opencode-native.js`),并设 `compaction.auto:false`(压缩交给 billion-context,不用 opencode 自带的)。

`bc` 臂跑起来后,billion-context plugin 会**自举一个本地代理**(`127.0.0.1:随机端口`),拦截模型流量、在长会话触发阈值时把旧上下文压缩折叠,再转发给真实模型。harness 会从隔离 HOME 下的 `bili.log` 校验代理是否健康启动(没降级直连),避免"假阴性"(bc 臂其实没压缩,却当成压缩的效果)。

> 为什么用 native plugin 而不是手写 `/bili/` 代理:这是 billion-context 官方推荐的 OpenCode 2.x 接法,也是真实用户拿到的形态。用它做 benchmark 最可信——"用户实际怎么装,我们就怎么测"。

---

## 公开题库 benchmark:克隆即跑(LME + MemoryAgentBench)

题库 benchmark = 公开数据集,A/B 对比「用 vs 不用 billion-context」(同模型、同任务、同判分器,唯一变量 = 带不带 billion-context 插件):

| 数据集 | 题数 | 类型 | 状态 | 上游(HuggingFace) |
|---|---|---|---|---|
| LongMemEval-S (LME) | 500 | 记忆问答(长对话检索) | ✅ 已跑完:full 80.8% / bc 71.4% | `xiaowu0162/longmemeval-cleaned` |
| MemoryAgentBench (MAB) | 482 QA(32 例) | 记忆问答(AR/TTL/LRU/CR) | ✅ 已跑完:full 56.2% / bc 48.8% | `ai-hyz/MemoryAgentBench` |
| ContextBench (CB) | 500 | SWE-bench Verified(代码修复) | ⏸ 默认弃用(见下注) | `Contextbench/ContextBench` |

> **CB 为何默认弃用**:CB 是 agentic 代码修复任务,但轻量版判分(patch 相似度)无区分度(两臂 >92%,反被碰瓷攻);真 SWE-bench f2p/p2p 判分需给 58 个仓库各搭环境(20-40h 重活)。故默认不跑,`run-cb.mjs` 保留、需要时可启用。
>
> **结果怎么读(诚实)**:LME/MAB 都是记忆问答,上下文塞得进(或接近)256K 窗口 → `full` 臂(含 opencode 原生压缩)赢,bc 压缩在这类任务是净开销(更慢、输出多 ~16-24×、准确率略低)。**bc 的主场不在题库,在长程 agentic 任务**(见下方 mincraft-pro:full 0/5 全瘫 vs bc 4/4 完成)。题库的价值是证明「bc 在记忆任务上不吃亏到失控 + 可复现」,不是「bc 更强」。

**数据不入库**(~460MB,由脚本从 HuggingFace 拉取,.gitignore 已排除)。克隆后三步:

```bash
# ① 拉数据(默认 huggingface.co;国内可 HF_ENDPOINT=https://hf-mirror.com;代理走 HTTPS_PROXY 环境变量)
./download-data.sh

# ② 一键跑 LME+MAB(默认 full+bc 双臂、断点续传;--shards N 并行分片;--endpoint 指定模型服务)
./benchmark/run-all.sh --endpoint http://127.0.0.1:8399 --shards 4

# ③ 出统一报告(results/UNIFIED/report.md + report.html;自动剔除超时/争用的垃圾 run)
node benchmark/gen-report.mjs --results results --out results/UNIFIED
```

> - `run-all.sh` 也支持 `USE_DOCKER=1` 在容器内跑(见下节 Docker)。
> - 断点续传:各 runner 都按 `results/<数据集>/<臂>/<题>/metrics.json` 是否存在跳过,容器被杀/重启不丢已完成题。

---

## 快速开始(Docker,推荐)

容器内跑,模型在宿主(用 `--network host` 让容器摸到 `127.0.0.1:8399`)。

```bash
# 构建镜像(装 Java + opencode/cli + billion-context,版本固定)
docker build -t bilibentmark .

# 国内构建加速(可选;默认官方源,保证公开镜像在任何网络可复现):
docker build -t bilibentmark \
  --build-arg APT_MIRROR=mirrors.tuna.tsinghua.edu.cn \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com .

# 跑 smoke(验证管线,两臂)
docker run --rm --network host bilibentmark

# 跑指定任务(两臂各 1 次)
docker run --rm --network host bilibentmark node run.mjs --task mincraft --arm both --runs 1

# 覆盖模型端点/模型(默认读 Dockerfile ENV)
docker run --rm --network host \
  -e BENCH_MODEL_ENDPOINT=http://127.0.0.1:8399 \
  -e BENCH_MODEL=qwen4-35b-a3b \
  bilibentmark node run.mjs --task <id> --arm both --runs 3
```

### 本机直接跑(开发用)

```bash
cp .env.example .env   # 填模型端点/二进制路径
node run.mjs --task smoke --arm both --out results
```

---

## 任务格式

每个任务 = `tasks/<id>/task.json`:

```jsonc
{
  "id": "smoke",
  "prompt": "Reply with exactly one word: PONG",   // 给 agent 的指令
  "timeoutMs": 120000,                              // 单 run 超时
  "grader": {                                       // 客观判分器
    "type": "transcript-contains",                  // 或 "command"
    "expect": "PONG"
  }
}
```

判分器两种类型:

- **`transcript-contains`**:agent 最终输出含某字符串即通过(适合简单任务)。
- **`command`**:在 workspace 跑一条命令(如编译+测试脚本),命令 stdout 输出 JSON `{score, passed, total, details[]}`(适合 mincraft 这种"编译 agent 的 Java + 跑 JUnit + 数通过数")。

每 run 产出:`results/<task>/<arm>/run<N>-<ts>/` 下的 `metrics.json`(四指标)、`transcript.jsonl`(完整原始事件)、`run.log`、`grade.log`(判分器输出)。任务级汇总:`results/<task>/report.json` + `report.md`(对比表)。

---

## 任务清单

| 任务 | 状态 | 说明 |
|---|---|---|
| `smoke` | ✅ 管线验证 | 一句话任务,验两臂链路 + 判分 + 报告。短任务下 bc 比 full 多 ~4.7K token(常驻 doctrine 开销)——这是诚实的:bc 不是为短任务设计。 |
| `mincraft` | ✅ 判分套件已验证 | 用 Java 从零实现迷你 Minecraft 子集(6 特性),40 断言。参考实现 40/40、破坏版 36/40(有判别力)。较短,被 mincraft-pro 取代为主力。见 `tasks/mincraft/SPEC.md`。 |
| **`mincraft-pro`** | ✅ **主力·headline** | 用 Java 从零实现「基本复刻原版 Minecraft」(~2000 行,9 大系统:物品/世界区块/地形生成/挖掘重力/流体/玩家生存/物品栏合成熔炼/生物AI战斗/昼夜光照存档),**78 断言**。参考实现 78/78、破坏版 75/78(判别力)。**实测结果:不带 bc `full` 5/5 全「想瘫」0 代码;带 bc `bc` 4/4 稳定 96~97%**(见 `results/mincraft-pro/report.md`)。见 `tasks/mincraft-pro/SPEC.md`。 |
| `lme-1500`(memory QA) | ✅ harness 已验证 | LongMemEval-S 记忆问答(官方公开数据,500 题)。**批处理增量喂**:每题 ~48 个 haystack session 按字节打包(~100KB/批)增量喂进同一会话,末尾提问;两臂同喂法,唯一差=bc plugin 开/关;裁判=qwen4-35b-a3b(复刻官方 anscheck 模板)。默认全量跑 500 题(`--stratify k` 每题型分层抽样、`--types`、`--n` 可子抽样)。见 `run-lme.mjs`。 |
| 长编程任务(1000~5000 步) | 📋 计划 | 更大规模真实长程开发任务(待选型,需与用户讨论)。 |

### 美观/可用性 = 附加分(不进核心总分)

mincraft 除核心 6 特性(客观判分,进总分)外,附带**视觉附加分**:判分器侧一个确定性渲染器(`renderer/VoxelRenderer.java`,纯 JDK,等轴测投影出 PNG,同世界同图)把 agent 建的体素世界画出来,再用 VLM(本模型支持图片/视频)对"美观/可用性"打分。**附加分单独报告,绝不混进核心可复现总分**——核心分是硬判分(编译+测试通过率),附加分是软指标(配对比较:同裁判同 prompt 跑两臂,噪声对称)。

### 为什么长任务是关键

billion-context 的价值是"**马拉松现象**":短会话测不出来。论文受控实验里,62% 的压缩量发生在 >1000 消息的会话(占全部会话 1.3%)。所以:

- **短任务(smoke)**:bc 反而多花 token(doctrine 常驻开销)。这诚实呈现,不藏。
- **长任务(mincraft 等)**:full 臂上下文随步数线性涨、最终撞窗丢前文;bc 臂压缩折叠、上下文有界。这才是 bc 的主场,也是 benchmark 的重点。

---

## 目录结构

```
run.mjs              # CLI 入口(编译+判分型任务,如 mincraft-pro)
run-lme.mjs          # LME 记忆 QA harness(批处理增量喂 + 官方 anscheck 裁判)
lib/config.mjs       # 两臂 opencode.json 生成 / native plugin shim
lib/runner.mjs       # 跑单臂:隔离 HOME → opencode run → 解析 JSONL → 判分
lib/metrics.mjs      # JSONL → 四指标(contextInput = input + cache.read)
lib/report.mjs       # 多臂多 run 汇总 → 对比表
tools/report-mincraft.mjs  # 从已有 run 重生成 mincraft-pro 干净报告
tasks/<id>/task.json # 任务定义(prompt + grader)
tasks/mincraft-pro/  # 主力长程编程任务(SPEC/PROMPT/判分器/参考实现/渲染器)
tasks/memory-1500/   # LME 数据(官方公开)+ 自实现 LLM 裁判(复刻官方 anscheck 模板)
Dockerfile           # 固定版本的可复现运行环境
docker-run.sh        # 容器跑任务的封装(--network host 摸宿主模型)
```

---

## 复现承诺

- 模型、opencode、billion-context 版本固定于 Dockerfile。
- 判分器客观(编译+测试通过率,非人评)。
- 原始 transcript / metrics / grade 全落盘,可复查。
- 两臂唯一变量 = billion-context plugin 开/关。

任何人可以拉镜像、改任务、加臂(如对照 RAG/compact),跑出属于自己环境的对照数据。