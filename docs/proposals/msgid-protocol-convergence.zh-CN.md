# 提案:消息身份协议收敛 —— 一套协议、三种模式、一条消费链、一个兜底

> **状态**:owner 已 review 通过(m00501,2026-12-05)。5 个决策点已拍板(m00483,见 §7)。**实施进度(2026-12-05)**:§8 步 1(信封 GA)、步 5(模式 2 codex wire-native)、步 6(模式 3 harvest 开门)、步 7(文档修正)已落地于 PR #8279。**§8 步 2/3/4(删 C6/C3/C4/C7 死代码、删旧客户端载体、stage0 两形式退役)经 owner 批准(m01000)延后到 follow-up PR**——理由见 §8.1(eg-on 保持 opt-in,删旧载体抽空默认安装的身份路径)。代码中各延后项已加 `RETIRE (#8279 §x, deferred)` 注释标注退役时间。
> **性质**:综合治理项目的架构裁定文档,用于把 bili 消息身份(msgid)体系的长期形态**固定化**,防止后来者搞偏。
> **基线**:代码分析基于 github/master `c06d2e484`(#8264 合并后)的代码状态,所有行号以此为准。
> **关联**:issue #8276(codex wire-native 发现)/ #8187(覆盖面总账)/ #5643(v6 水位设计)/ #8117(Envelope Current State Review)/ #7064(tail 两形式)/ #7978(信封)。
> **语言**:本文件为中文版;英文版 [msgid-protocol-convergence.md](./msgid-protocol-convergence.md)(review 通过后按仓库规范产出英文版 + `.zh-CN.md` 成对并登记 `docs/index.md`,§6.4)。

---

## 0. 一句话摘要

bili 的消息身份协议三年里堆了**五代**,每代叠在上一代上面、从不删旧,导致**同一信息(每条消息的稳定身份)被 5 种载体携带、同一件事(只发增量)有 3 种做法**。本提案把它收敛为:

> **一套身份协议(信封形状)+ 三种获取模式(客户端推送 / 服务端 wire-native / 服务端 harvest)+ 一条消费链(stage0→pin→账本)+ 一个兜底(h_ 内容哈希)**,前四代客户端载体全部退役。

收敛后,**接入任何新 agent = 选一种填充模式,不需要新协议**。这是"未来覆盖更多 agent"的机制。

---

## 1. 前因后果

### 1.1 bili 的消息身份要解决什么

bili 是压缩代理,坐在宿主(claude/codex/pi/opencode/dsh…)和上游模型之间。它需要知道**每个会话里客户端消息列表中每一条消息的稳定身份**,才能:

1. **pin**:把宿主 id 钉到服务端记录的 `messages.msg_id`(#4491)——"精确 id"的含义,resolve/结算/fork 都读它。
2. **增量对齐**:只让客户端发新消息,前缀由服务端账本供给,省带宽、省服务端重解析。
3. **fold 账本 / 压缩锚点**:压缩后知道哪条消息折进了哪条。
4. **KV 前缀缓存**:身份稳定 → 前缀字节稳定 → 上游 KV cache 命中。
5. **服务端供给前缀**(egress 账本):pinned 会话的出站内核从服务端 op-log 重放,客户端不再是权威。

没有稳定身份时,bili 只能用**内容哈希 h_**(kernel `deriveMessageId`,sha256(role|内容|toolCallId)→ `h_`+16hex)当身份——**内容即身份,内容一变身份就变,前缀缓存全失效**。这就是 codex/claude(门关时)今天的状态。

### 1.2 为什么堆成了五代山

根因:**每一代同时发明了新的"事件格式"和新的"填充机制",两个本应正交的变量被绑在一起做了五遍。**

| 代 | 编号/时间 | 做法 | 为什么加 | 为什么还在 |
|---|---|---|---|---|
| **Gen1 delta lane** | #3248 | 增量 POST 到独立端点 `/__bili/plugin/turn`,服务端从自有历史组装全量 body | 最早想省带宽 | `pluginIncrementalTurns` **0**,默认休眠;客户端代码还在 import |
| **Gen2 pin** | #4491 | body 盖全量 id 数组 `biliMsgIds`,服务端 pin 到 `messages.msg_id` | 身份基础设施的地基 | `pluginLaneServerHistory` **100(GA)**,现役地基 |
| **Gen3 水位+tail+delta 臂** | #5403/#5418 | 全量 body 重发;服务端盖 `x-bili-pf-seq=T`;客户端学 T 发 `pf-count`+`tail-ids`;另有 delta 臂 `pf-delta:1`+tail-slice | 让服务端跳过重复解析相同前缀 | `pluginFullResendWatermark` **0**(#7960 事故后关);delta 臂 `pluginDeltaResend` 100 **但无发射者(死代码)** |
| **Gen4 两形式/tail 抑制** | #7064 §8 | 稳态只发 tail;`biliMsgIds` 一字段两形式(长度判别);无水位面 lane 客户端用 `pfIdTailForm` 自推 tail | opencode 16KiB header 预算在 ~1000 条消息后爆掉 | `pluginMsgIdIncremental` **100(GA)**,现役 |
| **Gen5 信封** | #7978/#8264 | 最小 body + `x_bili_env={v:1,cmd:create\|append,anchorId?,entries:[{id,msg}]}`;服务端对齐 egress 账本并 ack | 把"身份+增量+最小体"统一成一套干净协议 | `pluginEnvelope` **0**(e2e/gate 强开);owner 2026-12-04 裁定为唯一 id 协议 |

**平行旁路**(不属于五代,是"没有进程内缝的宿主"的服务端方案):
- **harvest**(#5825):服务端读客户端本地存储(transcript JSONL/sqlite)对齐身份。`identityChannelHarvest` **0**。roster:claude-code/codebuddy/mcode 已接;codex deferred。
- **codex wire-native**(#8276,本次发现):codex responses 线 `input[].id` 实测稳定,服务端抽取即可,零客户端改造。**尚未实现**。

### 1.3 决定性证据:信封就是前四代的代替品(代码已证)

`envelopePinHandoff`(`src/server/envelope.ts:460-482`)把信封的 ids 灌进与 `biliMsgIds` **完全相同**的字段、进**同一条** stage0/pin 链:

```
cmd=create → {incomingMsgIds: env.ids}              (全量)  ≈ Gen2 pin
cmd=append → {incomingTailIds: [anchorId, ...ids]}  (tail)  ≈ Gen4 tail
x-bili-ack                                                ≈ Gen3 水位(pf-seq)
```

即:**信封不是平行新系统,是 Gen2+Gen3+Gen4 的合体代替品,且复用唯一消费链。** owner 2026-12-04 已裁定"信封是唯一 id 协议"。

### 1.4 结构边界:原生宿主永远盖不了信封(物理约束,非缺陷)

信封要客户端在**进程内盖章**(重写自己的 request body)。codex/claude 是**原生二进制**(codex = Rust;claude = Bun 编译的 ELF),**没有进程内 JS 缝,永远盖不了信封**。

所以"只保留信封"严格说是"只保留一个**客户端**载体";原生宿主必须走**服务端派生**。但这**与信封对齐**:服务端派生出的就是同一份 `{incomingMsgIds, incomingTailIds}`,灌进同一个 `envelopePinHandoff`/stage0 入口。两类宿主物理上不同的身份获取方式,收敛到同一条消费链——**这不是打补丁,是物理约束下的正确分层。**

---

## 2. 目标架构(固定化)

### 2.1 一套协议

**身份事件只有一种形状 = 信封形状**:

```
{ v: 1, cmd: "create" | "append", anchorId?: string, entries: [{ id: string, msg: WireMessage }] }
```

wire 载体字段 `x_bili_env`(仅模式 1 用)。模式 2/3 是服务端派生,**不需要 wire 字段**(服务端已能看到全量 body 或本地存储)。

### 2.2 三种获取模式(对齐同一消费接口)

```
                       ┌──────────────────────────────────────────────┐
                       │  唯一消费接口(保留):                          │
                       │  {incomingMsgIds?, incomingTailIds?}          │
                       │   → 漏斗 → stage0 → pin → egress 账本         │
                       │   → membership → fold                          │
                       └───────────▲──────────────▲────────────▲───────┘
                                   │              │            │
              ┌────────────────────┴──┐  ┌────────┴───────┐  ┌┴─────────────────┐
              │ 模式1 客户端推送       │  │ 模式2 服务端拉  │  │ 模式3 服务端拉    │
              │ (信封 wire 字段)       │  │ ·wire-native    │  │ ·harvest          │
              │ pi/omp/opencode/dsh    │  │ codex          │  │ claude/codebuddy/ │
              │ JS 宿主,有进程内缝     │  │ 抽 input[].id  │  │ goose/mcode       │
              │ create/append+ack      │  │ (responses 线) │  │ 读本地 transcript │
              └────────────────────────┘  └────────────────┘  └───────────────────┘
                                   │
                       ┌───────────▼──────────┐
                       │ 兜底:无稳定 id 的宿主 │
                       │ h_ 内容哈希(kernel)  │
                       └──────────────────────┘
```

| 模式 | 宿主类型 | 填充者 | 省什么 | 现状 |
|---|---|---|---|---|
| **1 客户端推送** | 有进程内 JS 缝(pi/omp/opencode/dsh) | 适配器盖 `x_bili_env` | 带宽(append 只发 tail)+ 服务端重解析 | envelope-attach SDK 已接四线(#8264);门 `pluginEnvelope` 0 |
| **2 服务端拉·wire-native** | 原生二进制但线上带稳定 id(codex) | 服务端从请求 body 抽 `input[].id` | 服务端重解析(不省带宽,原生宿主本就发全量) | #8276 实测 id 跨 turn/resume 字节级稳定,**零客户端改造**;未实现 |
| **3 服务端拉·harvest** | 原生二进制但有本地 transcript 存储(claude/codebuddy/goose/mcode) | 服务端读客户端本地存储对齐 UUID | 服务端重解析 | identity-claude.ts 已建、lane 表 WIRED;门 `identityChannelHarvest` 0 |
| **兜底** | 无任何稳定 id 源(crush/aider/jcode/kimi/gemini/hermes) | 无人填 | —(内容即身份,前缀缓存随内容失效) | kernel `deriveMessageId` h_;已知上限 |

### 2.3 一条消费链

三种模式产出**同一个消费接口** `{incomingMsgIds, incomingTailIds}`,之后只有一条链:

```
漏斗(handle.ts:1634-1682)→ stage0.runStage0(两形式/reanchor/pinMode)
  → pin(applyMsgIdPin:messages.msg_id = host id)
  → egress 账本(eg-on:sparse ops I/D/U、冻结 id、ack)
  → membership 探针(#4805)→ fold 账本 / 快照 / preflight 缓存
```

L2 内容哈希 h_ 始终并行存在——**没有 host id 到达时,身份就落到 h_ 上**(兜底)。

### 2.4 一个兜底

无稳定 id 源的宿主 → h_ 内容哈希。这是**已知上限**,不是 bug:内容一变身份就变,前缀缓存失效。

### 2.5 为什么这是"根治"而非"打补丁"

1. **消费链只有一条**:五种载体以前各走各的读取分支,现在全部收敛到 `{incomingMsgIds, incomingTailIds}` 一个接口。
2. **wire 格式只有一种**:信封 `x_bili_env`。模式 2/3 是服务端派生,根本不需要 wire 字段——它们不是"另一种协议",是"同一种协议的服务端填充变体"。
3. **增量语义只有一种**:信封 `append`(anchorId + tail)。Gen3 水位、Gen4 tail 抑制都是它的前身,语义被 `append` 完整吸收。
4. **新宿主零新协议**:接入新 agent = 判断它属于模式 1/2/3/兜底哪一类。**不需要为每个 agent 发明新载体。**

---

## 3. 现有现状矩阵(agent × 协议)

> 默认安装(无 env/config)下的真实身份状态。eg-on / 信封 / 水位 / delta lane 全关。

| agent | wire | 当前身份来源 | 载体 # | 门(现状) | 实际身份 |
|---|---|---|---|---|---|
| **pi** | anthropic/openai | `biliMsgIds` + `pfIdTailForm`/`pfSuppressFullMsgIds` | C1 | `pluginLaneServerHistory` 100 | **host id(pin)** |
| **omp** | anthropic | `biliMsgIds` + tail | C1 | 100 | **host id** |
| **opencode V1** | anthropic | `biliMsgIds` | C1 | 100 | **host id** |
| **opencode V2** | 四线 | `x-bili-msg-ids` + `pfIdTailForm` | C2 | 100 | **host id** |
| **dsh** | 四线 | `biliMsgIds` + tail | C1 | 100 | **host id** |
| **claude-code** | anthropic | harvest(门关) | C8 | `identityChannelHarvest` **0** | **h_ 内容哈希** |
| **codex** | responses | **无**(responses 线连 harvest 位都没有,handle.ts:1660 只 openai/anthropic) | — | — | **h_ 内容哈希** |
| **kimi/zcode** | — | config 缝,结构不可接 | — | — | h_ |
| **gemini** | — | 仅 install 级 | — | — | h_ |
| **hermes** | — | 零 per-session 信号(#8263) | — | — | h_ |
| **crush/aider/jcode** | — | 无可用 id | — | — | h_ |

**默认安装稳态**(JS 宿主):每回合全量 body + 全量 `biliMsgIds` → pin。无信封、无账本、无 delta。水位 fastpath 关 → 服务端每回合重解析全量历史(性能损失,正是水位想修却因 #7960 关掉的)。

**载体编号对照**(§5 引用):C1=`biliMsgIds` body / C2=`x-bili-msg-ids` header / C3=`pf-count`+`tail-ids` header / C4=`pf-delta`+tail-slice / C5=`x_bili_env` 信封 / C6=POST `/__bili/plugin/turn` / C7=WS `previous_response_id` / C8=harvest / C9=codex wire-native(未实现)。

---

## 4. 目标矩阵(agent × 模式)

> 收敛后每个 agent 的身份获取方式。

| agent | wire | 目标模式 | id 来源 | 门(目标) | 收敛后身份 |
|---|---|---|---|---|---|
| **pi** | anthropic/openai | **模式1 客户端推送** | 信封 `x_bili_env` | `pluginEnvelope` 100 + eg-on | host id(pin) |
| **omp** | anthropic | **模式1** | 信封 | 同上 | host id |
| **opencode V1/V2** | 四线 | **模式1** | 信封 | 同上 | host id |
| **dsh** | 四线 | **模式1** | 信封 | 同上 | host id |
| **claude-code** | anthropic | **模式3 harvest** | transcript UUID(`identity-claude.ts`) | `identityChannelHarvest` 100(或 env) | **host id**(原 h_) |
| **codex** | responses | **模式2 wire-native** | 服务端抽 `input[].id`(#8276) | eg-on + 新抽取逻辑 | **host id**(原 h_) |
| **codebuddy/goose/mcode** | — | **模式3 harvest** | transcript UUID | `identityChannelHarvest` | host id |
| **kimi/zcode** | — | **兜底**(结构不可接) | h_ | — | h_ |
| **gemini** | — | **兜底**(仅 install 级) | h_ | — | h_ |
| **hermes** | — | **兜底**(零信号;#8263 follow-up) | h_ | — | h_ |
| **crush/aider/jcode** | — | **兜底**(无 id) | h_ | — | h_ |

**变化**:claude-code 与 codex 从 h_ 内容哈希**升级为精确 host id**;JS 宿主从"全量 body+全量 id"升级为"信封(增量+最小体)";其余宿主维持兜底。

---

## 5. 退役内容(直接删除,不留着踩坑)

> owner 指令(m00444):**退役就直接删除,尤其 0% 的**。不分"冻结→排空→删除"的保守阶梯,按"是否还在产生真实流量"分两类。

### 5.1 立即删除(0% 休眠 / 死代码——零行为变化,纯减负)

| 载体 | 门 | 现状 | 删除内容 |
|---|---|---|---|
| **C6 delta lane** | `pluginIncrementalTurns` **0** | 休眠,从未 GA | `src/agent/incremental-lane.ts`、`src/agent/incremental-client.ts`、POST `/__bili/plugin/turn` handler、rollout 条目 |
| **C3 水位臂** | `pluginFullResendWatermark` **0** | 休眠(#7960 事故后关) | `src/agent/pf-channel.ts` 水位部分(`pfRequestHeaders`/`pfSuppressFullMsgIds`/`pfLearnStamp`)、`pf-seq`/`pf-count`/`tail-ids` 头逻辑、fastpath 水位评估、rollout 条目 |
| **C4 delta 臂** | `pluginDeltaResend` 100 **但无发射者** | **死代码**(rollout 注释自认"inert until a shim actually claims") | `PF_DELTA_HEADER`、`fastpath.ts evaluateDeltaResend`、rollout 条目 |
| **C7 WS checkpoint** | `wsDeltaContinuation` **0** | 休眠 | WS `previous_response_id` 增量路径、rollout 条目(WS 基础通道若仍用于非增量则保留通道只删增量语义——实现时核) |

> 这些删掉**不改变任何默认安装的行为**(本来就没在跑),只是把"未来可能踩的坑"和"读代码时的困惑源"直接移除。

### 5.2 在役载体的收编(Gen2 pin / Gen4 tail)

owner 问题:Gen2(`biliMsgIds` 全量)和 Gen4(`#7064 §8` tail)是"留着标过期"还是"eg-on 下有新代替品(信封)?"

**答案:信封就是代替品(§1.3 已证)。不"留着标过期"——那是被拒绝的"打补丁"。正确动作:**

1. **信封 GA**(模式 1):JS 宿主从盖 `biliMsgIds`/`x-bili-msg-ids` 切到盖 `x_bili_env`。`pluginEnvelope` 0→100(需 egress 平面 ON,§7 决策 1:eg-on 与信封一起 GA)。
2. **删除客户端旧载体代码**:各适配器里直接盖 `biliMsgIds` body、盖 `x-bili-msg-ids` header、跑 `pfIdTailForm`/`pfSuppressFullMsgIds` 的代码全部删除,由 envelope-attach 取代。
3. **保留 `biliMsgIds`/`incomingMsgIds`/`incomingTailIds` 作为漏斗内部字段**——它不是"客户端载体",而是**唯一消费接口**(模式 2/3 的服务端派生也重盖进它,`handle.ts:1676-1680`)。删的是"客户端拿它当 wire 载体",不是字段本身。
4. **stage0 两形式规则退役**(§7 决策 4:尽量退役):信封用 `incomingMsgIds`(create)/`incomingTailIds`(append)**两个显式字段**,不再需要"`biliMsgIds` 一字段靠长度判别两形式"的 hack。实现时核实 stage0 能否直接吃显式字段、把长度判别逻辑退役。

**为什么不需要长排空窗口**:bili 的宿主适配器(`src/agent/*.ts`)与服务端是**同一个 npm 包** `bili`,一起发布、一起升级。用户升级 bili → 适配器说信封、服务端认信封,同版本自洽。**唯一跨版本场景是原生宿主(codex/claude)——它们从不跑 bili 适配器、从不发 C1/C2,完全不受信封 GA 影响**(走模式 2/3)。所以"信封 GA + 删旧客户端载体"可以是**同一个 release**。

### 5.3 删除顺序(单 release 内,避免中间态破功能)

| 步 | 动作 | 前置 |
|---|---|---|
| 1 | 信封 GA(`pluginEnvelope` 0→100)+ eg-on + JS 适配器切 envelope-attach | 决策 1(一起 GA) |
| 2 | 删 C6/C3/C4/C7(0%/死代码) | 与步 1 同 release(零行为变化) |
| 3 | 删 JS 适配器里 `biliMsgIds`/`x-bili-msg-ids`/pf-channel 客户端载体代码 | 步 1 完成后 |
| 4 | 实现模式 2(codex wire-native)+ 开模式 3(claude/codebuddy/goose harvest 门) | 可与步 1-3 并行;各自独立门 |
| 5 | 文档修正 + lane 表/lifecycle/deprecations 登记 | 收尾 |

> **唯一硬排序约束**:信封 GA 必须先于(或同于)旧客户端载体删除——不能有"旧载体已删、信封未 GA"的窗口。

---

## 6. 新开内容

### 6.1 模式 1:信封 GA(客户端推送)

- `pluginEnvelope` 0→100,**与 egress 平面一起 GA**(§7 决策 1)。
- JS 宿主(pi/omp/opencode V1+V2/dsh)经 envelope-attach SDK 盖 `x_bili_env`(已接四线,#8264)。
- 服务端 `parseEnvelope`→`envelopePinHandoff`→stage0(已存在,无需新代码)。

### 6.2 模式 2:codex wire-native(服务端抽取,**新开**)

- **新增 `src/identity-codex.ts`**:从 codex responses 请求 body 的 `input[]` 抽取每元素的 `id`(`msg_`/`fco_`/`rs_` 等),全有全无(任一元素无 id → 整轮降级,绝不部分 pin)。
- 接入 `handle.ts` 漏斗作为**第 4 身份源**(优先级在 body `biliMsgIds`/header/harvest 之后,或与之并列——实现时定;responses 线现状是"连 harvest 位都没有",这是净增)。
- 产出 `{incomingMsgIds, incomingTailIds}` → 同一 stage0。
- **零客户端改造**(codex 原生二进制不动一行;id 是 codex 自己铸/上游回传,bili 只读)。
- **验证项**(#8276 遗留):真 ChatGPT 后端(非 fake upstream)重测 id 跨 turn/resume 稳定性;本机无 codex 登录,需 owner 环境或 gate 覆盖。
- 门:eg-on + 新抽取逻辑(实现时定是否需要独立 rollout key,倾向复用 eg-on,不新增旋钮——owner-gated 纪律)。

### 6.3 模式 3:claude/codebuddy/goose/mcode harvest(**开门,零代码**)

- `identity-claude.ts` 已建、lane 表 WIRED(anthropic wire 全路径含 row pinning)。
- **开 `identityChannelHarvest` 门**(0→100 或 env `BILI_IDENTITY_HARVEST=1`,§7 决策 3:现在开)。
- 服务端读 `<CLAUDE_CONFIG_DIR|~/.claude>/projects/<encoded-cwd>/<sessionId>.jsonl` 的 entry uuid 对齐(非 sidechain 的 user/assistant 行;`/compact` 只追加 `type:"summary"` 不动原行)。
- codebuddy/goose/mcode 同 roster,各自适配器已登记(`identity-sources.ts`)。

### 6.4 文档修正与登记

- **修正** `docs/identity-channels.md:77`:误导措辞"#242/#1474 self-minted ids rejected"——真身是 **bili 改写 wire id** 出的两次生产事故(#242 = bili 给 assistant message 重映射 id 超 64 字符致 Codex 400;#1474 = sanitize 把上游验证的 `rs_` reasoning id 改掉致 400),**不是"用客户端自有 id 方向错"**。教训:**上游/客户端颁发的 id 必须字节不动**。
- **修正** kernel `responses.ts:270-284/560-565`「provider item id unstable across resends」注释——与 #8276 实测矛盾(实测稳定);需真后端重测后更新。
- **登记** `docs/lifecycle.md`(transition-switch ledger)+ `docs/deprecations.md`(retirement register):记录 C6/C3/C4/C7 退役、C1/C2 客户端载体退役。
- **更新** `docs/identity-channels.md` §2 lane 表:codex 行从"deferred"改为"模式2 wire-native";claude-code 行标注 harvest 门已开。
- **本提案** review 通过后产出英文版 + `.zh-CN.md` 成对,登记 `docs/index.md`。

---

## 7. owner 已拍板(m00483;含 m00605/m01000 修订)

| # | 问题 | 决定 |
|---|---|---|
| 1 | 信封 GA 前提(信封要求 eg-on) | ~~eg-on 与信封一起 GA~~ → **修订(m00605):eg-on 保持 opt-in,不默认开**。`pluginEnvelope`→100 使信封门归约为 eg-on:eg-on 开时信封=唯一 id 协议,eg-on 关时字段 strip、走 legacy(biliMsgIds)。**因此旧载体不能删(见 §8.1)。** |
| 2 | codex 主路径 | **wire-native 为主,harvest 读 rollout JSONL 不做** ✓ |
| 3 | claude harvest 门 | **现在就开** ✓ |
| 4 | stage0 两形式 hack | **核实,尽量退役** ✓(但退役延后到 eg-on GA,见 §8.1) |
| 5 | 文档修正(identity-channels.md:77 + kernel 注释) | **同意** ✓ |
| 6 | §8 步 2/3/4(死代码+旧载体+两形式)延后 | **同意(m01000):延后到 follow-up PR,但文档须明确说明、代码须注释退役时间** ✓ |

---

## 8. 实施顺序(分两批:本 PR #8279 + follow-up)

### 8.1 本 PR(#8279)落地 = 步 1/5/6/7;步 2/3/4 延后(m01000 批准)

**为什么延后步 2/3/4(删死代码 + 删旧载体 + stage0 两形式退役):**

原计划(§7 决策 1)是"eg-on 与信封一起 GA",那样信封成为唯一 id 协议、旧载体(`biliMsgIds`/`pf-channel`)可立即删。**但 owner 修订(m00605):eg-on 保持 opt-in,不默认开。** 后果:

- eg-on 关(=所有默认安装)→ 信封门 `envelopeGateOn=eg-on && pluginEnvelope` 为 **false** → 信封字段被 strip → 客户端走 **legacy `biliMsgIds`** 路径。
- 此时若删掉 `biliMsgIds`/`pf-channel`/stage0 两形式 → **默认安装(eg-on off)彻底失去身份路径,退回 h_ 内容哈希**(真实回归,前缀缓存全失效)。

所以**旧载体在 eg-on GA 之前不能删**。当前状态是正确的安全分层,不是打补丁:

| 安装类型 | eg-on | 信封 | JS 宿主(pi/omp/opencode/dsh)身份 | codex/claude 身份 |
|---|---|---|---|---|
| **默认安装** | off | 不生效(字段 strip) | **legacy `biliMsgIds`**(保留) | **wire-native / harvest**(本 PR 新增,不依赖 eg-on) |
| **eg-on 安装** | on | 生效(唯一 id 协议) | 信封 `x_bili_env` | wire-native / harvest(eg-on 时走 egress 账本) |

关键:**codex wire-native + claude harvest 在 eg-on 关时也产出精确 id**(经位置对齐 pin,`stage0.ts:421` `isEgressPinLedger` 在 eg-on 关时 false → 走位置契约;fullForm pin 只需 `pluginLaneServerHistory` 100,不需 eg-on)。所以 owner 的核心目标(codex/claude 拿精确 id)**默认安装即达成**,无需 eg-on。

**本 PR(#8279)落地:**
- 步 1:信封 GA(`pluginEnvelope` 0→100;eg-on 仍 opt-in)。
- 步 5:模式 2 codex wire-native(`responsesWireIds`→100 + `identity-codex.ts` + prepare-responses 抽取)。
- 步 6:模式 3 harvest 开门(`identityChannelHarvest` 0→100)。
- 步 7:文档修正(本提案 + 代码 `RETIRE` 注释 + identity-channels.md 待 follow-up 一并改)。

**延后到 follow-up PR(步 2/3/4):**
- 步 2:删 C6/C3/C4/C7 死代码(代码已加 `RETIRE (#8279 §8.2, deferred)` 注释于 `rollout.ts`)。
- 步 3:删旧客户端载体(`biliMsgIds`/`x-bili-msg-ids`/pf-channel;代码已加 `RETIRE (#8279 §8.3, deferred)` 注释于 `msgid-pin.ts`)。
- 步 4:stage0 两形式退役(代码已加 `RETIRE (#8279 §8.4, deferred)` 注释于 `stage0.ts`)。
- **前置**:eg-on GA(信封成为默认安装的 id 协议后,旧载体才可删)。

### 8.2 follow-up PR(待 eg-on GA)

按 §5.3 删除顺序,在 eg-on GA 的 release 内:
1. 删 C6/C3/C4/C7(零行为变化,纯减负)。
2. JS 适配器切信封(若尚未切)+ 删 `biliMsgIds`/`x-bili-msg-ids`/pf-channel 客户端载体代码。
3. stage0 两形式退役:吃显式 `incomingMsgIds`(full)/`incomingTailIds`(tail)字段,去掉长度判别。
4. 文档修正 + lane 表/lifecycle/deprecations 登记。

**验证**(每步):targeted 测试;请求管线改动跑 codex e2e(`ACP_TEST_E2E=1`);gate 双向断言;wire 改动同时推理 pluginMode vs proxy 两种压缩模式(AGENTS.md §6);全量判决 = 远程 CI。

**风险与回归**:
- 信封 GA 是 wire 改动 → 必须双向断言 + 两压缩模式推理。
- codex wire-native 抽取"全有全无"——任一元素无 id 整轮降级,绝不部分 pin(#242/#1474 教训:bili 绝不改写上游 id)。
- harvest 开门需确认双门开关(env/rollout)× 仅回环的安全边界不被绕过。
- 删旧载体(步 3)前,信封必须已在该安装类型上 GA(硬排序)——这正是延后的原因。

---

## 附:关键文件索引(本分支)

- 漏斗:`src/server/handle.ts:1634-1682`
- 信封服务端:`src/server/envelope.ts:140`(envelopeGateOn)/ `:151`(parseEnvelope)/ `:191`(checkAppendAnchor)/ `:460-482`(envelopePinHandoff)
- 信封 SDK:`src/agent/envelope-attach.ts` / `src/agent/envelope-client.ts`
- 两形式/pin/stage0:`src/msgid-pin.ts` / `src/snapshot/stage0.ts:95-149`
- 客户端水位状态机:`src/agent/pf-channel.ts`(`pfRequestHeaders:183` / `pfSuppressFullMsgIds:227` / `pfIdTailForm:263`)
- 水位 fastpath(服务端):`src/server/fastpath.ts`(`evaluateDeltaResend:650` / `PF_SEQ_HEADER:50` / 门:`prepare-openai.ts:247`)
- delta lane:`src/incremental-lane.ts`(`INCREMENTAL_TURN_PATH:71` / `incrementalTurnsEnabled:767`)、`src/agent/incremental-client.ts`
- harvest:`src/identity-harvest.ts` / `src/identity-sources.ts` / `src/identity-claude.ts`
- rollout 注册表:`src/rollout.ts:49-184`(各 feature percent)
- egress 平面:`src/storage/egress-record.ts` / `src/knobs.ts`(`egressPlaneGateOn`)
- kernel 内容哈希:`kernel/src/wire/message-id.ts:32`(`deriveMessageId`);`kernel/src/wire/responses.ts:270-284,560-565`(忽略 wire item.id 的注释,待修正)
- 门:pluginLaneServerHistory 100(`rollout.ts:108`)/ pluginMsgIdIncremental 100(`:121`)/ pluginEnvelope 0(`:128`)/ pluginDeltaResend 100(`:146`)/ pluginIncrementalTurns 0(`:56`)/ pluginFullResendWatermark 0(`:70`)/ wsDeltaContinuation 0(`:80`)/ identityChannelHarvest 0(`:176`)/ egressPlane 结构惰性(`:165`)