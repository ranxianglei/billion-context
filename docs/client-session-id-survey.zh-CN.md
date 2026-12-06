# 客户端 session id 调研——各家 agent 到底往线上发什么

> **本文是什么。** 对上游 agent 行为的源码级调研:对 AGENTS.md「Supported Hosts」表里的每一家——
> 它会不会向 LLM provider 发送会话标识?会不会跨请求复用这个标识?复用同一个 id 时,靠什么区分
> 共享它的不同流量(子代理、fork、压缩、侧任务)?
>
> **与其他身份文档的关系。**
> [`client-session-ids.md`](client-session-ids.md) 是**运行期 roster**:bili 对每家客户端信任
> 什么、派生什么、盖什么戳(owner 2026-11-22 裁定:identity=客户端盖的 id 逐字信任;purpose=服务端
> 从各家自己的信号派生)。[`identity-channels.md`](identity-channels.zh-CN.md) 讲 message-id 的
> **采集接线**。本文是这两者之下的**证据底座**:逐家的线上事实与 file:line 出处,全部于
> **2026-12-05** 对着官方源码重新验证(开源家按 AGENTS.md 表克隆官方仓库;闭源家引用
> `client-session-ids.md` 里已钉版本的实测结论;Claude Code 另用本机安装的 2.1.247 二进制核对)。
>
> **范围说明。** `grok` 不在 Supported Hosts 表里,但出现在 `client-session-ids.md`(已验证:
> `x-grok-session-id` 可信;Responses 后端上带标签的 recap/btw `_aux` 路径,#6884),相关内容随文
> 提及,但不占矩阵行。

## 1. 三个问题

1. **agent 会不会把 session id 发出去?**(HTTP 头或请求体字段)
2. **会不会复用?**(同一会话内跨 turn;跨进程重启 resume)
3. **复用时靠什么区分?**(子代理 vs 主线程、fork 兄弟、压缩/摘要调用、记忆/侧任务)

一句话结论:

- **问题 1:** 多数长寿命 CLI agent 都会发某种会话级标识——专用头
  (`x-opencode-session-id`、`x-claude-code-session-id`、`x-deepseek-harness-session-id` 等)、
  请求体字段(`prompt_cache_key`、`thread_id`、`metadata.task_id`)或派生的亲和 key。动机几乎总是
  **provider 侧的 prompt-cache 路由**,不是认证,也不是身份。少数家完全不发会话级信号
  (gemini-cli、kimi、hermes、aider)——但 gemini-cli 每个模型请求都带**安装级**用户 id
  (§2.3),iflow/workbuddy 则发会话级 id(§2.1)。
- **问题 2:** 会话内复用同一 id 是常态——该会话每个请求都带同一个 id,resume/fork 会重新收养或
  派生。「每个请求都换新 id」只出现在刻意隔离的调用上(pi 的压缩摘要;codex 的 WS 回退)。
  跨进程持久(重启后仍是同一个 id)的更少:codebuddy/workbuddy 和 mcode 会持久化;iflow 用
  `--continue`/`--resume` 重新收养上一个会话(实测);多数家在不开 resume 时新进程就重新铸 id。
- **问题 3:** 区分机制分三族:**显式类别信号**(claude 的 `x-claude-code-request-class` /
  agent-id 对、zcode 的 `x-zcode-session-type`、codex 的 `thread_source` + `x-openai-subagent`、
  qoder 的 `metadata.task_id`)、**继承/亲和**(opencode 让子代理和 fork 指向父 id)、以及
  **线上什么都没有**——后者只能靠 bili 在服务端从内容/人格派生
  (`src/session-resolve.ts` 的 `|sub:` 与 derived-aux 路径)。

## 2. 矩阵

### 2.1 会往线上发会话级标识的 agent

「复用」= 一个 id 覆盖什么范围。「区分」= 接收方靠什么分开共享它的各路流量。

| Agent | 线上信号(名字 → 含义) | 复用 | 区分 |
|---|---|---|---|
| **pi** | 头 `session_id` + `x-client-request-id`(OpenAI 格式)或 `x-session-id`(openrouter 格式);体 `prompt_cache_key` | 每个会话文件一个 uuidv7,含跨 resume | 线上无;压缩调用拿**全新** uuidv7 + `cacheRetention:"none"` |
| **opencode** | 头 `x-opencode-session-id`(自身)、`x-opencode-parent-session-id`、`x-session-affinity` / `X-Session-Id` / `x-opencode-session`(亲和) | 自身 id 会话内稳定;亲和=父(子代理)或 fork 源(fork) | 父子显式;fork 谱系靠亲和;亲和值剥 `ses_` 前缀 |
| **codex** | 头 `session-id`、`thread-id`、`x-codex-turn-metadata`(JSON:`session_id`、`thread_id`、`parent_thread_id`、`forked_from_thread_id`、`thread_source`、`parent_turn_id`、`root_turn_id`)、`x-openai-subagent`、`x-codex-window-id`、`x-codex-parent-thread-id`;体 `prompt_cache_key` | thread id 每 thread 稳定(resume 保留);cache key 默认 `SessionDerived` 由它派生 | turn metadata 里是完整线程树;子代理类别头(`review`/`compact`/`memory_consolidation`/`collab_spawn`/自定义);guardian 用自定义 cache key |
| **claude-code**(闭源) | 头 `X-Claude-Code-Session-Id`(无条件);作为子代理运行时加 `x-claude-code-agent-id` + `x-claude-code-parent-agent-id`;≥2.1.330(可选) `x-claude-code-request-class` | session id 会话内稳定,**子代理共享**(2.1.247 二进制 + 2.1.330 实测) | agent-id 对点名子代理;request-class(`main`/`subagent`/`workflow`/`compaction`/`auxiliary`/`side_reply`)仅在第三方 base URL 且 `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 时出现 |
| **dsh** | 头 `x-deepseek-harness-session-id`;另有 `-user-id`;压缩调用带 `x-deepseek-harness-compact: 1` | `session-<n>` 进程内计数器(store 铸),会话内稳定 | 压缩有显式标记;其余靠服务端(bili 的 `x-bili-plugin-conversation` 戳 + 按 system hash 拆人格,#1314) |
| **omp** | 体 `prompt_cache_key`(受 `compat.supportsPromptCacheKey` 门控);anthropic 伪装 `metadata.user_id` 内嵌 `session_<uuid>` | `promptCacheKey ?? sessionId`;`///`、`tan` fork **刻意继承**父 key | family affinity 只随显式 prompt-cache 身份走;适配器可拿 `parentSessionId`;fork 区分只能服务端做 |
| **zcode** | 头 `x-session-id`(内部 `sess_`/`subagent_agent_` 前缀已剥)、`x-zcode-session-type`(`main`/`subagent`/`side_chat`/`other`)、`x-zcode-query-source`、`x-query-id`、`x-zcode-trace-id`、`x-session-features`;baseURL 为 opencode-go 时另发 `x-opencode-session` | session id 会话内稳定 | session-type + query-source 是 Coding-Plan 一等信号;memory worker 共享父 id → 服务端按 `x-zcode-query-source=project_memory_extract` 拆 |
| **goose** | 头 `agent-session-id`(按 provider 可覆写,如 opencode_go → `x-opencode-session`);Responses 体 `prompt_cache_key` = session id | sqlite `sessions.id`,会话内稳定 | subagent session id 只走 ACP tool-meta,**不上线** |
| **qwen-code**(可选) | 用户自定义头,支持 `${session_id}` 插值,如 `x-opencode-session` | `config.getSessionId()` 会话内稳定;纯 opt-in | 内建无区分——用户自定义头表达什么就是什么 |
| **crush**(可选) | `extra_headers` 配置(任意头,支持 `$VAR` 展开) | 内部会话 uuid(`session.go`),会话内稳定 | 内建无区分;`extra_headers` 是落地缝 |
| **jcode** | 体 `prompt_cache_key`(仅 Responses wire) | **进程级** `jcode-<pid>-<µs>-<n>`,或环境变量 `JCODE_OPENAI_PROMPT_CACHE_KEY` | 线上刻意无会话身份(#962:无插件缝);**pck 是进程级——一个进程服务多个会话会被并成一个** |
| **copilot**(闭源,1.0.114) | 模型线上头 `X-Agent-Task-Id` + `X-Parent-Agent-Id`(bili 实测);运行时内部 | 每 task 一个 | bili 已接线:roster 消费 `x-agent-task-id`(`src/session-id.ts`,567a54f47),主任务与每个子任务各自成会话;`X-Parent-Agent-Id` 未消费(task id 已足够拆分) |
| **codebuddy**(闭源,2.181.0) | 头 `X-Conversation-ID` | 持久,跨重启稳定(transcript 文件名即 id) | 子代理独立会话(`setupSubAgentSession`) |
| **workbuddy**(闭源,内嵌 CodeBuddy Code fork) | 头 `X-Conversation-ID`(与 codebuddy 同一 CLI fork)+ `X-User-Id`(SSO 用户 id)+ SSO bearer | 持久,跨重启稳定(按 codebuddy 2.181.0 实测) | 子代理独立会话(codebuddy `setupSubAgentSession`);bili 已接线(`src/identity-codebuddy.ts`,#7456) |
| **iflow**(闭源 bundle,0.5.19,实测) | 头 `session-id`(`session-<uuidv4>`)+ `conversation-id` + `x-iflow-signature`(对 `UA:session-id:timestamp` 的 HMAC-SHA256,key=apiKey)+ `x-iflow-timestamp` + `traceparent`;UA `iFlow-Cli`;内部 whale-wave 主机上体带 `extend_fields.sessionId` | session-id 经 `--continue`/`--resume <id>` 跨进程复用(实测);conversation-id 非交互模式下 per-process 随机 | 共享同一 session-id 的多路流量线上无区分信号;签名把 session-id 绑到 apiKey+timestamp |
| **mcode**(闭源,0.7.9) | 头 `X-Mavis-Session-Id`(`mvs_` 前缀) | 每会话一个 | 子代理骑**全新**子会话 id(修正了早前「共享」的假设) |
| **qoder**(闭源,1.1.95) | 仅侧任务带体 `metadata.task_id` / `business_type` / `sub_task`;普通子代理只新铸 `X-Request-Set-Id` | 每会话一个 | 侧任务靠 task_id 区分;普通子代理线上**不可区分** |
| **kiro**(闭源,3.5.0) | 体 `metadata`(`kiro:conversation_id`、`kiro:agent_continuation_id`、`root_conversation_id`、`agent_mode`) | 每会话一个 | 会话半已接线:`preferKiroConversationIdentity`(`src/kiro.ts:84`,42ca54f54)把 `metadata.kiro.conversation_id` 提升为 `kiro-<id>`;子代理/角色拆分仍待一次 live capture |
| **zed**(文档结论,本轮未复验) | 体 `thread_id`(cloud completions 信封);OpenAI 订阅路径发 `session-id` + `thread-id` 头 | 每 thread 一个 | 已接线:`src/zed-wire.ts` 拆 cloud 信封,`preferZedThreadIdIdentity`(`src/session-id.ts:445`,241aa17fc)消费 `thread_id`;订阅路径的头直接走 roster |

### 2.2 线上没有会话级身份的 agent

| Agent | 本地有什么 | 落地缝(见 `client-session-ids.md`) |
|---|---|---|
| **gemini-cli** | `createSessionId()` 内部用;只出现在本地遥测/重试事件。**但**持久安装级用户 id 随每个模型请求上行:`x-gemini-api-privileged-user-id`(§2.3,实测) | `--session <id>` + `GEMINI_CLI_CUSTOM_HEADERS`(零代码);安装 id 不是会话级 |
| **kimi** | 内部 id 只用于 `--session` resume;线上无内建信号(`llm/requester.ts` 干净) | 线上头完全配置驱动——`mergeHeaders(endpoint?.headers, credential?.headers)`(`llm/endpoint.ts:86`);该配置就是落地缝(优于纯 env 进程级盖戳);内容 hash 仍是拆分最优 |
| **hermes** | `session_id` 只在运行时 context 字段里;`/models` 目录探测带 UA `hermes-cli/<version>`(`providers/base.py:62-74,655`) | `model.default_headers` 用户配置(合并进 client 头)+ `request_headers()` 归因钩子(默认空);无内建会话身份 |
| **aider** | 只有机器分析用 uuid(`models.py`);Copilot token 交换头(`Editor-Version`/`Copilot-Integration-Id`,`models.py:958-966`)只走 GitHub API,从不上 LLM wire | `--model-settings-file` 的 `extra_params.extra_headers`(零代码) |
| **trae / amp / antigravity** | 无可得产物/无已知信号(closure memo;trae 按匿名 prefix-affinity 客户处理,#309) | 见 `client-session-ids.md` §2 与 `identity-channels.md` closure memo |

### 2.3 客户端/安装级身份(非会话级)

「不是 session id」不等于「没有任何身份」——以下家不发会话级 id,但带着稳定的客户端/安装级标记:

| Agent | 线上信号 | 级别 | 复用 |
|---|---|---|---|
| **gemini-cli**(0.72.0,实测) | `x-gemini-api-privileged-user-id` = 安装 UUID(文件 `~/.gemini/installation_id`);UA `GeminiCLI-tui/<version>/<model> (<os>; <arch>; <surface>)`;`x-goog-api-client: google-genai-sdk/<ver> gl-node/<ver>` | 安装 | 跨进程稳定(实测:两次独立运行同一 UUID);受 usage statistics 门控,**默认开**(`config.ts:1112` `usageStatisticsEnabled ?? true`) |
| **iflow**(0.5.19,实测) | UA `iFlow-Cli`;`x-iflow-signature`+`x-iflow-timestamp`(HMAC-SHA256,key=apiKey,message=`UA:session-id:timestamp`);`traceparent`;安装 UUID 文件 `~/.iflow/installation_id`——仅遥测/分析(`client_install_id` 事件、CNA-cookie 信标),**不在模型请求头** | 安装 | session-id 本身是会话级(§2.1);安装 UUID 跨进程稳定 |
| **hermes** | `/models` 目录探测带 UA `hermes-cli/<version>`(WAF 403 规避);`model.default_headers` 用户配置合并进每个 client | 客户端 | UA 每次安装稳定;配置头用户自定义 |
| **trae / amp / antigravity** | 无记录——闭源二进制,本机无可验证产物(antigravity 模型通道是闭源 Go `language_server`,Google-native wire) | — | — |

## 3. 逐家证据

验证基线(2026-12-05 对官方源的浅克隆):opencode `3809c867`、codex `e6944d0`、
dsh `0.2.3-alpha.3`、omp `142a6b6`、gemini-cli `8ba1fdb`、qwen-code `56000085`、goose `fa09753`、
crush `5303294`、jcode `ea0dc3f`、ZCode `a4b44451`、kimi-code `de1460e`、hermes-agent `85073b31`、
aider `5dc9490`。pi:`ranxianglei/pi-stable` 工作树。Claude Code:本机二进制 2.1.247(strings)+
`client-session-ids.md` 里的 2.1.330 实测。Live capture(2026-12-05):gemini-cli **0.72.0** 与
iflow **0.5.19** 的 npm bundle 用假 API key + 隔离 `HOME` 对回环抓取服务器 headless 运行——
线上实际发送的头下文原样引用。同日, codex **0.147.0**、claude-code **2.1.247**、opencode
**1.14.47** 与 iflow 的抓包再经 bili 真实解析器(`conversationHeaderSource` /
`preferPromptCacheKeyIdentity` / `preferZedThreadIdIdentity` / `codexTurnIdentity` /
`claudeSubagentSplit`)回放:所有客户端自带身份都按预期解析;dsh **0.2.0-rc.2** 与 omp
**17.3.8** 用已安装 bundle 核对(`x-deepseek-harness-session-id` 在发但是进程内序号;omp 的
`prompt_cache_key ?? sessionId` 与源码一致)。

### pi(native tool lane + launcher)

- **铸造/收养:** 每个会话文件一个 `uuidv7()`——`packages/coding-agent/src/core/session-manager.ts:208-210`
  (`createSessionId()`);持久化在会话 JSONL 头部,resume 重新收养;`new`/`fork`/`switch` 重建
  runtime → 新 id。CLI `--session-id <id>` 可指定确定性 id。
- **在 agent 创建时绑定:** `sessionId: sessionManager.getSessionId()`
  (`packages/coding-agent/src/core/sdk.ts:349`)→ `createLoopConfig` → 展开进 stream options。
- **谁在发:** `openai-responses`(头 `session_id` + `x-client-request-id`,openrouter 格式发
  `x-session-id`——`packages/ai/src/api/openai-responses.ts:230-241`);`openai-completions`(头
  默认**关**——`compat.sendSessionAffinityHeaders` 默认 false;体 `prompt_cache_key` 仅
  api.openai.com 或长保留);`anthropic-messages`(`x-session-affinity`,可选);
  `mistral-conversations`(`x-affinity` + 体 `promptCacheKey`);`azure-openai-responses`(仅体
  `prompt_cache_key`)。google/vertex/bedrock/cloudflare 什么都不发。
- **不复用的地方:** 压缩摘要刻意隔离路由——全新 `uuidv7()` + `cacheRetention:"none"`
  (`packages/agent/src/harness/compaction/compaction.ts:126-131`,注释:「Summaries are standalone
  requests, so isolate routing and avoid cache writes that cannot be reused」)。
- **截断:** 64 字符(`packages/ai/src/api/openai-prompt-cache.ts`)。
- **仅本地:** `PI_SESSION_ID` 环境变量只给 bash 工具用,从不给 provider。

### opencode(native tool lane,V1 插件 API)

- **头**(`packages/core/src/session/model-request.ts:325-342`):`x-opencode-session-id` = 自身
  `session.id`;有 `parentID` 时加 `x-opencode-parent-session-id`;`x-session-affinity` /
  `X-Session-Id` / `x-opencode-session` = 亲和值,带 `ses_` 前缀剥离(`/^ses_[0-9a-f]{64}$/` →
  slice(4))。
- **亲和规则**(`packages/core/src/session/affinity.ts`):`parentID ?? fork?.sessionID ?? id`——
  子代理共享父亲和,fork 共享 fork 源的亲和。按亲和做 key 会把父 + 子代理 + fork 兄弟并成一个
  会话(这正是 bili 按**自身** id 做 key 的原因,见 `src/session-id.ts` 注释)。
- **子代理:** 每个子代理拿自己的 session id(自己的 `x-opencode-session-id`),父 id 单独记录——
  所有 host 里 client/服务端区分得最干净的一家。

### codex(launcher + MCP shell)

- **头**(`codex-rs/codex-api/src/requests/headers.rs`):`build_session_headers` 发 `session-id` +
  `thread-id`(:28-36);realtime/语音另发带 `thread_source` 的 `x-codex-turn-metadata`(:11-25);
  `subagent_header` 把 `SessionSource::SubAgent` 映射为 `review` / `compact` /
  `memory_consolidation` / `collab_spawn` / 自定义 label(:40-55)→ `x-openai-subagent`
  (`codex-rs/core/src/client.rs:172-180`)。
- **Turn metadata**(`codex-rs/core/src/responses_metadata.rs:31-57,449`):JSON
  `session_id` / `thread_id` / `parent_thread_id` / `forked_from_thread_id` / `thread_source` /
  `parent_turn_id` / `root_turn_id` 随 client metadata 上行;兼容头镜像
  `x-codex-window-id` + 有界 `x-codex-turn-metadata` + `x-codex-parent-thread-id`(:455-473)。
- **Cache key**(`codex-rs/core/src/thread_manager.rs:395-407` `PromptCacheKey::{SessionDerived,
  Custom, Omit}`;`client.rs:803-833`):默认由 thread id 派生(internal 会话为
  `{source}:{parent_thread_id}`);非 root agent 用**自身** metadata session id;guardian 覆写
  (`guardian-v2:{thread_id}`)。注释写得很直白:「ChatGPT derives cache affinity from the
  Responses session-id header. Keep the actual session identity in turn metadata, hooks, and
  history/notes requests.」
- **复用:** thread id 每 thread 稳定,resume 保留;WS 传输在没有 sid 时每次连接新铸 uuidv7。

### claude-code(native MCP lane,闭源)

- **在本机 2.1.247 二进制上验证:** 客户端工厂的 `defaultHeaders` 恒含
  `X-Claude-Code-Session-Id`;存在 agent context 时追加 `x-claude-code-agent-id` 与
  `x-claude-code-parent-agent-id`(经清洗);用户设置的 `ANTHROPIC_CUSTOM_HEADERS` 不能覆盖保留集
  {`x-app`、`X-Claude-Code-Session-Id`、`x-claude-code-agent-id`、`x-claude-code-parent-agent-id`、
  `x-anthropic-additional-protection`};存在 env 注入的 `x-claude-remote-container-id`、
  `x-claude-remote-session-id`、`x-client-app`;provider 路由(bedrock/vertex/foundry/gateway/
  Google First Party)换 base URL。
- **复用:** session id 会话内稳定,且**子代理共享**(`client-session-ids.md` 里 2.1.274 实测)——
  区分来自 agent-id 对,以及 `x-claude-code-request-class`(`main`/`subagent`/`workflow`/
  `compaction`/`auxiliary`/`side_reply`);后者只在新版本、且仅当 `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`
  时才到达第三方 base URL。2.1.247 里**不存在**——**版本敏感**。
- bili 经 `src/session-id.ts` 消费(`claudeSubagentAgentId`、`claudeRequestClassOf`、
  `<id>|sub:<agent-id>` 拆分)。

### dsh / deepseek-harness(native tool lane)

- **铸造:** store 铸 `session-<n>` 进程内计数器(`packages/core/session/src/index.ts:916-921`,
  `prepare(id?)`;调用方可显式传 id,如 restore 时)。
- **发送:** 每个 LLM 请求带 `sessionId: this.session.id`
  (`packages/core/agent-loop/src/agent.ts:721`);deepseek 适配器把它变成
  `x-deepseek-harness-session-id`(`packages/llm/llm-deepseek/src/adapter.ts:158`),另有
  `x-deepseek-harness-user-id`,以及 `purpose === 'compaction'` 时的
  `x-deepseek-harness-compact: 1`。这三个头名是**保留名**——插件扩展头不许占用
  (`packages/llm/deepseek-llm-api-extensions/src/index.ts:40-44`)。
- **不发送:** pi-ai provider 目录刻意 withholding pi 风格亲和头
  (`sendSessionAffinityHeaders: 'withhold'`——`packages/llm/llm-pi-ai/src/catalog.ts:272,302`)。
- **复用:** 会话内稳定;`session-<n>` 计数器是进程级的,所以 id 跨机器/进程**不全局唯一**。
  子代理/人格拆分在服务端(bili 的 `x-bili-plugin-conversation` 戳 + 按 system hash 拆人格;
  auto-review 共享主会话 id 的问题按 #1314 修过)。

### omp / oh-my-pi(native tool lane,pi factory)

- **发送:** 体 `prompt_cache_key`,受 `compat.supportsPromptCacheKey` 门控
  (`packages/ai/src/providers/openai-completions.ts:2284-2287`);值 =
  `normalize(promptCacheKey ?? sessionId)`(`openai-shared.ts:662-665`);`cacheRetention:"none"` →
  不发。
- **Anthropic 伪装:** `metadata.user_id` 内嵌 `user_<hash>_account_<uuid>_session_<uuid>`
  (`packages/ai/src/providers/anthropic-identity.ts:47-48,92-96`——session 分量默认每次生成
  `randomUUID()`,除非显式传入)。
- **Fork:** `///` 与 `tan` fork **刻意继承**父的 prompt-cache key(cache mirroring)——线上区分不
  了 fork 兄弟,只能服务端启发式(见 `client-session-ids.md`)。显式场景适配器可拿
  `parentSessionId`。

### zcode(native tool lane)

- **头**(`apps/zcode-cli/packages/adapters/src/model/runner-attribution.ts:21-33`):`x-session-id`
  (内部 `sess_`/`subagent_agent_` 前缀已剥)、`x-zcode-session-type`(`main`/`subagent`/`side_chat`/
  `other`——Coding-Plan 服务端就靠这个区分)、`x-zcode-query-source`、`x-query-id`(`query_` 前缀)、
  `x-zcode-trace-id`、`x-request-id`、`x-session-features`;baseURL 为 opencode-go 时另发
  `x-opencode-session`。
- **复用:** session id 会话内稳定;memory worker **共享**父 id——bili 按
  `x-zcode-query-source=project_memory_extract` + `x-zcode-session-type=other` + `x-query-id` 拆成
  `<parent>|aux:zcode-memory:<query>`(`src/session-id.ts`)。

### goose(launcher)

- **发送:** 来自 task-local 会话上下文的 `agent-session-id` 头
  (`crates/oi-kit-agent/src/mcp/client.rs:4`、`crates/goose/src/session_context.rs`);存在按
  provider 覆写——`session_id_header_override`(`crates/oi-kit-providers/src/declarative.rs:169-171`;
  opencode_go 映射到 `x-opencode-session`)。Responses 载荷同时设体 `prompt_cache_key` = session id
  (`crates/oi-kit-providers/src/openai.rs:355-368`)。
- **不上线:** `subagent_session_id` 只走 ACP tool metadata
  (`crates/goose/src/acp/server/tool_calls/conversion.rs:215-240`)。
- **复用:** sqlite `sessions.id`,会话内稳定(summon 派新会话)。

### qwen-code(launcher / MITM)——可选缝

- 无内建会话头。用户配置可把 `${session_id}` 插值进任意自定义头
  (`packages/core/src/core/outbound-dynamic-headers.ts:16,33,38`——支持
  `$session_id`、`${session_id}`、`$QWEN_CODE_SESSION_ID`),自带示例即 `x-opencode-session`。
  `config.ts:899-907` 门控。值为 `config.getSessionId()`,会话内稳定。

### crush(MITM)——可选缝

- 内部会话 uuid(`internal/session/session.go:107`);唯一线上缝是配置里的 `extra_headers`
  (`internal/config/config.go:142`,:114-120 支持 `$VAR` 展开)。`crush server` 守护进程是例外
  (共享进程 → 共享头)。

### jcode(MITM,无插件缝)

- 体 `prompt_cache_key`(仅 Responses wire)= **进程级**
  `jcode-<pid>-<timestamp µs>-<counter>`,或环境变量 `JCODE_OPENAI_PROMPT_CACHE_KEY`
  (`crates/jcode-provider-openai-runtime/src/lib.rs:720-737,805`)。设计上无会话身份(#962)。
  已知限制(经 pck 提升接线,核查 #8310):key 是进程级的,jcode 切换会话时所有会话发同一个
  key → bili 会并成一个会话。无服务端修法(#962 无插件缝);缓解=一会话一进程,或按会话设
  `JCODE_OPENAI_PROMPT_CACHE_KEY`。

### gemini-cli、kimi、hermes、aider——线上无会话级身份

- **gemini-cli:** `createSessionId()`(`packages/core/src/utils/session.ts:9`)只用于本地
  遥测/重试事件(`packages/core/src/core/client.ts:151,1250`);没有任何会话级信号到达 API。
  但每个模型请求都带安装级 `x-gemini-api-privileged-user-id`
  (`packages/core/src/core/contentGenerator.ts:335-342`,由 usage statistics 门控、默认开——
  `packages/core/src/config/config.ts:1112`);UUID 存在 `~/.gemini/installation_id`
  (`packages/core/src/config/storage.ts:123-124`、`packages/core/src/utils/installationManager.ts:14-30`)。
  对 0.72.0 的实抓在 `generateContent` + `streamGenerateContent` 上确认了该头,且两个进程同一
  UUID;未发送任何 session id。落地缝:`--session <id>`(用户自定)+ `GEMINI_CLI_CUSTOM_HEADERS`。
- **kimi:** 内部 id 只用于 `--session` resume;`packages/core/src/llm/requester.ts` 无任何会话
  信号。线上头完全配置驱动:`mergeHeaders(endpoint?.headers, credential?.headers)`
  (`packages/core/src/llm/endpoint.ts:86`)——该配置就是落地缝。
- **hermes:** `session_id` 在运行时 context 字段里(`providers/auxiliary_client.py:3037`——仓库根
  目录就是 `providers/`,没有 `agent/` 前缀);`providers/codex_headers.py` 是官方后端的账号/CF 头,
  不是会话身份。`/models` 目录探测带 UA `hermes-cli/<version>`(`providers/base.py:62-74,655`);
  `model.default_headers` 用户配置合并进 client 头,`request_headers()` 是默认空的逐请求归因
  钩子(`providers/base.py`)——无内建会话身份。
- **aider:** 只有机器分析 uuid(`aider/models.py`);Copilot token 交换头(`Editor-Version`/
  `Copilot-Integration-Id`,`aider/models.py:934-970`)只走 GitHub API,从不上 LLM wire;
  `aider/scrape.py:11` 的 UA 只用于网页抓取。落地缝是 `--model-settings-file` 的
  `extra_params.extra_headers`。

### iflow(闭源 bundle——0.5.19 实测)

- **线上:** 实抓 `POST /chat/completions` 头:`session-id`(`session-<uuidv4>`)、
  `conversation-id`、`user-agent: iFlow-Cli`、`authorization`、`x-iflow-signature`、
  `x-iflow-timestamp`、`traceparent`(每请求换新)。内部 whale-wave 主机上体里另带
  `extend_fields.sessionId`;aone 认证模式下还发 `X-Client-Type`/`X-Client-Version`。
- **签名:** `x-iflow-signature = HMAC-SHA256(apiKey, "UA:session-id:timestamp")`(hex)——
  把 session id 绑到账号 key 和时间;未设 apiKey 时不发。
- **铸造/复用:** `generateSessionId()` = `session-${crypto.randomUUID()}`;`--resume <id>` 收养
  该 id,`--continue` 重新收养项目最近会话(store 在 `~/.iflow`,每项目最多 100 个会话)。
  实测:两个 `-c` 进程带同一 `session-id`;非交互模式下 `conversation-id` per-process 随机,
  两次运行之间会变。
- **安装 id:** `~/.iflow/installation_id`(randomUUID 文件)存在,但只进遥测事件
  (`client_install_id`)和分析信标——从不上模型请求头。
- **区分:** 共享同一 `session-id` 的多路流量,线上没有任何区分信号。

### workbuddy(闭源——引自 bili 文档)

WorkBuddy Desktop 是内嵌 CodeBuddy Code CLI fork 的 Electron 壳;每个会话都是该 CLI。它盖与
codebuddy 同款的 `X-Conversation-ID`(= transcript 文件名,跨重启稳定,2.181.0 实测),另加
`X-User-Id`(SSO 用户 id)与 SSO bearer,经 `/bili/` 转发原样通过。子代理经 codebuddy 的
`setupSubAgentSession` 拿独立会话。bili 已接线(`src/identity-codebuddy.ts`;识别并入
conversation-id 层——#7456)。配置缝:`bili plugin install workbuddy` 写
`~/.workbuddy/settings.json`(base-URL 包装 + `autoCompactEnabled:false`)。

### 闭源组(引自 `client-session-ids.md`,版本以该文档为准)

- **copilot 1.0.114:** 模型线上 `X-Agent-Task-Id` / `X-Parent-Agent-Id`——bili 消费
  `x-agent-task-id`(roster,567a54f47),每个 task 各自成会话;拆分不需要 parent id。
- **codebuddy 2.181.0:** `X-Conversation-ID` = transcript 文件名;跨重启持久;子代理独立会话。
- **mcode 0.7.9:** `X-Mavis-Session-Id`(`mvs_`);子代理骑全新子 id。
- **qoder 1.1.95:** 侧任务带 `metadata.task_id`/`business_type`/`sub_task`;普通子代理线上不可
  区分(只有新 `X-Request-Set-Id`)。
- **kiro 3.5.0:** `metadata.kiro.conversation_id` 已接线(`src/kiro.ts:84`,42ca54f54);
  `agent_continuation_id`/`root_conversation_id`/`agent_mode` 的子代理拆分仍待一次 live capture。
- **trae / amp / antigravity:** 无可用线上身份记录(`identity-channels.md` closure memo;
  amp: 外部无可得产物;trae 按匿名 prefix-affinity 客户处理,#309)。iflow 与 workbuddy——
  此前被一并归入此条——实际发送会话级身份(各自单独小节)。

## 4. 横切规律

### 4.1 三种载体

1. **专用头**——多数派:`x-opencode-session-id`、`X-Claude-Code-Session-Id`、
   `x-deepseek-harness-session-id`、`x-session-id`(zcode)、`agent-session-id`(goose)、
   `X-Conversation-ID`(codebuddy)、`X-Mavis-Session-Id`(mcode)、`session-id`/`thread-id`
   (codex)。bili 的 roster(`src/session-id.ts:103`)就是围绕这些排序的。
2. **请求体字段**——`prompt_cache_key`(pi、omp、goose、jcode、codex)、`thread_id`(zed)、
   `metadata.task_id`/`metadata.kiro.*`(qoder、kiro)。这些藏在载荷里,要看 body 而不是只 peek 头。
3. **仅本地(会话级)**——gemini-cli、kimi、hermes、aider:网络上没有任何会话级信号;要盖戳
   只能靠用户主动选择配置缝。(gemini-cli 仍会上行一个安装级 id——§2.3——它标识的是客户端,
   不是会话。)

### 4.2 复用语义——四类

- **会话内稳定,resume 重新收养**(常态):pi、opencode、codex、claude、dsh、omp、zcode、goose、
  codebuddy、workbuddy、mcode、qoder、kiro、iflow(`--continue`/`--resume`,实测)。
- **继承/亲和**:opencode(子代理 → 父,fork → fork 源)、omp fork(继承父 key)。线上 id 此时
  表示「谱系」而非「会话」——按它做 key 会把多路流量并在一起。
- **隔离调用每次换新**:pi 压缩(uuidv7 + `cacheRetention:"none"`)、codex WS 回退。隔离是刻意
  的:避免污染主会话的缓存。
- **进程级**:jcode(`pid-time-counter`)、dsh(`session-<n>` 计数器是进程内的)、kimi env 盖戳。
  不全局唯一;跨进程可能撞。

### 4.3 区分机制——三族

1. **线上显式类别信号**(接收方无需猜就能拆):claude agent-id 对 + request-class;zcode
   session-type/query-source;codex 线程树 + `x-openai-subagent`;qoder 侧任务 `task_id`;grok
   turn-idx;copilot task/parent id(`x-agent-task-id` 已消费);dsh `x-deepseek-harness-compact`。
2. **每路流量独立 id**:opencode 子代理(自身 id + 父头);mcode 子会话;codebuddy 子代理会话。
3. **什么都没有——必须服务端派生**:claude <2.1.330(或 gateway-hint 关闭)的子代理、omp fork
   兄弟、zcode memory worker、qoder 普通子代理。bili 用 `src/session-resolve.ts` 的内容/人格路径
   和 `src/session-id.ts` 的逐家派生覆盖它们——这正解释了 owner 裁定为什么把 *identity* 留给
   客户端盖戳、把 *purpose* 留在服务端派生。

### 4.4 版本漂移

闭源客户端变得很快,信号在版本间出现/消失(claude request-class 2.1.247→2.1.330;mcode 0.7.9
修正了子代理行为;copilot 新加 task 头;zcode 重命名归因头)。对闭源 host 的任何接线决策都必须
记录验证时的版本——`client-session-ids.md` 钉版本就是这个原因;本文对开源家钉 commit。

## 5. 对 bili 的含义

- `src/session-id.ts` 的 roster 已经消费了本调研发现的信号;本文没有推翻 2026-11-22 owner 裁定
  (identity 逐字信任,purpose 服务端派生)的任何结论。
- 本调研确认的已知缺口(2026-12-05 对照 master 修正状态):copilot `x-agent-task-id`、zed
  `thread_id`、kiro `conversation_id` 均已接线(567a54f47、241aa17fc、42ca54f54——本文早前一版
  沿用了 `client-session-ids.md` 里未随这些提交更新的过时行,说不未消费)。仍开放的:kiro 子代理
  拆分(需一次 live capture)与 `identity-channels.md` 的 closure-memo 客户端;omp fork 兄弟与
  claude <2.1.330 子代理属于服务端派生场景,是设计使然而非 bug。
- 审计新 host 或版本升级时,用同一方法:按 AGENTS.md 表克隆官方源,grep
  header-set/prompt-cache/metadata 缝,把 file:line + 版本记在这里或 `client-session-ids.md`——
  永远不许猜。对仓库缺失或过时的闭源 bundle(gemini-cli、iflow),用假 key + 隔离 `HOME` 把
  bundle 对回环抓取服务器 headless 跑一遍——gemini-cli 的安装级头和 iflow 的 `session-id`+签名
  就是这样抓到的,仓库文本里没有;并且「没有 session id」绝不能记成「没有任何身份」,除非做过
  同样的核查。

## 6. 相关文档

- [`client-session-ids.md`](client-session-ids.md) —— 运行期 roster:bili 信任/派生/盖戳什么。
- [`identity-channels.md`](identity-channels.zh-CN.md) —— message-id 采集接线与 closure memo。
- [`session-identity-resolution.md`](session-identity-resolution.zh-CN.md) —— 同 id 不同会话的裁决。
- [`msgid-infrastructure.md`](msgid-infrastructure.zh-CN.md) —— 完整 session+message id 地图(KDD #17/#18)。
- AGENTS.md §1 —— Supported Hosts 表(权威源列表)。