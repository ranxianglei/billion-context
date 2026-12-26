Closes #9470
model: sglang-qwen4-8499/qwen4-35b-a3b

## 这是什么问题

bili 每条回复末尾都会带一行分叉锚点(`<bili-anchor rid="N">`,用于增量重发的断点)。它原来放在回复的**正文文本**通道里。在 OpenCode 里,这个文本会渲染成一条独立可见的消息,插在工具调用中间,把 OpenCode 对工具调用的自动折叠打断了。

## 怎么修的

锚点挪进**思考(reasoning)通道**——OpenCode 对思考内容默认折叠渲染,锚点不再打断工具调用分组。锚点仍然在回复末尾,增量解析的断点语义(#9036 的全部不变量)不变:save() 之后、终止帧之前。

四种 wire 各自的载体:

- **openai**: `message.reasoning_content` / 流式 `delta.reasoning_content`
- **anthropic**: bili 自己产的**无签名** `thinking` 块(content_block_start + thinking_delta + stop,接在下一个空闲 index)
- **google**: `thought: true` part(不带 thoughtSignature)
- **responses**: 独立的 `reasoning` item 携带 `summary_text`——responses 原来没有 reasoning 通道,adapter 新增 `emitReasoning` / `buildReasoningItemSequence`(六事件 SSE 生命周期)

## 所有读锚点的下游跟着挪

- **增量探针**(`egress-incremental.ts`、`body-stream.ts`):接受裸 `reasoning` item 作为锚点元素——它是唯一没有 `role` 字段的锚点载体;原始字节扫描本身与格式无关,其余不用动。
- **全量解析剥离**(`marker/engine.ts`):bili 自己产的**无签名**思考载体做锚点定向剥离、剥空则整块移除(anthropic 无签名 thinking 块、google 无签名 thought part、responses reasoning item、openai `reasoning_content`)。**带签名的思考块按字节原样保留**——签名验证过的内容一个字都不改。openai `reasoning_content` 剥空后是**删除字段**而不是留空串:空串会被 kernel 判成 blankEcho,导致回显字节与账本冻结行不一致,触发账本 U 操作故障(9359 测试实测到)。
- **客户端截断查找**(`agent/envelope-client.ts`):`extractAllText` 读 thinking / reasoning_content / reasoning item / thought part 四种载体;`findLastAnchorIndex` 接受裸 reasoning item。找不到锚点时照旧 fail-closed 走全量分支。
- **plugin 通道**(`plugin.ts`):流式 `anchorFrame`、非流式 `appendAnchorToWire`、responses 流式管道全部改为 reasoning 形态。

## 测试

- 新增 `tests/issue9470-anchor-reasoning.test.ts`(7 个测试):四种 wire 的探针接受、逐 wire 剥离(含带签名载体字节不动、look-alike 不动)、客户端查找、reasoning item 六事件序列。
- `tests/egress-anchor-9036.test.ts`:`appendAnchorToWire` 断言改为 reasoning 载体;新增 loop 级钉死——锚点帧带 `delta.reasoning_content`、绝不带文本 delta。21/21 绿。
- issue9336 / issue9054 / egress-9359 / plugin-passthrough-tag-strip-chat 的期望同步更新(anthropic wire anchor 测试现在钉无签名 thinking 块生命周期)。
- `npm run build` 通过;typecheck、import-graph、unused-exports 三个门禁干净(仅剩 master 上已有的 11 个 tsc 错误,在 `tests/gate-eg-fold-coverage-rebase.test.ts`,与本 PR 无关)。
- 本地另有 6 个测试失败,stash 验证在 master 上一模一样地失败(plugin-agent prompt_cache_key、adapter-commandcode parseStream 顺序、issue8920 两个、#8932 引用透传、egress-restart-e2e #9103 超时),均非本 PR 引入。

⚠️ 本 PR 改动 wire 消息形态(锚点载体从文本挪到思考通道,涉及全部四种协议),按仓库规则属人工合并档,不自动合并。

## 已知行为变化(评审补充)

会**主动丢弃无签名思考块**的客户端(如 Claude Code 类)在回显时拿不到锚点——下一轮探针找不到锚点,照旧 fail-closed 走全量解析分支。正确性不受影响(全量分支本就是兜底路径,有测试钉住),但这类客户端在 anthropic/google wire 上会从增量解析退化为全量解析。目标宿主 OpenCode 保留(折叠渲染)思考内容,锚点正常回显。
