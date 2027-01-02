# 增量模型——从入站到出站，任何东西不写第二遍

> bili 如何让一段对话**端到端保持增量**：一行只在诞生时写一次，之后每个环节只产出增量（delta）或者什么都不产出，重写一个已接受的行是一个**响亮故障，绝不是静默重复**。这是 egress 平面（#7439 / #5643）所依托的设计；一站式机制见 [egress-plane.zh-CN.md](egress-plane.zh-CN.md)，块/折叠机制见 [egress-block-flow.zh-CN.md](egress-block-flow.zh-CN.md)，身份栈见 [egress-identity.zh-CN.md](egress-identity.zh-CN.md)。

## 一句话原则

**默认增量（incremental by default）。** 一条消息写一次（它的出生 `I` 行），此后一切都是增量（`U`/`D`）或无。一个已接受的行是**冻结的**——重写它的 `rid` 是一个*全量模式故障*（`assertNoFullDuplicateWrites`，#9590/#9591，CI 冻结）。稳态下一轮只追加新行加折叠 `D`；已有的行从不触碰。

## 为什么能增量：`rid` 是基石

内核内容哈希是**指纹，不是身份**（#8804/#8949）。一行真正的地址是**服务端签发的 `rid`**（`MAX(rid)+1`，append-only，永不复用）。一个响应行的字节被规范化成 `r<rid>` 元素 id（#8908），而首部的 `<acp>` 标签*声明* rid——那个声明就是这一行的**身份主张**。

这让整件事变便宜：绑定是 **rid-first**（#8774）。一行**只按 rid** 匹配到它的 live 对应行，**先于任何内容比较**。因此一次忠实的回声根本不需要结构 diff——它产出**零 op**，会话自愈而非失败。

## 环节 1——入站：默认增量

- **egress 平面增量探针（#8966）。** 服务端**从账本取种子**（权威），只解码**锚点之后的增量尾部**——绝非字节前缀。分叉点是服务端的，按 rid 键控。
- **锚点（#9036/#9963）。** 每条已记录回复带一个不可见 `<bili-anchor rid="N">` 标签——渲染不可见、recognized-but-never-ingested、仅回声——#9963 起 **fold 回执**（compress 工具结果）末尾也追加同一标签，rid 指向本次 fold 的摘要 carrier 行（回执本身从不入账，#9570——carrier 才入账），客户端折叠后总有活锚可重锚。它告诉探针**账本真正的最后一行在哪**。不变量：**有锚 ⟺ 所指行已提交**——回复在 `save()` 铸、回执在 fold 记账时铸（#9963）。
- **探针对它做什么（#9633/#9963）。** 有锚→validate 并切：**落后**已签发锚→reconcile（#9301，退役孤行）；**超前**但为活账本行→**响亮 warn 并照常服务，绝不硬失败**（#9963——客户端锚合法超前是可能的：中断轮的 fold 回执锚、第三方插件改写历史；宽容分裂让服务端继续运行）；**非活账本行**（死/伪造 rid）→抛错。无锚+有回复→fork；无锚+空→用请求本身 bootstrap 账本。legacy 全量解析路径在平面上**已退役**——绝非静默兜底。（全量解析被移除，是因为它把折叠前原文重新喂进配对层、**把压缩内容重复写进账本**——#9604。）
- **也存在一条专用增量车道（#3248）。** native 扩展可以直接发增量（`sinceSeq`/`resync`，对服务端 ack）；`409` 强制全量 resync。它*不是* eg-on 主路径——主路径是锚点截断（客户端模式，见下）。
- **msgid pinning 是独立通道，不是信封。** 旧的 `x_bili_env` 信封 wire 已退役（#8994）——plugin body 现在是普通的 `[锚点 + 增量]` body（客户端模式，见下）。stage-0 身份的 msgid pinning 仍跑在自己的有界通道 `x-bili-pf-tail-ids` 上（锚点+新增，≤2048，`?` 占位；服务端从账本 live 行重盖；完整清单只在快照轮发——冷账本 / 折叠后 / fork 后重锚）。
- **入站是证据，不是权威。** 它喂 stage-0（pin/身份）与 pin 通道；它与账本分歧的任何东西都降级该轮——**它绝不能写账本**。

**客户端模式 vs proxy 模式**——增量从哪来，按通道不同：

- **客户端（plugin / native）模式——客户端配合着截断。** 每个 host 适配器共用一个接缝（`src/agent/envelope-attach.ts`）：发送前，客户端把自己的对话截断成 **`[锚点 + 增量]`**——锚点是**服务端的 wire 锚**（append 在最后一条已入账回复的末尾，#9041 `findLastAnchorIndex`；客户端侧是 `src/server/egress-anchor.ts` 的镜像）。它**无状态**：无 ack、无 on-disk 边界、无信封——#8994 退役了 `x_bili_env` wire，且 egress 模式下 id 通道关闭。截断后的 body 骑**与 proxy 通道同一条服务端增量路径**（rid 去重 + tailKey + deferred booking）。**无锚点**时——新会话的首个请求，或 compaction 重写历史后的那一轮——整段对话当全量发，服务端全量解析。Rule 0：SDK 绝不猜截断点、绝不静默兜底、绝不 partial-send。
- **proxy 模式**（匿名 / idle proxy 通道——无 plugin 头、无信封）：客户端**每轮重发完整对话**，由*服务端截取*——egress 增量探针（#8966）走原始 body，找最后一个 `<bili-anchor>` rid 锚点——回声在重发历史里的服务端 wire 锚（#9051，res-tag 切分兜底已退役）——**从账本取种子**（前缀绝不解析），只解码**增量尾部**。四种 wire 协议通吃。

所以锚点是 wire 上增量的唯一真源：客户端要么配合着只发 `[锚点 + 增量]`，要么全量重发、由服务端找到同一个锚点截取。无论哪种，记录接缝与内核契约都完全相同。

## 环节 2——记录接缝：只产出增量

`recordEgressTurnDelta`（[src/storage/egress-record.ts](../src/storage/egress-record.ts):828）拿前一视图与后一视图，**只产出变化的 op**；未变的行不产出。三个机制保证一行绝不写两次：

- **rid-first 绑定（#8774/#8908）。** 先于内容比较、只按 rid 绑定。忠实回声→字节相同→无 diff→**零 op**（会话自愈而非 500）。
- **冻结（#8098/#8774）。** 已接受字节是**冻结的**。若入站字节与已接受字节漂移，它们被**冻回账本字节→零 op**——冻结的行*绝不*重盖（那是 `U`）。唯一合法的 `U` 在**系统行（rid 0）**上；`#9013` 豁免 id-only 漂移（`isIdRemintU`）。
- **U-gate（#8136）。** armed 轮上，未授权的 `U`（非系统行）被**响亮拒绝**——硬故障，不是静默重复写。

op 字母表很小：`I`（插入——一次，出生时）、`U`（更新——罕见，仅系统行）、`D`（删除——折叠退役行）。

## 内核这一侧：增量通过，或增量声明

记录接缝落地的增量由内核产出，内核有**两个增量保证**（都是 egress 平面）：

- **不压缩→增量通过。** `processTurnIncremental`（#9160）是增量入口。它的 `messages` 只是**新尾**——账本 seed 是账本的事，这一 pass **绝不重新处理它**（#9136 seed-echo 家族）；完整权威视图（`ledgerView` = seed + 尾）单独搭载，好让决策节点判可折叠性。未变的轮次直接通过：不重处理、不重写。（off-plane 调用方没有账本可 seed，改用 `processTurn`。）
- **压缩→只产增量行，绝不产视图。** `computeFoldDelta`（#9232）是折叠 booking 的产物：它跑和旧折叠 re-render 一样的 pipeline，然后**在 ID 空间把输出和输入 diff**。产物是**增量**——`deletedIds`（消失的输入行→`D`-runs）和 `inserted`（新行——摘要载体、absorb 提示→`I`，各带 `afterId` 锚）——**视图本身绝从不越过这个边界**（owner 裁定 2026-12-24：从根源断绝全量产出）。宿主把声明映射到账本 op（`D`-runs / `I` / `U`），经 gated append chain 落地；armed full-duplicate 断言继续守卫每条产视图的路径。

所以折叠绝不重新吐一遍对话：它声明*什么变了*（这些行死了、这些行生了），接缝精确记录这个。

## 环节 3——无重复写保证（CI 冻结）

`assertNoFullDuplicateWrites`（[src/storage/egress-record.ts](../src/storage/egress-record.ts):277）是兜底：

> *"Egress is incremental by default, so ANY non-system row re-writing an already-accepted rid is a full-mode fault."*（egress 默认增量，所以任何非系统行重写一个已接受 rid 都是全量模式故障。）

- 它在**每次 armed 记录都跑，增量路径也算**——它堵住那个洞：identical-bytes 重写（无 `U`）会绕过 armed U-gate。
- 豁免：仅**系统行（rid 0）**与 `#9176` reasoning-reclaim（`reasoningBlankRids`）。
- 它在 CI 里**字节冻结**：`scripts/egress-dupwrite-guard.mjs` sha256 钉住两个 marker 区域；任何改动——连空格——都 fail CI，**没有审批口子**（AGENTS.md，"Egress duplicate-write assertion freeze"）。
- 底层存储是幂等的：`INSERT OR IGNORE` on `(session_id, seq)` 保留首个值、**绝不 UPDATE** 已写行（[src/storage/store.ts](../src/storage/store.ts):227）；flow 本身 append-only。

## 环节 4——state：就地物化，绝不重新导入

`egress_state` 表是**物化活视图**。每轮的 `I`/`U`/`D` 批次追加到 flow **并就地应用到 state，同一事务**——两张表是同一事实的两种形状。`D` 退役行（state 裁剪；flow 保留每一行）。serving 用**有界读**读 state 视图（按 `pos` keyset 分页）——热路径上**无重放、无重新导入**。损坏的 state 副本由 **flow 全史重放**重建（flow 是账本）。

## 环节 5——出站：state 视图的有界读

出站字节**从物化 state 视图提供**——state 表决定模型看到什么（owner 裁定 2026-12-31）。内核输入是 **state 视图 + 新尾**（#8312）。`egress_flow` 是它背后的**追加式账本**（持久历史、`rid` 发号的唯一安全来源、重建来源）——flow *记着*一行是历史，**不是可见性**。块表也从不决定可见性；它们是折叠的生命周期账本 + 被覆盖原文全文的存放处（供按需 `decompress`）。

## 一张表看完全部

| 环节 | 机制 | 它挡住了什么 |
|---|---|---|
| 入站 | 增量探针 + 锚点 + rid-first（#8966/#9036/#8774） | 只解码增量尾；忠实回声产零 |
| 记录 | diff 只产变化 op + 冻结（#8098/#8774） | 未变→零 op；漂移→冻回→零 op |
| 记录 | `assertNoFullDuplicateWrites`（CI 冻结，#9590/#9591） | 重写已接受 rid 是响亮故障，绝非静默重复 |
| 内核 | 增量通过（#9160）/ 增量声明（#9232） | 折叠声明什么变了——绝不重新吐视图 |
| 存储 | `INSERT OR IGNORE` + append-only flow | 每个 `(session, seq)` 写一次；flow 从不重写 |
| state | 就地物化 | 无重新导入 |
| 出站 | state 视图有界读 | serve 时无重放 / 无重新导入 |

## 稳态，具体说

一段已安定的对话，每轮只写：**新行的 `I`**（出生）**加折叠 `D`**（裁剪 state），以及——系统提示变化时——那一条系统行 `U`（rid 0）。忠实回声历史的客户端产出**零 op**（自愈）。其余一切都是读。这就是全部要点：**系统绝不重写它已接受的东西。**

## 参见

- [egress-plane.zh-CN.md](egress-plane.zh-CN.md)——一站式机制（表、rid 生命周期、fork、时间线）。
- [egress-block-flow.zh-CN.md](egress-block-flow.zh-CN.md)——块历史 + checkpoint 退役。
- [egress-identity.zh-CN.md](egress-identity.zh-CN.md)——sessionid · rid · 锚点栈。
- AGENTS.md——"Egress duplicate-write assertion freeze (CI-enforced)"。
