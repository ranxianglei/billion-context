# egress 平面上的身份 —— sessionid · rid · 锚点

> **egress 开（eg）** 会话的身份栈：一段对话如何命名（`sessionid`）、账本里每一行如何寻址（`rid`）、增量探针如何找到自己的分叉点（无形的 `<bili-anchor>`）。这是 eg 模式**现行**的身份参考。旧的（五代 msgid / 内容哈希）协议保留在 [old/](./old/) 下备查——归类，不退役。平面一站式：[egress-plane.zh-CN.md](./egress-plane.zh-CN.md) · 块账本：[egress-block-flow.zh-CN.md](./egress-block-flow.zh-CN.md) · 身份模块页：[architecture/identity.zh-CN.md](./architecture/identity.zh-CN.md)。English: [egress-identity.md](./egress-identity.md)。

在平面上，身份收敛为**三根支柱**，各答一问：

| 支柱 | 回答什么问题 | 是什么 | 谁签发 |
|---|---|---|---|
| `sessionid` | *哪个会话？* | 会话键——客户端盖戳的字符串；一段对话的所有请求都骑在它上 | 客户端（bili 照单全收） |
| `rid` | *哪一行 / 这条消息是几号？* | 账本一行的致密、追加式、永不复用的 id；模型可见标签是 `m` + rid | 服务端（每会话 `MAX(rid)+1`，跨整条 flow） |
| `<bili-anchor rid="N">` | *增量种子从哪开始？* | 骑在每条已入账回复末尾的无形标记；把探针指向账本真正的最后一行 | 服务端（`save()` 时铸造） |

三者合起来在平面上取代了旧的五代 msgid 协议：会话用盖戳 id 键控，每条消息用 `rid` 寻址（msgid 降级为出生元数据，#9013），增量路径在锚点处分叉而不是猜字节前缀。

## 1. `sessionid` —— 会话键

盖戳 id **就是**会话键，无条件（owner 裁定 2026-11-23，`trustStampedId` 在 #7525 percent:100 铺开后的 GA；#2944 v2 order-primary 解析——wire-neutral、content-blind）。曾经垫在下面的内容证据阶梯（order 骨架、tag-change  rung、fork 车道、msgid-rescue）已删除——每个可达返回都是原始盖戳 id，只有一个例外：

- **#5095 dispatch-lane token**——一个有效的每派单 token（SubagentStart 钩子骑在首条用户消息上的 token）把请求键到自己的每派单车道 `<rawId>|sub:<fp16(personaTag)>:t:<token>`。

**未盖戳（匿名）流量永远到不了这个解析器**——调用方 provenance 契约在上游强制，无身份的请求留在匿名 prefix-affinity 阶梯（`src/prefix-affinity.ts`）。哪些客户端真的在 wire 上带 session id、共享 id 流如何区分，见源码考证 [old/client-session-id-survey.zh-CN.md](./old/client-session-id-survey.zh-CN.md) 与运营花名册 [old/client-session-ids.md](./old/client-session-ids.md)。

在平面上，会话一旦 armed（egress-on），身份就是**无状态的**（§4）——由 op-log frontier 承载；没有单独的身份游标要维护。

## 2. `rid` —— 消息编号

`rid` 既是行也是编号，一次性：

- **每会话致密。** 在 `I` 时从 flow 的 `MAX(rid) + 1` 分配，跨**整条** flow（含已退役行——flow 追加式、永不裁剪，frontier 永远看得到发过的每个 rid）。
- **一次性。** `D` 永久退役它的 rids；`I` 取新的。写边界拒绝任何 ≤ frontier 的 `I`（跳号是硬错误；rids 永不复用来补号）。
- **哨兵 0。** 系统行是 rid 0——不占编号，所以 live 内核编号和冷重建是同一个空间。
- **模型可见。** 模型看到的标签是 `m` + rid，渲染时派生。

**为什么是 rid 而不是 msgid（#9013，2026-12-21）。** 日志载荷里的 msgid 是不可靠地址——代理把 host id 映射到内容哈希、客户端 id 可能碰撞、折叠/重新归位后 msgid 分不清指的是哪一次出现。所以 **rid 是日志行唯一的地址**：`egress_state` 以 `(session_id, rid)` 键控，`egress_flow` `I` 行携带 rid，`D`/`U` 载荷引用 rid。msgid 降级为**出生元数据**——行出生时的 element id；`U` 行在那里写 `NULL`，出生 msgid 活在 `egress_state` 孪生行上（被 pin 通道 / envelope 围栏 / block 坐标 / 导出读取——它们都不按 msgid 给日志行寻址）。内核身份接缝（prev↔next diff 匹配）**只**按 rid 绑定——这个接缝正是压垮 fork 的地方（子会话用全新 element id 重新渲染；rid 标签存活且就是地址）。

**Fork 不需要 id 转换。** 每个键都是 `(session_id, rid)`，所以子会话拷贝的行按 session id 命名空间隔离；子会话保留 forked rids 作为血统身份，从自己的 `MAX(rid)+1` 继续编号。

## 3. `<bili-anchor>` —— 分叉点（#9036）

锚点是一个**渲染无形**的标记——未知 HTML 标签渲染为空——骑在**每条已入账服务端回复的末尾**：

```
<bili-anchor rid="N"></bili-anchor>
```

它告诉增量重发探针**账本真正的最后一行在哪**，于是服务端能从账本（权威）取种子、**只解码锚点之后的 delta 尾**——平面上入站默认增量（#8966）。锚点的 `rid` 指向已入账的行；探针在那个 rid 处分叉。

它为什么存在：探针的分叉锚点曾是最后一个值起始 `dir="res"` ACP 标签，而 res 标签只为 TEXT 行铸造——一条以 tool-call/reasoning 部件结尾的回复，会让锚点卡在最后一个 TEXT 行、而账本已有更新的行。锚点从 `save()` 刚入账的行（任意内容类型）铸造，所以探针能在账本真正的最后一行分叉。

性质（全部承重）：

- **渲染无形**——客户端不需要知道它（和 acp 标签无形的机制一样）。
- **只回声、不入账**——客户端在重发的 body 里把它回声回来；bili 只用它定位分叉点。它**永远不进 flow 表、账本或内核**（"只认不入账"），所以在增量路径上永远到不了模型：种子从账本字节重建，解码的尾从锚点**之后**开始。不存在、也不需要剥离机制。
- **只认严格渲染形式**——`<bili-anchor rid="N"></bili-anchor>`，JSON 字符串值里的引号 wire-escaped。残缺的、外来的、被引号引进内容里的仿冒都是纯文本；探针的 role/uniqueness 门拒绝任何还可能误导它的东西（fail closed，绝不猜）。
- **无行即无锚**——什么都没入账的回复（中断 / 失败 / 平面关）**不铸**锚。核心不变量：**有锚 ⟺ 已入账 ⟺ res 走到 `save()`**。没有锚，探针就没有分叉点，请求走全量解析——**没有 res-tag 兜底**（已退役，#9051 / rule 0）：中断的行从不入账、被丢弃，客户端下个请求重发。
- **合法性 = 存在过，而非 live（#9963）**——探针接受锚点的 `rid` 为合法，依据是它在 append-only `egress_flow` 里**曾经存在过**（为它入账过出生 `I` 行）——而不是依据该行现在是否还 **live** 在物化的 `egress_state` 里。fold 会退役行（`D` op 从状态视图物理删除），但从不删除它们的 flow 出生行，所以被 fold 掉的锚点是**死而合法**，绝非伪造。服务端照常对账而不是硬失败——死锚点如何**定位**是 #10137 的事，见下。只有 flow 里**从未存在过**的 `rid` 才被拒绝。
- **位置 = 存在过，而非 live（#10137）**——合法性（#9963）只是半步：**切分、防重范围、seed** 也不能骑在活视图上。活视图是可变形投影——fold 的 carrier 拿**当下最大 rid**、却被插在视图**中间**，所以「顺视图扫第一条 rid ≥ 锚点」（隐含 rid 沿视图递增）会把锚点之前仍活着的消息丢掉。服务端按**锚点在 flow 里的位置**定位：退役该 rid 的 fold `D` 区间 `{start, end}` 固定切点——seed 保留该区间之上第一条 live **非 carrier** 行之前的所有活行（有界读 `D` 行——绝不整表加载 flow）。因此只要 carrier 仍 live，seed 就必然带着替代该区域的 fold carrier——carrier 是 fold 的一等幸存者，**不是**死元素本身，元素不经尾重入；防重按该 carrier（**槽位驻留者**）圈范围退役孤儿带，死锚点与活锚点同样防重。已签发却无任何 `D` 区间退役、又非 live 的 rid = state/flow 分歧 → 硬失败；锚点以下 seed 为空（fold 盖没全部）是**合法**状态 → 继续，绝不卡死。

## 4. 无状态身份（#7617）

对 egress-on 会话，stage-0 身份**从 op-log frontier 计算**（`MAX(op_seq)` + 最新 base high water）——**没有 `l1_world` 游标、没有 resync**。日志本身**就是**身份账本；第二个游标就是第三个时钟。R3 身份故障闩移到 `sessions.r3_latched_at`（双 carrier：读 `?? l1_world.r3_latched_at`，清除**同时**碰两者）。`l1_world` 只作为 legacy 游标 / R3 闩双 carrier 保留——它**不是** eg-on 的身份机制。

## 5. 可见性 —— state 表说了算

身份（谁/什么）和**可见性**（模型实际看到什么）是两个问题：

- 出站对话**从物化 state 视图**（`egress_state`）提供——**state 表决定模型知道什么、不知道什么**（owner 裁定 2026-12-31）。不在 state 表里的消息，模型就看不到，对它而言就是丢了，无论别的表记了什么。
- **op log（`egress_flow`）是这个视图背后的追加式流水账**——持久历史、`rid` 发号、恢复。"flow 还记着它"永远不等于"模型还能看到它"。
- **块表从不决定可见性**——它们是折叠的生命周期账本、被覆盖原文全文的存放处（供按需 `decompress` 取用）。

## 6. 与旧（msgid）模型的关系

旧协议**不退役**——归类的 [old/](./old/) 下，因为平面上 `rid` 取代 msgid 成为日志地址（#9013）。msgid 本身仍活着（GA），作为 envelope/pin/harvest 元数据和内核接缝的内容哈希 join key。参考文档：

| 文档（在 `old/`） | 仍覆盖什么 |
|---|---|
| [message-identity.md](./old/message-identity.md) | 内容哈希教义——内核账本的跨轮 join key（order > hash）；仍是内核接缝的身份 |
| [msgid-infrastructure.md](./old/msgid-infrastructure.md) | sessionid + msgid 在哪产生、校验、钉存、消费（envelope / pin / harvest——全部仍 GA） |
| [session-identity.md](./old/session-identity.md) / [session-identity-resolution.md](./old/session-identity-resolution.md) | 匿名 → 会话亲和；一个已知 session id 属于哪个会话 |
| [identity-channels.md](./old/identity-channels.md) | #5825 跨客户端稳定 conversation+message id 接线 |
| [client-session-ids.md](./old/client-session-ids.md) / [client-session-id-survey.zh-CN.md](./old/client-session-id-survey.zh-CN.md) | 运营花名册 + 谁带 session id 的源码考证 |
| [msgid-protocol-convergence.md](./old/msgid-protocol-convergence.md) | #8279 收敛裁定（步骤 2/3/4——删 legacy carrier——deferred） |

## 参见

- [egress-plane.zh-CN.md](./egress-plane.zh-CN.md) —— 平面一站式（表、每轮机制、fork/rollback、runbook、时间线）。
- [egress-block-flow.zh-CN.md](./egress-block-flow.zh-CN.md) —— 块账本（checkpoint 退役）。
- [architecture/identity.zh-CN.md](./architecture/identity.zh-CN.md) —— 身份模块页（身份如何流过管道）。
