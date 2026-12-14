# 2026-12-10 · te_0 bc 臂压缩饱和(超长会话压不动 → 整例 0 分)

**数据集/臂**:MAB `Test_Time_Learning` 的 `te_0` 例,`bc` 臂(full 臂同例也病态,见下)。
**版本**:v0.1.219,image 4edf329b14577503f078,模型 qwen4-35b-a3b @ :8399。
**定性**:产品缺陷(billion-context 压缩机制在超长会话下失灵),非 harness/判分问题。已开 issue [#8536](https://github.com/ranxianglei/billion-context/issues/8536)。

## 现象

`te_0` 是 MAB 里上下文最大的一例(context ~5.5MB,远超 256K 窗口)。`bc` 臂跑这一例时:

- 三次重试全部「注入失败(无 session,不写盘跳过)」→ 该例 `bc` 臂无 `metrics.json` → 报告里 `bc` 臂 31/32 例(te_0 缺),分母 465 而非 481。
- 若强行走完(污染重跑那次),结果是 **0/16 全错**,且病态:`compress=14735`(正常例 ~166)、`steps=131`、`ctx=13.7M`、`wall=3450s`。

## 证据(bili.log / opencode.log)

会话涨破模型窗口后,压缩机制被自己的积压压死:

- `nudge ARMED-SUPPRESSED T1: usage=88% (230401/261120), pendingT1=1035318/50000 ... reason="OVER-LIMIT T1: max effective pending 1035318, usage 88%"` —— 待压缩积压 1,035,318 token,是阈值 50,000 的 **20 倍**,nudge 触发却被抑制。
- `processTurn: 121 msgs ... request: 156 msgs, inbound=6.6MiB, outbound=1.2MiB` —— 单请求入站 6.6MiB。
- `← upstream 400: "The input (362186 tokens) is longer than the model's context length (262144 tokens)"`(多次:361829/362007/362186/362365)。
- `upstream size verdict 400 (authoritative per #7537): ... marking non-retryable via headers to stop host retry loops` —— 上游判定 400 不可重试。
- `upstream context overflow ... armed emergency shrink at 261120 ... declared window unchanged` —— 紧急收缩已武装但未在 400 之前生效。

机制链:会话长度超过模型窗口(262144)→ 每次请求都被上游 400 拒 → 压缩 nudge 因「OVER-LIMIT 积压」被抑制 → 紧急 shrink 武装了但没在请求被拒前落地 → 会话只增不减 → 死锁到超时。

## 处置

- **不修 harness**:这是 billion-context 产品侧 bug,报告如实记 `bc` 臂 31/32 例(te_0 缺),不掩盖。
- 已开 issue #8536(证据链 + 复现路径在 issue body)。
- 待 #8536 修复后,`te_0 bc` 臂应能跑出有效分(首跑曾达 15/16),届时 MAB `bc` 臂终值会从 71.2% 升到 ~71.9%。
- 关联:harness 侧已修「metrics 缺失 + 目录残留脏状态 → 复用导致压缩抖动」(wipe-before-run,见 PR #8474),避免重跑踩到上一次的脏会话存储。

## 对比参考(同例 full 臂)

`te_0 full` 臂也病态(0/16,`ctx=6.6M` 溢出)——说明这一例本身就超出 256K 窗口很多,`full`(不压缩)必然崩;`bc` 本该靠压缩容纳它(这正是 MAB 考 bc 的意义),但压缩饱和 bug 让 `bc` 也没能兜住。所以 te_0 是「full 必崩、bc 应赢但被 bug 拖平」的典型例,修好 #8536 后应是 bc 的显著加分项。