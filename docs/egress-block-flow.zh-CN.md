# Egress 块流/状态：块正史 + checkpoint 退役

> #7577（#7439 / #6785 后续）。新增两张表（`egress_block_flow`、`egress_block_state`），使块集合成为与消息视图（`egress_flow`/`egress_state`）平级的一等 op-log 公民。对 egress-on 会话退役 checkpoint（fork_base/replica/auto），改用点位 fork（4 表拷贝）。对 egress-on 会话裁剪 kstate 列（tokenSnapshot/lastPassIds 可从 flow 回放推导；`tsStamps` 是成长集——#9332：绝不持久化、绝不重新派生）。

## 表

| 表 | 角色 | 主键 |
|---|---|---|
| `egress_block_flow` | 追加式块正史（I/U/D 行） | `(session_id, op_seq)` |
| `egress_block_state` | 读副本：每块最新快照 | `(session_id, block_id)` |

**块表从不决定模型看到什么**（owner 裁定 2026-12-31）。它们是折叠的生命周期流水账（诞生 / 被取代 / 收割），也是被覆盖原文全文的存放处（供按需 `decompress` 取用）。模型读的服务视图是 `egress_state`——一条被压缩掉、已不在 `egress_state` 里的消息，模型就看不到它，对模型而言就是丢了，哪怕 `egress_flow` 仍记着它的行、块表仍存着它的全文。**记载 ≠ 没丢。**

**双时钟**（owner 裁定 2026-11-24——原“共享时钟”设计被否：折叠轮的块行在 SAVE 时落盘，晚于同轮的消息行，下一条消息会从“最后一条 flow 行 +2”处开始，导致每次 egress 读的 `op_seq === prevSeq + 1` 稠密校验全部报错）：

- 块表**自己发号**：`egress_block_flow.op_seq` 在表内稠密，从 `MAX(egress_block_flow) + 1` 发出。块表内部怎么压缩、变换、重编号都是自成体系，不碰 flow 的号池。
- `egress_flow` 保留**独占**号池与稠密不变量，零改动。
- 每条块行携带 **`flow_op_seq`**——指向 flow 时钟的指针：写入时刻 `egress_flow` 的 `MAX(op_seq)`（只增不减，故 `flow_op_seq <= X` 的行构成前缀）。点位 fork 在 flow 水位 `X` 处：拷贝 `op_seq <= X` 的 flow 行 + `flow_op_seq <= X` 的块行，消息视图与块集合在该时刻对齐。

### 行类型

| row_type | 含义 |
|---|---|
| `I` | 块诞生（一次折叠）。payload = 完整快照。 |
| `U` | 状态变更（被取代 / 内容修订）。payload = 完整快照（无 diff）。 |
| `D` | 块被收割——该行携带块的**终态全量快照**（`reaped: true`），同一事务内物理删除 `egress_block_state` 行（#7773）。退役的 `B` 压实基线行不再存在。 |

### 快照形状

```json
{
  "tier": 1,
  "coveredRanges": [{ "start": 1, "end": 5 }],
  "supersedesBlockId": null,
  "active": true,
  "reaped": false,
  "one": "{\"text\":\"...\",\"count\":3}",
  "full": "{\"text\":\"...\",\"count\":5}",
  "compressResult": { "code": "applied", "blocksCreated": 1, "tokensCompressed": 120, "toolCallId": "call_abc", "reason": null, "at": 1735286400000 }
}
```

自包含字节（D2）：两表中零 content-CAS 引用。

`compressResult`（#9570）是该次折叠的机器可读判定——`{code: applied|partial|refused, blocksCreated, tokensCompressed, toolCallId?, reason?, at}`——**只在出生块**上携带；作为出生事实跨 turn pickup 结转、永不重盖。成功/失败是**表读取**，绝非收据文本匹配。

覆盖是内核的多区间 rid 证明（#9120）：`coveredRanges` 每段连续覆盖携带一个 `{start, end}` rid 区间——折叠范围内的保护消息或被宿主删除的段落保持为「洞」，绝不被吞并。`[]` = 折叠无法证明其覆盖（内核的诚实缺口）。携带已退役 `startMsgid`/`startSeq`/`endMsgid`/`endSeq` 形态的 pre-#9120 行在读取时升为单元素数组；`0/0` 行读作 `[]`。

## kstate 边车

每个 I/U/D 行携带 `kstate_json` 列：写入时刻的有界残差快照（<2KB）。13 个残差字段：`viewLatches`、`emergencyTruncateLatch`、`absorbed`、`rules`、`nudge`、`stats`、`terminalStreak`、`nextRuleId`、`deadRefs`、`sweptOrphanCallIds`、`renderDeferredRefs`、`refLedgerAligned`、`timestampsHighWaterRefSeq`。`lastPassIds` 被排除（自愈字段）。

回放取水线之前（含）最后一个边车（否则用全新默认值）。

## Checkpoint 退役（D5）

对 egress-on 会话：
- `maybeCutForkBaseAsync` / `createReplica` 跳过（不建 fork_base/replica/auto 行）。
- Admin `POST /__bili/replicas` 对 egress-on 父会话走点 fork：`201 {ok, pointFork, sessionId, opSeq, restoredFrom}` —— 生成一个全新的独立子会话（父会话永不被改，子会话是快照而非活别名）。egress-off 父保留 checkpoint 行为；低于高水位的 `opSeq` 被拒绝（400），因为它需要点位重构物化器（后续项）。
- `persistForkSession` / `cloneSessionRows` 使用 `egressPointFork`（四张表 `egress_state`、`egress_flow`、`egress_block_state`、`egress_block_flow`）。fork-to-now 直接拷贝全部四表（SQL `INSERT…SELECT`）。真点位 fork（#9355）在单一 **op_seq 水位线**处切断消息账本：客户端 `forkPoint{rid,time}` 锚点由服务端解析成单一 op_seq `W`（`egressResolveForkOpSeq`），子会话的 `egress_flow` 是父会话自己的 `I`/`U`/`D` op 在 `op_seq <= W` 处的**逐字**拷贝（保留父 op_seq、不重发号），`egress_state` 由重放该 flow 重新生成，块行按 `flow_op_seq <= W` 切断（指向 flow 时钟的指针，**而非**块表自己的 `op_seq`——按块表时钟过滤会把两个无关的时钟对齐），随后 `egress_block_state` 由已拷块 flow 重放——无 `LAG` 重锚、无 `ROW_NUMBER` 致密、无二代块重映射。

## kstate 裁剪（D4）

对 egress-on 会话，`tsStamps`、`tokenSnapshot`、`lastPassIds` 从 `sessions.kstate_json` 列中排除（tokenSnapshot/lastPassIds 可从 egress 日志推导；`tsStamps` 是成长集，见下）。legacy 路径字节级不变。

加载时，store 根本不派生 `tsStamps`（#9332）。旧的再派生把每个 I 行的 `msgid` 键到其 `ts` —— 那是 ledger 时钟（append 时的 `nowMs`），与行内 `bytes.ts` 冻结的渲染时钟不一致。内核 stamp 节点随后会对持久化高水位之上的每个存活行重新盖章，在冻结行上产生字节变化的 U 操作：每次重启后的首次 compress 都死于 egress 不变量门。现在加载把该字段留空，内核的 carried 分支在首轮从每行自带的 `bytes.ts` 回填（字节相同）。

## 门控

全部在 `egressPlane` 主开关下。零新增配置项。egress 双表从未发布（dev-DB DROP-recreate 先例）；块表遵循同一模式。已发布的表（`blocks`、`orphan_blocks`、`checkpoints`）只做停写 + 读路径切换（不 DROP；物理 DROP 是后续工作，需版本 bump + 100% 灰度）。
