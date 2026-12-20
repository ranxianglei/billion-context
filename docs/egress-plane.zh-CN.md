# egress 平面（egressPlane）——专项文档

> #7439 系列的终态：对 **egress-on** 会话，出站对话的**操作日志（op log）是唯一权威**。一站式参考：做什么、为什么、表结构、每轮机制、性能账、fork/回退、设计决策、开关家族、操作手册、PR 时间线。EN: [egress-plane.md](./egress-plane.md)。退役面登记：[deprecations.zh-CN.md](./deprecations.zh-CN.md) · 存储模块：[architecture/storage.zh-CN.md](./architecture/storage.zh-CN.md) · 块表细节：[egress-block-flow.zh-CN.md](./egress-block-flow.zh-CN.md)。

![egress 平面：一轮的入站与出站](./architecture/assets/egress-turns.zh-CN.svg)
![egress 平面表关系图](./architecture/assets/egress-tables.zh-CN.svg)
![egress 平面 fork 与回退](./architecture/assets/egress-fork.zh-CN.svg)

## 1. 入站 vs 出站 —— 一轮的两个方向

插件车道的一轮是两个相反的字节流：

- **入站**（客户端 → bili）：插件宿主**每轮重发整段对话**（宿主的历史是它自己的真源，#2092 契约），并给每个元素盖 **msgid** 信封——宿主↔bili 私有，**转发上游前全部剥除**（永不出现在模型线上）。对 egress-on 会话，入站流从「权威」降级为**证据**：喂给 stage-0/pin 通道做校验；它与 op log 不一致 ⇒ 该轮降级，**入站永远不能写日志**。
- **出站**（bili → 客户端）：回复/下一轮视图的核心消息部分**从 op log 直接提供**，按构造字节一致，不再从客户端重发字节重新推导。kernel（压缩引擎）的输入是**从 flow 重放的**（服务端权威，裁定 7439-3）——折叠决策在日志的视图上计算，宿主无法靠改写重发内容操纵压缩。

一句话：**客户端照旧全量发送（入站），但 bili 不再信它来产出出站视图（出站）**。旧的「从客户端字节重新推导」链路保留为降级目标——任何不可重建点把**整轮**降级为 legacy，绝不部分替换。

## 2. 为什么 op log 能当正史（设计决策）

| # | 决策 | 为什么成立 |
|---|---|---|
| 7439-1 | **自包含行**——消息字节直接挂在 `I` 行上（不 join 内容 CAS）。 | 日志必须能脱离整库单独重放（fork、恢复、审计）。 |
| 7439-2 | **块的读/写侧落 blocks 表**——`summary_bytes` 内联块摘要；`start_msgid`/`end_msgid` 在折叠时一次性对齐到 flow 的 msgid 坐标。 | 折叠产物写在 kernel 读取的地方；每轮不做跨表身份对账。 |
| 7439-3/5 | **服务端权威 + 硬失败**——kernel 输入从 flow 重放；日志**没有任何健康点**时响亮地硬失败，而不是静默地拿客户端字节应答。 | 「答错但没声音」正是本平面要消灭的失败模式；响亮的 500 + 恢复日志可接受。 |
| KDD #23 | **`messages` 降级为惰性投影**——egress-on 会话停止逐轮统一 ingest；messages 表只在平面回滚 / web 读 / 恢复时一次性 O(n) 重建。 | 存储开销曾正比于 messages 账本**总行数**（~20µs/行，10w 行 2× 双账本放大）。op log 每轮写入 = O(新增消息)，serving 读与 live 上下文本身一样小（state 表即物化 live 视图，#7773）。 |
| 双时钟（#7581） | **块表自己编号**；每个块行用 `flow_op_seq` 指向 flow 时钟（单调不减 ⇒ `<= X` 是前缀）。 | 共用一个时钟时，折叠的块行（**保存时**写）落在该轮最后一条 flow 行（**准备时**写）之后两个 op_seq 处，下一轮第一次读就击穿 flow 的密度不变量。两时钟 + 单向指针让两张表各自稠密、互不阻塞。 |
| 无状态身份（#7617） | egress-on 的 stage-0 直接从 op log 前沿计算（`MAX(op_seq)` + flow 的 `MAX(rid)` 前沿），无 `l1_world` 游标、无 resync。 | 日志本身已经是身份账本——第二个游标就是第三个时钟。R3 故障 latch 迁到 `sessions.r3_latched_at`（与旧列双载体读/清）。 |

**为什么压缩（折叠）能在 flow 上做。** 折叠就是一组操作：`D` × 被覆盖原文 + `I`（摘要消息——它是上下文，所以进 flow），同一事务。摘要的**块对象**（生命周期 active/superseded/reaped、覆盖区间、被覆盖原文的 `one`/`full` 全文）住在**块表**里——flow 记「上下文现在是什么」，块表记「折叠做了什么得到它」。按需取全文（`decompress`）读块行，不读 flow。折叠**物化**：被覆盖的行从 **state 表**（服务视图）里被物理删除，而 **flow 保留它写过的每一行**——append-only 是 #7439 裁定，任意历史点位永远可重建。（2026-11-23 起实现曾把 flow 也删到最新 base 以下，本 PR 恢复裁定——见 issue 历史。曾用来给 state 副本封顶的 base 行/压实机制已整体退役——讨论 [#7773](https://github.com/ranxianglei/billion-context/discussions/7773)。）

## 3. 表结构（SQLite，`src/storage/schema.ts`；probe-first DDL，开发期表）

创建说明（KDD #25）：**egressPlane 开**的实例上，**新建**数据库只建核心三件套（`sessions`/`session_ext`/`kv_store`）+ egress 表 = 本清扫时的 **7 张——2026-11-27 起被第 5 张 egress 表 `egress_usage`（§12）取代：新建 eg 库为 **8 张**，完全收敛后为 20 张**——下方 12 张 legacy 表跳过创建，flag 日后关闭时由 probe-first 收敛补建；已有数据库绝不删表。见 §11。

| 表 | 主键 | 作用 | 关键列 |
|---|---|---|---|
| `egress_flow` | `(session_id, op_seq)` | **消息**操作日志。表内稠密（#7574 不变量）。**append-only：任何机制都不裁剪它**（#7439）；恢复 = 回退到最新健康点；任意点位可完整重建（`egressStateAt`）。 | `row_type` I/D/U（退役的 `B` base 行已不存在，#7773）· I 行：`rid`（自发行号 = **消息编号**，§10）、`msgid`、`part_num`（INT part 序号——head/单 part 行为 `NULL`；wire id `<element>#pN` 读取时渲染；I 行时固定，U 永不改——§10 规则 7）、`tokens`、`bytes`、`role`、`type`（#8351 新增的粗粒度内容类型标签，镜像 `egress_state.type`；`idx_egress_flow_type (session_id, type)` 支持按类型扫描）、`payload.type`（I 行 payload） · D 行：区间 `(start, end)`（rid 值）——用行 id 寻址，**永不**用 msgid（2026-11-27 owner 裁定）+ 终态全量快照 · U 行：`rid`（目标行；该行的 msgid 保留为交叉校验）+ 新字节——U **永不带编号**（2026-11-28） · `direction`（`'req'`/`'res'`，#8774——行的来源方向，记录时即定：I 行带出生方向，U 行带目标行方向（U 永不改方向），可能混合方向的 D 区间保持 NULL——方向历史在 I 行上） |
| `egress_state` | `(session_id, rid)` | **物化 live 视图**（7773）：每条**存活**消息一行，按 `pos` 排序。每次 append 在同一事务内把 op 应用到行上——`I` 插入（`pos` 后移）、`U` 就地改、`D` 物理删 + 前移。构造上以 live 视图大小为界；没有压实、没有 base 行、没有 op 镜像。msgid **可以**在 live 视图里重现（内容 hash 代理可以合法冲突、re-home 可以重现同一 msgid）；`rid` 不可以——所以主键与日志里的一切锚点都是 `rid`，`idx_egress_state_msgid`（session_id, msgid）只做 serving 查找。 | `rid`（稠密、每会话、**一次性**——flow 永不删，所以 `MAX(rid)+1` 永远安全；它就是消息编号，§10）、`pos`、`msgid`、`part_num`（§10 规则 7）、**`op_seq`**（生产该行的 flow op——它的 `I` 或最新一条 `U`；将来 checkpoint 表可能指向**历史** flow op，所以是普通 op 指针而非「最后一个」）、`tokens`、`type`、`direction`（`'req'`/`'res'` NOT NULL——#8774，行的来源方向，I 行时固定、U 永不改）、`role`、`ts`、`sys_in`、**`payload`**（该行的出生 `I` op payload，逐字复制——`{after, tokens, type, role, ts, sysIn}`；#8949，2026-12-20：state 表是快照、什么都不丢，所以 op 元数据不过滤地随行——`after` 锚点与每个键都可恢复，与 flow 的 `I` payload 逐字一致；后续的 `U` 只改类型列、永不改这一列）、`bytes`、`created_at`。`snapPinLiveIds`/serving 读命中它。（旧 `log_seq`/`num`/`ref` 列已删——2026-11-28 裁定。） |
| `egress_block_flow` | `(session_id, op_seq)` | 追加式**块**历史。**独立编号池**（双时钟）。 | `row_type` I/U/D（reap = 一条 `D` 行，带该块的**终态全量快照**，#7773；退役的 `B` 行已不存在）· 快照 payload `{tier, startMsgid, startSeq, endMsgid, endSeq, supersedesBlockId, active, reaped, one, full}` · **`flow_op_seq`** = 写入时刻 flow 的 `MAX(op_seq)`（跨表指针）· kstate 边车（残差字段清单） |
| `egress_block_state` | `(session_id, block_id)` | **物化** live 块：每个未 reap 的块一行，按 `pos` 排序；reap 物理删行（flow 保留终态 `D` 快照）。 | 快照 payload + **`kstate_json`**（骑在每条 block-flow 行上的有界压缩残差——#8949，2026-12-20：state 表是快照、什么都不丢，所以残差也随 state 行；快照对 flow 保持可恢复）+ `pos` + `op_seq`/`flow_op_seq` |
| `egress_usage` | `(session_id, op_seq)` | 追加式**缓存/用量事件流**（owner 裁定 2026-11-27）：把内存 cache ledger 的变更记成 op log，进程重启后可重建（§12）。第三个 egress 时钟，独立编号池。 | `row_type` M/S/F · `at`（epoch ms——点位 fork 水位）· `payload` = 有界 JSON（S：`recordCacheSample` 的**精确**参数 + model · F：原始 fold 行） |
| `sessions.r3_latched_at` | — | R3 身份故障 latch 载体（#7617）。NULL/0 = 未 latch。 | 双载体：读 `?? l1_world.r3_latched_at`，清**两个都清** |
| `conversations` | — | 宿主身份认领表。egress-on 会话不再需要认领行（身份无状态）；物理 DROP 在退役登记。 | |

保留规则：**flow append-only、从不裁剪**（#7439——它的增长是已推迟的优化项 #7475，另行解决，绝不用裁剪解决）；**state 表 = 物化 live 视图**——它的大小就是 live 视图的大小，被覆盖行在折叠时物理删除（base 行/压实路径 `egressStateCompact`/`egressBlockCompact` 已退役，#7773）；block_flow 与消息 flow 一样 append-only；**egress_usage** 与它的兄弟们一样 append-only（只在会话删除 / fork 拷贝时清除，§12）。

**结构不变量（7773 §6，每次写入后断言，两平面）。** ① flow 总行数只增（append-only）；② state 行数 == live 视图行数（物化，不是聚合、不是 op 镜像）；③ flow/state 里最大 value 大小 == 历史最大**单行**大小——针对退役 `B` 行全视图聚合 payload 的回归防线；④ 行字母表恰为 I/D/U（消息平面）与 I/U/D（块平面）——`B` 永不出现；⑤ **日志寻址一律用 `rid`**——稠密、永不重发的每会话行 id：`egress_flow` payload 里的 D 端点、U 目标、I 锚点都是 rid，永不 msgid（msgid 是内核身份，proxy 可能从内容 hash 映射而来、还可能合法重现；rid 是我们自己派的，不可能——owner 裁定 2026-11-27，#7773 后续）。套件：`tests/egress-invariants-7773.test.ts`。

### id 总表——每个数字回答哪个问题

五张表里出现五个数字，它们回答**五个不同的问题**，没有一个是冗余的：

| id | 在哪 | 它回答的问题 | 可否复用 |
|---|---|---|---|
| `op_seq` | flow / block_flow / usage 主键 | 「**这张表的第 N 次写盘**」——物理日志游标；fork 与 point 水位骑在它上（或块平面用 `flow_op_seq` 指针挂到它上），append 的并发守卫断言它 | 单调，但指**事件**不指行：一行的生命（I→U→U→D）要占好几个 op_seq |
| `rid` | flow I/U 行 + state 主键 | 「**哪一行**」——每个 op payload 的指针目标（D 端点、U 目标、I 锚点）——**并且**「这条消息几号」：模型可见 tag = `m` + rid，渲染时派生（§10） | 会话内稠密（`MAX(rid)+1` 看**整个** flow，含已退役行），**一次性**：`D` 永久退役其 rid；写入口拒绝 ≤ 前沿的 `I`。system 行是**哨兵 0**——不耗号，活路径与冷重建因此是同一个编号空间（2026-11-29） |
| `pos` | state 表 | 「它在**当前 live 视图**里排第几」 | 瞬态，每次插入/删除都变 |

一句话：**rid 既是行也是号（一次性），op_seq 是写盘计数，pos 是视图偏移。** 2026-11-28 之前还有一套内核引用号（`log_seq`/`num`）与行身份（`rid`）双发号人并存——引用号可能撞到活行的号，让 op log 永久冻死（2026-11-28 事故，§10）。#7849 之前的形状让 msgid 一个人同时扛引用身份和行身份两件事——内容 hash 派生的 msgid 可能合法重现，D 行寻址就是这么坏的（owner 裁定 2026-11-27）。

fork **不需要任何 id 转换**：所有主键都是 `(session_id, rid)`，子会话的拷贝行由会话 id 隔离命名空间，op 永不跨会话——子的 rid 原样保留（血缘身份），从自己的 `MAX(rid)+1` 续编。**usage** 流（§12）根本不携带 rid（事件只引用 kernel 块 id 和时间戳），所以 fork 拷贝——整拷（to-now）或 `at <= W` 前缀（point）——就是纯行拷贝，重放重建 ledger，没有任何重映射。

## 4. 一轮的生命周期

1. **准备**——插件轮到达，车道仲裁选中 egress 路径；**`recordEgressTurn`** 把本轮出站视图与上一轮 diff，**立即（准备阶段，不是保存）追加 I/D/U 行到 flow**——单事务：事务内 `nextSeqs`（密度安全，#7574）、并发写守卫、然后把同一批 op 应用到**物化 state 行**（I 插入 + `pos` 后移、U 就地改、D 物理删 + 前移），最后跑不变量检查（state 行数 == live 视图长度，7773 §6）。**egress-on 会话上，折叠的消息批与块批落在同一事务**（`egressAppendFoldTurn`，#8312）：折叠全有或全无；块批损坏则整事务回滚、消息批单独重试（块平面靠下一轮 diff 自愈——块表损坏永不砖消息平面）。
2. **Pin**——pin 通道用 op log 存活视图校验宿主的 msgid 信封（`snapPinLiveIds`，有界 serving 读）。失配 ⇒ 该轮降级（发 full 信号，下轮重锚），永不拒绝。
3. **Kernel**——kernel 输入 = **表视图 + 新尾**（#8312：四条车道全部在 processTurn 之前跑权威缝——armed 会话上 kernel 的已有行取自表、只有新尾取自客户端；bootstrap 轮（空 flow）与降级回退保持客户端路径字节不变）。折叠决策 = flow 操作**与块表操作同一事务**（#8312）：消息批（D × 覆盖行 + I 载体）与块批（摘要块生命周期的 I/U，带 `one`/`full`，外加 kstate 残差侧车）对着同一个 stamped 视图计算、原子写入——不存在「flow 已折叠而块账本晚一轮」的中间态。
4. **上游**——回复中继；pf 头盖章。
5. **保存**——会话信封保存为**仅索引**（bootstrap 起冻结）；egress-on 会话上**块账本已随准备阶段的记录落盘**（#8312——`egressBlockLedgerFor` 把内核块集交给 `recordEgressTurn`，折叠进准备阶段事务）；独立的保存时块记录器是 egress-OFF/legacy 路径：它把 `state.blocks` 与 `egress_block_state` diff，追加块 I/U 行，每行盖 `flow_op_seq = flow.MAX(op_seq)`。无逐轮统一 ingest（KDD #23）。
6. **重启**——加载时重放 flow → `egress_state`（物化）；`tsStamps`/token 统计**从重放推导**，不再持久化；kstate 只留残差清单。state 副本损坏时，serving 读**全史重放重建**后照常服务（flow 是正史）；FLOW 本身不可重放时，`recoverEgressBase` 走**一趟全史 walk**（`egressFlowWalkBack`）：最新健康前缀截掉尾部、会话从那里继续；无任何健康点 ⇒ 响亮硬失败（7439-5）。

## 5. 为什么更快

| 之前（每轮，10w 行会话） | 之后 |
|---|---|
| 统一 ingest O(**总** messages 行数) ≈ p50 2s，双账本 2× | 每轮写入 = **仅新增 flow 行** |
| 每个水位 HIT 轮 O(全表) re-ingest 0.5–0.8s | 滑动尾窗 **re-anchor delta**：逐行索引 identity 探针，**在写事务内**裁决；任何疑点 = 改前的全量路径 |
| serving 读打在不断增长的 messages 账本上 | **有界 serving 读**——state 表**就是** live 视图（7773）：被覆盖行折叠时物理删除，每次 serving 读与 live 上下文本身一样小 |
| `tsStamps`/token 统计随 kernel 状态一起持久化 | **加载时从 flow 重放推导**（kstate 残差裁剪到残差字段清单） |
| 每次身份判定读写 `l1_world` 游标 + resync | **无状态 stage-0** 从 op log 前沿计算 |

让这一切成立的不变量：**serving 路径需要的每个读都不超过 live 上下文本身**；仅有的几个 O(全史) 路径（全史重放）只在重建/恢复/回退时各跑一次，不逐轮。

## 6. Fork 与回退

- **Fork-to-now**（默认）：四张表逐字拷贝 + `sessions`；子会话两时钟各自独立继续。
- **真·点位 fork**（水位 `wm` = flow 的 `op_seq`）：拷 flow 行 `op_seq <= wm`，拷**块行 `flow_op_seq <= wm`**（用指针而不是块自己的编号——这正是双时钟存在的意义），然后**重放到该点位物化两张 state 表**（7773：`egressStateAt(wm)` + 块重放）——任意点位都可行，不再有「低于最新 base」门。
- **回滚/降级**（关掉平面开关，或跑旧二进制）：messages 表的**惰性投影从 flow 一次性 O(n) 重建**；legacy 读者（messages + 信封）看到的会话字节完整。egress 行保留；重新开启零迁移（日志仍在最前）。
- **降级安全性**：egress-on 会话 bootstrap 后**没有信封行**——旧二进制读不了它；所以升级只能向前，回滚走投影重建这条路，而不是「读旧文件」。

## 7. 开关家族与依赖

| 旗标 | 默认 | 在 egress 家族里的角色 |
|---|---|---|
| `rollout.features.egressPlane` | **0（关——2026-11-24 owner 裁定保持 opt-in；本系列曾提议默认 100，被否）** | 总开关（单一门 `egressPlaneGateOn`，`src/knobs.ts`）。强制开：`true` / `BILI_ROLLOUT_EGRESS_PLANE=1`。该条目的 `percent` 刻意无效——分桶在 store-open 路径上不可用，两个不一致的门会制造混搭态；分阶段 GA 走 `enabled: true` / env 变量。 |
| `storage.unified`（full/shadow） | — | **前置**。仅 SQLite 车道；op log 住在统一存储里。无统一存储 ⇒ 平面无处可写，静默空转。 |
| `pluginLaneServerHistory` | 100 | **Pin**：服务端历史 + msgid 身份。没有 pin，`egressAuthority` 永不 arm——平面静默空转。 |
| `pluginMsgIdIncremental` | 100 | pin 通道的稳态尾部形态（依赖 `pluginLaneServerHistory`）。 |
| `pluginFullResendWatermark` | 0(2026-11-29 起默认关,#7960) | 同家族的快路径优化（跳过对已验证相同前缀的重解析）。 |
| `snapshotRender`（D-lane） | 0 | **不是 egress**。服务未 arm 的插件会话；egress-on 轮按构造绕过它（`src/server/snapshot-render.ts`：`if (deps.pluginMode) return clientMsgs`）。退役触发条件见 [deprecations.zh-CN.md](./deprecations.zh-CN.md)。 |
| `pluginIncrementalTurns` | 0 | 与 egress 无关——客户端 opt-in 的 wire 协议（#3248）。 |

**Arm 规则**（`src/server/egress-lane-io.ts`）：`egressPlaneGateOn() && !sideRequest && !internalFallback`——**所有非 side、非内部兜底的车道**都在四条 wire 车道上 armed，插件与匿名 proxy/无 id 车道一视同仁（#8964，2026-12-20，取代 #8880 的插件-only 收窄）。只有一条 egress 接缝：匿名（proxy/无 id）全量重发与插件车道一样 armed——`resolveEgressAuthority` 在 kernel 前跑，内核输入=表视图+新尾（永不是原始重发），轮次经同一契约记录。envelope 是**可选输入**：不走 `x-bili-env` 的轮次只做推断、绝不拒绝（旧的 `envelope_required` 400 已退役）。**内部兜底车道**（memory worker、降级僵尸车道、`compression-proxy`）保持**未 armed** record-only：`internalFallback` = `zcodeMemory !== undefined || pluginLaneDegraded || compressionProxy`（handle.ts）——到达序配对会喂错字节（PR #8854 评审 P0-2）。pi-subagent 兜底通道（`piSubagent: pi` chat completions，#2268）自 #9006 起不再是内部车道——child 有自己的 conversation key / session / ledger，host 重放的是 child 自己的累积历史，载荷就是该会话的回显对话；它加入增量臂（工具注入仍是 proxy-style）。side 请求（标题生成、压缩调用、小预算）也永不碰日志。`egressPlaneGateOn()` 是该平面的**唯一门**（PR #7738 统一）。

**静默半状态是被写出来的，不是藏起来的**：`egressPlane` 开 + `pluginLaneServerHistory` 关 ⇒ 什么都不 arm，什么都不发生。三个 msgid 家族旗标默认都是 100（其 GA 早于本文档），所以这种情况只能由运维显式关掉造成。删开关（硬编码开）在退役登记里，以 egressPlane 全量稳定为前提。

## 8. 操作手册

- **on/off 在哪读（解析序）**：env `BILI_ROLLOUT_EGRESS_PLANE`（`"0"`/`"false"` = 关，其他值 = 开）→ 配置文件 `$XDG_CONFIG_HOME/billion-context/billion-context.json`（默认 `~/.config/billion-context/billion-context.json`）键 `rollout.features.egressPlane`（`true`/`false` 或 `{"enabled": true}`——裸 `percent` 不起作用，启动时会告警）→ 代码默认：**0（关）**。开启除旗标外不需要别的（`storage.unified` 标准安装已设）。
- **整体退出**：`BILI_ROLLOUT_EGRESS_PLANE=0`（env 优先于 config）或 `"rollout": {"features": {"egressPlane": false}}`。新轮走 legacy；已有行保留（投影重建仍读它们）。
- **降级（无需动作）**：任何不可建行 / 损坏点 / 探针失败 ⇒ **该轮**降级 legacy。完全没有健康点 ⇒ 响亮硬失败。
- **点位 fork**：`POST /__bili/replicas`——201 点位 fork（任意水位；state 表重放到该点位物化，7773）/ 503 非驻留。Fork-to-now 四表逐字拷贝。
- **R3 latch 卡住**：`SELECT r3_latched_at FROM sessions WHERE session_id = ?`（旧二进制另查 `l1_world`）；清除**两个载体都清**。
- **GC / 归档**：egress-on 会话**完全排除在按龄 GC 之外**，手动归档（`bili sessions archive`）**被拒绝**——归档格式尚未承载 op log（遗留项）。
- **诊断**：`/__bili/status`；恢复事件（回退截断、降级轮）在代理日志里响。
- **交接——毁库重建开发库（7773 §7，owner 执行）**：egress 表从未以旧形态随版本发布，所以**没有迁移**——持有 #7773 前旧 egress 表的开发库靠删库文件 + 重启重建：停掉 bili，删 `<sessions 目录>/index.db`、`index.db-wal`、`index.db-shm`（默认 sessions 目录：`~/.local/share/billion-context/sessions/`，即 `$XDG_DATA_HOME/billion-context/sessions/`），再启动 bili——`migrateSchema` 探针本来就会检测到旧形态（`op_seq` 列 / 缺 `pos` 列 / flow CHECK 含 `B` / 缺 `rid` 列 / 任一表缺 `direction` 列——#8774 前旧形态）并在首次打开时 drop 重建五张 egress 表；手动删除只是干净路径。旧库里 egress-on 会话历史按设计丢弃（仅开发数据——平面从未发给过用户）。

## 9. PR / 提案时间线

| 时间 | 内容 |
|---|---|
| 讨论 [#7439](https://github.com/ranxianglei/billion-context/discussions/7439) | 系列起源；五条 owner 裁定（自包含行；块读写侧；服务端权威 + flow 重放；块表对齐；无健康点硬失败）。 |
| KDD #23（#7474/#7475，2026-11-22） | op log = 唯一正史、`messages` 惰性投影、re-anchor delta。 |
| #7574 | op log 完整性：事务内 seq 读、`recoverEgressBase` 回退、并发写拒绝、密度不变量。 |
| [#7577](https://github.com/ranxianglei/billion-context/discussions/7577) / **#7581**（已合并） | `egress_block_flow`/`egress_block_state`（**双时钟**——共用时钟方案在 review 中被否：它会在第一次折叠时击穿 flow 密度）、checkpoint 退役 → 点位 fork、kstate 裁剪。 |
| [#7591](https://github.com/ranxianglei/billion-context/discussions/7591) / **#7617**（已合并） | 身份收拢：无状态 stage-0、R3 latch → `sessions`、conversations 对 egress-on 退役、GC/手动归档守卫。 |
| **#7659（本 PR，2026-11-24）** | 文档收尾：本文档；[deprecations.zh-CN.md](./deprecations.zh-CN.md)；KDD #24；图。egressPlane 默认按 owner 裁定保持 **0**——GA 翻转被提议后否决。 |
| 讨论 [#7735](https://github.com/ranxianglei/billion-context/discussions/7735)（2026-11-25） | **扫尾**：arm 时身份行（§11）、7 表创建门、kv_store 256 字符策略 + 大 blob 退役、l1 死行清理、三个 flag 默认值修正回 0。 |
| 讨论 [#7773](https://github.com/ranxianglei/billion-context/discussions/7773)（2026-11-26） | **形态再裁定**：两平面的 `B` base 行退役；state 表变为**物化 live 视图**（PK `(session_id, msgid)`、`pos` 序；D 物理删、折叠 O(尾长)）；恢复变为一趟全史 walk（`egressFlowWalkBack`）；点位 fork 重放物化到**任意**点位；每次写入后断言结构不变量（§3）。存量不迁移——表从未随版本发布，已有库把四张 egress 表 drop 重建（owner 操作手册：删 `index.db*` + 重启）。 |
| Owner 裁定（2026-11-27，#7773 后续——实测 D 行审计） | **行寻址改用自派行 id（`rid`）**：日志 payload 里的 msgid 不是可靠地址——proxy 会把宿主 id 映射成内容 hash、客户端 id 可能冲突、折叠/re-home 之后同一个 msgid 分不清指哪一次。所有 egress 表改由稠密、append-only、永不重发的 `rid` 寻址：`egress_state` PK `(session_id, rid)`（+ `idx_egress_state_msgid` 供 serving 查找），`egress_flow` I 行带 `rid`、D/U payload 引用 rid。内核身份缝（prev↔next diff 匹配）继续用 msgid——只有**持久寻址层**变了。从未发布规则再次适用：旧形态探针（缺 `rid`）首开 drop 重建；开发库按 §7 手册毁库重建。 |

| Owner 裁定（2026-11-28，[discussions/7903](https://github.com/ranxianglei/billion-context/discussions/7903)——双发号人事故） | **`rid` 成为唯一消息编号**：内核引用号（`log_seq`/`num`）与行 allocator 是两个发号人；客户端重启后一个引用号落到活行的号上，此后每轮写入都被拒、记账永久冻结。裁定删掉第二个发号人：rid 一次性（`MAX(rid)+1` 看整个 flow）、U op 永不带编号、模型 tag 渲染时派生（`m` + rid）、内核 refs 账本冷加载从 egress 表重建。不做兼容层——旧形态表 drop 重建（§10）。 |

| Owner 裁定（2026-11-29，同线程——活路径也从 rid 发号） | 活路径此前仍走内核内存计数器发号，与冷重建差 system 行一个槽位——每个会话首次重启把每条消息的 tag 全部改写（每行一个 `U`），且旧空间的模型引用会**指错消息**（owner 机器，会话 `01a22521`：`m00004`/`m00005` 叠在同一条消息里）。裁定：system 行取**哨兵 rid 0**（不是可寻址消息，不耗号）；每个请求渲染前**从 rid 空间盖 `ledgerSeq` 戳**（`stampEgressRids`，四个 lane 全上），活路径与冷重建结构上是同一个编号——任何重启后**零 `U` op、字节逐字不变**。`egress_state.op_seq` 记录每行的生产 flow op（为 checkpoint 表预备：可指向任意历史 op）。 |
| Owner 裁定（2026-11-29，同线程——part 标志；会话 `01a225a7`） | 上一裁定后重启仍改写了**一条**消息：多 part 助手回复的 text **part**（wire id `92673bc1#p1`）被前插一个新 tag（`m00005` 排在旧 `m00003` 前）——冷加载 overlay 按 **element msgid**（`92673bc1`）注册 ref map，而内核按 **wire id**（`92673bc1#p1`）查，miss 后盖上的号又被种子 `byRef` 判「撞号」，计数器重发。裁定（「标志清楚 p1 p2」）：两表加**显式 `part_id` 列**——`msgid` = element 身份，`part_id` = wire id（`<element>#pN`，单 part 为 `NULL`），I 行固定、U 永不改；overlay 对**两个** id 都注册键（element 键 head part 优先）。验收：`tests/egress-rid-restart-e2e.test.ts` 跑**真实内核**（`assignRefs` + `renderVisibleRefs`）过 2 次服务端重启 + 1 次客户端重启 + 1 次折叠——**零 `U` op、处处字节不变**。 |
| Owner 裁定（2026-12-02，#8098——part 列改 INT） | `part_id`（TEXT，整串 wire id `<element>#pN`）改为 **`part_num` INT**：列只存 part 序号，wire id 读取时渲染派生。理由：序号本来就是整数；本 PR 修的 #pN 快照 bug 是字符串匹配 bug，INT 索引在结构上免疫（顺带封掉旧渲染器用保留前缀守卫纸糊的 `#p` 子串歧义）。迁移：egress 未 GA——旧形探针 drop+recreate egress 表（无 egress-on 会话丢数据）。 |

| **#8098（2026-12-01，issue #8098——现场 DB 审计）** | **接受的字节冻结；错位变响。** issue 附件现场库里，客户端把一个活 element id 复用给了*另一条*消息、一条消息字节中途漂移：diff 对活行静默发了一条 `U`（行内容被替换），上游断流后整包按内容派生 `h_` id 重发（整段历史重新哈希——账本无法撤销的身份换血）。owner 裁定，全部落地：(1) **冻结**——入站行与活账本行 id 相同但字节不同=**no-op+响亮 warn**，账本字节赢（服务端增量：接受即固定，客户端后续漂移到不了账本与上游前缀）；(2) `recordEgressTurn` **硬门**（仅 armed 会话；record-only 是通用客户端降级路径，保持宽松）：非系统 `U`=500 不变量故障（冻结使其不可达，唯一合法 `U` 是系统行）；内容与非 `h_` 活行逐字相同的 `h_` 形 `I` 行=400 reanchor 故障（事故重哈希形态；折叠轮的 `h_` 行内容是*变了*的，放行）；`D` 只能移除 (a) 本轮折叠覆盖的行（块账本 `effectiveMessageIds`）、(b) reanchor（create）轮、(c) 后缀 run（fork/分支/截断）、(d) 折叠载体恰好插在退役处（客户端侧折叠）、(e) part 裁剪——该行 element 仍有兄弟行存活（实测 pi 只为最新 assistant 回合发 `reasoning_content`）、(f) 内核隐藏的压缩交换、(g) 保留前缀下的内核摘要载体（详见 §13 D 行）；其余消失=客户端删了整条消息=500。400 走信封故障头（`x-bili-env-fault: egress_identity`）客户端丢 ack 下轮 create 收敛；500 响亮硬失败。(3) **客户端不再做内容比对**——pi 车道 id 解析器（`src/agent/pi-msgids.ts`）改**位置对齐**：分支 journal 按折叠感知投影成有序候选表，对着转换器可证明产出的 wire 走（openai wire 1 条目→1 element；merged `tool_result`→K；responses `function_call` 项按调用预算骑在属主条目上；`reasoning` 项只骑带签名条目——2026-12-15 修订（#8552 家族）：签名检查对发出*无签名* thinking 的模型误伤，合法轮次被降级成 `h_`、被 egress 门 400；reasoning 项现在与其他类别一样按位置配对）。全链路无字节比对；剩下会 bail 的只有结构性失配（journal 余尾、候选池耗尽、无线条来源的 wire element），bail 只影响当轮，下轮 reanchor 收敛。(4) `buildEgressBlockSnapshots` 把 `#pN` wire id 解析到 part 行（头行取 part 跨度），块平面 `startSeq`/`endSeq` 恢复为真实 rid——块↔flow join 可用。 |
| **#8242（2026-12-04，issue #8242——块坐标被写毁＋每轮假 U）** | **块坐标成为出生事实。** `buildEgressBlockSnapshots` 原先每轮对着（收缩中的）egress 视图重解析 `startSeq`/`endSeq`；覆盖 rid 一次性、折叠轮即 D 退役，次轮起重解析把坐标塌缩（0/0——或 pinned head 存活时回归到它的 rid）、每轮多发一条假 U、并把存储的出生值写毁。裁定：坐标在出生（I 行）计算一次，此后每轮从存储**结转**；只有新块才解析（出生轮的同轮 D 仍可见于 pre-turn 视图）。gate 位 H9（`scripts/gate/ledger/assert.mjs`、矩阵 `layers.json`）：任何 U/D 行不得移动 I 行坐标。内核侧配套（同一 PR）：视图里**可见 compress 交换**的轮次豁免基于在场性的块去激活——折叠轮的载体被服务端剥除，块的三个在场信号瞬时空缺（会话 `01a23c26`）。 |
| **#8312（2026-12-05，[discussions/8312](https://github.com/ranxianglei/billion-context/discussions/8312)——表成为内核的输入域）** | **egress 表不再是内核输出的投影，而是内核的输入。** 此前：内核吃的是混合视图（客户端信封 + 按车道换入的 op-log 字节——openai 在 kernel 前换，其余三条在 kernel 后换，所以 record-only 轮内核吃的是客户端字节），记录器在事后把内核内存状态 diff 进表——两个真相源，漂移即 bug（讨论 #8308 那一类问题的根源）。翻转（单 PR，仅 `egressPlane` ON 生效；OFF 字节恒等 legacy）：(1) **四条车道统一 pre-kernel 权威缝**——`resolveEgressAuthority` 全部在 `processTurn` 之前跑；内核输入域 = {表视图, 新尾, 配置, kstate}；(2) **原子折叠写**——`egressAppendFoldTurn`（`src/storage/egress-fold.ts`）把消息批（flow D/I/U）与块批（块 I/U + kstate 残差）落在**同一事务**：折叠全有或全无；块批损坏则整事务回滚、消息批单独重试（块平面靠下一轮 diff 自愈——块表损坏永不砖消息平面）；(3) **四车道全部 serve-from-log**——armed 轮从记录行重建出站（`rebuildCoreFromLog` + 各车道自己的转换器——responses 车道保留客户端原始 item、只把正文按记录行打补丁（`patchResponsesInput`），其余 item 类型仍走客户端字节）；record-only/bootstrap 轮保持默认出站字节。不支持折叠写的 store（测试 shim）保持 legacy 两段式路径逐字不变。(4) **gate 断言**——Lane E（`scripts/release-gate-local.mjs`）新增块平面断言（折叠原子性：块批 watermark == 消息批末 op；state/flow twin；watermark join；`pos` 稠密；零 U 块字母表），H9 新增 state↔flow 对账（twin 计数 / 稠密 / watermark join）。 |
| **#8351（2026-12-06，issue #8351——丢掉 reasoning 后其余 part 重编号，compress 调用被删）** | **行匹配不再依赖 `part_num`。** pi 不再重发 reasoning part 时，宿主会把剩下的 `#pN` part 重编号；旧的 `(msgid, part_num)` 键把 compress 调用配到幸存的 text 行上，先把调用字节冻成 text，随后又退役调用行，留下孤儿回执。修复不改客户端/envelope wire：工具调用/结果按 `toolCallId` 匹配；文字/思考行按 element + 单 part/多 part 形态 + `contentType` 匹配，同组行按到达顺序配对并优先选字节相同者。`part_num` 仍用于 wire id 渲染和诊断。`egress_flow.type` 为 I/U/D 记录粗粒度内容类型（D 在删除前读取行类型；确实混合类型的删除区间保持 NULL），并配 `idx_egress_flow_type (session_id, type)`。该表从未发布，已有 `egress_flow` 缺 `type` 时按旧形态在首次打开时 drop+recreate。回归：`tests/issue8351-structural-identity.test.ts`，以及既有 #8098 结构变化与 collision-pair 套件。 |
| **2026-12-15(owner 裁定——create 封死)** | **`create` 只是首条消息引导。** 信封客户端在没有有效 ack 边界时就会 shape 出 `create`——裁定之前,任何 400/5xx/网络失败、任何锚点丢失、任何客户端重启都可能把整条分支静默重播种到活账本上(#8098 依赖的"恢复路径")。裁定:服务端对**非空** egress 账本上的 `create` 返回 `400 envelope_create_not_first`(`checkCreateNotFirst`,`src/server/envelope.ts`,四条车道,仅信封 gate 内——plane off 字节级不变),账本不动。后果:(1) #8098 "客户端丢 ack 下轮 create 收敛" 的恢复死亡——`egress_identity` / `envelope_reanchor` 会话中途故障变为终态,会话作废;(2) 丢失 ack 边界的客户端(未持久化即重启)同样作废——边界必须持久化并恢复(gate lane E 与 `egress-restart-e2e` 现已携带);(3) 200 无 ack(记录被吞,#8718)保留边界,下轮 append 重发同一尾段——唯一剩余的收敛路径。作废会话只能换新 sid 恢复。 |
| **#8774(2026-12-16,issue #8774——行识别先认 rid,在任何内容 diff 之前)** | **行先按 rid 识别;req/res 成为显式列。** `diffEgressView` 过去纯靠结构 diff(msgid + 形态 + `contentType`,工具行按 `toolCallId`,字节 pin)派生行身份、rid 顺带分配——本质上是用内容哈希定身份,与内核 `assignRefs` 的哲学("一次派发、永不重铸;字节变动不能给引用重编号")相反。现在:文本自带**声明 acp tag**(`m`+rid——responses lane 把它铸进所记字节,#8759)的行,**先按该 rid** 匹配活 prev 行,受五个守卫约束(rid 在 prev 视图存在且未消费;绑定在 pass 内单调;结构键一致;req/res 方向一致;在结构键组内的出现序次与 freeze 层施加的到达序配对一致)。rid 命中 = **同一行**。端到端命中永远不产 `U`:freeze 层先于 diff 运行(owner 裁定,2026-12-16 no-U 契约),漂移字节已被冻结回 ledger 字节,diff 见到的是相同字节——零 op;diff 里的 `U` 路径是 diff 层契约,由单测直接构造(rid 命中且字节不同)覆盖,而序次守卫正是 rid 优先配对与 freeze 到达配对保持一致、两层永不分歧的原因。未命中或守卫不过落回原结构路径——idless/proxy 车道与增量客户端(只发**新**消息,每条都是 `I`)行为字节级不变。最后一道复合 spine 单调性修复(评审 M1)按绑定强度重选全部绑定——结构绑定若跨越 rid 优先声明即被解除,该行以 D+I 重新进入(move 语义)——spine 由此保持保序子序列,replay 精确复现 `next`。两张表新增 **`direction`** 列(`'req'`=客户端发来,`'res'`=服务端 capture 路径):记录时按来源即定(capture 路径的孤儿行与 `recordEgressReply` 的 reply 行是 `res`),"这行是不是响应"从此是列读取而非 diff 推断;`msgid = ""` 哨兵只保留"无客户端身份"一个含义,不再兼作响应标记。U 永不改行方向;方向历史在 I 行上。reanchor(`create`)轮若**没有**任何行声明 rid,退役全部非系统行并把 create 的行整体重新进入(create 无 rid→老消息全部退役);create 带 rid 则被引用行保身份、未引用老行走 D-run 退役。会话中途 `create` 仍被封死(2026-12-15 裁定),force-retire 路径即首条消息 create + 纵深防御。旧形探针:缺 `direction` 列 drop+recreate(从未发布)。测试:`tests/egress-rid-row-identity.test.ts`。 |
| **#8821 收尾（2026-12-18——匿名 proxy 车道 armed：内核永不吃原始全量重发）** | **proxy 车道翻转为 armed——#8821 统一完成。** #8824 留了两条尾巴：proxy 记录保持宽松、内核输入仍是客户端原始重发；#8852 用 403 拒绝匿名全量重发退役了宽松记录（逼迫插件握手）。本翻转退役 403 并收掉第二条尾巴：plane-on 会话上的匿名（proxy/无 id）全量重发与插件车道一样 armed——`resolveEgressAuthority` 四条车道全部在 kernel 前跑，内核输入=表视图+新尾（永不是原始重发），轮次经同一 `diffEgressView` 契约记录。内部兜底车道（pi 子代理、降级僵尸、compression-proxy、memory worker——载荷不是本会话的重发）保持未 armed record-only（评审 P0-2）。`assertEgressProxyLaneOffline`、`EgressProxyLaneOfflineError` 与服务端 403 映射已删除。测试：`tests/issue7574-egress-seam.test.ts`（arming 规则）、`tests/proxy-egress-e2e.test.ts`（idless 两轮全量转增量）、`tests/proxy-create-append.test.ts`（create/append 拆分）。 |
| **#8854 评审（2026-12-18——swap 长出 surgery 契约：分歧响亮、日志重锚、内核永不吃错配字节）** | 对抗评审发现到达序 swap 对 idless surgery 是静默的：客户端的编辑（替换/中删/中插）按到达序配对后被**账本旧字节顶替**——被删消息重放、新消息丢弃——且无任何警告；D-gate 看不见（swap 先于 diff 运行，且 idless 客户端的编辑对它结构不可见），probe 的内容检查对 idless id 永不触发（它们的 `h_` id 不在 base 视图里）。契约现在是 **surgery**（`egressRowsEquivalent` + `retireAll`）：swap 对每个配对槽做语义比较（role + content type + text，先剥掉内核自己的 ref tag——`stripLeadingRefTag`）；任何分歧**让整轮 swap 整体失败**——客户端字节出站（surgery 即客户端的真相）、轮次记录并响亮 warn、日志重锚到客户端视图（`diffEgressView` `opts.retireAll` 退役全部行并把客户端视图整体重新进入——`reanchor` 形式对 idless 永不触发，其 declared-rid 测试因内核 render tag 给所有行打 tag 而失败）。下一次忠实回声逐槽匹配、swap 恢复（出站回到表视图）。测试：`tests/proxy-surgery-degrade.test.ts`（四种形态：忠实回声=红线；替换；中删；中插——各自断言上游 body、warn 与收敛）。 |
| **#8854 评审第二轮（2026-12-18——surgery 获得车道作用域、滑动窗口与对称 tag 剥离）** | 第一轮 surgery 契约有两个锐边，均已修复。**(1) 车道作用域（`surgeryEligible`）：** surgery 是 idless（匿名 proxy）车道的契约——那条车道上客户端重发是唯一可用的真相。plugin 车道保持裁决 7439-5：分歧槽意味着服务端漂移（被篡改的视图——`tests/egress-destructive-verify.test.ts` D1），重锚会静默回退操作员的改动，所以表字节赢、采样器只 warn。车道传入 `anonymousProxyLane`（与 `pluginMode` 互斥）；不带 flag 的直调 seam 默认表赢。**(2) 滑动上下文窗口（P1-2）：** 前缘截断（客户端丢掉最旧行、从某偏移起全保留）是忠实的窗口滑动而非编辑——`findFrontWindowOffset` 在 surgery 前识别它；服务视图对保留窗口仍是账本（内核继续吃增量视图——红线），record 经 surgery 机制重锚（diff 的出现序配对无法表示 idless 的前缘掉落：它们的 kernel-minted ref 不是 declared rid，配对错位 k、每行错配、旧视图永久滞留）。每次滑动一次重锚的 churn；定向 head-retire 是后续优化。**(3) 对称 tag 剥离（P1-1）：** `stripLeadingRefTag` 现在循环剥连续前导 tag——外来 `acp` tag 压在内核自己的 ref tag 前面时曾不对称地只剥一层，导致该行每次回声都是「分歧」且无出口（surgery 死循环）。另：`egressRowsEquivalent` docstring 显式写明盲区（只比 text 通道——图像/sidecar 字节不比；#3751 内容寻址 id 在此不可用，因为 log 行 id volatile 且内核 rescale 在发送与 record 之间改写字节），openai 车道 point-2 `reanchor` 删掉死代码 `|| egressSurgery`（F2）。测试：`tests/proxy-surgery-degrade.test.ts` 增至七个（foreign tag 收敛、原位编辑、滑动窗口）。 |
| **#8880（2026-12-18——egress 单通道：移除匿名 proxy/idless 权威通道与 surgery 契约）** | egress 平面原有两条权威通道做同一件全量转增量：插件车道与匿名 proxy/idless 车道（#8821 翻转 armed，#8854 在其上加 surgery 契约——滑动窗口识别、对称 tag 剥离、车道作用域）。两者职责重叠、surgery 契约复杂，本次收拢为**单通道**：arm 规则收窄为 `egressPlaneGateOn() && !sideRequest && pluginMode`，只有插件车道 armed。匿名 proxy/idless 轮退回 record-only（内核吃客户端原始重发字节、记录走宽松 diff——与内部兜底车道同待遇）。surgery 契约整体移除（`surgeryEligible`、swap 的 surgery 分支、`findFrontWindowOffset`/`egressRowsEquivalent`/`stripLeadingRefTag`、`retireAll`、四车道 `egressSurgery`）。不走 `x-bili-env` 的插件客户端仍发全量、服务端权威缝在记录侧转成增量（插件车道现状）；`planProxyCreateAppend` 的 create/append 拆分与记录侧 `x-bili-ack` 保留。损坏 op log 不再让匿名轮掉 turn（不 latch、不报 "refusing to run on client bytes"）；插件轮（armed）仍按裁决 7439-5 拒绝。测试：删 `proxy-surgery-degrade`/`egress-window-bytes`（surgery 机制已无）；改 `issue7574-egress-recovery`/`issue7574-egress-seam`/`egress-authority-ladder`/`egress-destructive-verify`/`egress-split-text-pairing`。 |
| **#8908（2026-12-19，issue #8908——记录路径改为逐行 rid upsert，下线两遍全量结构 diff 与 D-gate）** | **身份端到端就是 rid；一轮不再跑两遍全量内存结构 diff。** 此前：`stampEgressRids`（入 flow）把整个请求对存储视图 diff 以预测 rid，`recordEgressTurn` 再把整个内核输出对视图 diff 一遍（`diffEgressView`）发 I/U/D——每轮两遍全量 diff，外加 #8098 的 `D` 合法性门（任何无法解释的行消失都会 500）。本次改动：(1) **入 flow 即逐行派 rid**——`ingressEgressRows`（`src/server/egress-lane-io.ts`；`stampEgressRids` 现为一行委托）按声明 acp tag（`m`+rid）或 `r<rid>` id 把每条入站行绑到其活 rid、为新行派新 rid，并在内核运行前经 `withServerRowId` 把内核传输占位符改写成 `r<rid>`——内核永远看到 `r<rid>`，事后改写层下线。(2) **记录腿是逐行 U/I upsert**——`upsertEgressRows`（`src/storage/egress-state.ts`）只按 rid 绑定（声明 tag → `r<rid>` id → msgid/direction/cutoff 守卫），仅在字节真正变化时发 `U`、新行发 `I`、**永不发 `D`**；客户端裁掉的行 simply 不被遍历（留在 append-only flow、退出活视图），永不重绑。(3) **`D` 只由 compress 折叠产生**（#8896）：`recordEgressTurn` 保留 `diffEgressView` 给两个合法 `D` 来源——reanchor（create）轮与 `fold:true` 压缩 booking——其余轮（reply、idless、proxy）走 `upsertEgressRows`。(4) **#8098 `D` 门退役**——`assertEgressOpsInvariants`（`src/storage/egress-record.ts`）现在只剩 armed `U` 检查（接受字节冻结；唯一合法 `U` 是 system 行）；消失检测故障及其 fold/reanchor/suffix/part-trim 豁免全部移除。**客户端裁剪历史不再被主动拦截——这是优势。** 随附两个支撑修复：ack 锚点（`currentBaseRid`，`src/server/envelope.ts`）跳过瞬态 `res` reply 行，永不落在被折叠退役的行上；fork 子会话首轮按 reanchor 记录（`markForkReanchorPending`），使被丢弃的父尾巴在无 `D` 常规路径下仍能退役。已知后续：折叠重渲染可能把内核的瞬态渲染差异（上下文窗口截断、acp-tag time 属性）当成字节差异触发 armed `U` 检查——见 issue #8921。idless/proxy 车道的结构化兜底 diff 随常规路径一并退役（它们与其他车道一样逐行记录）。测试：`tests/egress-upsert-8908.test.ts`（新）；#8098 / chain-anchor / reshape / fold-atomic 套件按无 `D` 常规路径重切。 |

| **#8949（2026-12-20，issue #8949——内核 `acp_flow` 传输占位符退役）** | **egress 平面上 codec 不再铸造 id；无 id 行以 `""` 出生，宿主入 flow 盖成 `r<rid>` 后才进内核。** 此前：四个 wire codec 为每个无 id 行铸造 `acp_flow`（拆分时带 part 后缀）作为内核传输 id，宿主入 flow 改写成 `r<rid>`，内核 tripwire 保留占位符分支。该占位符没有任何消费者（#8908/#8716 后身份链只认 rid），却留着一条活故障路径：改写步骤没发生（存储不可用/提前返回）时 `acp_flow` 行进内核、tripwire 打死整轮（约 600 测试红——CI run 50459259864，空 PR #8930）。改动：(1) `deriveCanonicalMessageId` 平面上返回 `""`（`kernel/src/wire/identity.ts`；`FLOW_PLACEHOLDER_BASE` 删除；`FLOW_PLACEHOLDER_RE` 保留作 legacy 数据形态检测）；(2) `ClusterCounter` 空 base 直通（不产生 `"_N"` 序数）；(3) 内核 tripwire 占位符分支删除——`""` 行被 `assignRefs` skip（暂无身份，不抛错），`h_` 内容哈希分支保留（#8797）；(4) 宿主入 flow `withServerRowId` 把 `""` 行与绑上行一样盖 `r<rid>`（`src/server/egress-lane-io.ts`）；(5) 记录腿 #8953「毫无身份」硬故障删除——无身份行是**出生**，按新 rid 流入逐行 diff（h_ 故障保留）；(6) 迁移豁免 `isServerIdMigrationU` 接受 `""` 旧 id（`""`→`r<rid>` 是首次赋身份，与 `h_`→`r<rid>` 同类）；(7) fold-reconcile 锚缓存跳过 `""` id（多行共享键）。降级轮（存储不可读）现在带着被内核无视的 `""` id 通过，而不是死掉。测试：`tests/issue8949-acp-flow-retirement.test.ts`（新）、`tests/egress-placeholder-8781.test.ts`（重切为数据形态/backstop 测试）、`tests/egress-orphan-reconcile.test.ts`（#8953 point-3 重切为出生语义）。 |
| **#9006（2026-12-20，issue #9006——internalFallback 边界：pi-subagent 加入增量臂；side 流量钉死零账本）** | **egress 兜底边界逐车道重画，arm 规则获得首个直接钉。** #8991 曾让四条车道经 `internalFallback` 跳过增量臂（全量解析）。#9006 按 payload 形态逐条审计：(1) **pi-subagent（#2268）离开 `internalFallback`、转为 armed**——child 有自己的 conversation key / session / ledger，host 重放的是 child 自己的累积历史，载荷就是该会话的回显对话（#8854 到达序配对前提对 child 自己的账本不成立）；`internalFallback` 删去 `subagentFallback.present` 合取项（handle.ts）。工具注入仍是 proxy-style（`pluginMode` 不变——仍排除 `subagentFallback.present`）。**行为变化：** armed child 轮在损坏/不可读 op log 上现在会响亮锁存失败（裁决 7439-5），而非 record-only 静默降级——与其他 armed 车道一致。(2) **zcodeMemory / compressionProxy / 降级僵尸保持未 armed**，判据已写入 arm 规则 + 逐车道注释：zcodeMemory 是合成单发抽取请求（父内容 + 指令壳，键到每 query 一条 lane 会话，非多轮回显）；compressionProxy 把工具集延到服务端（#4855）且无 plane-on 重放保真测试（其套件跑 plane OFF）；降级僵尸处于降级途中。(3) **side 流量钉死零账本：** `tests/side-lane-egress-isolation.test.ts` 证明 title-agent / demotedSide（#1897）/ bypass（`x-bili-plugin-bypass`）请求写**零** egress 账本行，且后续 main 轮历史恰记一次（2 倍重复反证），#2170 canary 静默。测试：`tests/pi-subagent-egress-arm.test.ts`（armed：`x-bili-ack` + 锁存 + 账本权威 swap + 注入存活）、`tests/side-lane-egress-isolation.test.ts`（side 隔离）。 |

**遗留**（已跟踪）：egressPlane 默认翻 100（等 owner 点头）；归档格式承载 op log；退役身份载体的物理 DROP 批次；按退役登记表删开关（硬编码开）；折叠重渲染瞬态差异触发 armed `U`（#8921）。内核 `acp_flow` 传输占位符已由 #8949 退役（2026-12-20）：平面上 codec 不再铸造 id，`""` 行经宿主入 flow 盖成 `r<rid>` 后才进内核，占位符仅作为被识别的 legacy 数据形态留存。（point-reconstruction materializer 与 `egressBlockCompact` 生产调用方已被 #7773 退役——点位 fork 重放物化，块压实不复存在。）

## 10. 编号——rid 就是消息编号（owner 裁定，2026-11-28，[discussions/7903](https://github.com/ranxianglei/billion-context/discussions/7903)；2026-11-29 活空间重切）

**取代 2026-11-25 的重编号（旧 §10：「log_seq 就是引用号」）与 2026-11-28 的第一版（当时活路径仍保留内存计数器）。** 那套设计把两个发号人焊在一起——行 allocator 与内核 refs 账本——引用号仍然可能落到一个已被活行持有的号上。2026-11-28 事故（owner 机器，会话 `01a2222a`）：客户端重启后内核引用号迟到；第一轮 diff 把一个引用号钉到一个已持有该号的活行上，整批写入被拒，而——diff 每轮一字不差地重放——egress 记账**永久冻结**（一小时内两个会话；「self-heals next turn」的 warn 是假的）。裁定把第二个发号人整个删掉：**每条消息只有一个编号，就是它的 rid。** 2026-11-29 重切补掉同一裁定下剩下的洞：活路径仍从内核内存计数器发号，它跳过 system 行那个槽位、与冷重建（`m` + rid）恰好差 1——每个会话首次重启就把每条消息的 tag 全部改写（每行一个 `U`），且旧空间的模型引用会**指错消息**（owner 机器，会话 `01a22521`：`m00004`/`m00005` 叠在同一条消息里）。活路径现在从 rid 空间盖戳，两个空间结构上同构。不做兼容层——平面从未发布；旧形状表（存在 `log_seq`/`num`/`ref` 任一列，或 state 缺 `op_seq`）打开时 drop 重建。

**规则。**

1. **`rid` ≡ 消息编号。** `I` 时从**整个** flow 的 `MAX(rid) + 1` 发号（含已退役行——flow append-only 永不裁剪，所以前沿总能看见所有发过的 rid）。会话内稠密、**一次性**：`D` 永久退役其 rid，`I` 拿新号。写入口拒绝任何 ≤ 前沿的 `I`（`duplicate row id …` / 一次性守卫）——事故形态变成硬错误且无任何写入；日志停在最后一个健康点。
2. **system 行是哨兵 `rid 0`——不是可寻址消息，不耗号。** 内核活计数器从 1 开始稠密编号且从不给 system 行发号；冷重建（`m` + rid）就不能为它占槽——2026-11-28 第一版（system 拿 rid 1）让每次冷重建恰好比活空间超前 1，每个会话首次重启改写全部 tag。`rid 0` 是标记值：永不与真号冲突、锚点可以指向它、内核 overlay 构建 refs 时跳过 `egress-system` msgid（同旧）。
3. **活路径每个请求从 rid 空间盖戳。** 渲染前四个 lane 全跑 `stampEgressRids`：把本次请求的对话对存储视图 diff（与 record lane 同一个 `diffEgressView` 分配器），每个没有匹配 `ledgerSeq` 的内核消息盖上其行将携带的 rid。这是**唯一的发号点**——内核 `assignRefs` 保留已盖戳的号、永不重发，所以无论号来自盖戳还是（egress gate 关闭的降级路径）内核自计数，编号都在 rid 空间。重启后视图重放 + 盖戳**逐字复现**同一组号，diff 看到相同字节，任何重启后的第一轮**零 `U` op、字节不变**（验收测试对未折叠、折叠前、折叠后三种形态都断言字节相等）。
4. **U op 永不带编号。** 改一行不改变其 rid；一行搬家 = `D`+`I`，**消耗**一个新 rid（旧号保持已花）。退役的 `+U num` / demote / re-home 机制整体删除——只有一个发号人就没有东西要对账。
5. **模型可见 tag 是派生的，不是存储的。** `mNNNNN` = `"m" + String(rid).padStart(5, "0")`，渲染时计算（`egress-block`）。内核 `messageRefs` 账本在冷加载时**从 egress 表重建**（`{msgid → m+rid}`）——内核与 egress 平面构造上共享同一个编号；record/authority 路径（全部四个 lane）上的 `EgressRefMap`/`citationNumber` 与一切 `refMap` 参数已删。规则 3 之后，活路径与冷重建是**同一个**空间——新会话 `m00001` = 第一条消息，两边一致。
6. **`egress_state.op_seq` = 生产该行的 flow op。** 每条 state 行存其生产 op 的 `op_seq`（它的 `I`，或最新一条 `U`——物化器在同一事务里重算，twin 不变量校验）。命名 `op_seq`（owner，2026-11-29）因为 upcoming 的 checkpoint 表可能引用**历史** flow op 而非只指最新——它是 flow 上的普通指针，由 twin 不变量把守（`state row rid N points at op_seq X but the flow says its producing op is Y`）。
7. **`part_num`——显式 part 标志（owner 裁定 2026-11-29：「标志清楚 p1 p2」；2026-12-02 重切为 INT 序号，#8098：序号本来就是整数，旧 #pN bug 是字符串匹配 bug——INT 索引在结构上免疫）。** 多 part 消息（reasoning head + text part 共享一个 element msgid，wire id 形如 `X` / `X#p1` / `X#p2`）在视图里**每个 part 一行**、共享 element msgid `X`；part 行把序号存进 `part_num`（单 part 消息为 `NULL`——那时 wire id 就是 msgid），WIRE id 读取时渲染（`renderCoreId(msgid, part_num)`）。`part_num` 在 I 行时固定，U 永不改（U 只改字节）。它用于渲染 wire id 和诊断；自 #8351 起不再是行匹配键——工具行用 `toolCallId` 匹配，文字/思考行用 element + 单 part/多 part 形态 + `contentType` 匹配。内核按 **wire id** 查 ref map，所以冷加载 kstate overlay（`rebuildEgressKstateOverlay`）必须把 **element msgid**（多行共享时 **head part 优先**——与内核活 map 先到先得一致）和**每个渲染出的 wire id** 都映射到 `m + rid`；只注册 element id 正是导致重启重发 part 号的那次 miss（会话 `01a225a7`，本线程第三起事故）。e2e 钉死它：`tests/egress-rid-restart-e2e.test.ts` 断言冷种子带 `byRaw["a1#p1"]`，且 5 阶段全程**零 `U` op**。 |
8. **系统提示词保持两种形态**（与 2026-11-25 规则 6 不变）：拼装成品在 flow 的 system 行，客户端原文 `A` 作为固定 `egress-system` 行上的 `sys_in`，egress-on 的 `session_ext inc:system` 粘性副本退役。 |
9. **arm 时回填**（精神不变）：arm 后的第一次记账对空视图 diff，按视图顺序为整个 live 对话发 `I` 行、各拿新 rid——按行存在幂等。

**为什么对平面其余部分安全。** fork 原样拷贝 flow 行，编号随会话走；前沿 = flow 上的 `MAX(rid)`——fork 子会话继续父会话的编号空间（裁定 7439）；CCR 与块表以 `op_seq`/`msgid` 为键，与编号无关。egress-on 的引用空间与 legacy 边**逐字相同**（`m00001` = 第一条消息，system 行不进 refs），加载重编号机制（#4316）整体退出 egress-on 路径。引用号撞活行的死锁类——以及随之而来的永久记账停止——已经没有代码能表达它。E2E：`tests/egress-rid-restart-e2e.test.ts`（活路径 → 服务端重启 → 客户端重启 → 折叠 → 折叠后再重启；断言视图字节不变、tag 稳定、零 `U` op、编号继续自增）。

## 11. 扫尾（2026-11-25，讨论 [#7735](https://github.com/ranxianglei/billion-context/discussions/7735)）——身份行、表创建门、kv 策略

**身份行。** #7591 假设 egress-on 会话的 sessions 行在 arm turn 由首次 ingest 落地——不成立：`egressAuthority` latch 在该次保存**之前**就已打入（`src/server/egress-lane-io.ts`），第一次 ingest 就被 `egressProjectionFrozen` 冻结，行**永远落不了**。线上后果：重启后会话丢失（无行⇒不可 load、不可见、不进 GC 视野），metadata（pluginAgent/lastModel/title）只活在内存，血缘列永未持久化。修复：arm（latch 行）时 seam 调 `UnifiedStore.ensureEgressIdentity()`——一次性、幂等的 **13 列身份 upsert**（session_id、parent_session_id、protocol、label、title、host_title、namespace、origin、status、created_at、updated_at、meta_json、metadata_json；parent 用 `COALESCE(存量,新)` 与 ingest 同语义，第一个父赢；fork_point_seq 与全部 payload 列不碰）。每个 armed turn 都执行，删行下一轮自愈。同一事务里还删掉该会话的 **arm-turn 死 l1_world 占位行**（`armed_at IS NULL AND r3_latched_at IS NULL AND witness_probe <> ''`）——arm turn 的 stage-0 仍走 legacy（故意不预 latch），以前每个会话永久留一行死行。**该行的 metadata_json 只写身份键白名单**（`EGRESS_IDENTITY_METADATA_KEYS`：egressAuthority、pluginAgent、derivedFromSessionId、egressFlowUnreadable、lastModel），绝不写整个运行时袋：#6947 的 turn-final 回复暂存（handoffReply/handoffResponse，各最多 1.5MB 聊天内容）与每请求状态（effectiveConfig/cacheLedger/publicSnapshot*）只活在内存/op log（owner 2026-11-26：sessions 表放身份，不放聊天内容）。

**表创建门。** eg 模式**新建**库只建：`sessions` + `session_ext` + `kv_store`（核心三件套）+ 五张 egress 表（含 `egress_usage`，§12）= **8 张表（完整收敛 20）**；12 张 legacy 表**不创建**（probe-first 收敛保证 flag 日后关闭时任何一次打开都会补建）。已有库保留全部现有表——门只管不建、从不删。`session_ext` 按 owner 裁定豁免（fastpath `pf:state` 熔断记忆住在里面）。直接调 `UnifiedStore.open` 的调用方默认建全表；开关判定在 `UnifiedShadow.maybeOpen`（`src/knobs.ts` 的 `egressPlaneGateOn()`——无副作用读法，现已是建表 DDL、kv256、affinity 退役与全部运行时行为的平面唯一门；`featureEnabled()` 在该平面任何位置都不可用，因为它的 install-id 引导会在 store open 中途做 wx 文件竞态写）。load/fork 路径对缺失的 legacy 表按"无数据"处理（7 个读 getter 短路），eg 模式实例完整可用。`BILI_TEST_FORCE_FULL_DDL=1` 是**测试专用**逃生口：断言 legacy 表形状而 flag 又开的套件（模拟门禁前的库）用它，生产永不设。

**kv_store 策略。** `kv_store` 是小配置面（install id、notices、host flags），不是 blob 库：开启 `egressPlane` 时每个值 JSON 序列化后不得超过 **256 字符**（`KV_VALUE_MAX_CHARS`，sqlite/mysql 两后端 `setKv` 入口按调用时刻判定）。**legacy 模式保持原有 4MB 字节预算**——存量键可能已经存着非常大的值，上限不能把非 eg 部署炸掉（owner 裁定 2026-11-26）。冻结白名单（`KV_VALUE_WHITELIST`，加条目 = review 事件，须登记 [deprecations.zh-CN.md](./deprecations.zh-CN.md)）给两个已知会长大的键保留 4MB 上限：`prefix-affinity|v1`、`plugin-conversations|table`。eg 模式下大 blob 在写入侧退役：`session-order` 早已退役（写入模块已被上游移除——孤儿行不再触碰，新库干净）；`plugin-conversations` 不写（路由表纯内存；重启 miss 等下一个模型请求重建——既有 miss 语义）；`prefix-affinity` 持久化在 eg 下整体退役（owner 裁定 2026-11-26）：显式 ID 分支、file→kv 一次性迁移、kv/文件持久化路径全部加门——链表仍每轮计算、但 eg 模式下永不落盘（匿名客户端在 eg 下丢失跨重启链连续性，已接受），legacy JSON 文件降为只读 hydration 源，legacy 模式字节级不变。

**flag 默认值修正。** `ci:full` 验证合并（#7691）误把 `egressPlane` / `egressKstateRetireWrites` / `egressKstateRebuild` 的默认发到 **100**，违反本文档的 owner 裁定（默认 0、opt-in）。本次扫尾把三个默认在 `src/rollout.ts` 与配置文档中全部改回 **0**。**开关合并（owner 裁定 2026-11-26）：**两个 kstate 开关（`egressKstateRetireWrites` / `egressKstateRebuild`）随后被**整个移除**——写侧裁剪与读侧 op log 重建就是 `egressPlane` 本身的一部分。`egressPlane` 是唯一的开关：开 = 含 kstate 退役在内的全套平面，关 = 字节级 legacy。两个环境变量不复存在（已登记 [deprecations.zh-CN.md](./deprecations.zh-CN.md)）；旧配置里残留的键被无害忽略。

## 12. 用量事件流 — `egress_usage`（owner 裁定 2026-11-27）

**是什么。** 内存 **cache ledger**（`src/cache-ledger.ts`，挂在会话信封 `cacheLedger` 上）今天**重启即丢**——面板、seam-suspect 判定、fold-coverage 累计在进程重启后全部归零。裁定：egress-on 会话反正已经在付逐轮 op-log 写的成本，把 ledger 的变更也记成 op log——与消息平面同一哲学（flow = 正史，state = 物化，load = 重放）。流落在第 5 张 egress 表 `egress_usage`（probe-first DDL，未发布规则——新建库直接带上，无版本号变更）。

**行字母表（M/S/F），每会话一个编号池（`op_seq` = MAX+1）：**

| 行 | 含义 | Payload |
|---|---|---|
| `M` | boot-epoch 标记——ledger 的重启哨兵触发（某样本以「boot 后首个已知样本」结算，`rs=1`） | 无 |
| `S` | 用量样本——`recordCacheSample` 的**精确**参数（`at`、`input`、`cached`、`output`、`protocol`、`upstream`、`keyFp`、`sysFp`、`canonFp`、`effFp`、`mode`）+ 结算时刻的 model 基线（`lastModel`） | `{s: UsageSample, model?}` |
| `F` | 折叠登记——pushFold 时的**原始** fold 行（`at`、`S`、`sigma`、`X`、`V`、`Vp`、`bid`） | 该 fold 行 |

**写路径。** 纯 best-effort，永不致命于请求：服务器启动时注册 sink（`setEgressUsageSink` / `setEgressUsageStatsSink`，`src/server.ts`），store 解析是懒的（`getStore().egressOpLogStore()`——legacy 后端为 null ⇒ 静默跳过）。`settleUsageReport` 发 `[M?] + S`——M 在且仅在该样本带重启标记时先于 S；`recordCacheFoldsFromBlocks` 每登记一个新 fold 发一条 F（eager 流点与 lazy detect 共用路径，一个 fold 恰好发一次）。坏行（如 stats JSON 超 1024 字符上限）在写入端 throw，但被 best-effort 包装吞掉——请求照常，流/统计行降级。

**统计物化。** 每条 S 另把有界聚合（`usageStatsJson`：requests/input/cached/output/nc/cr/tr/folds + lastAt/hitPct/finalContext）写进 `session_ext` 键 `usage:stats`，**独立小事务**，1024 字符硬上限（throw + best-effort，同流）。该行是读捷径；流才是正史。

**重放（重启重建）。** 冷载一个 `metadata.egressAuthority === true` 且信封 ledger 为**空**的会话（`persist.ts` → `withEgressUsageReplay` → `rebuildCacheLedgerFromUsageEvents`）在空白 ledger 上重跑事件流：F 行走 `pushFold`，S 行走 `recordCacheSample`（model pin 为瞬态），M 行重新武装 `lastBoot` 哨兵，使下一条样本的 restart 标记与 live 完全一致。两条结构规则：(1) 高水位 `lastBlockId` 先用流内 F 行预算——载入的 `state.blocks` 已全量物化，若让 `detectNewFolds` 从 state 再推，会把流即将投递的每个 fold 双推一遍（截断流的自愈方式即文档化行为：缺失 block 在下一条 S 时按无 geo 字段重推）；(2) 重建只降级、不失败——payload 解析失败跳过该行，全流损坏则保留空 ledger + warn。

**不重放边界（文档化，接受）：** seam-suspect 计数器（自首次 live settle 重新计算——live/replay 构造上同基线，`detectOrphanSweeps` 两侧都在首样本建基线）、结算后填的 line 证据字段（`bd`/`be`/`bs`/`bl`/`captureId`/`captureRound`）、`xMeasured` seam 调整（瞬态结算上下文，重放时缺席——样本在 ledger 面上无它们重跑）。这些字段在 live 与重放 ledger 间可以不同；聚合、lines、folds 与重启哨兵不会不同。

**Fork。** fork-to-now 拷贝**整条流**（子会话继承父会话的 ledger 历史——「按 session 复制一个 usage」，owner 裁定）；点位 W 的 fork 拷 `at <= W` 前缀（W = 父 flow 在 `op_seq <= W` 处 `MAX(created_at)` 推出）。重复 fork 幂等（先删子会话的行再拷）。会话删除清流 + 删 stats 行（`deleteEgressOps`）。

**测试。** `tests/egress-usage.test.ts` — A：存储（DDL/表集、append 序号、fork 整拷/前缀/幂等、删除）；B：发射（精确样本 S、仅 rs=1 的 M 先于 S、零 total 隔离样本 S、有界 stats JSON）；C：重放（字节相等 ledger、M 重武装、坏流降级）；D：载入门（egressAuthority 门、非 egress 跳过、坏流 warn 降级）。

## 13. 冻结行与硬门（#8098，2026-12-02）

**事故。** 现场会话（issue 附件 `index.db`，15 请求）踩中两件事：客户端把一个活 element id 复用给*另一条*消息；上游断流后下一次整包重发不带 id → 内核给整段历史铸内容派生 `h_` id。旧行为：id 复用发出静默的原地 `U`（活行字节被另一条消息替换），`h_` 重发按新哈希 D-全部+I-全部——会话身份换血、KV 前缀断、无人报警。owner 裁定定了平面现在执行的语义：**服务端接受的字节冻结；客户端不做内容比对，按位置对齐直接发 msgid；所有剩余失效形态都是响亮的。**

**冻结行：冻结层已退役，插件车道的裁决接棒（#8767 退役 `applyEgressFreeze`；#8880 移除匿名车道的 surgery 契约）。** 仅 armed 会话——且自 #8880 起唯一 armed 车道是插件车道，unarmed 轮是匿名 proxy/idless 轮、side 请求或降级回退。旧的字节归一化冻结已不存在——diff 之前不再有任何配对或冻结——「服务端接受的字节冻结」现在只在插件车道执行。**plugin 车道（宿主管理历史，声明 id）——裁决 7439-5（D1）：**内核前接缝上分歧的配对槽服务账本行、采样器 warn；未经配对而穿过到记录路径的行仍面对身份门——入站视图行 id 与活账本行相同但字节不同：若 (role, type) 也不同=**身份碰撞→400**（`EgressIdentityFaultError`，fault `egress_identity`——客户端丢 ack;2026-12-15 create 封死后 `create` 恢复已不存在,会话作废,只能换新 sid）；若 (role, type) 相同=入站字节**丢弃，账本行赢**，每 (session, wire id) 一条响亮 warn。推论（plugin 车道）：客户端字节漂移永远到不了账本或上游前缀——模型看到的前缀从回合被接受那一刻起冻结。plugin 客户端即使改史，也改写不了模型已经看过的内容。**匿名 proxy 车道（idless——任何行都没有声明身份）——record-only（#8880）。**该车道未 armed，没有 swap，也没有接棒冻结层的冻结契约——内核吃客户端的原始重发字节（客户端的字节就是客户端的真相），记录走宽松的结构 diff，由 no-U 契约（2026-12-16）决定它接受什么：忠实重发是 zero-op，原地编辑产生一个非系统 `U`——被**丢弃**（账本字节赢，每 session+rid 一条响亮 warn），删除产生一个 `D`——被记录。#8854 在这里加的 surgery 契约（分歧重发携带客户端字节、日志重锚到它们）随车道本身移除。运维者会看到：idless 客户端原地改史时，该编辑被**丢弃**——账本保留原始字节，服务的视图是账本的而非编辑；而列表中间的删除**会**被服务（行被 retire）。因此「漂移永远到不了账本」的推论在本车道终究成立，靠的是 no-U 契约而非 swap。一个例外会响 400 而非记录：匿名 responses 轮携带 `previous_response_id` 且重发分歧时被拒 `chain_anchor_unresolved` 且不记录任何内容（chain guard 不受 armed 门控）；恢复方法是不带 `previous_response_id` 重发。

**身份故障的明确形态：`envelope_required`（#8552，owner 裁定 2026-12-14）。** `egress_identity` 故障有两种截然不同的成因，客户端的恢复方式也不同，因此当成因无歧义时，车道会细化这个通用故障。当一个可录制回合到达 egress 录制时**完全没有客户端 id 信道**——既无 `x_bili_env` 信封，也无 legacy `biliMsgIds` 载体——宿主 id 接缝 bail，内核会退到内容哈希；该回合以 `x-bili-env-fault: envelope_required` 被拒（`src/server/envelope.ts` 的 `assertEnvelopeRequiredForRecord`，由 `src/server/egress-lane-io.ts` 在 `EgressIdentityFaultError` catch 处喂入），而不是 `egress_identity`——客户端由此知道修法是「挂上 id 信道」。**豁免键是「有任意 id 信道」**，而非「必须有信封」：增量车道再入（服务端自盖 `biliMsgIds`）与信封 bail 回退回合因此照常录制——并保留 `egress_identity` 故障——绝不在此 400。proxy 模式客户端（无 `x-bili-plugin`）与 gate 关闭的部署豁免（无 id 的 proxy 客户端是合法的 #8514 目标；gate 关闭时不存在信封契约）。确实提供了信道却仍故障的回合保留 `egress_identity`（更难的根因情形，#8552 的调查在追）。与 `envelope_reanchor` 一样，`envelope_required` 不会禁用会话——下一个带 id 信道的请求即自愈。

**硬门（`assertEgressOpsInvariants`，同文件，每次 armed append 前执行）：**

| Op | 合法 | 否则 |
|---|---|---|
| `U` | 仅系统行（其字节是缓存锚点，按设计可变） | 500 不变量故障（`EgressInvariantFaultError`，`x-bili-egress: invariant`）——冻结使其他 `U` 不可达，门是纵深防御的绊线 |
| `I`（h_ 形） | 折叠轮（其行内容是*变了*的——折叠批次=D 覆盖+新 `h_`/摘要行）与降级 record-only 收敛 | 内容与某条非 `h_` 活行逐字相同的 `h_` 行=事故重哈希形态→400 reanchor |
| `D` | (a) 本轮折叠覆盖的行（块账本 `effectiveMessageIds`，wire id 或 element id）、(b) reanchor（create）轮、(c) **后缀** run——路径尾的 fork/分支/截断、(d) 折叠载体恰好插在退役 run 处——客户端侧折叠、(e) **part 裁剪**——该行的 element 在下一视图仍有兄弟行存活（实测 pi 的 openai-completions 转换器只为最新 assistant 回合发 `reasoning_content`；易失头 part 退役，消息本体存活）、(f) **隐藏压缩交换**——`compress` 工具调用行+其 `[Compressed …]` 回执行，折叠物化时被内核从模型视图剔除（`hideConsumedCompressCalls`，内核侧行为）、(g) **内核摘要载体**——保留前缀 `acp_summary_` 下的行（客户端铸不出该前缀，其消失只可能是内核在折叠对账时重渲染载体集；内核自己的 invariant judge 也豁免这些行）。(f)/(g) 每 (会话, element) warn 一次，豁免必须可见 | 其余消失=客户端删了整条消息（被告诫保留的历史）→500 |

`h_` 形行也豁免 (a)–(d)：内核在降级轮（无客户端 id）自己录的行，在账本收敛回宿主 id 时自由退役——否则一次 bail 轮就会 500 整个会话。

**客户端侧（`src/agent/pi-msgids.ts`）。** 三个车道解析器不再比对内容。分支 journal 按折叠感知投影成有序候选表（与 pi `buildContextEntries` 喂给 wire 的同一投影——compaction 用摘要条目替换其摘要前缀；无 journal id 的条目铸 `null` 在本轮失败，而不是静默重对齐），对转换器可证明产出的 wire 做位置走查：openai chat=1 条目→1 element（前导 system run→`bili-ps-N` 槽）；anthropic=merged `tool_result` element→K 条目（K-id 尾 slice 契约不变）；responses=`function_call` 项按调用预算骑属主条目、`reasoning` 项与拥有其 thinking 的 assistant 条目按位置配对（此前的签名检查已于 2026-12-15 移除——它对发出无签名 thinking 的模型误伤，把合法轮次降级成 `h_`、触发 #8552 egress 400；无签名的 thinking-only 条目在 responses 转换器的 keepSigned 规则下仍不产生候选）。仍会 bail 的只剩结构性失配（wire 解释不了的 journal 余尾、候选池耗尽（无 journal 来源的 wire element——合成 bridge、正文中的 system 消息）、无 id 候选）——bail 只影响当轮（无 id 发出，下轮收敛；降级轮现在是安全的，因为服务端硬门让恢复变响亮、其 `h_` 行被豁免）。解析器里不再有任何字节比对。

**块平面 join。** `buildEgressBlockSnapshots`（`src/storage/egress-block.ts`）把块的四个坐标从其 `effectiveMessageIds` 对 part 行（`(element, part_num)` 键，精确）、头行（其跨度覆盖 part 行——裸 element id 取其 part 区间）、以及——仅出生轮——退役行（one-shot rid 在折叠同轮 D 之后仍存于 pre-turn 视图）解析。**坐标是出生事实（owner 裁定 2026-12-04，#8242）**：新块（I 行）只解析一次；此后每轮该块从存储**结转**坐标、永不再解析——折叠 D 的次轮起，覆盖 rid 已从活视图与 pre-turn 视图双双消失，重解析只会塌缩坐标（0/0，或 pinned head 存活时回归）、每轮多发一条假 U、并把出生值写毁。gate 位 H9（`scripts/gate/ledger/assert.mjs`）钉死账本侧：任何 U/D 行不得移动 I 行坐标；**#8312 把 H9 延伸到物化侧**——`egress_block_state` 必须镜像 flow 重放（每会话 twin 计数 == 活块数、`pos` 稠密、每个 `flow_op_seq` 都能 join 到 `egress_flow` 行——折叠把两个平面写在一笔事务里，watermark 指向虚空即红）。坐标是真实 rid，`egress_block_state` 可按 `rid BETWEEN start_seq AND end_seq` join 到 `egress_flow`。

**测试。** `tests/egress-assertions-8098.test.ts`（冻结 no-op+warn；身份碰撞 400 且 flow 不动；h_ 重铸 400；折叠重派生放行；无覆盖 D 500；fork 后缀与客户端折叠 flank 放行；part 裁剪放行+整元素删除对照 500；隐藏压缩交换放行+普通工具对照 500；摘要载体放行+仿形前缀对照 500；reanchor+降级 `h_` 收敛；record-only 宽松；系统行 `U`；块快照边界含 JOIN）；`tests/pi-msgids-8098.test.ts`（断流尾、字节全改历史、余尾、合成 bridge、正文中 system、K-part merged tool_result、responses 调用预算、reasoning 位置配对、dsh 扁平条目）。

## 14. 服务端派发身份——rid 就是身份,msgid 退居其次(2026-12-10)

**问题。** 这个平面原本假设客户端提供稳定的逐消息 id(`msgid` 信封:`biliMsgIds` body 字段 / `x-bili-msg-ids` header / wire-native)。没有这类 id 的客户端——纯 proxy、MCP host、任何只是重发对话的东西——没有稳定身份可提供:内核退回到内容派生 id(`h_…`,`deriveMessageId`),而内容哈希是指纹、不是身份。它在编辑或重发内容时会重现,所以无法安全地寻址一行。#8452 在写边界把这点挑明:任何 `h_` id 到达 `egress_flow` 写入即硬 400。结果是一种割裂——带 id 的 plugin 会话能工作,而 proxy / MCP / 无 id 会话要么 400、要么静默丢失身份:服务端自己的 reply 被塞进 `session.metadata`(从不进 op log),于是一次重启就把它丢掉,下一轮再用新哈希重新派生它。

**裁定(2026-12-10)。** 身份由服务端派发。egress flow 的 `rid`(op seq)是每一条消息——请求与响应 alike——唯一的权威身份。`msgid` 退居为次级的、可选的身份:客户端提供时(host / plugin 会话)就记录它,不提供时为空(`""`)。列本身保持 `NOT NULL`——`""` 是无 id 哨兵值,改成可空是一个推迟的装饰性迁移——但对无 id 会话,没有任何东西以它为身份键。

**机制。**
- **无 id 行以 `msgid = ""` 记录。** `buildEgressViewRows`(`src/storage/egress-record.ts`)把内容哈希 element id 映射为 `""` 而非放行;`diffEgressView` 分配的 `rid` 才是身份。host id 或 client id 则原样记录。
- **host-id 账本永不在哈希 id 下重基。** `recordEgressTurn` 的前置检查:当已存视图带 host id 而传入对话带 `h_` id 时,该轮是 400(`EgressIdentityFaultError`——"……到达了 host-id 账本……绝不在哈希 id 下重基……客户端通过 re-anchor 恢复")。这正是 #8452 防止的永久身份丢失;host 会话上的一轮降级(无 id)是响亮的,不是静默的。空——或完全无 id——的账本加一段 `h_` 对话才是服务端派发路径:以 `msgid = ""` 记录。`writeFlowOps` 的 `h_` 门(`src/storage/egress-state.ts`)作为其下的防御层保留。
- **服务端 reply 在 capture 时进入 op log(#8751)。** `save()`(`src/server/handoff-response.ts`)在产生响应时,经 `recordEgressGenerationOrphan`(`src/storage/egress-record.ts`)把 assistant reply 记为一行孤儿(`msgid = ""`、服务端派发 rid)——对**每种模式**(host 与 idless 一视同仁),所以 reply 不再是 metadata-only,像其它任何行一样在重启后存活。capture pass 对整个 reply 序列幂等。返回时钩子(`recordEgressReply`,`src/server/egress-lane-io.ts`)在 **capture pass 已记录后跳过**——否则折叠重渲染会把同一 reply 记第二次(被裁剪的快照以错误方式播种 cluster 计数器,铸出 `_1` 重复 id,绕过幂等守卫);它仅在 capture pass 未记录时(egress plane 关 / 无 store)作为 fallback 保留,此时其幂等与账本播种行为仍然适用。
- **无 id 匹配是结构化的,绝不靠哈希。** `diffEgressView` 的 occurrence-aware 脊按到达位置 + element 形状 + `contentType`(tool 行按 `toolCallId`)匹配一行,所以一行无 id 行以相同内容重发会保留其 `rid`(零 `U` op),同一行上的编辑内容则是该 rid 上的一条 `U`。`stampEgressRids` 从同一 rid 空间 stamp 活路径,所以活编号与冷重建编号按构造一致。
- **冷加载 tag 保持稳定。** `rebuildEgressKstateOverlay`(`src/storage/egress-block.ts`)用一行 `""` 行所记字节内的内核 id 来键它,所以一条消息携带的 `m`+`rid` tag 在重启后存活,即便该行没有 msgid。host 会话上只有 **capture reply 行**(text/reasoning)被排除出 overlay——它们的回显副本会以新 msgid 重新进入,纳入它会铸出幽灵引用并漂移 tag;**工具续行**(tool-call/tool-result,携带内核 `h_` id、以 rid 为永久身份)仍按内核 id 键。

**现在做什么（#8759——tag 铸进日志，而非渲染到 wire）。** acp tag（`m`+`rid`，内核 `acpTag` 同一种渲染）**不再在 serve 时盖进 reply 正文**（#8751 的 wire 盖章已退役）。派发的 `rid` 是该行的服务端身份，在记录时铸造。由它派生的 acp tag **承载于所记字节中**，由记录路径自己铸造：`stampEgressOpCitations`（`src/storage/egress-record.ts`，#8856）在 diff 铸出该行 `rid` 之后给**每一条可寻址行**打标——req 与 res 一视同仁，带标与否都补齐——所以标签声明的 rid 就是写入 flow 表的 rid（已退役的 serve 时 stamper 用的是过期的前瞻编号、豁免 idless 行——#8804 之后那覆盖了每一行——且 res 路径从不运行）。仅 system 行（哨兵 `rid` 0，非可寻址）、D 区间 op 与 tool-call 行豁免——tool-call 行所记 text 就是其 wire arguments（所有 wire parser 以 `arguments: m.text` 发射），打标会在每次 serve-from-log 重建时污染 arguments；内核自己的 renderTags 策略（"text-plus-tool-result"）也从不标 tool-call 核，tool-result 行照打（type "tool"）。所以 tag 是 op-log 字节的一部分，**之后永不变化**（是该行的属性，由 `rid` 确定性重导出，不是每次 serve 的装饰）。wire reply 是**干净的**（无 tag）。这退役了整套只为调和动态渲染 tag 而存在的 serve 时机制：流式首帧预测（`peekStreamTagRid` / `noteStreamTag` / `ownStreamStamp`）、`save()` 的 drift 交叉校验、wire 去回显（`stripOwnStreamStamp`）、以及 relay 的 acp-tag echo 探测器——全部移除。被回显的 reply 在 re-ingest 时**重新铸造**（`stampEgressRids` 重派 `rid`；`stampEgressOpCitations` 给每条记录行铸 tag，reply 在内），所以结构匹配上的 idless 重发保住原行——回显的无标字节绑定到 capture 行的有标字节，diff 发出的 tag-only `U` 被 no-U 契约丢弃（账本字节赢），零新 flow 行；host 回显以自己的 msgid 重新进入、拿新 `rid`（见 Limitations 的 D+I churn）。无论如何回显由 **req/res 区分**（服务端自己的 capture 行 vs 客户端重发）加 `diffEgressView` 的结构化匹配解决——不靠动态增/剥算法。capture 行的 op-log 字节和每一条可寻址行一样带记录时 tag（#8856）；**wire** reply 保持干净（tag 绝不随响应体出站），`h_` 内容哈希身份无论如何都不受扰动。记录时有一条 owner 担保的断言兜底：每条可寻址行（system 行与 tool-call 行如上豁免）的前导 acp 标签必须声明自己的 flow rid，否则记录响亮失败（`EgressInvariantFaultError`）。

**#8774 新增(2026-12-16——rid 优先行识别;req/res 成为列)。** 三处改动,全部在记录/diff 路径:(1) **两张表新增 `direction` 列**(`egress_flow.direction` 在 D 区间为 NULL,`egress_state.direction` NOT NULL):行的来源方向**在记录时按行的来源即定**——服务端 capture 路径(`recordEgressGenerationOrphan` 的孤儿行、`recordEgressReply` 的 reply 行)是 `res`,客户端发来的一切是 `req`。"这行是不是响应"从此是列读取,不再是 diff 推断;`msgid = ""` 哨兵只保留"无客户端身份"一个含义,不再兼作响应标记。U 永不改行方向;方向历史在 I 行上。(2) **`diffEgressView` 的 rid 优先行识别**(`src/storage/egress-state.ts`):身份在任何内容比较之前先定。文本自带声明 rid(`egressDeclaredRid`,`src/storage/egress-record.ts`——与 `stampEgressOpCitations` 在记录时从行 rid 铸出的同一个 tag)的 next 行,在五个守卫下绑定到 prev 视图中持有该 rid 的活行:rid 存在且未消费;绑定在 pass 内单调;结构键一致(跨 element 的 rid 冲突落回结构路径);方向一致(`req` 行永远不是被编辑的 `res` 行);结构键组内的出现序次与 freeze 层的到达序配对一致。命中 = **同一行**——端到端命中永不产 `U`:freeze 层先于 diff 运行(owner 裁定,2026-12-16 no-U 契约),漂移字节已被冻结回 ledger 字节,diff 见到相同字节→零 op;diff 里的 `U` 路径是 diff 层契约,单测直接构造覆盖,序次守卫保证 rid 优先配对与 freeze 到达配对永不分歧。未命中或守卫不过落回不变的结构路径——idless/proxy 车道与增量客户端(只发**新**消息,每条都是 `I`)完全不受影响。三个 pass 各自只守自己的序,所以最后还有一道**复合 spine 单调性修复**(评审 M1):按强度(rid 优先 > PASS 1 字节 pin > PASS 2 fallback;同级先到先得)重选全部绑定——被解除绑定的行以 `I` 重新进入,其旧位置经 `D`-run 退役——move = D+I,与无 tag 路径的 move 语义一致。修复后的 spine 是保序子序列,replay 精确复现 `next`(交叉 spine 曾会给出零 op 的答案,replay 从此永久分叉——静默,无 fault,无自愈)。这就是平面版的内核 `assignRefs` 契约("一次派发、永不重铸——字节变动不能给引用重编号"):tag 是 rid 契约的客户端可见半边,全量重发客户端按 rid 定位 base,而不是从内容重新派生身份。(3) **按 issue 的 create 语义**:reanchor(`create`)轮若没有任何行声明 rid,退役全部非系统行并把 create 的行整体重新进入(`forceRetire`——系统行是载体永不退役,仍按位置匹配,其文本变化发出 armed 合法的 `U`);create 带 rid 则被引用行保身份、未引用老行走 D-run 退役。会话中途 `create` 仍被封死(2026-12-15 裁定),所以该路径是首条消息 create + 纵深防御。`reconcileEchoedOrphans` 保持原有宽度——行的文本 tag 是服务端元数据,绝不是身份通道,`bytes.id` 仍是唯一的回显把手且必须继续匹配两种行(#8856:记录行现在文本也带 tag,此结论不变);有了 `direction` 之后该 pass 不再承载任何隐式 req/res 含义。旧形探针:缺 `direction` 列 drop+recreate(从未发布)。测试:`tests/egress-rid-row-identity.test.ts`。

**这还不做什么(暂时)。** 完整回显提取——客户端回显一条 reply、服务端仅凭 id 匹配以*保留* capture 行的 `rid`(这样回显重新挂到同一行,而不是把它退役成 `D` 再以新 `rid` 重插成 `I`)——仍是未来工作,需要 op 字母表支持原地改一行的 `msgid`/`rid`(`U` 从不重编号,且 replay 交叉校验 `U.msgid`)。#8774 的 rid 优先 pass 刻意停在同结构键绑定:回显 reply 根本不带声明 rid——自 #8759 起 wire 是干净的,客户端回显文本不带 tag,即便 capture 行所记字节带 tag(#8856);回显行的 `egressDeclaredRid` 为 `undefined`,rid 优先直接跳过;回显行以内核重铸的 `h_` id 到达,被 `buildEgressViewRows` demote 成 `""`——恰与 capture 孤儿行同一结构键——结构匹配把它们配成一对(字节差异发出的 tag-only `U` 被 no-U 契约丢弃——账本有标字节赢——预期 tag 不对称时 warn 静默;`reconcileEchoedOrphans` 的 `bytes.id` 把手是 idless 车道的回退识别器)。#8759 刻意停在退役动态渲染这一步是同一个原因,因为残留的回显 churn 是 op 字母表问题,不是身份问题。无 id 客户端是 record-only(#8880——匿名车道不再是权威通道):内核跑它的原始重发字节、记录走宽松的结构 diff——相同重发零 op,原地编辑被 no-U 契约**丢弃**(账本字节赢,一条响亮 warn)且服务的是陈旧日志字节,列表中间的删除**会**被服务(行被 retire);按 id 匹配 + `{rid, msgid}` 回填的精细化是未来工作。commandcode 的 JSONL 增量车道(`pipePluginJsonlWithStrip`)根本不记录 reply,所以既没有 capture 行也没有 tag——要给它铸造得先给这条车道补上 reply 记录路径。

**局限与已知边界。**
- **身份升级的重基是单向的。** 前置检查拒绝危险方向(host-id 账本在 `h_` 内容哈希下重基 → 400);反方向——无 id(`""`)账本收到 host-id 对话——把升级记为合法 re-anchor(`""` 行退役 `D`、host-id 行插入 `I`),客户端*获得*身份通道。对称 gate 需要逐账本 mode tracking(超出本 PR 范围)。推论:host-id 账本的 host 行全删后(只剩 system + `""`)不再注册为 host-id,故后续 `h_` 轮在 `""` 下 re-anchor——同一形态。
- **一条 egress 接缝服务所有车道：插件与匿名 proxy/无 id 车道都 armed（#8964，取代 #8880 的插件-only 收窄）。**每个非 side、非内部兜底的轮次都在 kernel 前跑 `resolveEgressAuthority`：内核输入=表视图+新尾（永不是原始重发），分歧槽是服务端漂移——表字节赢、采样器只 warn（裁决 7439-5）。envelope 是可选输入：不走 `x-bili-env` 的轮次只推断、不拒绝。只有内部兜底车道（memory / 降级 / compression-proxy）保持未 armed record-only——它们的载荷不是本会话的重发——损坏的 op log 会锁存 armed 轮（整本 flow 读不出的硬错，按裁决 7439-5）。pi 子代理通道自 #9006 起 armed（其载荷是 child 会话自己的回显对话），损坏的 child log 现在会响亮锁存而非静默降级。
- **损坏或不可读的 op log 会锁存会话——armed 轮 500，直到运维重置。** walk 或 state 读取不可读时，armed 轮响亮失败（`EgressAuthorityRejectError` → 500）而不是静默服务未跟踪字节；锁存（`session.metadata.egressFlowUnreadable`）跨重启存活，`wasReset` 清除仅在日志读回 `maxSeq === 0`（reset 端点的整体删除）时触发。恢复：`GET /__bili/egress/latches` 列出锁存会话；`POST /__bili/egress/reset { sessionId }` 丢弃损坏行与锁存。同一损坏日志上的 record-only（未 armed）会话跳过记录而非失败——它降级，不失败。
- **B3 dedup 分不开单次精确内容重复。** occurrence-aware dedup 每条新消息消耗一个账本 occurrence,故 re-prepare(同 id)正确 collapse;但真正新的 B3 消息内容恰等于早一行的时不可区分,会从 op log 过滤(仍转发 upstream)。仅单次重复 case 受影响;多 occurrence 内容已处理。
- **`h_`-形 client id 被视为 kernel 内容哈希。** `validateIdEntries` 拒 `acp_summary_` / `x` 保留前缀但不拒 `h_…`;`buildEgressViewRows` 把任何 `h_`-形 element 映射 `""`。铸 `h_<16hex>`-形 id 的 host 被静默降级 idless——host 铸 hex/uuid id(非 `h_`-前缀 kernel-hash 形),故这是文档化约束,非受支持配置。
- **reply 记录 O(n)/响应**(全史 rebuild + diff),长会话每轮存储工作加倍;符合现有 per-request 成本模型;trailing-region 快速路径是未来工作。
- **host 回显不再把 serve 时 tag 带进历史（#8759），但 D+I churn 仍在。** 因为 wire reply 现在是干净的（无 serve 时盖章），host 回显一条 reply 时**不再**带入任何 tag——回显行在记录路径上用其保留的 `rid` 重新 stamp。残留的问题是身份 churn，不是悬空 tag：原 capture 行（孤儿，`msgid = ""`）在下一轮退役为 `D`，而回显副本以 host msgid 重进、带新 `rid` 成 `I`（该行的身份仍是其内容哈希，所以这是一个小的、自洽的瑕疵，不是损坏）。无 id 客户端不受影响——其回显结构化匹配 capture 行、保留 rid。把回显行原地重指到 capture 的 `rid`/`msgid`（真正的回显提取）是未来工作，需要 op 字母表支持（#8759 的残留）。

**测试。** `tests/server-issued-identity.test.ts`(无 id 首轮以递增 rid 记录 `""` 行;相同重发零 op;编辑是同一 rid 上的 `U`;重复内容保持在不同 rid;reply 在返回时记录并在重启后存活;幂等;冷加载 overlay 加 `stampEgressRids`/`stampEgressSeqs` 键 `""` 行)。`tests/egress-assertions-8098.test.ts`(#7/-8 重切:无 id 账本以 `""` 记录 `h_`;host-id 账本以 400 拒绝 `h_`,flow 不动)。

## 15. protocol guard——egress plane 的请求 header 白名单(2026-12-10)

**问题。** egress plane 一旦开启,plugin-lane 请求就应当只说 `x-bili-env` envelope 协议、别无其它。实际上 host 与中间人仍会挂上一堆在请求路径里没有任何消费者的 header:被取代的 transport / id 载体(`x-bili-msg-ids`、`x-bili-pf-*` watermark 握手、`x-bili-plugin-turn` 增量标记、`x-bili-turn-id`、`x-bili-msgid-mode`),以及 bili 从不读取的 tracing / host 噪声(`b3`、`traceparent`、`tracestate`、opencode 的 `x-opencode-client` / `x-opencode-project`……)。它们此前被静默容忍,于是没有任何力量把它们清出去。

**guard(`src/server/protocol-guard.ts`)。** 一份严格**白名单**,不是黑名单。当 egress plane 开启、且请求以 plugin lane 自报家门(带 `x-bili-plugin`)时,任何不在 `PROTOCOL_HEADER_ALLOWLIST` 上的请求 header 都以 **400** 拒绝,并点名违规 header。意图明确:让非协议流量响亮地失败(并把 CI 弄红),从而那些没用的 header 被**退役**,而不是被永久容忍。白名单以一份基线出厂——标准 HTTP 管道、`x-bili-plugin-*` lane 戳、客户端提供的会话身份阶梯、以及少数几个其它被消费的 lane header——之后每证明一个 header 属于协议,就一个个放进来。

**范围。** guard 只对 egress-on 下的 plugin-lane 流量触发。管理 / admin 端点在 guard 运行前已由 `handleAdminRoute` 应答,增量 lane 分流在 `handleRequest` 前就消费了 `x-bili-plugin-turn`,所以二者都到不了 guard。非 plugin 流量与 egress-off 部署不受影响。检查只看 header、在读 body 前运行,所以违规请求无需解析工作即被拒。

**暂不在范围内。** body 侧断言——egress-on 下 plugin-lane 请求必须真的带 `x_bili_env` envelope(而非 legacy `biliMsgIds` body)——另行跟踪;本 guard 是 header 面这一半。仍在 envelope 轮上 stamp legacy 载体的 host(如 opencode V2 那个惰性的 `x-bili-msg-ids`)会在这里被拒,必须去掉那个 stamp;这正是预期的退役压力。

**测试。** `tests/protocol-guard.test.ts`(owner 的真实 opencode title-sidecar header 集被点名恰好四个注入垃圾名;每个 legacy `x-bili-*` 载体都被拒;全 on-protocol 集合通过;大小写不敏感;guard 只对 plugin-lane + egress-on 生效;被消费的身份 / plugin 面保持在白名单上)。

## 16. 身份要求——plane 开启时匿名请求被拒绝(2026-12-14)

**裁定。** Owner 裁定 2026-12-14:egress plane 开启时,不带任何客户端提供会话身份的请求被**拒绝**(400),不再走 #309 匿名 prefix-affinity lane。匿名 lane 的内容派生 `pfa-*` id 不记录 lineage、也无法在代理重启后存活——每次重启都把会话静默重新登记为一个**新的**匿名会话(depth 清零、fold 账本孤儿化;gate-local lane B 的 fork-bug 证据)。plane 的身份模型(服务端派发 rid,§14)容不下一个每次冷启动都用内容重新铸名的会话,所以 plane 开启期间该 lane 关闭。

**机制(`src/server/handle.ts`)。** gate 位于匿名分支**最顶部**、任何 prefix-affinity 解析之前:被拒流量完全不碰 affinity 索引、也从不到达上游。400 body 以 `Missing stable conversation identity` 开头,并给出两条出路——带一个会话身份(下面阶梯的任意一级),或关掉 plane(`BILI_ROLLOUT_EGRESS_PLANE=0`,或 `rollout.features.egressPlane: false`)。anthropic wire 用 `{type:"error",…}` 形态,其余 wire 用 `{error:{…}}` 形态。

**什么算客户端提供的身份。** 现有阶梯原样:会话身份 header(`session-id` / `x-claude-code-session-id` / `x-opencode-session-id` / `x-mavis-session-id` / `thread-id` / …)、body `session_id`、`metadata.session_id`,或 `prompt_cache_key`(被提升为客户端提供身份,按原值登记)。`previous_response_id` **不是**身份——它是 egress 链锚(裁定 ae1e95d,2026-12-10),不是会话身份;只带它的请求与其它匿名请求一样被拒。

**豁免——恰好是 egress seam 自身跳过的零会话态请求。** 侧请求(title / one-shot sidecar,`sideRequestLike`)、`count_tokens` 工具、`/responses/compact`,以及 #6548 单发 server-tool 中继(字符串输入的 server-tool 调用,根本不可能带身份)。plane 之下其余一切匿名请求都被拒。

**egress OFF 时 legacy lane 原样不动。** 对显式关闭 plane 的部署,#309 匿名 prefix-affinity lane 依然存在——拒绝是 egress-plane 的裁定,不是删除匿名 lane。`scripts/release-gate-local.mjs` 相应地为其基线 lane **显式**写入 `rollout.features.egressPlane: false`:该 knob 自 2026-12-09 裁定起就是 DEFAULT-ON,key 缺席不再意味着「plane 关」。

**测试。** `tests/egress-identity-required.test.ts`(eg ON + 带历史的匿名请求 → 400、上游零命中、不登记会话;anthropic 错误形态;`prompt_cache_key` 按原值放行——不过度触发;eg OFF → legacy lane 照常服务且续接;`count_tokens` 与 #6548 单发保持豁免)。
