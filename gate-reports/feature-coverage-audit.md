# bili 特性覆盖审计报告（bili gate）

- 日期: 2026-12-02
- 审计对象: `/home/dog/tmp/biligate` @ `gate-regression-p0` HEAD `42d97322`；gate 数据取 `gate-reports/full-matrix-report.md`（2026-12-02 批次，232 有效格）
- 方法: 通读 `src/` + `kernel/` + `docs/` 建特性/参数清单 → 逐条对照 `scripts/gate/ledger/`（`matrix/layers.json`、`assert.mjs`、`axes.json`、`na-rules.json`、`drivers/`、`hosts/`、`gate-reports/baseline.json`）判覆盖
- 覆盖判级: **全** = 该特性应在的所有 (宿主×wire×场景) 组合都有已实跑格 + 判定 bit；**部分** = 只有部分组合；**无** = 没有任何格触及或从未被 gate 变动

> ⚠️ **前提 G0（过程缺口，最先列）**: 本次实跑的 bili 构建（tarball `230753fc` 线，含 PR #7983 envelope 合入，工作分支 `fix/envelope-400-logging` tip `d6179dce`）**不等于**本工作树 HEAD `42d97322`（不含 envelope 代码）。envelope 相关证据均引自该分支。gate 必须把「bili 构建来源（分支/tag/commit）」钉进报告元数据并固定构建源——否则 H7 断言的是工作树里不存在的代码。工作量 S。

## 1. 特性/参数清单与覆盖对照

### 1.1 Rollout 开关族（`src/rollout.ts` `ROLLOUT_FEATURES`:49-186；解析: env `BILI_ROLLOUT_*` > `config.rollout.features.<name>` > install-id 分桶，`featureEnabled()`:459）

| # | 开关 | 默认 | 功能（证据） | gate 覆盖 | 判级 |
|---|------|------|------|------|------|
| 1 | `egressPlane` #7398/#7439 | 0 | egress 平面唯一开关（`src/knobs.ts:954-969` `egressPlaneGateOn()`，env `BILI_ROLLOUT_EGRESS_PLANE`） | CA/CB 双配置 × dsh/pi/codex/omp 四宿主全跑 | **全**（唯一被 gate 真正变动过的 rollout 旗标） |
| 2 | `pluginEnvelope` #7983（v5） | 0（分支） | 新一代 `x_bili_env` 出站信封：entries=OpenAI wire 消息、system 走 `x_bili_system` 字段、append 锚点、ack `x-bili-ack`、fault `x-bili-env-fault`；P1 裁定无 `h_` 回退（`server/envelope.ts` @ 分支）；gate 门 = egressPlane ∧ 本开关 | 仅 pi IC CB S0 一格实跑（H7 pass 1）；dsh 8 格 / omp 1 格 = collect「host does not attach」；gate-off 400 拒绝面（#8140 修复）无专格；IR/AM 非 openai 车道拒绝路径未断言 | **部分** |
| 3 | `pluginLaneServerHistory` #4491 | 100 (GA) | msgid pin + `POST /__bili/plugin/render` 服务端正史 | dsh/pi S0 隐式在跑；无独立 bit，混在 H6/H8 里 | **部分** |
| 4 | `pluginMsgIdIncremental` #7064§8 | 100 | 尾部形态 `x-bili-pf-tail-ids` / `x-bili-msg-ids`，`x-bili-msgid-mode` 学习 | H8 实跑（dsh 33 / pi 6 / omp 2 pass）；GA skip；opencode 崩溃、codex-WS/claude/ext 未接 | **部分** |
| 5 | `pluginDeltaResend` #5403 delta 臂 | 100（仅 egress-on 作用域） | `x-bili-pf-delta:1` | CB 格隐式；无独立断言（delta 命中/降级不可见） | **部分** |
| 6 | `pluginFullResendWatermark` #5403/#5418 | 0（2026-11-29 因 #7960 从 GA 回滚） | 全量重发水位快路径（`x-bili-pf-seq`/`pf-count`，KDD #15） | 从未开启 | **无** |
| 7 | `snapshotRender` #3756 | 0 | 出站前缀由服务端正史渲染（KDD #13 D 车道） | 从未开启 | **无** |
| 8 | `wsDeltaContinuation` #4804 | 0 | codex/opencode2 WS `previous_response_id` delta（依赖 unified 读） | 从未开启 + opencode2 无 driver | **无** |
| 9 | `anthropicThreadsReforge` #2926 | 0 | AM thread continue→create 改写 | 从未开启（AM 格都是无 thread 会话） | **无** |
| 10 | `identityChannelHarvest` #5825 | 0 | 回环采集缝（env `BILI_IDENTITY_HARVEST` 或本开关；整轮降级契约）；适配器 claude/codebuddy/goose/mcode/qwen（`src/identity-*.ts`） | 从未开启；claude 格 preflight fail（binary 缺失） | **无** |
| 11 | `passDshExtensions` #7168 | 0（默认拦截剥离） | 默认剥掉顶层 `dsh_*`（`dsh_session_log` 8MiB 等），剥离点 `src/server/handle.ts:816` | gate 里 dsh 指向 sglang、无 `dsh_*` 上行，且无「剥离生效」的负断言 | **无** |

### 1.2 压缩引擎

| 特性 | 证据 | gate 覆盖 | 判级 |
|------|------|------|------|
| flat-50K nudge 节奏 | `kernel/src/config.ts:16-17`（`growthFloor==growthCap==50000`）；`kernel/src/compress.ts:2510` | 所有折压格（A2/A5/A8）隐式 | **全** |
| preflight fold | `src/preflight.ts:1858`；`MAX_PREFLIGHT_ROUNDS=16`(:58)、`NET_SHRINK_TOLERANCE=1.05`(:109)、overshoot 抬预算(:2083)、并行折(:2118)、紧急 digest 默认关 #2383(:2143-2151)、tier 蒸馏 #2952(:2336)、epoch 确认 #3641(:1942) | dsh/pi/omp 小窗格跑到 preflight 路径（ledger `preflight compressing` 模式已接）；但 A 层只断言「发生了折压」，轮数/预算/蒸馏无断言 | **部分** |
| 模型判 nudge #2228 | `src/nudge-decide.ts`（`DECIDE_MAX_TOKENS=200`、`DECIDE_TIMEOUT_MS=15_000`、3 次 fallback） | 从未开启（默认无 `compress.nudgeDecide`） | **无** |
| 退化重试 #7666 | `src/degenerate-retry.ts` + `compress.degenerateRetry`（默认 `maxAttempts=1`，即默认开） | 隐式在跑（8299 模型偶发空完成，findings 已见），但 ledger 无模式、无 bit——是否重试、重试几次完全不可见 | **无**（默认开启的路径零断言） |
| fold-reconcile repair（默认开）#1921 | `src/fold-reconcile.ts`（`compress.reconcile` 默认 repair） | 隐式 | **无** |
| restart 后重折 | S4 driver | 仅 dsh S4；pi/omp/opencode S4 未接 | **部分** |
| burst / overload / fault / lowctx | S5 driver（`drivers/s5-dsh.mjs`） | 仅 dsh S5；且 **fault 相是记录性占位**——源码注释（s5-dsh.mjs:38-40）写明 "no env fault switch exists in src"，A6 恒 collect | **部分**（fault 相名义存在、实际无注入） |
| 折压大小推荐 | A7（shrink% 30-90，collect 档） | dsh/pi/omp 有折压的格都算；「对齐 kernel 推荐值待校准」未闭环 | **部分** |
| 重启重入/epoch/死探判决 #3641/#2832 | `src/preflight.ts:1942/:2024-2043` | 无断言 | **无** |

### 1.3 缓存

| 特性 | 证据 | gate 覆盖 | 判级 |
|------|------|------|------|
| pck 自盖章 #5079 | `config.ts:741-747`（`promptCache.routing` 默认 **disabled**，env `ACP_PROMPT_CACHE_ROUTING`，`effectivePromptCacheRouting`:3410）；客户端自带 key 恒转发 | gate 从未设置该键 → 恒 disabled；**没有负断言**（egress body 里不该出现 bili 自盖章的 `prompt_cache_key`，recorder 有 body 可见性但未查） | **无** |
| #2645 probe-and-remember 消融 | `src/pck-probe.ts`（`pckKeyAbated()` 被证 400 后进程内扣留 key） | 无（需要会因 pck 400 的上游） | **无** |
| idle keepalive #3376 | `src/cache-keepalive.ts`（5m/1h 档，TTL×0.9，≤4 ping）+ `src/server/relay.ts:2144` | 无格有 >5 分钟会话内空闲 | **无** |
| B8 冷启动语义 | gate 侧 `POST /flush_cache`（`src/` 内无 flush_cache，已 grep 确认） | S0 CA/CB 都有 | **全** |
| radix 前缀 / system 字节稳定 | `src/util.ts:652` `systemToUser`（#377 index-0 单 system） | 全部 steady 格经 B1/B2 隐式断言 | **全**（隐式） |
| dedupe-adjacent-output-config #5688 | `src/dedupe-adjacent-output-config.ts`（仅 anthropic wire） | AM 折压格隐式；无专 bit | **部分** |
| 窗口解析 fallback | `src/server/context-window.ts`（插件上报 > launcher 窗口 > models.dev > `CONTEXT_LIMIT_TABLE`，`config.ts:749+`） | gate 永远带 `providers.models[...].context` 显式条目 → fallback 表从未走到 | **无** |

### 1.4 存储

| 特性 | 证据 | gate 覆盖 | 判级 |
|------|------|------|------|
| unified sqlite 表族 + 7 表创建门 | `src/storage/schema.ts`（核心 3 表 :166/:199/:211；legacy 12 表 :220-453；egress 双表 :493/:509；`eg_debug`:533；`egress_block_flow/state`:574/:586；`egress_usage`:616） | H1/H4/H5；CB 格走 7 表门 | **部分**（H5 实测恒 collect「无独立 block 工件——块在活 sqlite 里」；H2 无 reader API 恒 collect） |
| BULK 文件族 | `index.db`、`archive.jsonl`（`store.ts:3677`）、`block-archive.jsonl`（:3682）；gate BULK 正则排除出字段扫描 | H3/H4/H5 都算 dbBytes | **全**（H4 仅 collect 量级） |
| msgid 平面（h_ vs client-minted） | `h_` RAW = kernel hashId，`src/server/fastpath.ts:458/:489`；client 信道: body `biliMsgIds`（`src/msgid-pin.ts:13`）、header `x-bili-msg-ids`（`src/agent/opencode-native.ts:302`、`opencode-v2.ts:362`）、`x-bili-pf-tail-ids`（`src/agent/pf-channel.ts:33`）；dsh 从捕获的 toolCallIds 盖 `biliMsgIds`（`src/agent/dsh-native.ts:1262`） | H6 实跑: dsh 33 / pi 9 / omp 4（dsh 与 pi-IR/AM 大面积 red = #8100 tool 消息无宿主 id 已知缺陷）；**GA 整 skip（#6525 v1 内容派生）**；opencode 崩溃、opencode2/claude/ext 未接 | **部分** |
| egress_flow/state/eg_debug 正史 | KDD #23/#25；`egressAuthority` latch `src/server/egress-lane-io.ts` | H6 CB 分支读 `egress_flow+egress_state` | **部分** |

### 1.5 Envelope 两代

| 代 | 证据 | gate 覆盖 | 判级 |
|----|------|------|------|
| 新 `x_bili_env` v5 | `server/envelope.ts` @ 分支（v5 2026-11-30: entries=wire 消息、`x_bili_system` 字段、append 锚点查账本、ack/fault 头、无 h_ 回退）；客户端 `agent/envelope-client.ts`；唯一接入宿主 pi（`agent/pi.ts:755`） | H7: pi IC CB S0 pass×1；dsh/omp collect「not attached」（客户端未接）；**gate-off 时服务端 400 拒绝面（d6179dce 修复的日志）无专格**；非 openai 车道拒收（`envelope_wrong_lane`）未断言 | **部分** |
| legacy `biliMsgIds` + `x-bili-msg-ids` | 见 1.4 msgid 平面 | H8: dsh 33 / pi 6 / omp 2 pass（部分叠 H6 red）；codex 2 collect（非插件预期）；GA skip；opencode/codex-WS/claude/ext 未接 | **部分** |

### 1.6 Wire 特异行为（ICE/IR/AM/GA）

| wire | 特异点（证据） | gate 覆盖 | 判级 |
|------|------|------|------|
| IC (openai-completions) | usage `prompt_tokens`/`prompt_tokens_details.cached_tokens`（`adapter-openai.ts:183-191/:763`） | dsh S0-S6 全 + pi S0 + omp S0 + codex-IR 对照 | **全**（四 wire 中最全） |
| IR (openai-responses) | items 顺序/分隔符 producer-owned #564/#2627（`src/server/responses-ordering.ts`、`adapter-responses.ts:690/:806`）；`resp_` id | dsh S0-S6 + pi S0 + codex S0 | **全** |
| AM (anthropic-messages) | **thinking/redacted_thinking 字节保真 #1960**（`adapter-anthropic.ts:525` 注释；loop 层逐字节）；unsigned-thinking drop 姿态 `src/server/thinking-posture.ts:22-71`（#2501）；`cache_read_input_tokens`（:242/:433）；#5688 dedupe | dsh S0-S6 + pi S0（claude preflight fail）。**但 8299 的 qwen3.8-27b-w8a16 不产 thinking 块** → 字节保真路径实际零覆盖，除非上游产 thinking 或 fake 上游回放 | **部分**（协议形覆盖全、signature 保真覆盖≈无） |
| GA (google-generative-ai) | `usageMetadata`（`adapter-google.ts:763-803`）；`thoughtSignature` promote/reject（:108-137/:524）；错误形态差异 | **整 wire ENV-BLOCKED**（18 格全红：本地 8299 sglang 不能 serve GA wire） | **无** |
| 错误形态 / 容错族 | 上游大小判决 #7537（`relay.ts:2063-2083` 标 `x-bili-retryable:false` 透传）；preflight 413/502 fail-fast（`server.ts:4230/:4436-4479`）；429 governor #4204（`config.ts:2420-2442`，默认关）；首字节超时 `BILI_UPSTREAM_FIRST_BYTE_MS`（`knobs.ts:88-103`，无默认 #5917 `fetch-util.ts:28`；relay 30s 仅告警 :240；透明重放 `upstream-fail.ts:23` + `BILI_REPLAY_RETRY_MAX`） | **没有任何 fault 格**：recorder 恒 200、无延迟、无 4xx；S5 fault 相为占位（见 1.2）；`FIRST_BYTE_MS` 恒 120000（`cell-core.mjs` 写死）从未变异 | **无** |

### 1.7 宿主集成面

| 面 | 证据 | gate 覆盖 | 判级 |
|----|------|------|------|
| dsh provider rewrite（`BILI_PROVIDER_REWRITES`） | `src/launcher.ts:1011` 清单；off 开关 `src/agent/dsh-native.ts:217` | dsh 全场景（IC 门）+ PRX 门仅 S5 跑了（其余 PRX 格 not-built） | **部分** |
| dsh plugin attach 状态机 | `dsh-native.ts` register/backoff/giveUp #3380 | 同上；`dsh_*` 剥离（`handle.ts:816`）未断言 | **部分** |
| pi plugin attach + envelope-client | `src/agent/pi.ts`（biliMsgIds 盖戳 :539、pf-tail :647；envelope attach @分支 :755） | pi S0 × 3 wire（CA/CB）；S1-S6 未接（36 格 not-built） | **部分** |
| opencode V1 native（fetch intercept + manifest） | `src/agent/opencode-native.ts`（`x-bili-msg-ids`:302） | S0 CA/CB 两格 crash（resume hang，HEAD commit 已修但未复跑） | **部分**（修复后未验证） |
| opencode V2（Responses-over-WS） | `src/agent/opencode-v2.ts`（`x-bili-msg-ids` 盖戳 :362）；wsDeltaContinuation 作用域 | **无 driver**（opencode2 全 32 格 not-built） | **无** |
| claude（MCP lane / proxy 模式） | `src/agent/claude-*.ts`；harvest 适配器 | preflight fail（claude binary 不可用） | **无**（环境阻塞） |
| codex（MCP shell + launcher） | IR S0 实跑；IC 门 host 级 block（codex-cli ≥0.147 移除 chat wire，已记录） | IR 只 S0；S1-S6 未接 | **部分** |
| omp（pi factory） | `src/agent/omp-native.ts:48-65` | 仅 S0 CA/CB；S4 计划未建 | **部分** |
| loopback harvest（#5825 适配器族） | `src/identity-harvest.ts`（仅回环信任边界、整轮降级、尾 16MiB :58、512 id 连续性 #5898）+ `identity-{claude,codebuddy,goose,mcode,qwen}.ts` | 从未开启、无对应宿主格 | **无** |

### 1.8 关键参数

| 参数 | 证据 | gate 覆盖 | 判级 |
|------|------|------|------|
| 窗口 big/small | `providers.models[...].context`；gate 262144/16384（`cell-runner.mjs` 默认） | S0 全 + S5 lowctx；只有这两档，fallback 表变体没有 | **部分** |
| output limit | `providers.models[...].output`；gate 随档 32768/4096（`hosts/dsh.mjs` writeConfig） | 值被变动过，但**没有断言**（egress body 里 IC/AM 的 `max_tokens`、IR 的 `max_output_tokens`、GA 的 `maxOutputTokens` 是否正确写出——recorder 可见 body 但未查） | **部分**（只动不断） |
| `BILI_UPSTREAM_FIRST_BYTE_MS` | `knobs.ts:88-103` | 恒 120000（`cell-core.mjs`），从未变异 | **无** |
| 超时族（`BILI_REPLAY_RETRY_MAX` 等） | `upstream-fail.ts` | 无 | **无** |
| `BILI_MAX_MESSAGES` 计数门 / 5GiB 字节门 | `knobs.ts:349-353/:293-327`、`server.ts:4216`、`relay.ts:1048` | 恒默认，从未变异（这两个是 #7537 后保留的两类合法本地拒发，应有格） | **无** |
| `nudge.growthTokens` 逃生（kernel 侧） | AGENTS KDD #8 | 未变动 | **无** |
| `update.checkIntervalMs` #2030 | `src/update.ts` | 不在本 gate 范围（自更新有自己的 registry CI lane）——记此以免误判 | n/a |

## 2. 缺口清单（按优先级，可执行的「再补一批」）

工作量记法: S = <0.5 天，M = 1-2 天，L = >2 天。

### 2.0 过程缺口

| ID | 特性 | 现状 | 缺口 | 建议新增 | 工作量 |
|----|------|------|------|----------|--------|
| G0 | bili 构建来源钉定 | 实跑 bili（`230753fc` 线含 #7983）≠ 工作树 HEAD `42d97322`（无 envelope 代码） | H7 断言对象不在工作树里，证据链断裂 | gate 启动时把 bili commit/branch 写进 run 元数据 + 报告头；构建源固定为「master 或明确分支」二选一并写入 gate README | S |

### 2.1 ① bili 侧真缺口

| ID | 特性/参数 | 现状覆盖 | 缺口 | 建议新增（具体到 bit/动作） | 工作量 |
|----|-----------|----------|------|----------|--------|
| B-1 | **GA wire 整线失明**（usageMetadata、thoughtSignature、错误形态） | 18 格全 ENV-BLOCKED（8299 不能 serve GA） | 4 个出站协议断 1 个；thoughtSignature 字节保真（#1960 同源风险）与 AM thinking 一起零覆盖 | 引入 **fake 上游 lane**（复用 `tests/wire-contract-fakes` 思路）：GA 形态 fake 端点 + dsh/pi 的 GA 门，断 D1-D4/D7 + `usageMetadata` 解析 + fake 返回 `thoughtSignature`/thinking 块时 egress 字节逐字节相等（AM 同法）。真模型格仍缺 GA，单列待第二端点 | L |
| B-2 | **C-C 第三配置档：实验旗标组合**（`snapshotRender` + `pluginFullResendWatermark` + 可选 `nudgeDecide`） | 11 个 rollout 旗标里 gate 只动过 `egressPlane` 一个（1.1 表）；watermark/snapshotRender 回滚后从未再被任何格验证 | 0% 旗标「翻 100 前零证据」，回滚事故（#7960 类）只能靠线上发现 | `axes.json` 加 `CC` 档 = `CA` 之上 + env `BILI_ROLLOUT_SNAPSHOT_RENDER=1` + `BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK=1`，先落 dsh S0/S4（CA 语义 = egress off，两旗标各自作用域内生效）；断言复用 D/A/B/H 全套 + G 层单独记 baseline（快路径性能正是 watermark 的卖点）；A7 顺带闭环「对齐 kernel 推荐值」 | M |
| B-3 | H7 负向面：gate-off 400 拒绝（#8140/d6179dce 修复） | 无专格；dsh/omp 只 collect「not attached」 | 修复本身无回归保护 | driver 动作（不用宿主）：向 `/v1/chat/completions` 直发带 `x_bili_env` 字段的裸请求，一次在 `BILI_ROLLOUT_PLUGIN_ENVELOPE=0`（断 400 + bili.log 出现拒绝日志）、一次在 1（断 200 或 400 `envelope_malformed`，视 body 合法性）；layers.json 加 `H7b gate-off 拒绝` 位（D 类亦可，`D8`） | S |
| B-4 | dsh/omp/opencode 的 envelope 客户端接入（产品工作，gate 自动受益） | 仅 pi attach（`pi.ts:755`）；dsh 8 格 + omp 1 格 collect | H7 覆盖面 = 1 格，「两代信封并存」的迁移路径无证据 | 宿主侧接 `envelope-client`（dsh-native 已有 `ENVELOPE_MSG_IDS_FIELD` 钩子）；gate 侧无需新 bit（H7 现有信号即判定），只消 collect 变 pass；与 B-3 配合形成正/负双向 | M-L |
| B-5 | pck 自盖章 #5079 + #2645 消融 | 恒 disabled；零断言（连「不该出现」的负断言都没有） | `prompt_cache_key` 进 egress body 会直接改变上游前缀匹配——属 wire 保真面，目前裸奔 | recorder 增存 body 关键字段快照（现只算 `promptChars`/`hasTools`）；新 bit `D8-pck-withheld`（默认配置断 egress body 无 bili 自盖章 key；客户端自带 key 恒转发的正断言可同格）；#2645 消融挂到 B-1 fake lane（fake 对 pck 请求回 400，断下轮 key 消失） | M |
| B-6 | `dsh_*` 剥离（`passDshExtensions` 默认拦截，`handle.ts:816`） | 无断言 | 8MiB `dsh_session_log` 漏到上游 = 性能 + 隐私事故面 | driver 动作：裸请求带 `dsh_session_log`/`dsh_plugin_packages` 顶层字段，断 egress body 已剥离（默认）；同格再加一次 `BILI_ROLLOUT_PASS_DSH_EXTENSIONS=1` 变体断透传。bit `D9-dsh-extensions` | S |
| B-7 | **容错/错误形态整族**（#7537 透传 + `x-bili-retryable:false`、429 governor #4204、`FIRST_BYTE_MS` 超时/重放、`BILI_MAX_MESSAGES` 计数门） | 零 fault 格；S5 fault 相是占位（s5-dsh.mjs:38-40 自认「no env fault switch」） | bili 最容易被上游抖动打挂的路径（超时/限流/超窗）无任何回归证据；`FIRST_BYTE_MS` 恒 120000 从未变异 | recorder 加 fault 模式（可脚本化: 延迟首字节 N ms / 回 413+body / 连续 429 / 回 500）；S5 fault 相改真注入：① `BILI_UPSTREAM_FIRST_BYTE_MS=3000` + 首字节延迟 5s → 断超时分类 + 重放计数（`BILI_REPLAY_RETRY_MAX` 变异）；② fake 413 → 断 body 原样透传 + `x-bili-retryable:false`；③ `throttle429.Enabled=true` + 连续 429 → 断 governor 行为；④ `BILI_MAX_MESSAGES=10` + 长会话 → 断计数门 413。bit 挂 A 层（`A10-fault-recovery` 族，复用现有 `fault-injection` 事件协议去掉 `available:false`） | M |
| B-8 | 退化重试 #7666（默认 `maxAttempts=1` 即默认开） | 零断言（8299 空完成时它已在跑） | 默认开启的路径不可观测；与 findings 里「折后指令遵从 flaky」相互污染 | ledger 加 `degenerate retry` 日志模式（先核对 `degenerate-retry.ts` 实际日志行）；新 bit `A11-degenerate-retry`: 某轮 final 为空白/仅标签时，断下一轮是重试且 final 非空；若模型从不触发则标 collect 并在报告里写明「本批次未触发」 | S-M |
| B-9 | output limit 按 wire 的写出正确性 | 值随档变动（32768/4096）但零断言 | IC/AM `max_tokens`、IR `max_output_tokens`、GA `maxOutputTokens` 写错/漏写会静默改变模型行为 | recorder body 快照（与 B-5 共用基建）后，新 bit `D10-max-output`：按 wire 断字段名与值 == 配置 output；顺手把 output limit 从「绑死窗口档」解放为独立变异点（小窗 + 大 output 组合各一格） | S |
| B-10 | G 层 baseline 覆盖面 | 仅 20 格有 p50 baseline（dsh S0/S2/S4/S5 3 wire + pi S0×3 + omp S0），其余 212 格 G1/G2 恒 collect | 性能回归在 91% 的格上不存在 | 流程改造：nightly 跑完后 `perf-baseline.mjs --update` 对「本轮 G=collect 且 D/A/B 全绿」的格自动补 baseline（带日期戳），两周收敛到 main 182 格全覆盖；baseline.json 结构已支持 | S |
| B-11 | D4（pluginAgent claim）/ H2（storage reader）两个 gate TODO 位 | 恒 collect（assert.mjs 注释「parsed in D category build」「needs storage reader API」） | 位已定义、逻辑未接 | D4: 断「插件车道请求确实携带宿主身份且服务端认账」（与 H6 client-id 计数复用存储读取）；H2: 给 gate 加一个最小 sqlite reader（`node:sqlite` 读 blocks/content 行数 + sha）让 H2 从 collect 变真断言 | S-M |

### 2.2 ② 宿主侧缺口（26 宿主接入优先级）

| ID | 宿主 | 现状 | 缺口 | 建议 | 工作量 |
|----|------|------|------|------|--------|
| H-1 | **opencode2**（V2, Responses-over-WS, IR 门） | 32 格全 not-built（无 driver） | WS wire、`x-bili-msg-ids` V2 盖戳（`opencode-v2.ts:362`）、`wsDeltaContinuation` 作用域全部零覆盖；V2 是 26 宿主里唯一 WS 出站宿主 | 建 `drivers/s0-opencode2.mjs`（复用 opencode V1 宿主装配 + WS 驱动）；先 S0 CA/CB 两格；wsDeltaContinuation 挂 B-2 档或独立 env 变体 | L |
| H-2 | pi S1/S2/S4、omp S4 | pi 36 格 / omp 2 格 not-built；S4 只有 dsh | 插件车道（in-process extension）跨重启/跨模型/fork 的持久化行为只有 dsh 一个样本；pi 是唯一 envelope 宿主，S4 还能验证「重启后 envelope 状态重锚」（`envelope_reanchor` 信号路径） | 复用 `s4-dsh.mjs` 结构建 `s4-pi.mjs` / `s4-omp.mjs`；pi S4 顺带断 H7 reanchor 路径 | M |
| H-3 | claude（AM 门, MCP/proxy） | preflight fail（binary 缺失） | legacy 车道 + AM wire 第二宿主 + harvest 适配器（`identity-claude.ts`）全缺 | 环境修 claude binary（含无头登录态）；S0 CA/CB + S4；这是 AM wire 去掉 dsh 单点依赖的必需项 | M（环境依赖） |
| H-4 | ext1 试点：**goose**（MITM, IC, CA） | ext 50 格全 not-built | ext 档 driver 骨架未验证；loopback harvest 面（goose 有适配器）零覆盖 | 先一个 MITM 宿主（无插件装配、只指向 proxy，最便宜）跑通 ext 骨架 + `BILI_IDENTITY_HARVEST=1` 变体格；成功则同骨架复制 zcode/kimi/hermes | M |
| H-5 | codex S1/S2/S4（IR 门） | 仅 S0 | codex 是 launcher+MCP 双模式宿主，S4 验证 MCP shell 重建 | 复用 s4 结构；优先级低于 H-2（dsh 已覆盖 S4 语义） | M |
| H-6 | harvest 族（qwen/mcode/codebuddy/goose） | 未接 | #5825 整轮降级契约（采集失败⇒回退接线前路径）无回归证据 | H-4 骨架上叠 `BILI_IDENTITY_HARVEST=1` 格 + 「采集器坏掉」负向变体（断降级到 legacy 路径、零 400） | M |
| H-7 | 其余（zcode/kimi/hermes/aider/crush/zed/jcode/qoder/codebuddy/trae/amp/kiro/antigravity/workbuddy/iflow/gemini/qwen/copilot/mcode） | 未接 | 长尾；MITM 类断言可行性多数「待评估」（axes.json 备注） | 等 H-4 骨架验证后按「MITM > launcher > 封闭 binary」顺序逐个评估；copilot/amp/kiro 封闭 binary 放最后 | S-M/宿主 |

### 2.3 ③ 参数维度缺口（C-C 档 / driver 变异）

| ID | 参数 | 现状 | 缺口 | 建议 | 工作量 |
|----|------|------|------|------|--------|
| P-1 | 实验旗标组合（= B-2 C-C 档） | 只动 `egressPlane` | snapshotRender/watermark/nudgeDecide 等 0%/回滚旗标翻前零证据 | 见 B-2 | M |
| P-2 | `BILI_UPSTREAM_FIRST_BYTE_MS` + 超时族 | 恒 120000 | 超时分类/重放零覆盖 | 并入 B-7 fault 注入（3000ms 档） | （并入 B-7） |
| P-3 | output limit 独立变异 | 绑死窗口档、零断言 | 小窗×大 output 组合未测 | 并入 B-9 | （并入 B-9） |
| P-4 | `promptCache.routing`（disabled/auto/enabled） | 恒 disabled | 自盖章/消融零覆盖 | 并入 B-5（C-C 或独立 env 变体开 auto，配 fake 400 测消融） | （并入 B-5） |
| P-5 | 窗口 fallback 变体 | 永远显式 `providers` 条目 | `CONTEXT_LIMIT_TABLE` 200K 兜底（#852/#1321 tier gating）从未走到 | driver 变异：一次 S0 去掉 `providers` 段，断 fallback 窗口生效 + 折压阈值随窗口变化（A 层 expectFold 需按 200K 重标定，或仅断 D 层 + 日志窗口值） | S |
| P-6 | `nudge.growthTokens`（kernel 逃生） | 未动 | 自定义节奏零覆盖 | 挂 C-C 或 B-2 档（改 100K，断折压时机后移——A8/A2 期望需配套调整） | S |
| P-7 | `BILI_MAX_MESSAGES` / 5GiB 门 | 恒默认 | #7537 后保留的两类合法本地拒发无格 | 并入 B-7 | （并入 B-7） |
| P-8 | cache idle keepalive #3376 | 无 >5min 空闲格 | 5m/1h 两档 keepalive ping 零覆盖 | 可选 deep lane（周频）：S0 中途 `sleep 320s` 一轮，断 keepalive ping 出现在上游流量里（recorder 可见）+ B 层 fold 后命中率不因空闲回落 | L |

## 3. 建议的「再补一批」实施排序

**Batch A（第 1 周，便宜高价值，全是 S/M 且不动产品代码）**
G0（构建源钉定）→ B-3（H7 负向格）→ B-6（dsh_* 剥离断言）→ B-9（output limit 断言）→ B-5（pck 负断言 + recorder body 快照基建）→ B-8（degenerate retry）→ B-10（G 层 baseline 自动扩）→ H-2（pi/omp S4，顺带 H7 reanchor）→ 复跑 opencode S0 两格验证 HEAD crash 修复。

**Batch B（第 2-3 周，结构性的）**
B-1（fake 上游 lane：GA 形态 + thinking/thoughtSignature 字节保真回放，一举补 GA wire + AM signature 两条零覆盖线）→ B-2（C-C 档：snapshotRender + watermark，带 G 层单独 baseline）→ H-1（opencode2 S0）→ H-4（ext1 骨架 + goose + harvest 变体）→ B-7（recorder fault 模式 + S5 fault 相真注入 + 超时/429/计数门/413 透传全族）。

**Batch C（依赖产品工作/环境，排后）**
B-4（dsh/omp/opencode envelope 客户端接入，产品 PR）→ H-3（claude binary 环境）→ H-5/H-6/H-7（宿主长尾）→ P-5/P-6/P-8（低优先参数变异）→ B-11（D4/H2 gate 内 TODO 接线）。

## 4. 附：关键数字

- 232 有效格 = main 182（143 对角 steady + 39 S6 非对角 CB）+ ext 50；pass 0 / fail 43 / warn 1 / ENV-BLOCKED 18 / not-built 158 / preflight 6 / crash 6
- 已知产品红（非 gate 缺口，跟踪即可）: #8100（dsh/pi tool 消息缺宿主 id → H6 红）、#8061（egress 新库 fork 500）、#8062（rewind 无端点，S3 红是设计意图）、omp-IC-IC-S0-CB 36 调用折 15 次（过折信号，findings 待 owner）
- 覆盖率总账（本报告判定）: 全 = 8 项、部分 = 24 项、无 = 21 项（rollout 11 旗标中 5 个「无」；wire 4 条中 GA「无」；fault 族整族「无」；harvest/keepalive/pck/timeout 整族「无」）
