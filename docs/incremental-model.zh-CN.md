# 增量模型——从入站到出站，任何东西不写第二遍

> bili 如何让一段对话**端到端保持增量**：一行只在诞生时写一次，之后每个环节只产出增量（delta）或者什么都不产出，重写一个已接受的行是一个**响亮故障，绝不是静默重复**。这是 egress 平面（#7439 / #5643）所依托的设计；一站式机制见 [egress-plane.zh-CN.md](egress-plane.zh-CN.md)，块/折叠机制见 [egress-block-flow.zh-CN.md](egress-block-flow.zh-CN.md)，身份栈见 [egress-identity.zh-CN.md](egress-identity.zh-CN.md)。

## 一句话原则

**默认增量（incremental by default）。** 一条消息写一次（它的出生 `I` 行），此后一切都是增量（`U`/`D`）或无。一个已接受的行是**冻结的**——重写它的 `rid` 是一个*全量模式故障*（`assertNoFullDuplicateWrites`，#9590/#9591，CI 冻结）。稳态下一轮只追加新行加折叠 `D`；已有的行从不触碰。

## 为什么能增量：`rid` 是基石

内核内容哈希是**指纹，不是身份**（#8804/#8949）。一行真正的地址是**服务端签发的 `rid`**（`MAX(rid)+1`，append-only，永不复用）。一个响应行的字节被规范化成 `r<rid>` 元素 id（#8908），而首部的 `<acp>` 标签*声明* rid——那个声明就是这一行的**身份主张**。

这让整件事变便宜：绑定是 **rid-first**（#8774）。一行**只按 rid** 匹配到它的 live 对应行，**先于任何内容比较**。因此一次忠实的回声根本不需要结构 diff——它产出**零 op**，会话自愈而非失败。

## 环节 1——入站：默认增量

- **egress 平面增量探针（#8966）。** 服务端**从账本取种子**（权威），只解码**锚点之后的增量尾部**——绝非字节前缀。分叉点是服务端的，按 rid 键控。
- **锚点（#9036）。** 每条已记录回复带一个不可见 `<bili-anchor rid="N">` 标签——渲染不可见、recognized-but-never-ingested、仅回声。它告诉探针**账本真正的最后一行在哪**。不变量：**有锚 ⟺ 行已提交 ⟺ 回复到了 `save()`**。
- **探针对它做什么（#9633）。** 有锚→validate-or-throw；无锚+有回复→fork；无锚+空→用请求本身 bootstrap 账本。legacy 全量解析路径在平面上**已退役**——绝非静默兜底。（全量解析被移除，是因为它把折叠前原文重新喂进配对层、**把压缩内容重复写进账本**——#9604。）
- **native 增量车道客户端（#3248）。** 直接发增量（`sinceSeq`/`resync`）；`409` 强制全量 resync。
- **msgid 信封。** 逐元素、host↔bili 私有、上游前剥离、**绝不上模型 wire**。稳态下有界通道 `x-bili-pf-tail-ids` 携带**锚点+新增**（≤2048，`?` 占位），服务端**从账本 live 行重盖**——完整清单只在快照轮发（冷账本 / 折叠后 / fork 后重锚）。
- **入站是证据，不是权威。** 它喂 stage-0（pin/身份）与 pin 通道；它与账本分歧的任何东西都降级该轮——**它绝不能写账本**。

## 环节 2——记录接缝：只产出增量

`recordEgressTurnDelta`（[src/storage/egress-record.ts](../src/storage/egress-record.ts):828）拿前一视图与后一视图，**只产出变化的 op**；未变的行不产出。三个机制保证一行绝不写两次：

- **rid-first 绑定（#8774/#8908）。** 先于内容比较、只按 rid 绑定。忠实回声→字节相同→无 diff→**零 op**（会话自愈而非 500）。
- **冻结（#8098/#8774）。** 已接受字节是**冻结的**。若入站字节与已接受字节漂移，它们被**冻回账本字节→零 op**——冻结的行*绝不*重盖（那是 `U`）。唯一合法的 `U` 在**系统行（rid 0）**上；`#9013` 豁免 id-only 漂移（`isIdRemintU`）。
- **U-gate（#8136）。** armed 轮上，未授权的 `U`（非系统行）被**响亮拒绝**——硬故障，不是静默重复写。

op 字母表很小：`I`（插入——一次，出生时）、`U`（更新——罕见，仅系统行）、`D`（删除——折叠退役行）。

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
