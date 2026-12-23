# 技术细节

README 三种使用方式背后的机制级说明。README 里每种方式只保留简洁的用法;「它到底怎么工作」的内容都放在这里,而不是夹在三种方式中间。

## 被拒请求的 token 计量

上下文溢出恢复分别处理上游窗口上限、被拒请求的总量、输入消息量和回复预留量。解析器同时识别 OpenAI/DeepSeek 的括号句式（`requested N tokens (M in the messages, C in the completion)`）及 SGLang/LiteLLM 的冒号句式（`requested a total of N tokens: M tokens from the input messages and C tokens for the completion`）。明确的输入计数进入现有校准环；回复计数触发现有的输出余量预留。只有窗口上限或拆分不完整的错误不会产生虚构计量。插件模式与代理模式共用该解析，不改写声明的模型窗口。

当 400/413 给出完整且一致的 token 计数，并且输入本身能放进窗口时，中继可以按实测剩余空间缩减回复额度，并用同一份输入重试一次。中继会核对报告的回复预留量与实际请求字段，并为显式思考预算保留空间。重新折叠后的请求也可以按同样规则恢复。配置了出站改写的请求继续走现有的重新折叠流程，因为改写可能让两次发送的输入不同。

## 来源短视图之后的 fork 恢复

fork 继承依据子会话重放内容判断保留的压缩块，不直接沿用来源上一次请求的 `active` 标记。来源的一次短请求可能暂时停用某个块，而子会话重放时包含它覆盖的完整原文。完整存在的保留块独立复制并激活；明确解压的块、被高层块消费的子块及跨越 fork 边界的块不会独立激活。被继承高层块的子块作为非活动记录随行。规划和继承均不修改来源会话。

## 原生插件生命周期(方式 1)

插件加载时**自拉起自己的代理**(已有健康实例则直接复用 —— 父进程 pid 看门狗在客户端退出时收掉它),把模型流量改写到 `<proxy>/bili/<上游URL>`,把 `compress` / `decompress` / `acp_status` 注册为客户端原生工具(plugin 模式),并把 `/acp` 面板绑定到当前会话。插件还会把客户端**自己的模型配置**上报给代理(runtime-info 协议,#955),压缩预算用真实窗口而不是注册表猜测。退出开关:`BILI_NATIVE_PI=0`、`BILI_NATIVE_OMP=0`、`BILI_NATIVE_OPENCODE=0`、`BILI_NATIVE_DSH=0`、`BILI_NATIVE_KIMI=0`、`BILI_NATIVE_HERMES=0`、`BILI_NATIVE_ZCODE=0`。

## 代理复用与附着门禁(#1225、#1335、#1232、#1660)

原生 hook 可以附着到已在运行的代理而不自己拉起 —— 仅当通过下面的生命周期门禁。复用基于身份(#1225):只有当既有代理运行的是**同一份代码**(入口脚本 sha256,记录在实例文件里)、**lane 兼容**(每个启动器声明其客户端 lane,两个*不同声明的* lane 永不共享;未声明 lane 的实例是手工拉起的用户主权区守护进程,在该轴上通配)、**且通过生命周期门禁**(见下:armed 父进程 pid 看门狗 `watchdog.armed == true`,即由带父 pid 的启动器拉起、随最后一个附着会话消亡;**或**属用户主权区实例 —— 无 lane、无 launch token —— 按定义豁免,#1660)时才附着。#1225 之前写入的实例没有代码指纹,因此永不附着:重建或更新后的安装下次启动总会拉起新代理,修复立即生效而不是静默服务旧代码。

| 监听者 | 附着? | 原因 |
|---|---|---|
| 本会话拉起的代理 | ✅ | 出生即 armed |
| 其他会话的 armed 共享代理(watcher 集,#1186) | ✅ | 共享本就是设计 |
| 手工 `bili start` 常驻守护进程(用户主权区,#1660) | 🔶 视情况 | **用户主权区**实例(无 lane、无 launch token):一台**已武装**的(受管共享代理,#1225)会被任何兼容 client lane 搭车;一台**未武装**的手动守护在默认(`attachPolicy: own-lane`,#2877)下**不会**被 lane 型 hook 搭车 —— 它自行派生。仅在 `attachPolicy: global-fallback`(pre-#2877)或 `attachExternal=1` 下被搭。无论哪种,寿命与版本由你自己负责 |
| 未武装的 **lane 型**代理(崩溃会话孤儿;pre-#1330 不可验证) | ❌ 大声拒绝 | 生命周期漂移症状(#1335):搭乘等于静默复用无人管理的代理 |

hook 附着前先探测候选者的 `/__bili/health`:armed → 附着并注册 watcher(现状不变);一台**已武装的用户主权区**候选无论 lane 亲和策略都附着(受管共享代理,#1225);一台**未武装的用户主权区**(手动)候选仅在 `attachPolicy: global-fallback`(pre-#2877)或 `attachExternal=1` 下附着 —— 默认(`own-lane`)lane 型 hook 自行派生(#2877);未武装的 **lane 型**候选(崩溃会话孤儿,或 pre-#1330 构建根本不报 `watchdog` 字段 —— 不可验证,按 unarmed 处理)被**大声拒绝**,本会话在自管端口区自拉起代理(基准口 `18787` 或该 lane 粘性漂移记录;出生即 armed、随最后一个会话消亡,#1186 watcher 语义)。版本偏斜仍被修住:代码指纹检查先行,重建/更新后的安装即使经用户主权区豁免也永不搭乘陈旧守护进程。代价:无可附着实例时每会话多一个短命代理进程(会话状态在磁盘上共享,压缩连续性不受影响);多实例告警(#394)相应变多。**逃生舱:** 配置文件 `"native": { "attachExternal": true }` 或 `BILI_NATIVE_ATTACH_EXTERNAL=1` 把附着扩展到 *lane 型*监听者(无论看门狗状态,含 pre-#1330 构建)—— 那些守护进程的寿命与版本由你自己负责;**仅附着(#8002):** 完全找不到可附着实例时,车道降级为直连(不压缩)并持续重试附着 —— 绝不自行派生会话代理(在没有真实子进程的宿主上,例如 iOS dsh 运行时,shim 的模拟 stdin 写入会在其自身流内部异步抛出异常并杀死宿主引擎);默认(未设置)行为不变;`attachExternal` 只管辖 **lane 型**守护的*生命周期门禁*(它并不开/关对 user-zone 的附着 —— 那个轴是 `attachPolicy`);`attachUrl`(env `BILI_MCP_PROXY` / `--origin`)钉住显式目标 origin。kimi/dsh 的显式用户指定附着(`BILLION_CONTEXT_ATTACH` / 预置 `BILLION_CONTEXT_PROXY`)完全不经过发现路径,构造上豁免。

附着发现在**所有**存活实例间是 lane 感知的(#1232):启动器探测实例注册表里的每一条存活记录,而不只是单个实例文件(last-writer-wins —— 并发多客户端下它可能指向别的客户端的代理),并对每个候选应用上面的门禁。兼容候选中,lane 与启动器自身声明一致的最新实例胜出;未声明 lane 的实例(用户主权区守护进程)在 lane 轴上通配,且门禁默认豁免(#1660)。`another bili instance is running` 告警(#394)也是 lane 感知的:同 lane 或无 lane 共存时触发,两个*不同声明* lane 之间保持沉默(它们的会话文件互不相交)。

**复用的代理保留自己的进程内 resolver 状态(#5222)。** 附着/复用把会话交给一个*长命*进程;OS 级网络变化(WSL/VPN 切换、MagicDNS 接管)之后,该进程的 libuv 线程池 —— `dns.lookup` 与 undici 默认连接器在出站连接上共用的那个 —— 可能卡死(wedge),导致池内每次 lookup 都超时,而同机其他进程解析正常。重启*宿主*(如 DSH web)并不会刷新它:实例注册表会静默地重新收养同一个 pid。补救:重启 PROXY 进程(kill `~/.local/state/billion-context/instances/` 里记录的 pid),或让出站走上游代理(`-F` / `BILI_UPSTREAM_PROXY`,它完全跳过本地 DNS 准入)。自 #5222 起隧道准入也自我防御:当主池 lookup 耗尽重试时,在 `unresolvable` 判决前,会在一个全新的 worker 线程池上跑**一次**探测,于是卡死的代理不再误拒健康目的地(经 worker 结果放行,并打一条响亮的 warn 日志提示操作员重启代理以完全恢复 —— 在此之前出站连接仍共享卡死的池)。Phase 2(owner 决定 2026-10-31:只检测+表面化,绝不自我重启)增加一个由准入 MAIN 池结果喂给的持续卡死检测器(worker 探测缓解准入但不修复池):只有 THROW 的 lookup 才算失败(权威的空应答证明 resolver 可达),门禁 —— 至少两个不同 host 现在每次 lookup 都持续失败 ≥5 分钟(`src/resolver-wedge.ts` 的 `WEDGE_MIN_HOSTS` / `WEDGE_SUSTAIN_MS`;tracker 按 FIFO 上限 256 个用户给定 host)—— 无论本进程是否曾解析过它们:一个**天生卡死**的进程(首次启动前就被 DNS 接管,或直连出站在结构上不可能的主机)从不记录绿色,所以旧「必须先解析成功过」的门禁恰恰在它存在的场景里让告警保持沉默(#7747);从未解析过的 host 在 wire 上 + 告警/横幅/逐请求消息里被标记为 `coldStartHosts`,这样建议让出站走代理,而不是承诺一次无济于事的重启 —— 驱动 web 面板横幅、`/__bili/status` + `/__bili/overview` 上的附加 `resolverWedge` 字段(健康时为 null)、一条 `acp_status` 告警行,以及事件持续期间每 10 分钟重记一条 warn 日志;进程行为不变。

## 共享 state 目录与多实例安全边界(#394、#1724)

同一台 host 上的每个 bili 实例读写的是**同一组** per-host 存储:XDG data 目录(`~/.local/share/billion-context/` —— 会话记录、CCR content-store、prefix-affinity)加 state 目录(`~/.local/state/billion-context/` —— 日志、实例注册表)。控制面是 lane 感知的(#1232:附着发现与 #394 共存告警都尊重已声明 lane),但**数据面没有分区** —— 既无按会话的属主,也无按 lane 的磁盘隔离。由此带来两个后果:

- **跨实例会话可见。** 每个实例的 Web UI(`__bili/sessions` list / detail / logs)都会重新扫描整个共享存储,因此任何经回环可达的实例都能枚举并读取*任意*会话 —— 原始报文、content-store 载荷、压缩块 —— 无论它由该 host 上哪个其他实例/lane 创建。
- **重启 drain 竞态。** 重启时新进程在旧进程完成 flush 之前就 hydrate 了存储,last-writer-wins 可能丢掉旧进程的最终写入:tail 更新丢失,以及 provider 前缀缓存击穿(出站 body 与 provider 已缓存的前缀分叉)。#1724 的缓解措施:#405 快照计数器守卫(拒绝陈旧会话写入)、prefix-affinity union-on-write 守卫(#1737:一个实例的 flush 永不覆盖兄弟 chain)、自重启顺序修复(#1742:durable state 在替换进程 spawn 之前落盘)。host 驱动的重启(dsh 等,#991)仍依赖这些数据层守卫,因为其 kill/spawn 顺序不受 bili 控制。

**安全边界:** 共享 state 面目前**仅**由管理端点的回环门禁(非回环源地址被拒绝)+ 用户 home 树下这些目录的文件系统权限保护(两个目录都在 $HOME 下)—— 没有按会话的鉴权。对**单用户 host** 这已足够。对**多用户 host** 则不够:任何能触达代理回环端口的本地账户都能读取所有用户的所有会话。这类 host 必须给这组 per-host 存储分区(按用户/按 lane 子目录)—— 即 #1724 指出的根因修复(direction #1),目前仍作为架构决策开放;Web UI scoping(#1724 direction #4)能减少跨实例浏览,但不改变这一边界。

## Runtime-info 协议(#955)

原生插件就在客户端进程里,因此能读到客户端自己将要使用的模型配置。它通过两个通道把真相推给代理,代理在上下文窗口解析链里优先采用它而不是 models.dev 注册表/内置表:

| 通道 | 时机 | 字段 |
|---|---|---|
| 逐请求头(门控在 `x-bili-plugin`) | 每次模型请求 | `x-bili-plugin-context-window`、`x-bili-plugin-max-output`、`x-bili-plugin-model` |
| `POST /__bili/plugin/runtime-info`(回环地址) | 插件自举 + 任一上报字段变更 | `{agent, model, contextWindow?, maxOutput?, baseURL?, conversationId?, source}` |

窗口解析顺序:`anthropic-beta` 协商 > 逐请求 plugin 头 > runtime-info > launcher 环境变量 > 路由配置 > models.dev 注册表 > 内置表。runtime-info 这一步:带 `x-bili-plugin` 头的请求读**按 agent 的条目**(agent+model 必须匹配);不带该头的请求解析以 `conversationId` 记录的**会话级条目**,键与会话绑定的同一会话信号一致(客户端会话头、自定义 session 头或请求体的 `prompt_cache_key`)—— 无论哪种,model 都必须匹配(#1531:omp 打 `prompt_cache_key` 但不打 plugin 头,且主/子代理会话共用 agent 名却跑不同模型)。上报的 `maxOutput` 仅在请求体自带输出预算缺席时兜底。现有实现:`src/agent/pi.ts`(覆盖 pi 与 omp)、`src/agent/opencode-native.ts`(v1)、`src/agent/opencode-v2.ts`、`src/agent/dsh-native.ts`、`src/kimi/native-mcp.ts`(仅自举时上报 —— kimi 的 provider `custom_headers` 是静态的,逐请求头会在模型切换后过期)、`hermes-plugin/__init__.py`(Python 插件:经 `llm_request` 中间件打逐请求头,`pre_api_request` hook 捕获最大输出与宿主 per-model 上下文窗口 —— 窗口读自 hermes 自己的 `HERMES_HOME/context_length_cache.yaml`,任何缺失/歧义 fail-open(#3261))—— 其他客户端接入请遵循同一协议。

**omp:当 OMP 的 Cowork 传输接管出口时,不打 `prompt_cache_key`(#2583/#3556)。**native omp 模式下,打上的 `prompt_cache_key` 是唯一的逐请求会话信号,其唯一消费者是 bili 自己的 fetch 层拦截器(把模型 URL 改写成 `<proxy>/bili/<url>` 并在转发前剥掉该字段)。较新的 OMP 构建带有 "Cowork 传输"(2026-07-30 引入,can1357/oh-my-pi `642892ae`;代理处理 `e22a5ff2`):默认 `anthropic`/`anthropic-messages` 请求经 node:https **直发** —— 除非显式代理环境变量(`PI_PROXY` / `PI_PROXY_ANTHROPIC`)把它们推回 Bun 的 fetch,否则根本不经过 `globalThis.fetch`。自 #3556 起,`bili omp` 启动器自行关闭了这一缺口:除非用户已设置 `PI_PROXY` / `PI_PROXY_ANTHROPIC`,否则它会导出 `PI_PROXY_ANTHROPIC=<proxy origin>`,因此在默认启动器通道上,Cowork 走可压缩通道(打上的 key 由代理消费并剥离),而非直发。打戳放弃同时门控 cert-MITM 通道 —— #3556 把它提到了目的地路由检查之上,嵌套放置会完全跳过它。在那条路径上打戳会让字段原样进入 Anthropic 严格 schema(HTTP 400 `prompt_cache_key: Extra inputs are not permitted`)。打戳闸门(`src/agent/pi.ts` 的 `stampPromptCacheKey` → `ompCoworkTransportBypassesFetch`)镜像 OMP 自己的按模型出口选择:证明直发时不打戳,并每进程每模型警告一次。后果:这些直发请求不经压缩、对代理匿名(身份/面板/账单退化 —— 与 #1403 同一取舍);其余 lane(launcher `/bili/` 改写、MITM 白名单、其他 provider/api、配置了代理的宿主)不受影响。已知残留:`NO_PROXY`/`no_proxy` 规则命中模型 host 时,即使设置了 `PI_PROXY` / `PI_PROXY_ANTHROPIC`,OMP 的代理处理也会被静默 —— 请求直发但已打戳(同类 400);这类 host 应从 `NO_PROXY` 中移除而非依赖打戳闸门。反向不对称是 fail-safe 的:OMP 的按形状 fetch 回退(Request 对象入参、非 record headers、不支持的 body)即使没有任何代理环境变量也会走回 `globalThis.fetch`,那里放弃打戳只退化身份、不会硬失败。完整覆盖需要宿主侧变更(Cowork 出口改走 `globalThis.fetch`)—— 作为边界注记记录在 #2583。

launcher 环境变量这档覆盖纯代理客户端(无进程内插件):`bili <client>` 启动时读客户端自己的模型配置(codex 的 `model_context_window` / `model_max_output_tokens`,pi / omp 的 `contextWindow` / `maxTokens`,opencode 的 `limit.context` / `limit.output`,codebuddy 的 `maxInputTokens` / `maxOutputTokens`),经 `BILI_LAUNCHER_MODEL_WINDOWS` / `BILI_LAUNCHER_MODEL_MAX_OUTPUTS` 交给代理(#971)。插件上报 —— 若存在 —— 永远优先于它。

首次模型请求之前会话尚不存在,`/acp` 面板会探测 `GET /__bili/plugin/status?conversationId=<agent>&fallback=latest`,代理从 runtime-info 表应答(`phase: "pre-first-request"`)而不是返回 404 —— 上报的配置立即可见,流量落地后由真实会话接管。

## Claude 原生姿态(#964)

Claude Code 没有进程内扩展点,所以 `bili plugin install claude` 往 `~/.claude/settings.json` 写一个受管块(env `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/bili/<upstream>`、`DISABLE_AUTO_COMPACT=1`、`SessionStart` hook),外加同样的用户级 MCP shell。hook 在首个模型请求前触发,端口解析与所有 lane 一致(#1660):显式钉死(`BILI_CLAUDE_NATIVE_PORT` > config `claude.nativePort`)→ 该确切端口**严格端口**启动(占用者被大声拒绝,#964 保留);否则骑自管区 —— 该 lane 粘性记录优先,否则基准口 `18787` —— 非严格,子进程 EADDRINUSE +1 阶梯解决碰撞,落定端口粘性记录。阶梯有一个例外(#1723):lane 端口的持有者是**不同构建**的同 lane 实例(升级重启重叠——旧版本还在排水)时,子进程等它释放(最多 5 秒)后复用*同一*端口,而不是漂移;持有者永不退出则等待预算耗尽,照旧走 +1 阶梯。代理就绪后 hook 每会话把受管 `ANTHROPIC_BASE_URL` 重钉到存活 origin(`repinClaudeManagedBaseUrl`),跳口后下次启动自愈,烘进 URL 永不与运行中代理失步。上游覆盖:`BILI_CLAUDE_UPSTREAM`(或既有 `claude.anthropicBaseUrl`)。install 不再持久化 `claude.nativePort`。`BILI_NATIVE_CLAUDE=0` 退出 —— hook 改为在同一解析端口上拉起 **passthrough** 代理(原样转发、关闭压缩)。块是纯 JSON merge/strip:外部键从不触碰,`bili plugin remove claude` 精确还原。装有原生块的机器上 `bili claude` 仍可用 —— 它用自身代理覆盖静态 URL,hook 保持休眠。

## 注入优先级 —— 能不写文件就不写(#535)

bili 永不拥有用户数据:每个被启动的客户端都跑在**真实 home** 上,运行期写入落在用户预期的位置。把客户端指向代理时,启动器按优先级选择——**优先 env 变量**(hermes/dsh/codex 的代理/CA env;pi/omp 的 `BILI_PROVIDER_REWRITES` URL 清单,由扩展加载时经 `registerProvider` 消费),其次 **CLI 参数或扩展 API**(codex `-c key=value`、opencode 插件),最后才是**生成文件**——目前仅剩 opencode 的临时 `opencode.json`(退出即删)和 dsh 的回环例外:dsh 的 fetch 栈对回环目标无条件绕过代理 env,所以本地上游保留持久 `~/.dsh-bili` overlay 改写,直到 dsh 提供 settings-path env 或上游支持回环 opt-out。旧版本创建的 overlay 目录原地保留,绝不合并回真实 home。

## 两种压缩模式 —— 谁执行 `compress`

代理有两种工作模式,**模式决定谁来执行 `compress`,进而决定摘要以什么形式("载体")到达模型**。这一区分是 #377 的根源。

| | **启动器 / 插件模式**(`bili pi`、`bili codex`、…) | **代理模式**(普通客户端 → `/bili/`) |
|---|---|---|
| 客户端 | 带 bili 扩展的 ACP 原生 agent(pi/omp) | 任意 OpenAI/Anthropic 客户端,无扩展 |
| 谁执行 `compress` | **agent**(pi 在本地执行) | **代理**(服务端压缩循环) |
| 重发历史里有 `compress` 工具调用吗? | 有 —— agent 自己对话的一部分 | 没有 —— 临时性的代理循环流量 |
| 预检块(没有工具调用时)? | 最后防线 —— agent 通常靠自己的 `compress` 调用压缩,但仅输入就超窗时 `src/preflight.ts` 仍会触发(两种模式都如此,#470) | 有 —— `src/preflight.ts` 在客户端背后压缩 |
| **线上摘要载体** | **`compress` 工具调用本身** | **一条 `acp_summary` user 消息** |
| 线上的 system 消息 | 恒为 1 条(客户端 + prompt) | 恒为 1 条(客户端 + prompt)—— 摘要走 user 消息 |
| SGLang「单 system」400(#377) | 不可能发生 | 不可能发生(摘要是 user 消息,不是 system) |
| 代理注入的 `compress` 工具 | 无 —— agent 原生注册 4 个 ACP 工具 | 4 个上下文工具(启用时) |
| 代理注入的 nudge | **有** —— agent 自己没有 nudge 通道,代理侧 nudge 就是主动压缩触发器(仅预检只在硬上限才触发;#451) | 有(启用时) |

**为什么载体不同。** 插件模式下 agent 拥有压缩权:`compress` 调用 + 结果都在 agent 自己的历史里、每轮重发,所以摘要搭在工具调用上,agent 视图从不渲染内核的 `acp_summary` 兜底(`billion-context-pi` 的 `src/messages.ts` 跳过 `acp_summary_*`)。代理模式下客户端不是 ACP 原生的,由代理在服务端执行 `compress`;工具调用从不进入客户端历史,预检块则根本没有工具调用 —— 于是内核的 `acp_summary` 消息成为唯一载体。内核把它渲染为 role `system`,但严格的 OpenAI 兼容后端(SGLang)要求 index 0 处恰好一条 system 消息,所以 `systemToUser`(`src/util.ts`)把它改声为 `user` 消息,留在原锚点位置。这使头部 system 消息(前缀缓存锚点)在压缩轮之间保持字节稳定,新块不会使整段对话前缀失效。

**为什么是 `user`,而不是 `system` 或伪造的工具调用。** 流中间的 `system` 消息正是 SGLang 拒绝的东西(#377)。伪造一个 `compress` 工具调用是「更纯粹」的载体,但在代理模式下需要按 id 捏造 assistant `tool_calls` + user `tool_result` 对、在请求里声明该工具、还要处理没有真实调用的预检块 —— 远比改声一条独立笔记侵入得多。`user` 消息允许出现在对话任何位置,是同时满足 SGLang 单 system 规则与前缀缓存稳定的最小改动。接受的取舍:摘要是被折叠历史的替身,把它改声成 user 回合是一种模型能容忍的语义错位(它被明确标记为 `[Compressed conversation section]`)。

**两种模式能共存吗?**

- **同一代理实例:可以,且是设计使然。** 一个代理同时服务插件客户端与普通客户端;`pluginMode` 按请求判定(`x-bili-plugin` header)、按会话绑定(`session.metadata.pluginAgent`)。启动器复用已在跑的代理。
- **同一会话:模式是粘滞的。** 插件模式创建的会话保持插件模式(metadata 继承);普通会话只能被*升级*为插件模式 —— 当带匹配会话 id 的插件请求到来(header 优先)—— 且永不降级。实际上 plain→plugin 升级要求插件客户端的会话 id 与既有普通会话 id 相同,而这不会发生(各客户端自生成 id)。
- **跨模式块风险:仅理论存在。** 它需要同一个会话 id 跨越一次模式切换。plugin→proxy 安全(工具调用在共享历史里);proxy→plugin 可能孤立代理创建的块摘要(其工具调用不在 agent 历史里,而 agent 视图跳过 `acp_summary`)—— 但那需要上述的 id 匹配,实际不会发生。

**如何验证一次压缩真的落地了。** 执行 `compress` 后,代理以纯 assistant 文本发出确认标记(`📦 [ACP] Compressed …`)—— 但在持续上下文压力下曾观察到模型*自行写出该标记格式*却从未调用工具(#717):约 2 小时内 17 次假「压缩」,真实用量一路涨到 89%。因此转录中可见的标记行不是持久化的证明 —— 先以 `acp_status`(块数增加、可压缩区间起点前移)核实再采信。作为兜底,代理会剥离模型自行发出的任何形似标记的行并记 `[marker-echo]` 警告,nudge 与注入提示也都明确声明标记只由代理发出。

## `/bili/` 通道可直接寻址 —— 宿主钩子漏掉时的兜底(#5907)

原生车道的接管靠的是在宿主进程里 patch `globalThis.fetch`,把模型 URL 改写成 `{代理}/bili/{原始URL}`。这个 patch 只覆盖一件事:走*当前*全局 fetch 的调用。在插件装上前就捕获了 fetch 引用的模型客户端、非 fetch 传输(undici dispatcher、裸 http、WebSocket)、或把轮次跑在另一个 JS realm / 进程里的客户端,会完全绕过这个 patch —— 而且这种绕过**按构造就是不可见的**:请求根本没到代理,bili.log 里那一轮什么都没有(没有会话、没有转发、没有门禁拒绝)。第三方*赋值式*顶替是另一回事,**并不静默**:自 #1158 起,受保护的 accessor 会记录每一次外部安装并把它重新接成下游(超过 16 次后只限日志,路由权永不离手)。若宿主属性不可配置、或设了 `BILI_RECLAIM_FETCH_PATCH=0`,则退化为经典直装 —— 该姿态现在会记一条一次性警告,点明风险与 `/bili/` 兜底(#5907)。

由于 `/bili/{绝对上游URL}` 只是一个 URL 前缀,任何你能控制 baseURL 的客户端都可以直连使用,不依赖钩子。把 provider 的 `baseURL` 指向 `http://<代理主机>:<端口>/bili/<上游基址>` 是远程 agent 的受支持形态(configuration.md 的 `host` 节),也是某条车道的钩子确实漏轮时的推荐兜底:压缩、计费、门禁拒绝与日志全部照常生效,因为它就是钩子改写到的同一条通道。注意:直连客户端不带插件归因头,其会话落入匿名(`pfa-*`)链,按窗口解析阶梯定窗 —— 与其它无归因流量一致(#5907)。

## Responses 原生链式不支持 —— 历史必须重放(#1954)

Responses-wire 适配器(`src/server.ts` 的 `prepareResponses`、`src/loop/adapter-responses.ts` 的 `buildRequest`)是一个**无状态重放压缩器**:它把 `parsed.input` 当作*完整*对话,压缩它,然后在 `ACP_KEEP_RESPONSE_ID=1` 之外丢弃 `previous_response_id`。它不保存任何 response 谱系存储,因此**无法物化原生链式续传所引用的历史**。

OpenAI 的原生链式(`store:true` + `previous_response_id`,服务端持有历史)与 bili 的客户端重放模型是互斥的范式。一个仅增量的续传(只有新轮次 + `previous_response_id`,无完整重放)因此到达上游时**既没有引用也没有被引用的轮次** —— 之前的上下文在上游被静默丢失,而请求仍返回 200。这就是 #1954 背后的机制。

**本 PR 交付什么(方案 A —— 仅可见性)。** 当一个非空 `previous_response_id` 被剥离时,两条路径现在都会发一条 `warn`,点名该 id 并说明后果。触发条件只看 id **本身**,不看显式 `store:true`,因为 Responses 默认存储 response —— 省略 `store` 仍让被引用的 response 在上游可解析,所以按 `store` 判断会漏掉常见情形。方案 A 不改任何转发字节、也不关闭任何东西:增量请求仍丢失历史、仍返回 200。它只是让这种丢失不再静默。

**是观察,不是证明。** 当前构建/测试显示 codex 发 `store:false` 且从不设置 `previous_response_id`,所以这对 codex *今天*是 no-op。这是来自既有 E2E + 流量的观察,不是「没有任何客户端会链式」的证明 —— E2E 不覆盖增量链式形态。codex 是 OpenAI 自家 CLI,对着一个原生支持链式的 Responses API,所以未来版本为省 token 切换到原生续传是合理演化;在那之前这仍是一个潜在高严重度缺口。

**链式客户端今天的安全选项:** 重发完整输入/输出历史(bili 照常压缩/转发),或设 `ACP_KEEP_RESPONSE_ID=1` 保留该 id —— 但在 KEEP 下被引用的历史住在服务端,bili 的压缩/前缀缓存核算看不到它。真正的修复(压缩前物化谱系)作为 feature #1973 跟踪。官方迁移指南:https://developers.openai.com/api/docs/guides/migrate-to-responses

## 单写者:哪份拷贝归谁管(#991)

一台机器上每一份 bili 存在物恰好有**一个写者** —— 装它的那个东西负责更新它,其他任何东西都不就地覆盖那份拷贝:

| Lane | 拷贝住在哪里 | 由谁更新 |
|------|---------------|------------|
| 全局 `bili` | npm global(`npm i -g billion-context`) | `bili update` / 后台自动更新 |
| **pi** | pi 的包管理器(npm 形态) | **`pi update`** —— bili 从不覆盖 |
| **opencode** | opencode 的插件目录 | **opencode 的插件管理器** —— bili 从不覆盖 |
| **dsh** | 每个 profile 的 pnpm store | 周期性检查按 profile 重跑 dsh 插件通道 —— 由全局 bili 自更新驱动,**或在全局没跑时由 profile 拷贝自己的代理驱动**(dsh 市场安装,#1196);手动:`dsh plugin add billion-context@latest`。pnpm 硬链接 store 绝不可就地覆盖拷贝 |
| omp / claude / codex / kimi / zcode | 无拷贝 —— 条目指向全局 bili 安装 | 随全局拷贝一起更新 |
| **hermes** | `~/.hermes/plugins/billion-context/`(拷贝文件 + 指向全局 dist 的 `bili.json` sidecar) | **`bili plugin update hermes`** 重新拷文件;sidecar 跟随全局安装 |

这在代码里强制,不只是约定:自更新器(`src/update.ts` → `hostManagedInstall`)识别 pnpm 虚拟 store(`.pnpm`)或宿主 agent 树(pi / opencode / dsh / kimi / omp home)下的安装目录并**跳过**它们;`installViaTarball` 从结构上拒绝它们,直接调用方也无法损坏 store。混用*命令*没问题(`dsh plugin add` ≡ `bili plugin install dsh` —— 同一通道、同一记录);混用*写者*才是守卫禁止的事。`bili plugin update [client]` 是唯一能驱动每条 lane 走各自 owner 的命令,并打印逐 lane 更新路径(`bili plugin list` 显示同样的逐 lane 通道)。

## 会话卡死自愈 —— 检测常量与补救(#2155)

三种故障形态共享 `src/session-self-heal.ts` 里的同一族检测器,每请求评估一次(prepare 之后,仅有 nudge 的主车道;旁路/侧请求车道不积累信用):

- **D2 僵尸插件车道** —— 插件已卸载(或 MCP 子进程已死)但已开着的客户端窗口仍带着插件绑定(粘滞 `metadata.pluginAgent`)。信号:连续 5 轮(`SELF_HEAL_WINDOW`)被 nudge、**无** `x-bili-plugin` 头、线上**无** bili 工具声明、**零**压缩缩减。补救:**降级为代理模式** —— 单点 `pluginMode` 翻转(`pluginAgent !== undefined && !pluginLaneDegraded(session)`)线上回注 ACP 工具、重新接管压缩 rewriter/CCR 盖章/absorb,并**保留 nudge**(工具回来了)。线上注入不可用时(`compress.injectTool=false` → `degradeAvailable=false`)退为**静默 nudge**。恢复:**活的**插件头(`pluginLaneRestore`,在 `pluginMode` 翻转**之前**调用,首个带头请求即恢复 plugin 模式 —— 恢复信号绝不能用粘滞 `pluginAgent`,否则降级一轮后即被自己清掉)。绑定保留、永不抹除。
- **D1 nudge 空转**(非插件泛化)—— 连续 5 轮被 nudge 却零缩减、零 bili 工具调用。补救:在全部四处 `willInjectNudge` 门加 `&& !nudgeSuppressed(session)`(覆盖 emergency 路径)。恢复:任一次压缩缩减或 bili 工具调用即解除——或者在 `SELF_HEAL_SUPPRESS_CAP_MS`(10 分钟)内两者皆无时,抑制到时自解并重新武装(#3004/#3008:上下文单调增长时永远产生不了恢复证据,纯证据式解除曾把建议通道锁死一个多小时而用量停在 ~75%)。重新武装是有界的:再空转完整一个 `SELF_HEAL_WINDOW`(5 轮)才会再次抑制;决策梯的 fallback 逃逸在抑制期间仍可打出一次性 legacy 建议(`consumeFallback` 重置计数)。
- **D3 网关杀摘要** —— **非流式** preflight 摘要以 HTTP 524/504(Cloudflare 类)死亡时不再原地重试(旧的 transient 重试对着死网关每次烧 ~100 秒);会话在**首次**命中即学习 `metadata.preflightStreamSummary = true` 并改用 SSE 重取摘要 —— 与手动 `compress.streamSummary` 旋钮(#2133)同一学习存储,自动武装。级联双向被尊重:任一级显式 `streamSummary: false`(global → provider → model)即操作员 opt-out —— 两条学习路径都不武装、已学习的旧标志被忽略(`PreflightDeps.streamSummaryOff`)。

可观测:`session.metadata.selfHeal = { detected, action, since }` 进 `/__bili/sessions`、web UI 挂"自愈"徽标、每次转换一行 `[self-heal]` 日志(检测+恢复)。`bili plugin remove <client>` 尽力查询活代理(instance 文件 → `GET /__bili/sessions`,2.5 秒超时,失败静默),该客户端近 **10 分钟**内有活跃会话时打印提示。

## 降级直发兜底 —— 拒绝、自愈、通告(#4516、#3304、#2924、#4079)

当某条原生车道的代理不可用时,模型流量回退到直发(`directSendOrRefuse`,`src/agent/native-intercept.ts`)。那条路径是一种降级模式,带三份契约,所有车道共享(#4516 之前无门禁车道 pi/omp/opencode-V1 一份都没有 —— 一份 106 万 token 的原始历史直接骑到了 provider 身上):

- **尺寸臂** —— 任何降级发送之前,body 用与 dsh 门禁相同的 doom 数学计价(`bodyProvablyOverWindow`):stage 1 是原始字节下限对窗口,stage 2 剥掉结构性媒体字节(#4111 方向:核心 TEXT 放得下的媒体重 body **不**拒)。门槛从不假设窗口低于 `MIN_ASSUMED_WINDOW_TOKENS`(1M,#4079 —— 声明的窗口可能偏小错);那个区间的 body 交给 preflight。缺数据(无 `x-bili-plugin-context-window` 头、body 不可读)对直发 fail OPEN —— 本地守卫绝不能因自己的无知而误拦。判决:422 `x-bili-gate: oversize-refusal-fallback`,可重试,按上游方言 wire 成形,消息点名 floor/core/window 与不可用原因(`bootstrap-failed` vs `dead` —— 后者仅当车道曾持有 origin 又失去它)。
- **自愈** —— bootstrap 失败不再意味着直发终身。每个发现无活 origin 的请求在 15 秒冷却下触发 owner 的 `respawn`(singleFlight —— 并发请求共享**一次**尝试),然后在 `state.spawnWaitMs ?? readyTimeoutMs ?? 15_000` 下等那个在途尝试:pi spawn 车道设 `SPAWN_BUDGET_MS + 10 s`,让慢冷启动(#4515)被等出来而不是在通用上限处被拒。恢复无需宿主重启。
- **通告** —— 每次进出降级状态的 TRANSITION 向 bili.log 记一行(代理恢复 / 转直发 / 拒绝),不是每请求一行;`state.lastUnavailableReason` 把 WHY 带进拒绝措辞,让用户能分清「还在启动」和「死了」。

opencode V2 resolver 车道(`createLiveOriginResolver`)保留自己的探测驱动重试;本契约覆盖它们不覆盖的纯拦截路径。面板归因上报仍是 dsh 专属(见 #4516)。

## ACP 标签回声统一整治 —— 四条不变量(#2023/#2066/#2190/#2248)

一个 PR 把三条整治腿合并(refs-run 残留 #2023、退化闭名剥离+出口审计网 #2190、emission 整段丢弃+签名思考 verbatim #2066),并统一受四条硬规则约束 —— 覆盖**所有**文本改写面(loop 适配器、插件直通、JSON strip 函数、出口审计):

1. **思考通道逐字节不动。** Anthropic `thinking`、Google `thought`、OpenAI `reasoning_content`/`reasoning`、Responses reasoning summaries 原样透传 —— 哪怕长得像标签回声。理由:reasoning 回放(DeepSeek 式)与签名校验验证的就是这些字节,任何改写都会让它们失步并卡死会话(#1960/KDD#10)。适配器侧走 `createIdentityStreamFilter`,strip 函数(`stripOpenaiChatText`、`stripResponsesText`)同样不动它们(纵深防御)。**注意:这翻转了 #1881 时代的 reasoning 回声剥离 —— 思考通道不再清洗。**
2. **模型的正文输出可以治理。** 渲染标签回声、marker 行、bili 内部文本、退化开/闭名残骸,以及(absorb 受指令时)整段工具调用 emission,只在可见文本通道剥离。
3. **模型写入文件的内容逐字节不变(#1039)。** 工具调用 arguments 无论携带什么字节都不进任何过滤器。
4. **用户发送的消息永不被改写。** 用户自己片段的逐字回声在武装清洗下也保留(#463 豁免,按请求文本匹配,不按形状)。

出口审计网(#2248)保持仅记日志:裸出口(未识别帧、解析失败)原样转发并打 `[tag-echo] raw exit` 日志,新泄漏形状可见而不改线上行为。由 `tests/unified-acp-invariants.test.ts` 钉住(8 个测试,两条 lane)。

## 缓存台账累积以覆盖率为条件(#2202)

台账对每个已发生的 fold 逐请求记账(每样本 `requestsAfter += 1`),面板把那个计数器变成 `netSaved = Σ (S − σ) × requestsAfter`。记账是一个*「本请求受益于该 fold」的主张* —— 只有当 fold 覆盖的字节真的搭在重发 wire 上时才成立。当宿主在 bili 不知情下移除它们(dsh 原生 compaction,#2193)时,旧计数器在一个被摧毁的基底上继续爬升:#2193 事件显示 netSaved 达 355M,而 1510 个被覆盖 id 已永久消失。

修复在写侧、在主张点:`reconcileFoldCoverage` 本就在每个入站 pass 上检查这一证据,所以现在还按块把存在性记入 `session.metadata["foldCoverageByBlock"]` —— 每 blockId `{p, r, t, e}`(verbatim 在场 / 经 re-anchor 回收 / 覆盖总量 / 曾在场 latch)。台账用稀疏 `LedgerFold.bid` 把每个 fold 链到它的块(在 `recordCacheFoldsFromBlocks` 设置一次,那是 eager 代理路径与 lazy 插件模式路径的唯一咽喉点),并按实测比例 `(p + r) / t` 缩放增量:

- **1** —— 全覆盖,或无可用记录 → 与 pre-#2202 计数器逐字节一致(健康会话与所有 legacy 条目);
- **f** —— 部分覆盖 → 按比例累积;
- **0** —— 证实覆盖丢失 → 累积冻结直到覆盖恢复。

`e` latch 自校准两类:一个被覆盖 id *曾被*看见在场的 fold 可验证,所以全缺席即丢失;一个 id 创建后*从未*出现过的 fold 结构上不可验证(发折叠视图而非原始原文的 view-folding 宿主),保持现状记账而非被静默归零。覆盖丢失是活算的(`e === 1 && p + r === 0`),所以恢复时无粘滞状态即恢复累积;每次翻转发一条 warn/info 日志(`foldCoverageLostLogged` 去重键)。

证据卫生镜像 #1195 守卫:侧请求形 pass(< 10 条入站消息 —— title-gen、WebSearch 细化)完全不取证据(无记录、无 backbone roll、无 drift-streak 移动、无重置),因为一个短 pass 会歪曲下一个 pass 的对齐并制造幻影全损。

面板呈现把丢失的 fold 排除在头条数字之外:web 会话视图把它们显示为独立带标签的分段(行 tooltip、overview 副行、detail 统计)—— 丢失前冻结的节省仍可见,丢失后的增长停止。

## OpenAI 聊天线路的 `prompt_cache_key`:默认处处打戳,严格上游用受控 A/B 保护(#2218/#2645/#3556)

dsh 插件道中,body-keyed 中转站能读到的身份信号只有一个:请求体的 `prompt_cache_key`(会话头 `x-bili-plugin-conversation` 是 bili 内部头、不会以原名转发;读头的中转拿的是 `x-session-id`)。两个相互冲突的群体在这里相遇:严格的直连 API 会对未知 body 字段回 400 —— 而且严格性是**同源按模型**的(#2645:同一个 NVIDIA 网关下,一个模型收这个 key,它的兄弟模型拒收);而号池(包括**远端**中转池)把这个 key 当前缀缓存路由来读,在哪里丢它都会无声地拉低那些会话的缓存命中(#1403 类的反面)。目的地形状的门控裁决不了这件事:只给回环盖章(#2649 的尝试)治好了严格 API,却让两类最大的池子群体(docker 网桥/局域网/VPS/域名池)失去亲和。最终设计 = **默认全盖章 + 实证自愈(probe-and-remember)**,在 #2649 评审中由 owner 定案:

- **打戳**(`resolveRelayAffinityPck`,`src/session-id.ts`)—— 插件道对**一切**目的地默认盖 `prompt_cache_key=<会话 id>`;客户端自带的 key 在其配对被 A/B 证实前原样透传。零配置面:无新配置字段、无环境变量、无 CLI 旗标。
- **探测**(`src/server/relay.ts`,与 #552 兼容阶梯同一 buffered-body 缝)—— 出口体带着该 key 的**第一个** 400 触发:把同一 payload 去掉 `prompt_cache_key` 后重发一次。重试成功 ⇒ 因果坐实:采用该响应,把 `origin(+model)` 记入进程内存(`src/pck-probe.ts` —— **仅内存**,重启重新探测)。重试也失败 ⇒ 不是这字段的锅:丢弃重试,把原始 400 原样转发,什么都不学 —— key 保留,下一轮再探(400 成因很多;只有 A/B 判词可以停用)。每请求至多探一次;无循环。
- **记忆效应** —— 被停用的配对在后续轮次同时停掉 bili 自己的戳和客户端自带的 key(否则每轮都要重付一次 400 往返)。粒度是 origin+model:共享池源上一个严格模型不影响兄弟模型。解析不了的 origin 一律 fail-open(保持盖章)。
- **可见性** —— 首次停用打 WARN 日志,写明 origin/model、受影响会话、以及号池提示(该目的地可能是你的中转/号池,前缀缓存亲和可能下降);`acp_status` 段与网页面板横幅(中英)展示当前停用列表与会话;脚本可经 `GET /__bili/status` 的 `pckSuppressions` 字段读取。全程进程级状态,重启即清空并重新探测。
- **双模式推理** —— 只有插件道(注册 agent / dsh 插件,内部会话头在场)会打戳;纯代理模式双向都是原样透传,逐字节不变。

pi/omp 线路沿用各自的独立打戳门(上文 Responses 线路的 `prompt_cache_key` 提升、Cowork 弃戳)——本节只讲 OpenAI **聊天**线路。

### #5079:政策反转 —— 自注入默认关闭,一个开关管住两条 wire

owner 定案(取代 #2649 的默认全盖章裁决):大量服务见到这个字段会直接拒绝请求,而这类服务无法预先枚举 —— 所以 bili 不再主动写自己的 `prompt_cache_key`,除非用户要求。闸门是**既有**的 `promptCache.routing` 开关(`ACP_PROMPT_CACHE_ROUTING`,或 Web UI 快速配置),现在同时管住 bili 在**两条 wire** 上的自注入 —— 不新增任何配置面:

- `"disabled"`(新默认;无法识别的值一律落到这里):bili 任何地方都不写自己的 key。客户端自带的 key 不受此闸门影响 —— 任何模式下都原样转发(上面的 A/B 探测记忆仍会撤掉已被证实拒收该 key 的 origin+model 组合上的客户端 key)。
- `"auto"`:完全等于 #5079 之前的行为 —— chat wire 每个插件车道请求都盖,Responses wire 仅对 `api.openai.com` 注入。
- `"enabled"`:所有支持的车道都盖/注(Responses wire:任意 host)。

chat wire 上 bili 自己 vs 客户端自带:插件车道上,请求体里等于绑定会话 id 的 key 只可能是 bili 自己的机制回显(让客户端 key 赢得身份绑定的提升机制要求内部会话头缺席),因此算 bili 自注入、`"disabled"` 下被剥掉;其他取值保持客户端所有、原样转发。Responses wire 同理:显式 body key 等于会话 id 且身份未被提升时算 bili 自己打的(omp/dsh 扩展所打);身份已提升则说明是客户端提供的。

升级提示(owner 要求):运行 `"disabled"` 的实例展示一次性提示 —— Web 面板横幅(可关闭,按实例持久化在 state 目录 `upgrade-notices.json`)、`acp_status` 一行、启动日志一行 —— 点名应切回 `"auto"`/`"enabled"` 的人群:workbuddy panel/hub 之类的中转站与号池,缺了这个 key 流量随机路由、前缀缓存亲和下降。直连官方 API 的用户忽略即可。关闭提示不会改动 routing 的值。

测试:`tests/issue5079-pck-default-off.test.ts`(解析兜底、双 wire 矩阵含 bili 回显行、提示模块、默认关/auto 成对的活代理出口断言)+ `tests/issue2218-relay-affinity-signal.test.ts` 的更新矩阵。

## 未覆盖历史审计 —— 诚实的最小判决(#4331)

「无可压缩区间 —— 上下文已在最小」这个停止信号在结构上不可验证:它在 PRE-FOLD OFFER 耗尽时触发(`postCompressTail`,#2404 钉住),但从未有任何东西把活动块区间的并集与会话的 ref 集对比。一个活的 ZCode 会话展示了规模化失败 —— 138 个历史中部 ref(约 65K tok,约 16% 上下文)不在任何活动块里,最大连续段 `m00312`–`m00411`(100 条),而回执连声明三次全局最小。内核**确实**能在这些 span 被 offer 时找到它们(master 上已复现验证);缺的是一个全局覆盖审计,加上一个只在「最小」成立时才声称它的判决。

设计(`src/uncovered.ts`,仅宿主侧,无 kernel 变更):

- `uncoveredHistoryRuns()`:遍历消息数组找所有活动块覆盖之外的条目(`collectVisible` 谓词),分组连续段,然后逐段分类:若任一当前 offer 覆盖其一部分则跳过(模型现在就能对它行动);否则对 `structuredClone(state)` 跑**两遍** `core.processTurn` 求差 —— 正常配置 vs 放宽的 `{preserveRecentMessages: 0, preserveRecentTokens: 0}` —— 把只在放宽 pass 被 offer 的 ref 当作 zone-hidden(在受保护最近窗内)。经验 zone 差刻意复用内核自己的受保护 zone 规则而非复制它们,所以随那些规则演化自维护(过近似偏向少报)。低于 `VIABLE_RANGE_MIN_TOKENS`(200)的段保持沉默。已跑过正常 offer pass 的调用方可经 `normalRanges` 传入(数组 = 信任复用,即使为空;undefined = 无调用方数据,审计自跑一遍),于是 acp_status 只付**一次**额外 `processTurn` 而非两次。整个函数是建议性的:任何 throw 退化为「未找到段」,绝不破坏回执或 status。
- **acp_status** 增加一个附加 `UNCOVERED HISTORY` 段(按 token 取 top-5 段,其余计数),列出既在所有活动块之外、又不在上方 live Compressible-ranges 列表里的质量 —— 包括被覆盖块之间、任何 merge 都永不折叠的孤立 sub-gate 段(#4331 / #847 的永久洞类)。命名只为可见性,明确不是折叠建议;行经 `scope:"uncompressed"` 下钻不变。
- **Tier-2 覆盖不变量(已评审,P4 钉住)**:审计的覆盖集是 `coveredMessageIds` = 活动块 `effectiveMessageIds` 的并集,**无**子块递归(kernel/src/state.ts:57-64)。这是安全的,因为每条块创建路径都把被消费子块的 `effectiveMessageIds` 并入新父块(kernel/src/unit-projection.ts:178-183)并停用子块(kernel/src/compress.ts:1578-1581)—— T2/T3 父块因此在状态模型里携带其完整蒸馏 span,hydration 也保留它(整份状态 JSON)。DB 侧遍历 `blocks.payload_json` **不**有该性质,需要 `directBlockIds` 递归(早期一个独立尝试带它的原因);状态模型不需要。
- **postCompressTail**:在干净的整 offer 耗尽且无 tier 蒸馏时,审计在判决前跑。找到段且总量 ≥ `UNCOVERED_RECEIPT_FLOOR_TOKENS`(10K,仅回执)→ 诚实文本点名它们(「未在最小」,指向 acp_status)。低于下限 —— 或无段 —— 逐字 #1387 契约串以字节稳定触发,与 master 完全一致:小的被拒残留不得每次折叠都重新唠叨(pi #521 规则),而实质性泄漏则覆盖它。下限刻意**不**应用于 acp_status 段:显式的检查面不是唠叨面,且 #4331 方案 1 在那里指定无尺寸门。10K 总量是待 owner 确认的产品值(与评审者独立选择一致)。

行为变更(已披露):旧 = offer 耗尽时无条件「已在最小」;新 = 只有当全局审计验证它**且**未覆盖质量越过 10K 回执下限时才声称 —— 低于下限时回执与 master 逐字节一致(所以 `tests/compress-success-tail.test.ts` 保持 master 字节,零 diff),其 #2404/#1387 低于下限的残留 fixture 现在兼作下限的钉。Sub-gate 残留在 acp_status 可见(之前在所有面不可见)。未新增配置/env 面;nudge 提示文本不动(kernel 拥有)。已知限制另作观察:回执的剩余量计算在任一已提交 span 与之重叠时移除**整个** offer 批,所以部分折叠的合并批可能少报而非多报。

测试:`tests/issue4331-uncovered-history.test.ts`(洞会话 → 诚实判决 + 点名 span;排空会话 → 逐字契约串;低于下限沉默;tier 优先级;**tier-2 蒸馏覆盖钉** —— 经真实宿主路径蒸馏进一个 T2 父块的三个 T1 不得把子 span 泄漏进审计;acp_status 双向;formatter 上限)+ `tests/compress-success-tail.test.ts` 与 master 不变(其 < 10K 残留 fixture 钉住下限)、`tests/issue2029-status-baseline-provenance.test.ts`(每个 status-reader kernel 调用喂给 provenance 基线)、`tests/issue847-compress-failure-guards.test.ts`(sub-gate 残留在诊断里可见,仍从不被 offer)。

## 事件循环卡死自退与 EADDRINUSE 持有者诊断(#4762)

一个长命的独立代理(v0.1.208 现场报告:dsh-harness 车道,最后一条日志是一份 48 MiB 会话的 fold-reconcile re-anchor)主事件循环阻塞了 15 分钟以上,同时**仍持有**监听 socket —— HTTP 死了,socket 还开着。外部 harness 子进程(无 `BILI_LAUNCH_TOKEN`)按设计对 EADDRINUSE fail fast(`src/listen-policy.ts`),所以每 ~70 秒的重生都死在 `listen failed: EADDRINUSE … exiting before persist`,直到有人手动杀掉僵尸。两个缺口:没有任何东西能让一个卡死的代理让出端口,而且死亡消息把锅甩给「另一个进程」却从不检查那个监听者是否真的在服务 —— 更糟的是,一个间歇性排空 accept 队列的卡死僵尸能过启动期的 twin 健康探测,于是子进程在「服务中的实例继续服务」的提示下退出,而那个实例什么都没服务。

设计:

- **看门狗**(`src/event-loop-watchdog.ts`):一个独立的 worker 线程**拥有**时钟 —— worker 自己的事件循环在主线程被永久阻塞时仍会走针,这正是重点所在。主线程每 `WATCHDOG_HEARTBEAT_MS`(5 s)发一次心跳;worker 每 5 s 检查一次:gap ≥ `WATCHDOG_SOFT_WARN_MS`(30 s)→ **一条**取证 warn 行(uptime/RSS);gap ≥ `WATCHDOG_HARD_TIMEOUT_MS`(300 s)→ 向 bili.log + stderr 记 FATAL 行,然后整进程 kill —— 由 worker 发出 `process.kill(process.pid, "SIGKILL")`(exit 模式)。不是 `process.exit()`:在 worker 线程里它只结束 worker,而这恰恰是卡死代理过去能活过自己的看门狗、继续无看门狗运行的方式(#6157);SIGKILL 不需要被阻塞主线程的任何东西(JS SIGTERM 监听器永远不会跑),在 Windows 上 `process.kill` 映射到 TerminateProcess。阈值按设计硬编码(配置面是 owner 门禁的):合法的大压缩在数秒到数分钟内完成且会在块间让出循环,所以**连续**五分钟沉默只可能是死锁。在 `startServer` 的**入口**武装(在 twin 探测之前,引擎/存储初始化与 hydrate 全在它之下跑 —— 卡死可能在启动期到来,而 #4762 自己的复现类就是同步 I/O 热点)—— 仅独立进程;插件注入模式永不武装(那会杀掉宿主进程)。取证行只要配置了文件腿就路由到 bili.log;worker 的 STDERR 腿仅在 stderr 是 TTY 或根本没有文件腿时才发 —— 向一个满的、未排空的管道做阻塞写永远不会触发 error 事件(#5012 类),所以 worker 把自己的 FATAL 行写进恰好那条死管道会卡死**它自己**而不是触发退出;这道门是结构性的,不是防御性的。worker 被 unref 掉,所以安全网永远不会把干净的自然进程退出扣为人质。worker 以 inline `eval` 代码运行,因为 `dist/index.js` 是单 bundle 没有可引用的兄弟文件;它唯一的 import 是带守卫的 `require("worker_threads")` —— `parentPort` 全局在 eval worker 里**不**存在(ReferenceError,Node 22 上已验证)。Worker 生成失败退化为无看门狗并打一条 warn,绝不破坏启动(可用性大于护栏)。
- **持有者诊断**(`src/port-owner.ts` + `src/server.ts` 里两条 EADDRINUSE 死亡路径):在死亡时刻,对既有监听者的 `/__bili/health` **重新**探测一次(2 s 预算;通配符绑定经回环 origin 探测 —— `holderProbeOrigin`)。有应答 → 提示说明对端**在**服务,spawner 应附着到它;无应答 → 提示说明持有者看起来卡死或已死,并点名具体释放方式:pid 已知时(应答者 pid 优先于陈旧注册表条目;回退到同 lane 注册表 pid)用 `taskkill /PID N`(Windows)/ `kill N`(POSIX),否则 `netstat/lsof`。记为 `[eaddrinuse-diag]`,设了 `BILI_LAUNCH_TOKEN` 时写进 spawn 端口日志(本子进程的 stderr 被静音进 bili.log,#2864)。覆盖**两条**路径:引擎前的早期 twin 碰撞退出,与 post-bind `server.on("error")` 终态分支。
- **为何重新探测而非信任启动期判决:** 早期 twin 检查(`findVerifiedSameLaneTwin`)在 bind 前数秒跑,而晚期路径的 `classifySameLanePeer` 仅查注册表(pid 活着,**无**健康检查)。中间发展出的卡死 —— 正是 #4762 的形态 —— 会翻转两者的真相。而且一次浅探测无法区分慢活与卡死但排空(僵尸应答了部分探测),所以措辞说「看起来卡死」,把 kill 决定留给操作员/spawner 而非自行执行。
- **范围外(已记录):** 反复 EADDRINUSE 后的父侧强杀属于 SPAWNER(DeepSeek Harness),不属于本仓 —— 诊断行现在告诉它该做什么。

行为变更(已披露):旧 = 卡死的独立代理永生持有其端口,每次重生都死在不透明的 EADDRINUSE;新 = 主循环连续沉默 ≥ 5 min ⇒ 30 s 一条 warn,一条 FATAL 日志行,然后由看门狗 worker 整进程 SIGKILL(#6157:worker 里 `process.exit(1)` 只结束 worker),于是 spawner 的正常重生成能夺回端口 —— POSIX 子进程以信号结束(`code: null`),Windows 经 TerminateProcess —— 外加每条终态 EADDRINUSE 消息都追加一段服务/卡死裁决 + kill 指引。无新配置/env/CLI 面 —— 阈值是模块常量。插件模式行为不变(那里看门狗不武装)。

测试:`tests/event-loop-watchdog.test.ts`(判决边界表含 warn-once 语义;默认钉;真实 worker 卡死集成 —— 同步自旋把主循环阻塞过硬阈值,触发开火,两条取证行落在带 `[v=…]` 标签的日志文件里;健康流永不触发;生成失败缝干净退化;子进程里真实「exit」模式 —— 卡死的主线程随整进程死亡且 FATAL 行先落地,#6157)+ `tests/port-owner.test.ts` 增补(通配符 origin 重写;服务/卡死/匿名提示措辞;活应答者 pid 优先于陈旧注册表 pid;死持有者读作未服务;注册前「启动中」读作未服务)。

## 依赖审计 —— zod advisory GHSA-mrhx-c7xc-m3w5 与 jimp 嵌套 zod 误报(#4820)

全新安装的 `npm audit` 报出一条高危 advisory,GHSA-mrhx-c7xc-m3w5(CVE-2023-54404,CVSS 7.5 High,**仅可用性/DoS** —— 无保密性或完整性影响),针对两条必须区别处理的链:

- **直接 `zod`**(`package.json` `dependencies.zod`,按 KDD #1 精确钉死)。确实受影响:漏洞代码是 `v4/core/schemas.js` 的 `$ZodArray.handleArrayResult`,当把超大数组对无约束的数组 schema 校验时,它累积每个元素的校验 issue,无上限也无提前终止。已 `4.1.8 → 4.6.7` 升级(修复行从 4.6.6 起,它加了 `abortEarly` 门控的提前 break 加一个 4.1.8 没有的 `capSize` 注册)。钉死保持**精确**(不是范围),让 npm 能与 opencode 宿主去重到一个共享实例 —— KDD #1 的互操作保证 —— 并由 `tests/opencode-native-v1.test.ts` 覆盖。在我们的树里这份拷贝只被 `src/agent/opencode-native.ts` 消费(OpenCode V1 插件工具,惰性不透明 import);Pi/proxy 车道不加载它。
- **Jimp 的嵌套 `zod@3.x`**(`optionalDependencies.jimp`;每个 `@jimp/*` 声明 `zod ^3.23.8`,所以 npm 在每个 `node_modules/@jimp/*/node_modules/zod` 下嵌套一份 3.x 拷贝)。这是**对我们使用 jimp 方式的误报**,在源码层确立而非从 semver 范围假设:漏洞函数只存在于 zod 的 v4 实现(`v4/core/schemas.js`),v3 里从没有;3.25.x 安装里 `import "zod"` 解析到 v3 core;且 `@jimp/*` import 的是普通 `"zod"`(从不 `zod/v4`)。所以这个 bug 经 jimp 不可达。因此我们**不**强制覆盖 jimp 的 zod 3→4(一个没有可收敛的已修复 3.x 的跨主版本覆盖,冒着破坏 jimp 自己的校验语义的风险);我们改为跟踪上游。可达性限制保持显式:jimp 是可选且惰性加载的(`src/image-rescale.ts`),缺席时退化为直通,仅在图像处理期间可达。边界:3.25.x tarball **内部**捆绑的 v4 预览本身是修复前的 —— 若未来某个 `@jimp` import 了 `zod/v4`,重估此结论。

硬 CI/运行时审计门刻意延后:除非加例外,否则它会因 jimp 链保持红,而任何例外都必须窄范围、有解释、可复查 —— 绝不是一刀切的抑制。待直接 zod 升级落地且上游 jimp 被跟踪后再重审。

## 全量重发水位快路径(#5403 / #5418)

插件车道宿主(dsh threads 模型等——每轮把完整历史加新尾巴整体重发的客户端)过去每轮要付三笔钱:整包 body 的 `JSON.parse`、全量 `openaiToCore` 转换、以及把结果 AST 钉进 `session.lastMessages` 跨轮驻留(`snapshotMessages`)。#5403 的规模(2 万消息、每轮约 81 MiB 入站)下,这一对就是两小时内六次撞爆 JS 堆上限的生产者。

现在这条车道携带一个水位线。每个成功的插件车道 chat-completions 响应都会盖 `x-bili-pf-seq` = 该请求 `messages` 数组的服务端实测元素数 T。T 由 `src/server/fastpath-scan.ts` 的单遍结构扫描器测出(字符遍历 + 字符串状态机):它验证足够的 JSON 以可信,但只分配跨度偏移——无 AST、无全量解析。客户端收敛为**一台状态机**(`src/agent/pf-channel.ts`)+ **一个发戳点**:全局 fetch 拦截(`src/agent/native-intercept.ts`)对全部插件车道模型请求盖 `x-bili-pf-count`(与下文 v2 tail-ids)——`/bili/` 路由分支、provider URL 重写分支(attach 模式、V1 fetch patch)、**以及直连代理的自分支**(provider URL 直指 bili 根,dsh profile bundle 即此类)三条出网点盖戳+学习对称(自分支是容器化 gate 跑出「该车道静默永不盖戳」后补的)——车道从此不再各自实现握手。

**与增量车道(#3248/#4491)的关系——可同开、互不双处理**:两机制打的是同一个痛点(插件宿主全量重发),但按**请求形状逐回合分轨**。dsh shim 的 divert 只接 **anthropic wire** body(`wireMessagesLookAnthropic`;OpenAI tool 形态 `role:"tool"`/`tool_calls` 恒走全量重发,#3433)——而 #5403 恰是相反的线(chat-completions / openai profile),增量车道在那种会话里从不发散。所以两条是互补不是竞争:anthropic-wire 插件会话归增量车道,OpenAI chat-completions 插件会话归水位快路径。单个请求恒走其中一条路(shim 逐回合二选一);服务端对带 `x-bili-plugin-turn` 标记的请求整体跳过水位判定(不打混合标),divert 响应不盖 pf-seq(盖的是 `x-bili-applied-seq`);lane 重入的合成请求头上游用显式白名单(`PASSTHROUGH_HEADERS`),不含 pf-* → 握手头经这条路也漏不出去。残留无害情形:混用会话里陈旧 `x-bili-pf-count` 可能多陪跑一次验证轮,响应当轮重盖真值即收敛。

身份通道 v2/v3(owner 层级 msgid>顺序>hash,#11):裸 count 只按**位置**钉边界——保元素数改写的客户端不可见。我们的 shim 在环时,请求额外携带 `x-bili-pf-tail-ids`:元素 K−1(上一轮锚点)的宿主 msgid + 全部新增元素——「几个,不是几十个」。宿主不在 chat-completions body 里发 id,但我们注入的扩展能从宿主上下文读到(与增量信封同一套逐元素规则,#4491),因此不需要宿主发版。线上形态为**逐段**百分号编码(`ids.map(encodeURIComponent).join(",")`):分隔逗号保持字面量、id 内部的逗号走 %2C,服务端「先拆后解」对任意 id 字母表都无歧义。**不做对齐证明**(owner 裁定 2026-11-02:宿主本就压缩/改写历史,证明门槛与现实对抗、反而杀死通道——msgid 永不复用,顺序在已验证增量窗内绑定身份,字节级头部比对才是边界真值)。采集因此是**逐槽**的:拿不到可用宿主 id 的元素(native-compaction 摘要 `acp_summary_*`、persona 副车、外来形状、重复 id)随未知槽占位符 `?`(线上 `%3F`)旅行,不毒害邻居;只有整份都解析不出来才清空存储。判决:长度不符/真实 id 重复/坏段 ⇒ **静默降级本轮、不计熔断**(shim↔代理失步靠 legacy 路径+重盖戳自愈);prevId ≠ 存锚 ⇒ UNcredited,且仅当**两侧都是已知 id**时才校验——任一侧是 `?` = 无身份主张(不惩罚)。缺头 ⇒ 纯计数模式,v2 之前的一切行为逐字不变。车道覆盖是**协议统一**的(owner 裁定:客户端之间只允许「在哪拿到 id」不同,其余一律归一):dsh 从宿主 dispatch 上下文逐槽直读(`pfSlotIdsOf`,`?` 占位,见上);pi 用共享 entry walker 按出体族对齐 session branch 条目(anthropic `laneMsgIdsForWire`,openai-chat `laneMsgIdsForOpenAiWire`);opencode 复用其 messages-transform 钩子为增量信封已对齐的同一份验证列表(#4491),omp 用 fetch 层「宿主 `before_provider_request` 暂存 branch 条目 vs 实际出体」的对齐结果(`ompTurnMsgIds`,与信封共用同一份;**仅跑 anthropic wire 回合**——其严格 count+role 证明桥不过 config-assembled 前导 system 段,失败清空会抹掉共享钩子对同一会话刚落下的列表;openai 形回合由共享 `laneMsgIdsForOpenAiWire` 解析器单独覆盖,#2583)。pi/opencode/omp 的 walker 解析器仍是全有全无、整份失败即清空存储列表(它们的失败意味着**位置知识本身缺失**,清空是诚实的)——无法证明的请求降级回纯计数,绝不骑陈旧锚点;dsh 逐槽采集不受此限(见上)。一条协议注记:chat-completions 的 body 以前导 system|developer 元素开头,它们由 config/state 组装、**没有 branch entry**;openai 解析器用位置钉死的合成令牌(`bili-ps-<i>`——槽位稳定、字符安全、不可能与 8-hex uuid entry id 混淆)覆盖该前导段,链不会死在第一个 system 元素上,槽位挪动则像真实改写一样诚实断锚(UNcredited,自愈)。

命中条件:窗口起点 K 已定局、进程内种子(上一轮的 canonical cores,模块级 `WeakMap<Session, …>`,刻意放在 Session 对象之外,让面板字段分解如实反映会话真相)恰在该 count、同模型下盖过戳。**v4 计数降级(owner 裁定 2026-11-02)**:某轮带形状合格且宽度与服务端账本吻合(`len = T − K + 1`,服务端重验)的 `x-bili-pf-tail-ids` 列表时,K 取自**服务端账本**(`seed.stampT`),回带的 `x-bili-pf-count` 该轮降级为纯诊断——缺失或错乱的回显不再产生 miss(决策串留痕 `hit(no-count)` / `hit(count-off=N)`,永不喂熔断);无合格列表时 pre-v4 阶梯逐字节不变(回带值须等于 `stampT` 且严格小于 T)。前 8 个元素重转后 system 逐字一致、窗口首非 system/developer(hoist 会失步 `reconcileSystemAnchor`)。命中时管道拿到的是「[种子 cores] + [尾窗 [K..T) 现解析的 cores]」而非全量解析,且 `snapshotMessages` 只钉尾窗。尾窗 cores 必须按前缀重新编号:`openaiToCore` 铸造 cluster id 按调用内出现次序(`h_<sha256-16>` 基名加 `_N` 后缀)、`wireIndex` 取自所给数组的位置——前缀里出现过同样内容基名的,窗口这边必须接上序号,否则账本身份契约就断;K=1 时不重编号甚至会把两条不同的 wire 消息**合并**成一条(prune 的 first-user-pin 在同一 wireIndex 上扩展 run)。

失败即软着陆(反偏离锁):legacy 管道代码**原封未动**——本特性只在调用方喂进去的输入上做替换,任何疑点(无/坏/旧 stamp——除非 v4 账本级 tail-ids 列表撑场、count 倒退、零增长——零增长即便带合格单元素列表也保 `no-progress`(空窗会钉空 `lastMessages` 基线)、模型切换、头部漂移、hoist 险、扫描失败、熔断器持有)整轮回退到那条没动过的全量路径,然后**重新盖戳**,客户端一轮之内收敛到真值。5 次连续「可归因」(credited)miss 触发熔断,车道停摆一小时不再取命中——持有期间仍持续扫描并盖戳(如果持有期不发戳,客户端水位线就永远卡在旧值,这个死锁在上线前已被单元测试抓住并钉死)。可归因指能证明不是我们错(客户端说谎或改写了历史);未播种/零增长这类 miss 免费。

声明的信任边界(§7.4——必须人工评审,禁止自动合并):**保元素数不变的前缀字节改写不可检测**——锚点除外:v2 在锚点比对 carried prevId 与存锚,id 重铸 = 一次 UNcredited miss + 下一轮自愈。这就是跳过逐条字节复核的全部代价;该代价已过 §7.4 人工评审,故以**实验性灰度**出厂——默认仅约 5% 的安装开启(owner 裁定 2026-11-02:先小流量,web 面板对全部安装显示一次性公告直到关闭、快速配置提供三态开关),A/B 黄金测试钉死出站字节逐字一致,并提供 per-install 开/关(`rollout.features.pluginFullResendWatermark: true|false` / `BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK=1|0`)。破坏性改写(通告 compaction、截断、重排)都会改变 count,在任何陈旧 core 喂给内核之前就被判掉——在 v4 下这道拦截从客户端回显移到宽度算式本身:前缀收缩要求一个非正宽度,任何 id 列表都不可能满足,credited `ahead` / `seed-stale` 判决与 pre-v4 完全一致地触发。

诚实边界:(1) 一旦多模态尾部(含 `image_url` 的 content array)进入缓存,该段历史此后整段降级回 legacy 全量轮——kernel 按位置区分 user 图片消息在尾部与在历史中部的渲染,冻结缓存无法做到位置无关地复现 legacy 字节;纯文本工作负载(#5403 报告者的形态)不受影响。(2) 每次命中会现解析头部 8 个元素,只为做 system-run 校验。(3) 两个 `x-bili-pf-*` 头都在转发上游前剥掉(`UPSTREAM_HOP_HEADERS`)——协议头绝不漏进模型流量。

实测(出处:`tests/issue5403-watermark-fastpath.test.ts`,同语料 hermetic 双代理 A/B):命中轮完全跳过全量解析/转换/钉存;含一个 multipart 图片落位回合的 8 回合语料上,常驻 `lastMessages` 8684 B → 1210 B(7.2×);全程出站字节与 legacy 逐字一致(仅 kernel `time="…"` 属性归一);两个阶段捕获到的上游请求里均无 `x-bili-pf-*`。单元覆盖:`tests/fastpath.test.ts`(verdict 阶梯全表,含熔断 TTL 解除后重播种)、`tests/fastpath-scanner.test.ts`(对抗 JSON 表、深度上限、surrogate 对、5 万元素规模)、`tests/lane-decisions-matrix.test.ts`(门矩阵,双向)。

## Delta 重发 —— 水位快路径的尾切片形态

上面的水位快路径只省了服务端对重发前缀的重复处理,客户端每轮仍然把**整个**历史上传。Delta 重发把上传也去掉:稳态轮客户端只发**新增**元素。

线上形态(客户端 → 代理,共四个头,body 只剩尾部):`x-bili-pf-delta: 1` + `x-bili-pf-count: T`(新的元素总数)+ `x-bili-pf-tail-ids` = 锚点+新增的宿主 msgid,宽度恰好 L+1(L = T − stampT 个新元素,`tail-ids[0]` 锚定上一轮最后一个元素),`body.messages` = **恰好**这 L 个新元素(`[T-L .. T-1]`,无前置、无锚点)。锚点元素本身不在 body 里,只走头。

服务端:`x-bili-pf-delta` 存在时 `evaluateDeltaResend`(src/server/fastpath.ts)在全量车道**之前**跑。重建:`view = 存好的前缀 cores + rekeyWindowCores(解析出的尾部)` → 产出与全量车道完全一致的 `FastpathHit` → 下游(stage-0 pin、kernel processTurn、ingest、快照、账本窗口)走的都是未改动的全量车道代码。

重锚阶梯——任何不成立的声明返回 400 `pf_delta_reanchor` + `x-bili-msgid-mode: full`,**且不打** `x-bili-pf-seq`;客户端本轮改发全量形态,一个来回内收敛(KDD#15 一轮收敛)。门序:头值 / 灰度 / plugin 模式 / 有无种子 / model 一致 / 非多模态种子 / count 在场 / L ∈ [1..2048] / body 长度 == L / tail-ids 宽度 == L+1 / **锚点连续性**(有已知上一清单后强制:`tail-ids[0]` 必须等于上一轮最后一个申报 id;无尾清单的种子允许第一轮 delta 不验证开局,之后逐链)/ body 扫描总数 == L / 窗口转换形状。不做锚点字节重解析:锚点身份由账本/pin 侧(2×2 通道)校验,绝不用上一轮字节复核。

编辑/删除上一轮**最后一条**消息会断锚链 → 400 重锚 → 全量形态。改写**更早**的历史不会:账本/pin 重叠检查在下一轮经 KDD#22「截断尾」降级(全量信号、重锚)接住,永不 400。

灰度:`rollout.features.pluginDeltaResend`(默认 0 —— **关**)。delta body 对未上车的服务端不可处理,故保持 0 直到客户端发送端就位;env 覆盖 `BILI_ROLLOUT_PLUGIN_DELTA_RESEND`。带 `x-bili-pf-delta` 的请求打到灰度关的服务端得到同样的 400 重锚(rollout-off 门)——绝不静默错解。所有 pf-* 头保持上游 hop(转发模型前剥掉)。

实测(10w 条原始会话,loopback):全量重发 15.9s/轮 → 12.7s/轮(入站 155MB → KB 量级;残余成本是整份渲染视图的出站重建——真实压缩场景见下)。压缩稳态(上下文 ≈ 10w token ≈ 400KB body):36ms/轮 全量 → 21ms/轮 delta;≈ 30w token ≈ 1.2MB body:128ms → 53ms。1w 条原始会话:880ms → 550ms。
