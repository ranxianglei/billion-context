# billion-context Development Specification

> **This document is the highest-priority specification. All developers (including AI Agents) MUST comply.**
>
> **How to read this:** the rules and invariants below are loaded every session and are the operative contract. Long procedures, file listings, and test/release/git mechanics live in [`reference/`](reference/) and are **not** auto-loaded — follow the inline `→ reference/…` pointers when you hit that task; don't guess at a procedure, open the file. The Key Design Decisions (KDD) below carry each entry's **operative consequence**; the full mechanism text (Tier B entries) lives verbatim in [reference/design-decisions.md](reference/design-decisions.md) — KDD numbering is stable and public, the ledger there is append-only.

## 1. Project Overview

**billion-context** is an npm package (`bili` CLI) — a context-compression proxy for AI agents. It sits between an agent client and an upstream LLM provider, injecting acp-kernel's compression pipeline to manage context growth.

### Tech Stack

| Category | Technology |
|----------|-----------|
| Language | TypeScript (strict, ESM) |
| Build | tsup (bundling; inlines the in-repo kernel `kernel/`) |
| Test | Node.js built-in: `node --import tsx --test tests/*.test.ts` |
| Runtime Dep | the in-repo compression kernel (`kernel/`, npm name `acp-kernel`, bundled inline at build time) + a small set of lazy external deps: `zod` (exact `4.6.7`, only `dist/agent/opencode-native.js` V1 tools), `mysql2` (opt-in network storage backend, `await import` at backend open), `jimp` (image processing, #3516) — the main entry `dist/index.js` stays dependency-free |

### Repository Info

| Field | Value |
|-------|-------|
| npm package | `billion-context` |
| CLI | `bili` / `bili-proxy` |
| GitHub | https://github.com/ranxianglei/billion-context |
| License | MIT |

### Supported Hosts — Official Source & Binary Locations

When auditing host behavior (plugin APIs, tool-call-id exposure, compaction seams, wire quirks), clone the source repos from THIS table — never guess the location. Lane semantics (launcher / MITM / config seam / native tool lane) are documented per client in docs/clients.md.

| Host (lane name) | Mode | Official source / binary |
|---|---|---|
| pi | native tool lane + launcher | [earendil-works/pi](https://github.com/earendil-works/pi) (pi.dev) |
| omp (oh-my-pi) | native tool lane (pi factory) | [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) (omp.sh) |
| dsh (deepseek-harness) | native tool lane | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) |
| opencode | native tool lane (V1 plugin API) | [anomalyco/opencode](https://github.com/anomalyco/opencode) (opencode.ai) |
| kimi (Kimi Code) | native tool lane + MITM | [MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code) (kimi.com) |
| hermes (Hermes Agent) | native Python plugin | [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) |
| zcode (Z.ai) | native tool lane | [zai-org/ZCode](https://github.com/zai-org/ZCode) (z.ai) |
| claude (Claude Code) | native MCP lane | closed (Anthropic): https://claude.com/product/claude-code |
| codex (Codex CLI) | launcher + MCP shell | [openai/codex](https://github.com/openai/codex) |
| gemini (Gemini CLI) | launcher | [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli) |
| qwen (Qwen Code) | launcher / MITM | [QwenLM/qwen-code](https://github.com/QwenLM/qwen-code) |
| copilot (Copilot CLI) | launcher (closed Go binary) | [github/copilot-cli](https://github.com/github/copilot-cli) |
| aider | MITM | [Aider-AI/aider](https://github.com/Aider-AI/aider) |
| goose | launcher | [aaif-goose/goose](https://github.com/aaif-goose/goose) |
| crush (Charm) | MITM | [charmbracelet/crush](https://github.com/charmbracelet/crush) (charm.land/crush) |
| zed | MITM | [zed-industries/zed](https://github.com/zed-industries/zed) (zed.dev) |
| jcode (JCode) | MITM (Rust; no plugin seam, #962) | [1jehuang/jcode](https://github.com/1jehuang/jcode) |
| qoder (Qoder CLI) | MITM / launcher | closed: https://qoder.com · https://download.qoder.com/qoder-app/releases/latest/Qoder-linux-amd64.deb |
| workbuddy / codebuddy (Tencent) | config seam (workbuddy, #7456) / launcher (codebuddy) | closed: https://workbuddy.ai · https://download.codebuddy.ai · https://codebuddy.cn |
| trae (Trae CLI) | MITM | closed: https://trae.ai |
| iflow (iFlow CLI) | launcher | https://iflow.cn |
| mcode (MiniMax Code) | MITM (event hooks only, #1050) | closed: https://minimax.io |
| amp (Amp CLI) | MITM (closed Go, #1049) | closed: https://ampcode.com |
| kiro (AWS Kiro CLI) | MITM | closed (Rust shell + Node agent server) |
| antigravity (Google) | launcher (closed Go; additive-only plugin surface, #2115) | closed (Google) |

## 2. Architecture

### Module Map

The full file-by-file map lives in [reference/architecture.md](reference/architecture.md) — it drifts as modules land, so **regenerate it when you add/remove a source file; don't trust a stale copy** (CI lane `architecture-docs` enforces full `src/` coverage, #5924). Orientation at a glance: `src/server.ts` + `src/server/` (handle / prepare-* / relay / lane-decisions / snapshot-render / threads-lane / fastpath / admin) + `src/loop/**` (core + wire adapters) is the request pipeline; `src/update.ts` is the load-bearing self-updater; `src/persist.ts` + `src/session-id.ts` own persistence/identity; `src/storage/` is the unified storage layer (SQLite by default, opt-in MySQL backend) — **egress-on sessions live on the op log, not the tables: one-stop doc [docs/egress-plane.md](docs/egress-plane.md), retirement register [docs/deprecations.md](docs/deprecations.md) (KDD #24)**; `tests/e2e/` holds the real-client regression suites; the compression engine itself lives in-repo under `kernel/` (the acp-kernel source, #2092).

### Key Design Decisions

Tier A entries are every-session rules and stay in full below. Tier B entries carry their operative consequence inline; full text → [reference/design-decisions.md](reference/design-decisions.md) (same number).

1. **The in-repo kernel is bundled inline (Tier B)** — `kernel/` and `pi-subagents/` are `file:` devDependencies inlined by tsup, so every `dist/` entry stays dependency-free; the ONE exception is `zod` (exact `4.6.7`) — imported only by `dist/agent/opencode-native.js` (lazily), every other entry zod-free; unresolvable zod degrades the V1 plugin to plain proxy mode, never fails. Full text: design-decisions.md #1.
2. **Tags use XML format** — messages carry ACP tags like `<acp tokens="2" type="text">m00001</acp>` (an opening element with `tokens=`/`type=` attributes wrapping a ref id, closed by its end element). In **source files** these angle brackets MUST be written as hex escapes (`\x3c`, `\x3e`) to avoid tooling that strips well-formed tags.
3. **Auto-update (Tier B)** — registry check every 3 min by default (knobs `update.checkIntervalMs` / `BILI_UPDATE_CHECK_INTERVAL_MS`, #2030); first check per process ignores throttle. Plugin mode injects code into the HOST process: new code needs a host restart; a broken injection runs model traffic direct (uncompressed) until restart — visible via panel banner + `/__bili/status` `attribution` (#3581). Full text: design-decisions.md #3.
4. **Tee logger** — all proxy logs go through `src/logger.ts` (file + stderr). Do NOT use `console.error` in server-side modules — use `loggerLog()`.
5. **The kernel lives in-repo; determinism comes from git, not a registry pin (#2092) (Tier B)** — consumed via `"acp-kernel": "file:./kernel"`; a commit IS the pin. Any kernel source change MUST bump `version` in `kernel/package.json` (CI-enforced — see Kernel Boundary); `pi-subagents/` follows the same pattern. Full text: design-decisions.md #5.
6. **Single-writer plugin copies (#991)** — every bili presence has exactly ONE writer; mixing writers is what the guard forbids. The canonical statement is the Install-Lane & Update-Ownership Contract below.
7. **Two compression modes with different summary carriers** (CRITICAL — reason in BOTH, see §6):
   - **pluginMode** (the `x-bili-plugin` header / registered agent, e.g. `bili pi`): the ACP-native agent OWNS compression **on the wire** — the `compress` call+result live in its own re-sent history (the computation still runs server-side under the session lock — docs/plugin-protocol.md Why-table; do NOT read "owns" as "executes locally"), and the wire summary carrier is the **tool call** (the proxy suppresses tool + nudge injection; the agent's view never renders the kernel's `acp_summary`).
   - **proxy mode** (plain client, no header): the proxy executes `compress` server-side; the tool call is ephemeral (never enters the client's history) and preflight blocks have none, so the carrier is the **`acp_summary` message** — the kernel renders it role `system`, but `systemToUser` (`src/util.ts`) re-voices it as a **`user` message** (leaving it at its anchor) so strict backends (SGLang: exactly one system at index 0, #377) accept it and the head system message stays byte-stable for the prefix cache.
   - The mode is decided per request and bound per session (`session.metadata.pluginAgent`, sticky, upgrade-only). See docs/technical-notes.md "Two compression modes".
8. **Nudge cadence is flat 50K by design (kernel contract)** — acp-kernel pins the growth interval at 50000 for every window size (`nudge.growthFloor == nudge.growthCap == 50000`; window-percentage scaling was deliberately removed — #379/#380 settled "growth-driven, no usage/count proxy gates"). Do NOT re-scale the interval with the context window or reintroduce percentage gates; a 1M-window session folding every 50K of growth is intended lean-context behavior. User escape hatch: `compress.nudgeGrowthTokens` (flattens `growthFloor`+`growthCap` to a fixed step) — big-window users who want a lazier cadence set it explicitly. Prompt wording is kernel-owned (`src/nudge-text.ts`).
9. **Persona hosts get id + system-hash session keys ("hash 不一样自动分裂") (Tier B)** — when a plugin host stamps the SAME conversation id on auxiliary personas, those requests MUST be keyed by `subagentNamespace(id, systemText)` → `<id>|sub:<fp>`, never overwriting the main session. The FIRST system seen under an id keeps the raw key (kernel anchor); an empty system is non-anchoring; SIDE REQUESTS never claim the anchor. This is an EVIDENCE-PERMITLIST (`dshPersonaFingerprintApplies`, same discipline as #1104/#1107): do NOT enable it wholesale; a new host joins only WITH traffic evidence. Forks record under their suffixed id (`personaForked` → `recordPluginSession`, #970). Full text: design-decisions.md #9.
10. **Thinking-family blocks are signature-verified — NEVER rewrite them (#1960)** — Anthropic `thinking`/`redacted_thinking` blocks and Gemini `thoughtSignature` parts are verified byte-for-byte when the latest assistant message is replayed ("thinking blocks ... cannot be modified"). The bytes the proxy forwards become the client's persisted history, and the bytes the loop accumulates become the re-request rebuild — BOTH must stay verbatim. Any transformation (tag/marker stripping, dedup, trimming, re-laying-out block order, dropping empty segments) desynchronizes text from signature and bricks the session: first on the in-turn re-request, then on every subsequent request via the client's echo. #1882 put a prose filter on the thinking channel and it was exactly this bug. Treat ANY future change touching thinking-family payloads as high-risk: it needs loop-level byte-equality tests (re-request body AND client-visible stream) on both signed wires, not just adapter-level ones. The prose filters (#206/#1881) are for the TEXT channel only.
11. **身份层级:msgid > 顺序 > hash (Tier B)** — 三层裁决：**(1) msgid 第一**——四条插件车道把宿主 msgid 作为私有信封字段上行，**只存在于宿主↔bili 之间，从不出现在模型线上**；msgid 有效时账本身份以它为准（**订正 2026-12，#8716/#8718**：egress 平面的**对账锚**已改为**服务端派发 rid**——增量 append 从响应 ack（`x-bili-ack: <base_rid>`，#8753④ 订正：count 字段已删）回显的 rid 接着发，rid 自此是 egress 一等公民身份；msgid 退位为元素身份 / stage-0 pin 通道交接。本条三层层级仍是 messages 账本的身份层级，egress 对账见 KDD #27）；全有全无——筛查失败/长度不符静默降级为内容 hash；账本主键仍是 (session_id, msg_id, content_hash) 三元组。**（2）无 msgid 时顺序是身份主载体**（fold-state reconcile 的 order-centric ladder）。**（3）hash 为辅助**——逐格硬门但**无全局否决权**：任何单维度 miss 不得级联成全量 unfold；id/指纹失配只作废该格、位置扫描在 MIN_RESYNC_RUN 连续同意后 resync；"never fuzzy similarity" 不变（hash 是逐格硬门）；"substrate destroyed" 判决只可计 resync 存活且过内容 pass 的 gap。Full text: design-decisions.md #11。
12. **资格判定与执行共用单一投影 (shared unit-projection judgment, #3236) (Tier B)** — whether a range is foldable has exactly ONE definition: `projectUnit` (`kernel/src/unit-projection.ts`), returning the projection OR the ready-to-throw fatal error. The apply side throws it byte-identically; recommend re-screens final merged units and demotes fatal units to gaps (no re-merge after filtering — anti-oscillation); `acp_status` flags rows additively (never drops). Judgment MUST run on the EXACT array class `applyCompression` executes on — hosts whose render view differs pass `applyView` / `StatusReportOptions.originalMessages`. Full text: design-decisions.md #12.
13. **出站历史渲染:快照即会话 (snapshot render — #3756, D-lane) (Tier B)** — 绑定 session id 且统一存储可读的会话，出站**前缀**由服务端正史渲染（消息身份 = 服务端行 `seq`）；尾巴保持客户端逐字。**任何失步（开关关/无活跃块/存储不可读/链不上）整轮回退 legacy——降级，不猜**；永不复活已覆盖行；观测（`reconcileFoldCoverage`）与渲染刻意分离。规则推论：凡讨论「覆盖 id 失配/destroyed 误诊/断缓存」类 bug，先问是否 D 车道——那类病理在 D 上结构性不存在。Full text: design-decisions.md #13.
14. **verif 模块:kernel 决策核的求解器验证 (#3848, PR #3853) (Tier B)** — `verif/` 把守护清单（`verif/guarded-files.ts` Tier A）的真实 TS 翻译成 SMT，cvc5/z3 找反例，反例必须回放真代码复现。**改守护清单文件：常规测试之外必须过 `tests/verif-subset-guard.test.ts`（秒级）+ 涉及的 `tests/verif-bug*`/`verif-generic-*`/`verif-induction-*`**（无求解器环境自动 skip）。新语法先让翻译器支持；例外登记 `verif/exceptions.ts`（过期即红）。教义：`verif/README.md`。Full text: design-decisions.md #14.
15. **全量重发水位快路径 (full-resend watermark — #5403/#5418, rollout `pluginFullResendWatermark`，2026-11-22 起默认 100%（GA；此前 5% 灰度）) (Tier B)** — 服务端在成功响应盖 `x-bili-pf-seq`（messages 元素数，零分配结构扫描测出）；客户端回带 `x-bili-pf-count` + `x-bili-pf-tail-ids`（宿主 msgid；v4 下 K 取自**服务端账本**）。命中 = 上一轮 canonical cores + 仅尾窗 [K..T) 新解析（跳整包 parse/转换/钉存——#5403 OOM 生产者）。**任何疑点整轮走原封未动的 legacy 全量路径并重新盖戳**（客户端一轮收敛）；5 次连续可证实 miss ⇒ 熔断持有一小时。诚实边界：保元素数的前缀字节改写**不可检测**（§7.4 人工评审档）；多模态尾部入缓存后该段历史永久回 legacy 轮；pf-* 是协议头不是 hop 头（转发上游前剥，`UPSTREAM_HOP_HEADERS`）。与增量车道可同开、按请求形状分轨不双处理（anthropic wire→增量 divert；openai 形→水位）。订正(2026-12-26, #9435):本车道已物理退役——服务端引擎、rollout 键(`pluginFullResendWatermark`/`pluginDeltaResend`)与相关测试已删(调用方随 #9174 消失);`src/server/fastpath.ts` 仅存 `rekeyWindowCores`(egress-incremental 探针用),客户端 `pf-channel.ts` 为惰性残留。详见 docs/deprecations.md。Full text: design-decisions.md #15.
16. **Notice surface: one registry, three sources, B>A>S shadow (#5548) (Tier B)** — every web-UI banner flows through ONE loop consuming `mergedNotices()`: **S**=built-in (`src/notices.ts`, dead-key-guarded) / **A**=remote feed (`announcements/remote.json`, ~3-min poll, fail-open) / **B**=local files (`<config dir>/announcements/*.json`); equal ids shadow B>A>S. **Exactly ONE banner channel exists — no bespoke feed fetchers, dismissal stores, or inline banners.** Adding a builtin = `src/notices.ts` entry + en/zh i18n pair + registry-test row (+ config yaml seed + `gen-config-docs` when a knob ships). Dismissal receipts live in unified storage (`kv_store` namespace `notices`). Full text: design-decisions.md #16.
17. **消息身份公用设施 (sessionid+msgid) 生产/消费声明 (#5826) (Tier B)** — sessionid+msgid 是跨四车道的公用设施，**改任何一处前必须读懂生产与消费来源**（完整地图 `docs/msgid-infrastructure.md`）。生产：宿主铸稳定 UUID（`acp_summary_*` 为 kernel 保留命名空间，宿主 id 不得占用）；采集器只做拿到+初筛；四种传输载体**全部转发上游前剥除**。消费五方：统一存储 `messages.msg_id`（唯一 id 事实源）/ session-resolve 末档 #5719 / 结算 membership #4805 / 增量车道 #4491 / 水位尾连续性 v2-v4。校验规则**六份镜像副本**（宿主 bundle 禁 import server 模块的结构性约束）：`tests/msgid-rule-parity.test.ts` 钉死每份副本判决——**改任何一份规则必须先过该测试（有意分歧须显式重钉+写明理由）**。订正（2026-12-26，#9435）：第五消费方「水位尾连续性」已随水位车道退役删除，现消费方四方；校验副本按活地图表仍为六份（表上第七行 wire-decode `parseTailIds` 随引擎删除，master 表格本就比标题多一行）。Full text: design-decisions.md #17.

### #18 — 身份信道接线：所有车道接进同一采集缝，消费者永不直读客户端存储 (#5825) (Tier B)

身份信号来源只有三类：**宿主写入**（msgid body 字段 / 信封 `msgIds` / pf 头）、**宿主盖戳头**（opencode V2 `x-bili-msg-ids`）、**自包含采集器**（`src/identity-harvest.ts` 注册表 + `src/identity-<client>.ts` 适配器；双门：env `BILI_IDENTITY_HARVEST` 或灰度键 `rollout.features.identityChannelHarvest`，均默认关 × 仅回环来源）。**消费者（#5719 归属档 / pin-行链路 / membership / 水位）只从统一缝取数**：handle 入口每请求按「body 字段 > 盖戳头 > 采集」取一次快照——绝不新增「逐调用点单独取数」。新车道 = 新适配器文件 + barrel 一行登记 + 文档一行；适配器自包含、整轮退化（任一环节不判定 ⇒ 该轮整体回退接线前路径，绝不做部分映射）。车道状态表与信任边界：docs/identity-channels.md；身份判定逻辑：docs/session-identity-resolution.md。Full text: design-decisions.md #18.

19. **不用本地估算拒发:超窗一律转发,上游的大小判决才是权威 (no estimate-based size refusal — #7537, owner 裁定 2026-11-22) (Tier A)** — bili 本地判「这个包超过模型窗口 → 413 拒发」的整条机制已废除:本地窗口值本身就常常错(fallback 窗口,#7205),估算 × 错窗口 = 乘性误差,拒掉的往往是上游本来能收的包(#7167/#7382/#2490/#2847 家族);被拒绝的字节没有进过任何上游,错误信息只有本地估算、没有上游的真实号码。新契约:**该折的照折(fold-first 不变),折完一律转发;上游以真实号码拒绝时(413 / 大小类 400),bili 把自己的实测证据(出站 token 数+分维度 breakdown+入站字节+有效窗口)打进日志并在响应上标记 `x-bili-retryable: false`(JSON 体可解析时并入 `bili_evidence` + `error.retryable=false`),防止按状态码驱动的重试循环烧配额**。**保留的本地拒发只有两种:非估算类**——消息条数门(`BILI_MAX_MESSAGES`,真实 wire 约束)与 5GiB 纯字节 sanity cap(资源保护)。实现:src/server.ts 四处 413 拒发点 + src/server/relay.ts 出口熔丝两道大小门(计数门保留);测试钉在 tests/issue7537-preflight-passthrough.test.ts 及既有 preflight 套件的重钉。Full text: design-decisions.md #20.

### #21 — id 存储去重与 msgid 生命周期梳理（#7064, owner 裁定 2026-11-17） (Tier B)

msgid 真身只有 `messages.msg_id` 一处，`l1_world`/`fold_journal`/`egress_snapshot` 里的 id 清单 JSON 全是投影，已全部降级为「区间引用 + 防伪指纹」：l1_world = 尾 512/头 32 id 窗 + count + max_pos（身份闸门→记账游标，中段不可见）；fold_journal = [start_seq,end_seq] + input_hash（原文行防伪指纹，按区间重扫重推）；egress_snapshot = 水位线以下存活行聚合指纹。（本 PR 后续：`fold_journal`/`egress_snapshot` 两表在合入前整体退役（bc51c9445，7439 裁定）——v2 基座最终只剩 `l1_world`，egress 状态由 `egress_state`/`egress_flow` op log 承担；上句对两表的形态描述是退役前的中间形态，留作历史。）**D1 永不判分叉**（判决最强动作是 reanchor 一条 UPDATE，永不 reject/400/reset）；**D2 conversation-bound 跳过 id 判定**（宿主身份行的 sid 游标纯记账，R3 故障永不触发，短/缺 msgid 只降级 + 日志）；**D3 尾锚常活**（水位命中轮同样 pin + 刷新游标；stage-0 推进 bump revisionEpoch，snapFlush epoch 证明看见推进——fork 拿不到过期父 revision）。改 l1/fold_journal/egress 任何一处前先读 discussion #7064 与本条目——三表回答的是同一个问题（「我缓存的和账本还对得上吗」），不需要 id 清单本身。Full text: design-decisions.md 21.

### #22 — msgid pin 通道增量化：稳态只发尾部，快照轮才发全量（#7064 §8, owner 裁定 2026-11-18） (Tier B)

全量 msgid 清单不再每轮发送：稳态靠既有有界通道 `x-bili-pf-tail-ids`（锚点+新增，≤2048，`?` 占位）携带增量，服务端从前缀**从账本 live 行重盖**（ingest 是 INSERT OR IGNORE on (session_id,seq)——位置上的 msg_id 只写一次，不从账本重盖 kernel ref 空间会漂）。接受规则（2026-11-19 定型：尾部对齐重叠段逐行对账）：清单声明覆盖连续尾段 [T-L, T-1]，与账本的重叠段 [T-L, C-1] 逐行相等（任一行漂移⇒降级，永不 reject）；新增核（重叠之后）逐槽筛查；稳态形态（锚点+新增，L=N+1）= 单行重叠特例 = 原锚点检查，行为不变；**超长会话（>2048）截断尾清单同样可 pin**——重叠段更长、证明更强，「退回全量」退化为「发你有的」，全量不再是必需。任何失配降级 "full" 信号、下轮重锚（D1 家族）。全量形式不删、**全量优先**：只有快照轮（启动账本空 / 压缩/fork 后重锚）发全量。客户端经响应头 `x-bili-msgid-mode: incremental|full` 学 mode（与 x-bili-pf-seq 同头发出、4xx 即清、pf 状态机单学习点 pfLearnStamp）；抑制单点 pfSuppressFullMsgIds（wire 短于最近实测 T ⇒ 压缩 ⇒ 清 mode + 发全量）。灰度 `pluginMsgIdIncremental` 首发时默认 0（off = 字节级同改前）；phase 2 起默认 100（见本条末尾）；opencode 暂留全量（phase 2：core-aligned 列表跳过 leading system 而 /responses T 计 wire，tail off-by-one）。改 pin/信号/tail-ids 任何一处前先读 discussion #7064 §8 与本条目。Full text: design-decisions.md 22. **phase 2（owner 裁定 2026-11-18：全客户端覆盖 + 默认开）**：两形态规则上移到申报通道本身——数组长度 = 视图长度 ⇒ 全量（既有路径），短数组 ⇒ 合法尾部形态（漂移类：只降级发「full」，永不 400；R3 故障只来自全量数组的坏内容；**空账本上的短数组：条目本身坏掉（空串/超长/保留前缀/空白控制字符/重复）= 采集故障，沿用旧 R3 400 路径；条目正常的短数组 = 账本丢了的增量客户端（#7574，owner 2026-11-23 改判）——这一轮照常处理（不 pin、内容派生 id），响应发 `full` 信号，下一轮全量重建账本，不再 400**）；body 短数组优先于 pf-tail-ids header。responses/anthropic 车道都接受尾部形态并发 `x-bili-msgid-mode`；opencode V1/V2 已接线（`pfIdTailForm` prevIds 前缀延伸校验，shrink/rewrite 回落全量；core-aligned 列表对 hoist 后 core 计数天然对齐，**无偏移**）；omp 无全量申报面（delta 车道天然增量）、claude/codex/google 无申报 = 覆盖完整；`pluginMsgIdIncremental` **默认 100**（回滚 env `BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL=0`，失配一轮自愈）。

### #23 — egress-on 会话以 op log 为唯一正史、messages 投影惰性化 + 窗口 re-anchor delta（#7474/#7475，owner 裁定 2026-11-22） (Tier B)

10w 行实测两臂稳态 p50 都 ~2s：每回合存储开销正比于 messages 账本总行数而非新增行数。owner 裁定「本 PR 目的就是把 egress_flow 升为唯一正史、messages 降级为惰性投影」：(1) pin 通道单一读入口 `snapPinLiveIds`——egress-on 读 `egress_state`（有界 serving 读、log_seq 序、排除 `EGRESS_SYSTEM_MSGID`），无 op log 会话与 `snapMsgIdLiveIds` 字节等价，op log 损坏降级回 messages 账本（pin 路径永不抛）——KDD #21「msgid 真身」对 egress-on 会话改指 `egress_flow` I 行 msgid（wire 不变、#21/#22 裁决不动）；(2) egress-on 停止逐轮统一 ingest（门 = `metadata.egressAuthority` ∧ `egressPlane` 开）：逐轮磁盘写只剩 egress_flow I 行，messages = 惰性投影（回滚/恢复/web 读时一次性 O(n) 重建），flow 损坏硬失败独立不变；(3) 窗口 re-anchor delta（OFF 臂同受益）：pf 滑动尾窗逐行经**事务内**索引 identity 探针解析（既有行保 seq、新行续 MAX(seq)、疑点 = 逐字节改前全量路径），取代 0.5-0.8s@10w 的每 HIT 轮 O(全表) re-ingest。改 pin 数据源/egress 存储门/window 规划前读 design-decisions.md #23 与 discussion #7439。Full text: design-decisions.md #23。

### #24 — egress 平面默认全量（egressPlane 0 → 100）+ 文档收口（owner 裁定 2026-11-24） (Tier B)

egress 平面文档收口（#7581 块生命周期/双时钟 + #7617 身份收拢合入后）：`egressPlane` 代码默认**保持 0**（opt-in，owner 裁定 2026-11-24；翻 100 的 GA 曾被提议、未批）——开启 = `rollout.features.egressPlane: true` / `BILI_ROLLOUT_EGRESS_PLANE=1`。新增强文档 `docs/egress-plane.md`（+zh，唯一入口：设计脉络/双时钟/身份收拢/表结构/性能/fork 回退/开关依赖图与 on/off 解析序 env→配置文件→代码默认/操作手册/图×3）与 `docs/deprecations.md`（+zh，退役登记表：l1 占位行、conversations、D-lane 退役触发条件、物理 DROP 批次）；`docs/architecture/storage.{md,zh,ja}` 刷新 + identity/storage 架构图更新。动 egress 平面任何开关或文档前读 docs/egress-plane.md 与 deprecations.md。Full text: design-decisions.md #24.

> 订正（2026-11-25，KDD #25 随批）：本条标题中的「0 → 100」是 GA 提议阶段的措辞，被 owner 随后的「默认保持 0」裁定取代，标题未同步（body 一直是 0，以 body 为准）。另：#7691（ci:full 验证合并）误把 `egressPlane`/`egressKstateRetireWrites`/`egressKstateRebuild` 三默认发到 100，KDD #25 已改回 0。 再追加（2026-11-26，owner 裁定）：后两个开关整体移除，并入 `egressPlane`（整个平面只有一个开关），两个环境变量作废。

> 订正（2026-12-09，#8452，owner 裁定）：`egressPlane` 代码默认**翻为 ON**（`egressPlaneGateOn()`：未配置 / `true` / 对象无 `enabled:false` = 开；仅 `BILI_ROLLOUT_EGRESS_PLANE=0/false` 或配置显式 `false` 关闭），取代 #24「保持 0」与 #25(4) 关于 `egressPlane` 默认值的裁定。同批：egress 开启时自生成 `h_` 内容哈希 id 进入 `egress_flow` 写入 = 整请求硬 400（`EgressIdentityFaultError`，旧豁免全关）——无 id 客户端（proxy / MCP）此前每请求整体报错，该裂缝由「服务端派发身份」工作（#8513 / #8514）弥合。legacy-storage 测试需 per-test 钉 `BILI_ROLLOUT_EGRESS_PLANE=0`（egress-on store 不建 12 张 legacy 表，见 KDD #25(2) 表创建门）。

### #25 — egress 扫尾：arm 时身份行、7 表创建门、kv 256 上限、flag 默认值修正（owner 指令 2026-11-25，discussion #7735） (Tier B)

#7591 假设的「egress-on 会话行在 arm turn 由首次 ingest 落地」不成立：`egressAuthority` latch 在该次保存前已打入（`src/server/egress-lane-io.ts`），首次 ingest 即被 `egressProjectionFrozen` 冻结，sessions 行**永远落不了**（线上实证：sessions 表 0 行；后果 = 重启不可 load/不可见/不进 GC、metadata 只活内存、血缘列永不落库）。本条四件事：(1) **身份行**——arm（latch 行）时 seam 调 `UnifiedStore.ensureEgressIdentity()`：幂等 13 列身份 upsert（parent `COALESCE(存量,新)` 与 ingest 同语义；fork_point_seq 与 payload 列不碰），每个 armed turn 执行（删行自愈）；同事务删除该会话的 arm-turn 死 l1_world 占位行（`armed_at IS NULL AND r3_latched_at IS NULL AND witness_probe <> ''`）。metadata_json 只写身份键白名单（`sanitizeEgressIdentityMetadata`：egressAuthority/pluginAgent/derivedFromSessionId/egressFlowUnreadable/lastModel）——绝不写运行时袋（handoffReply/handoffResponse 各 ≤1.5MB 聊天内容、effectiveConfig 等每请求重算项只活在内存/op log，owner 2026-11-26）。(2) **表创建门**——`egressPlane` 开的实例**新建**库只建 `sessions`/`session_ext`/`kv_store` + 四张 egress 表（7 表），12 张 legacy 表不创建、已有库不删（probe-first 收敛在 flag 关闭后补建）；判定放 `UnifiedShadow.maybeOpen`（`src/knobs.ts` `egressPlaneGateOn()` 无副作用读——`featureEnabled()` 会触发 install-id 引导的 wx 文件竞态，不得在 store open 内调用）；load/fork 读路径 7 个 getter 对缺失 legacy 表按"无数据"短路，eg 实例完整可用；`BILI_TEST_FORCE_FULL_DDL=1` 为测试专用逃生口。(3) **kv_store 256 字符硬上限**（序列化后，普通键，sqlite/mysql 双后端 `setKv` 入口，**仅 egressPlane 开时**——legacy 模式保持原有 4MB 字节预算，存量大值不受影响，owner 2026-11-26）+ 冻结白名单（`prefix-affinity|v1`/`plugin-conversations|table` 保留 4MB，加条目 = review 事件须登记 deprecations）；eg 模式大 blob 写入侧退役：session-order（已无写入方）、plugin-conversations（不写，miss 等下轮模型请求重建）、prefix-affinity（eg 持久化整体退役，owner 2026-11-26：显式 ID 分支 + file→kv 迁移 + kv/文件持久化全门控，整张链表纯内存、匿名分支仍每轮计算只停落盘，legacy 文件降为只读 hydration 源；legacy 模式字节级不变）。(4) **flag 默认值修正**：三个 egress 系 flag 改回 0。全登记 docs/deprecations.md（+zh），docs/egress-plane.md §11（+zh）为准文档。Full text: design-decisions.md #25。

### #26 — dist 入口 chunk 化：共享模块图进 dist/chunks/、整包分发、引擎惰性保留（#8074 后续，owner 指令 2026-12-02） (Tier B)

旧契约「每个入口一个自包含文件」让 undici/node-forge/kernel/launcher/store 等共享图在 20 个入口里各复制一份（dist 62MB，pi-native 6.95MB，冷启动 import ~0.8s #8074）。现改为：tsup `splitting: true`，共享代码落 `dist/chunks/bili-[hash].js`（静态相对 import，内容哈希命名）；`src/inline-engine.ts` 仍是**独立入口**且宿主入口只经 `src/agent/inline-engine-ref.ts` 的 opaque runtime specifier 惰性加载——spawn 模式永不解析引擎图（#8074 收益）；`registry-snapshot.json` 不再 JSON-import 内联（每入口 1MB 重复），改运行时读 `dist/registry-snapshot.json`（缺失降级，同 zod/jimp 纪律）。**新分发契约：每条车道必须整包分发**（npm install / src/update.ts 整 tarball 覆盖 / dsh profile bundle 整目录）——禁止单文件拷贝 dist 入口。零运行时依赖契约不变（KDD #1）。Gate：`check-dist-external.mjs`（不变）+ `check-dist-import-annotations.mjs`（相对 import()/require() 仅当**目标文件不存在**才失败——真实 chunk 引用放行，ENOENT 类仍拦截）+ `check-dist-thin-install.mjs`（scratch 整包安装 + 引擎/快照探针）。Full text: design-decisions.md #26。

### #27 — egress 对账锚 = 服务端派发 rid：msgid 退位为元素身份 / pin 通道（#8716/#8718，承接 owner 裁定 2026-11-28「rid 即消息号」discussions/7903） (Tier B)

egress 平面的**对账锚**（增量 append「下一轮从哪个元素接着发」）从宿主 msgid 改为**服务端派发 rid**——rid 自此是 egress 一等公民身份。rid = egress 消息号（`egress_state` PK `(session_id, rid)`；SYSTEM 哨兵 rid 0、消息号从 1 起；模型线 tag `"m"+rid` 渲染期派生；**派发一次永不重发，故 survive 一切 fold**）。**机制链**：服务端每轮成功响应盖 `x-bili-ack: <base_rid>,<count>`——`base_rid` = 视图序**最后一个非 system 元素**的 rid（**非 max rid**：fold 摘要 carrier 是新 I 行、持 max rid 却落在被退役段头部，锚它会截断 prefix，#8718）；客户端把 `base_rid` 原样回显为下轮 append 的 `anchorRid`，尾部 = 按客户端**自身分支长** `sentLen` 切出的新元素（**fold-immune**——服务端 `count` 是可能 fold 缩水的视图计数、只校格式，客户端切尾永不信它，#8718）。（**订正 2026-12-16，#8753④**：ack 的 count 字段已删——它本是服务端视图观察值、只校格式从不消费（该性质不变）；ack 现为裸 `<base_rid>`，客户端校验 `/^\d+$/`，畸形 ack 保留旧边界、不消费 sent；#8756 的正文 rid 标签渲染取代元素计数观察。）**为什么 rid 而非 msgid**：msgid 是元素身份（跨 part 稳定）但**工具结果等元素 msgid=""**（opencode V2 工具结果从无 id）、无 msgid 客户端根本携带不了；rid 服务端必然派发 ⇒ **append 对一切客户端通用**（无 msgid 客户端 / 工具结果 / 增量 / 全量 / 代理模式皆适用——owner 2026-12 硬要求「增量全量都适用、代理模式和没有 x-bili-env 的插件也需要适用」）。锚解析 `resolveAnchorIndexByRid`（src/server/envelope.ts）：live 行直接持 rid；fold 退役后 append-only flow log 仍存 rid→msgid I 行（`egressFlowMsgidByRid`）找回，绝不 reject。（**订正 2027-01-02**：msgid 寻址已全面退役——`egressFlowMsgidByRid` 与 fold 找回路径移除；`resolveAnchorIndexByRid` 只匹配 live 视图，fold 退役的锚直接抛 `envelope_reanchor`（会话需新 sid），不再找回/降级。）**边界不变**：stage-0 pin 通道仍 msgid（`anchorId` 随 append 行携带仅供 pin 交接、无则 ""，`tryEgressPin` 不动）；代理/legacy 路径（无 `x-bili-env` 头）零接触；**ack 门控**（#8718）——op-log record 被吞（并发写 / 日志损坏，`recordEgressTurnSafely` 返 null）时**不盖 ack**，客户端无 ack ⇒ 保留已 ack 边界、原样重 append 同一段尾，绝不越过未入账元素（**订正 2026-12-15，#8733**：create 已在非空 ledger 上封死 `envelope_create_not_first`，旧「无 ack → 下轮 create 全量重发自愈」作废；200-无-ack 不消费边界，重 append 从上一好边界切尾，未入账元素仍在 tail 内，不变量不变）。本条是「服务端派发身份」工作（#8513/#8514，见 #24 后 2026-12-09 订正）的收口：无 id 客户端裂缝由 rid 派发弥合，对账锚随之 rid 化。改 ack 格式 / 锚解析 / pin 交接任何一处前先读 docs/old/envelope-client-spec.md（#8719 已对齐本契约）与 KDD #11/#21/#23。Full text: design-decisions.md #27。

28. **退役 egress 平面传输占位符 acp_flow：codec 不发 id、空标记由入 flow 盖 r<rid>（#8949，owner 指令 2026-12-20）(Tier B)** — egress 平面上四个 wire codec 不再为无 id 行铸造 `acp_flow`：行以 `""`（暂无身份）出生，宿主入 flow `withServerRowId` 盖成 `r<rid>` 后才进内核；内核 tripwire 占位符分支删除（`""` 行被 `assignRefs` skip，`h_` 内容哈希分支保留，#8797）。存储不可用/降级轮的失败模式从「tripwire 打死整轮」变「行无身份按新行处理」。占位符作为数据形态保留识别（`FLOW_PLACEHOLDER_RE` + host 各 legacy 臂：msgid 降级/stamp backstop/迁移豁免 `""`→`r<rid>`/fold-reconcile 锚跳过）；记录腿把无身份行当**出生**（#8953 point-3 硬故障删除）；off-plane 路径字节级不变。改 codec 派生 / 入 flow 盖戳 / 记录腿出生语义任何一处前先读 docs/egress-plane.md 与 KDD #27/#28。Full text: design-decisions.md #28。

### Install-Lane & Update-Ownership Contract (#1196)

Every bili presence on a machine follows ONE contract — decide changes against it, not ad hoc:

1. **One writer per copy, chosen by the install SOURCE.** A copy installed through a host's own channel (dsh plugin market, opencode/pi managers, pnpm store) is owned by that host: bili NEVER writes it in place (#991, `hostManagedInstall`). `bili plugin install <agent>` only ever DRIVES the host's channel (e.g. `dsh plugin add`), never installs a second bili-owned copy beside it (#966).
2. **Every copy must have a LIVE update path** (the fix for the "frozen forever" bug class, #1196) — exactly one of: it IS the global install (self-updates in place) / it is a reference lane (omp/claude/codex/kimi/zcode/hermes — no copy, points at the global dist) / it lives in a host world (dsh profile bundle, opencode/pi tree — updated THROUGH the host's channel, by a global self-update AND, when no global ever runs, the copy's own periodic check `refreshDshProfileCopy`). Self-heal goes THROUGH the owner's sanctioned channel, never around it.
3. **Launchers give the one-copy experience** (`bili dsh` overlay mode loads the global dist, no persistent copy); market users get self-contained per-context copies. Both first-class; the two modes never mix for one lane (duplicate `bili-native` loader ids hard-fail dsh boot).
4. **Local pins stay manual.** `link:`/`file:` dev pins are never refreshed (`isRegistryDepSpec` gate).
5. **Transient drift is acceptable and bounded:** lanes converge to the registry version within one check cycle (~3 min) plus a host restart. Permanent divergence is a bug — file it under this contract.
6. **An in-place writer keeps ALL THREE LEDGERS in step (#3496):** the desktop dsh profile is the one copy bili owns outright; its self-heal swaps `node_modules/billion-context` directly, so it must ALSO move the profile manifest's declared spec AND the lockfile's recorded resolution in the same operation (`convergeDshLedger`, `src/dsh-ledger.ts`) — a writer that moves only the copy manufactures the wedge #3224 detects. Pre-existing drift converges on explicit demand only: `bili doctor --fix`.

Machine-global facilities stay SHARED across all copies (deliberately): `~/.local/state/billion-context/` (log + sessions, #394 multi-instance warning), `~/.cache/billion-context/` (update throttle + cross-process update lock), `~/.config/billion-context/` (providers/compress config).

### Kernel Contract: Message Ids Are Never Reused

The kernel (`acp-kernel`) guarantees, and billion-context RELIES on: within a session, a raw content-hash id and a ref number (`mNNNNN`) denote exactly one message forever — **never reused, never duplicated**, even after the message dies (edited/truncated/folded). The model can cite any number it has ever seen (summaries cite tags across turns), so a re-issued number silently misattributes on decompress. Consequences for this repo:

- Host code must NOT prune/repack `session.state.messageRefs` in ways that let a freed number be re-issued (kernel `assignRefsNode` computes its cursor as `highestUsedIndex(map)+1`, so shrinking the map can drop the cursor and re-issue numbers).
- Known residual: `applyCompactionArchive` (#421, `src/session.ts`) prunes `byRaw/byRef` to live raw ids on native-compaction boundaries — in practice the cursor does not drop; drop the prune once the kernel's ref-space widening (post-#191 direction) makes it unnecessary.
- The kernel source lives in `kernel/` (#2092) — see Kernel Boundary below.

## Kernel Boundary (in-repo acp-kernel, #2092)

The compression kernel lives IN THIS REPO under `kernel/` (migrated verbatim from ranxianglei/acp-kernel @ v0.0.101 on 2026-10-04; the old repo stays frozen until the move has settled). It keeps its own identity — npm name `acp-kernel`, own `version`, own unit suite (`kernel/tests/`), own build chain — and the host consumes it through `"acp-kernel": "file:./kernel"`. The merge exists to end cross-repo maintenance pain WITHOUT making the kernel easy to disturb. Enforced rules:

1. **Declare before you touch.** Every PR touching anything under `kernel/**` MUST declare `kernel-change: <reason>` in its body (CI job `kernel-guard` fails otherwise) AND needs owner approval BEFORE implementation, via a dedicated issue stating why the host side cannot solve the problem. Commits use the `kernel:` prefix. **Mechanical-bug exemption (owner policy 2026-11-06):** an obviously mechanical kernel bug (wrong literal, typo, provably-false guard) may be fixed directly WITHOUT the pre-approval issue, provided the fix adds a reproducing regression test, declares `kernel-change: <reason>`, and posts an in-thread report; the human-only review tier (rule 3) still gates the merge. All other kernel work keeps the full prior-approval flow.
2. **Version discipline (CI-enforced).** Any change under `kernel/src/**` (or `kernel/tsup.config.ts` / `kernel/tsconfig.json`) MUST bump `version` in `kernel/package.json`; a bump without such a change also fails.
3. **Human-only review, always.** ALL kernel changes sit at the same review tier as `src/update.ts` and security (§7.4): no auto-merge, ever.
4. **Behavior constants are golden-pinned.** `tests/golden/wire-contract/kernel.json` pins the behavior surface hosts silently depend on (`defaultConfig(100_000)` incl. flat-50K nudge constants, `defaultPrompts`, tool-name tables, wire markers). Regeneration requires stated justification in the PR; the ledger never shrinks (#1304).
5. **Two test layers, both must pass.** The kernel's own unit suite (`npm --prefix kernel test`) plus the bili suite/e2e as the integration layer — both green on the rebased head.
6. **Structural invariants stay human-gated:** zero runtime deps (no new dependency without owner sign-off), platform-agnostic core (no host API / file I/O / network), message-id immutability, wire-artifact format, lossless round-trip, protected-tool hard exclusion, canonical pipeline node ordering.

## Pi-Subagents Boundary (in-repo pi-lane component, #2384)

The pi sub-agent surface (`acp_delegate` tools) lives IN THIS REPO under `pi-subagents/` (migrated verbatim from ranxianglei/billion-context-pi-subagents on 2026-10-08; the old repo stays frozen until the move has settled — `pi-subagents/PROVENANCE.md`). Same consumption pattern as `kernel/` (`file:` devDependency, inlined by tsup). Enforced rules:

1. **Version discipline (CI-enforced).** Any change under `pi-subagents/src/**` (or its `tsup.config.ts` / `tsconfig.json`) MUST bump `version` in `pi-subagents/package.json`; a bump without such a change also fails (CI job `pi-subagents-guard`).
2. **Two test layers, both must pass.** `npm --prefix pi-subagents test` plus the bili suite/e2e — both green on the rebased head.
3. **Lighter gating than `kernel/` (deliberate).** No PR-body declaration, no human-only tier: this is a fast-moving pi-lane extension surface, not load-bearing core compression. If that assessment changes, tighten HERE first (add the gate, don't improvise it).
4. **Zero-runtime-dep contract preserved.** Its only runtime host import (`@earendil-works/pi-coding-agent`, for `CONFIG_DIR_NAME`) stays external, aliased to `src/agent/pi-host-stub.ts` in the bili bundle (#2186); its `typebox` peer is inlined by the component's OWN tsup build — no new runtime dependency ever reaches `dist/`.

## Lane spine hygiene (CI-enforced)

`src/server/lane-run.ts` is the ONE protocol-agnostic lane spine: one orchestration for every wire lane. Its CODE carries zero protocol names, zero client names, zero header reads and zero protocol-equality branches (CI job `lane-spine-guard`, script `scripts/lane-spine-guard.mjs`).

1. **New protocol = register an adapter.** Add a `WireLaneAdapter` to the `CONVERTERS` registry (`src/server/lane-converters.ts`): inbound conversion, outbound rendering and protocol policy (cache-key policy, relay decisions, title-gen detection) all live in the adapter. The spine never branches on protocol.
2. **New client fact = a `LaneArgs` field.** Client-entry-specific facts are published by `src/server/handle.ts` as a `LaneArgs` field and consumed by the spine as an opaque fact. The spine never reads client marker headers or names clients.
3. **Frozen anchors.** The `runLane` export signature and the `strictEchoArmed` line are exact-text-pinned by the guard. Changing either requires a `spine-approved: <reason>` line in the PR body (owner approval; `kernel-change` precedent).
4. **Orchestration bugfixes are welcome.** Fixing spine logic (ordering, ladders, egress hand-off) is the intended kind of change, as long as it stays protocol-agnostic.
5. **Relay hooks assume inbound === outbound.** `relayOutbound` lives on the outbound adapter; `handle.ts` hardwires `inbound === outbound` today. If cross-protocol routing ever lands, revisit the relay gating: a threads inbound with a non-anthropic outbound would silently lose its reanchor relay.
6. **The guard is token-level, not airtight.** It catches banned names/tokens, header access (index read, optional-chain read, alias binding) and equality/switch on client-fact identifiers in spine CODE (comments stripped). Indirection is NOT catchable by token scanning — renamed variables, split-string concatenation, Map lookups keyed by a protocol variable, multi-line `switch` — and neither is a newly added `LaneArgs` field that is itself a client judgment. Frozen anchors + review are the backstop.
7. **Scope is the spine file.** Helpers the spine calls are not scanned; the registry layers (`CONVERTERS`, `WIRE_CLIENTS`) name protocols by design. Keep special cases out of helper code by the same rules — review enforces what scanning cannot.
8. **Approval semantics.** A `spine-approved: <reason>` line in the PR body (or a workflow_dispatch run — owner-fired) downgrades guard violations to warnings. An approved frozen-anchor change should still update `FROZEN_ANCHORS` in `scripts/lane-spine-guard.mjs` in the same PR, so the test job stays green without the approval env.

## Egress duplicate-write assertion freeze (CI-enforced)

Owner directive 2026-12-27 (#9590 + same-day hardening): the full-duplicate-write assertion in the egress record seam is FROZEN — 这里不能改,坚决不能动。 The freeze is BYTE-EXACT: the two regions are hash-pinned and 连空格都不可以改 — not even whitespace, comments, re-indentation, or line re-wrapping may change between the markers.

1. **Frozen regions** — `src/storage/egress-record.ts`, wrapped in `// FROZEN-EGRESS-DUPWRITE:FN:BEGIN/END` and `// FROZEN-EGRESS-DUPWRITE:CALL:BEGIN/END` marker pairs: (a) the full `assertNoFullDuplicateWrites` definition (doc comment included — the throw + the single `reasoningBlankRids` exemption from #9176), (b) the whole `if (args.armed) { ... }` block hosting the call (`assertEgressOpsInvariants` U-gate + `assertNoFullDuplicateWrites`). The assertion runs on EVERY armed record, the delta path included.
2. **Two enforcement layers, both must pass** — CI job `egress-dupwrite-guard` → `node scripts/egress-dupwrite-guard.mjs`. There is NO approval hatch (unlike the lane-spine guard): drift is a hard error, always.
   - **Layer 1 — byte-exact hash gate:** scan marker → marker, sha256 the exact bytes between them, compare against the pinned hash. Any byte change inside a region turns CI red; missing, duplicated, or relocated markers are red too. The hash-mismatch message prints the file's actual hash so the new pin is copy-pasteable.
   - **Layer 2 — normalized-text diagnostics + file-wide tripwires:** comments are stripped first (commenting a pinned line out does NOT count as the pin being intact), whitespace collapsed. Pins: the signature (the exact single line — re-wrapping it is drift), the full body, the armed block. Tripwires: the name appears exactly twice in code (definition + the one call site); `deltaMode` (the #9232 bypass parameter) does not appear in the file's CODE — comments are stripped before matching, so the historical #9232-era comments may mention it; string literals count, only comments are exempt.
3. **Bypasses that fail CI:** re-gating (`if (!deltaMode)`-style), removing, commenting out, moving out of the armed block, try/catch-swallowing, adding exemptions, widening the signature, softening the throw, or ANY byte change inside the markers. Tripwire semantics, honestly: the count tripwire is substring-based — a gated copy that calls the frozen function BY NAME makes the count 3 and is caught; a rename (…V2) keeps the count at 2 and is caught by the signature pin; deleting the real call and adding a decoy reference (`const _decoy = assertNoFullDuplicateWrites;`) keeps the count at 2 and is caught by the block pin.
4. **Legitimate change procedure:** an owner ruling must update BOTH the code AND the pins in `scripts/egress-dupwrite-guard.mjs` in the same PR — the byte-exact hashes AND the normalized pins. Code-without-pin fails CI by design. `tests/egress-dupwrite-guard.test.ts` mirrors the pins and proves both directions (planted mutations go red, the current tree passes both layers), including the CLI entry point end-to-end.
5. **Honest limits:** text-level, not AST-level. The hash pins BYTES, not POSITION: it covers exactly the bytes between the markers, so a byte-identical relocation of a whole region (markers and all) stays green, and anything pasted onto the marker lines themselves is outside the hash — reachability, including where the block sits, is enforced by tsc and review. Indirection OUTSIDE the markers that changes reachability is not catchable — an early return before the block, `args.armed` flipped upstream, `prev`/`next` mutated before the call, a multi-line external wrapper (`if (ownerWantsOff) {` on its own line above the block), an inlined renamed copy of the mechanism. Review is the backstop, same as the lane spine guard. The comment stripper is not a TS lexer either: a regex literal containing a quote character anywhere in the file can desync it and false-red this guard (fails closed — extra errors, not misses; the existing regexes in `egress-record.ts` avoid quotes via `\x3c` escapes — do the same).

## 3. Development Standards

### Build Commands

```bash
npm run build          # builds kernel/ + pi-subagents/ first, then tsup bundle (both inlined)
npm run typecheck      # tsc --noEmit --project tsconfig.json (src + tests; pre-hooks build kernel/ + pi-subagents/)
npm test               # node --import tsx --test tests/*.test.ts (bili suite; kernel suite: npm --prefix kernel test; pi-subagents suite: npm --prefix pi-subagents test) — LOCAL runs are for TARGETED files only; the FULL-suite verdict is the remote CI `test` lanes on the pushed head (§7.2)
```

### Local Testing & Install

Test against the REAL published artifact: `npm run build && npm install -g billion-context@latest && bili start --port 8787`. `npm install -g . --install-links` also works, but `--install-links` is REQUIRED on npm ≥ 9 (without it the global install is a SYMLINK to the dev tree — leaks edits and silently re-links on reinstall, #1225). Verify: `readlink $(npm root -g)/billion-context` — empty = real copy. Full recipe: [reference/testing.md](reference/testing.md).

**Per-model / per-purpose testing:** keep one config file per model under `~/.config/billion-context/<name>.json` and switch with `-c` (short for `--config`) instead of exporting `BILI_CONFIG_FILE`:

```bash
bili start -c dsh-test            # plain proxy with the dsh-test.json config
bili -c dsh-test pi               # launcher lane: the spawned proxy inherits the same named config
bili -c typo-ref                  # refuses to start (exit 2) and lists the names that exist
```

Resolution rule: a value with `/` (or `\`, or an existing file in the CWD) is a PATH exactly as before; a bare NAME maps to `<configDir>/<NAME>.json`. A missing NAME fails fast with the sibling list; a missing explicit PATH keeps its historical empty-config behavior.

### E2E Regression (real client through bili)

The `tests/e2e/` suites are the only coverage that exercises real client behavior (UA, wire quirks, retry loops):

- **Request-pipeline changes** (`src/server.ts`, `src/loop/**`, adapters, preflight/compact paths) → run the codex suite first (at least the 4-phase core, `ACP_TEST_E2E=1`; **never remove the gate**).
- **`src/update.ts` / `src/advisory.ts` / `src/plugin-install.ts`** → run the registry suite first (`ACP_TEST_REGISTRY=1`, hermetic verdaccio; the advisory-rollback suite shares its gate).
- The hermetic image-billing lane (`npm run test:e2e:image`) is ungated and always runs in CI; newer lanes carry their own skip gate in the test header (canary `ACP_TEST_CANARY=1`, OpenCode V2 WS `ACP_TEST_E2E_OC_WS=1`, …).

Exact env vars, phases, and the CI trigger file-list: [reference/testing.md](reference/testing.md).

### Gate Test Discipline — Negative Assertions (#3617)

Every gate (suppression / degradation / fallback / exemption) ships with **both directions** asserted: "triggers when it should" AND "does NOT trigger when it should not." A gate that lands with only the positive case is incomplete by definition — #3401 shipped that way and over-suppressed the dsh compress surface for two releases; #3600's shape had no row at all in the decision matrix, so the gate closed the whole surface silently while CI stayed green. Row-driven truth tables (`tests/lane-decisions-matrix.test.ts`) take each new tool-shape/profile as a positive+negative row pair; the decision functions in `src/server/lane-decisions.ts` carry doc comments pointing at their matrix file.

### No-Fallback Discipline — make errors loud (owner ruling 2026-12-22)

**兜底 (fallback) patterns are BANNED.** billion-context is **not in production yet** — the whole point is to surface problems as early as possible during development, not to paper over them at runtime. On the request path (egress-plane ON in particular), any failure MUST surface loudly through the server error funnel (4xx/5xx), never a `try/catch` that swallows it, warns, and continues degraded ("self-heals next turn", "best-effort", "forward unchanged").

Why (owner rule 0): a fallback masks the bug during development, produces a rare hard-to-locate fault in production, and breeds more fallbacks to paper over it — a vicious cycle. Most bugs come from fallback behavior that silently absorbs an error a test or smoke run should have caught.

Hard rules:
1. **No `catch` → warn/continue on the request path.** A failure that should fail the request is rethrown to the error funnel (`src/server.ts`: `FoundationRejectError`/`EnvelopeRejectError` → 400, `EgressAuthorityRejectError`/`EgressInvariantFaultError` → 500). Do not add new `try/catch` arms that swallow-and-degrade.
2. **Typed hard faults are the contract and stay loud:** `EgressIdentityFaultError`/`EgressChainAnchorError` → 400, `EgressInvariantFaultError`/`EgressStateCorruptError` → loud 5xx.
3. **A degrade / legacy READ path is data-compat, not error-swallowing.** Reading old stored bytes (legacy-format arms) is legitimate; swallowing a fresh runtime error and continuing is not. When in doubt, make it loud.
4. **A genuine fallback need** (e.g. a derived cache whose source of truth lives elsewhere) must be **explicitly declared with an owner ruling + loud logging**, never inherited silently.

### Configuration Surface Discipline (owner-gated)

The config surface — every field of `~/.config/billion-context/billion-context.json`, every `BILI_*` env var, every CLI flag, mirrored across docs/configuration.md en/zh — is **owner-design territory**. Hard rules:

1. **Any change that adds, renames, or re-semantics a config field MUST report it explicitly** in the PR under a "config surface" heading: what is added/changed, why the existing surface cannot express it, which existing mechanisms were considered (providers table + its key species, the three-level `compress` hierarchy, env-var conventions, launcher↔extension channels), and the compat/migration story. A PR touching config without this section is incomplete by definition.
2. **Agents do NOT invent new config shapes on their own initiative.** A new section/field proposed merely because locally convenient — without mapping it onto the existing system — is rejected on principle: **don't even build it**. File the proposal (issue, with the mapping above) and wait.
3. **The only exception is explicit owner sign-off in the issue/PR thread, given BEFORE implementation**, recorded alongside the design rationale. "The agent thought it was a good idea" is never sufficient reason.

Canonical cautionary case (#1437 → #1469): a one-off `plugin.nonHttpProviders` section drafted alongside the existing `providers` table collided with the table's design and had to be reworked into `providers[<name>].compactionOptIn` — the first shape should never have existed.

### Environment Variable Discipline (#2030)

Env vars are a **scarce surface**: by default a new behavior knob becomes a config-file key resolved through `src/knobs.ts` (**env > file > default**) — not a new `process.env` read. Env-only is reserved for six categories (secrets, per-process spawn channels, host-side posture, path relocation, third-party conventions); every env var must be documented in docs/configuration.md en+zh ("document or don't ship"). Full category table, hard rules, and rationale: [reference/env-vars.md](reference/env-vars.md).

### Code Quality

- **No `as any`**, **No `@ts-ignore`**
- **No comments unless absolutely necessary**
- Hex escapes required for any ACP-tag XML in source files (see KDD #2)
- **No `console.error` in server-side modules** — use `loggerLog(level, msg)` from `src/logger.ts`. Exceptions: `src/cli.ts` (user-facing CLI errors) and `src/index.ts` (pre-logger startup crash).

### Documentation Layout (owner ruling 2026-11-08, #5920)

- **One hub.** All design/config/protocol/identity docs live under `docs/`. The repo root keeps only four **core** entry files — `README.md`, `README.zh-CN.md`, `AGENTS.md`, `CHANGELOG.md` (plus temporary redirect stubs per rule 5) — and recognized community-maintained README translations (`README.<locale>.md`, e.g. `README.ja.md`, approved 2026-11-09, #6000); the four core files stay locked. New non-translation docs go in `docs/`, never at the root.
- **Naming & language.** kebab-case English base name; bilingual (en + `<same>.zh-CN.md`) is the default (en/zh parity per §7.3). A single-language doc must state why in its `docs/index` entry.
- **Index.** Every new or moved doc must be listed in `docs/index.md` AND `docs/index.zh-CN.md` in the same PR.
- **Split with `reference/`.** `docs/` = decision/reviewer-facing reference material; `reference/` = AGENTS lazy-loaded construction procedures + the KDD full text ([design-decisions.md](reference/design-decisions.md)). New how-to procedures → `reference/` (+ AGENTS.md pointer); new concepts/decisions → `docs/`.
- **Moves/renames.** Leave a one-line redirect stub at the old path and a hygiene-ledger entry in `docs/lifecycle.md` §5 with an explicit removal condition (default: 1–2 releases).
- **Runtime doc references** (`package.json` `files`, CI diff paths, guard scripts, user-facing strings) use repo-root-relative paths and must be updated in the same PR as the move; a post-move repo-wide relative-link check must pass clean.
- **Diagrams.** Vector SVG is the default artifact and default display (owner ruling 2026-11-07); ship a PNG fallback alongside, referenced second. Diagrams live in the doc's `assets/` directory.
- **Architecture docs are LIVE (owner ruling 2026-11-08).** `docs/architecture.md` (+ `.zh-CN`) is the hub: overall diagram + module ledger; each module page lives in `docs/architecture/<module>.md` (+ `.zh-CN`) with its own diagram (svg first, png fallback). Any PR that adds/removes/renames a `src/` module OR changes a depicted data flow, table, lane, or wire path MUST update the affected page(s), diagram(s), hub ledger row, and the `reference/architecture.md` file map in the SAME PR. CI lane `architecture-docs` (`tools/check-architecture-docs.mjs`) enforces the mechanical parts; visual freshness rides on this rule + review.

## 4. Git Safety Rules (MANDATORY)

| Rule | Enforcement |
|------|-------------|
| **NEVER force-push to `master`** | Under no circumstances (GitHub branch protection also blocks it). |
| **NEVER merge PRs** | Human-only. If asked to merge, reply: "I can't merge PRs — AGENTS.md forbids Agents from merging. Please merge yourself: [PR URL]." |
| **NEVER run `npm publish`** | CI handles it on release-PR merge. Never manually — incl. `NPM_ALLOW_DANGEROUS=1` or `npm pack` workarounds. If asked, reply: "I can't publish to npm — releases publish automatically via CI. See §5." |
| **NEVER print the GitHub PAT** | Token stays in a shell variable only. |
| **Branch naming** | `YYYY-MM-DD_short-title`; releases: `*_release-v*` (bili) / `*_release-kernel-v*` (kernel, §5) |
| **NEVER modify `version` off release branches** | `"version"` touched ONLY on `*_release-v*` branches. Content commits must NEVER bump it. See Version Bumps below. |
| **NEVER cut a release without owner approval** | Release branches and release PRs are opened ONLY after the owner explicitly approves the release in-thread (「发版 vX」/「批准发布」). An Agent may **propose** a release but never pushes the branch or opens the PR itself. If asked, reply: "Releases need your go — approve in-thread and I'll cut the PR." (Owner rule 2026-10-12, #2910) |
| **NEVER ship a broadcast-to-all announcement** | An announcement record visible to every machine unconditionally is strictly forbidden — owner confirmation + explicit blast radius + audience restriction required (§ Remote Announcements). (Owner rule 2026-11-13, #6508/#6509) |

**Opening a PR** (no `gh` CLI): `git push origin HEAD` → token from `git credential fill` (shell var only, never print) → POST `/repos/ranxianglei/billion-context/pulls` with base `master`. Full token/curl recipe: [reference/git-pr.md](reference/git-pr.md). Merging stays human-only.

**External contributors' PRs — fix directly, don't replace.** Fixes go out as **additive commits to the contributor's PR branch**, whoever authored it (owner rule 小问题直接修, 2026-10-01). What stays off-limits is REPLACING the contribution: no rebase-and-replace with an Agent-owned PR, no closing a still-mergeable contribution in favor of a new one (#1765) — the contributor's commits, diff and authorship stay in the merged history. A deleted head branch does NOT kill an open PR (GitHub freezes `refs/pull/N/head`; check `mergeable`/`mergeStateStatus` first), and `BEHIND` is not a blocker. Mechanics: [reference/git-pr.md](reference/git-pr.md).

**Post-merge supplements** → a small follow-up PR whose body references the original PR number; never append to / rebase the merged PR. Verify a supplement is actually needed first (replaying the same commit on newer master is verification, not content).

### Remote Announcements (公告) — owner-gated, no broadcast-to-all (MANDATORY)

The remote announcement feed ([`announcements/remote.json`](announcements/remote.json), #5548) reaches **every running instance within ~3 minutes of a master merge** — it is a safety surface in the same class as merge/release, not a docs file. Rules (owner ruling 2026-11-13, #6508/#6509 — the dsh-live-compact entry shipped as an ungated broadcast, hit every machine, and had to be retracted):

1. **No broadcast-to-all（严格禁止对所有用户公告）.** A record visible to every machine unconditionally is strictly forbidden. Every record must be restricted to a defined audience — `versions` / `requiresScan` / time window, as applicable. If you cannot state a narrow audience, do not ship the record.
2. **Explicit owner confirmation for ANY announcement.** Adding, changing, or retracting any announcement record requires the owner's explicit confirmation in-thread BEFORE the PR is opened — same class as releases (§ Version Bumps). An Agent may **propose** announcement content and scope but never opens or pushes the announcement PR itself.
3. **The announcement PR must state the blast radius.** The body must spell out: (a) the audience (which client / version / install-state sees it); (b) version coverage — explicitly which OLDER versions ignore new gate fields (e.g. `requiresScan`) and therefore see the record unconditionally; (c) the display duration — when and by whom the record comes out of the feed (retraction PR vs. `until` window).
4. **Plugin-targeted announcements are disallowed in principle（原则上不允许针对某个插件的公告）.** Surfacing plugin conflicts belongs to the read-only conflict scan (#1206), which is inherently per-machine. Any plugin-targeted notice must be **trigger-based, not announcement-based**: a scan surface (CLI WARNING / session conflict ledger / `/__bili/stats` / interception-failure web banner), or — only when a persistent web notice is genuinely needed — a feed record carrying a `requiresScan` gate so delivery matches the stated audience. Precedent: the #5984 dsh-live-compact record, broadcast ungated, retracted 2026-11-13 (#6508/#6509).

### Issue & Problem Tracking (MANDATORY)

One issue = one scope; open a PR, never just push a branch; never bundle unrelated changes or mass whitespace/reformatting into a fix.

**Version-first triage (先定版本 — owner rule, 2026-10-12, #2847):** before ANY code-level analysis of a bug report, pin the reporter's bili (and, when relevant, kernel) version and read the code AT THAT TAG, not master. If the report doesn't state a version, the FIRST triage reply asks for it (startup log line / `bili --version` / `package.json` / ledger meta). Litmus test: "the mechanism should have caught this but didn't" ⇒ before suspecting a design gap, verify the mechanism even EXISTS in the reporter's build. (Origin #2847: a full triage day analyzed master while the reporter ran v0.1.192 — pure version lag mis-read as an open design gap.) When an Agent works an issue, deliverables are mandatory:

1. **Finished development → PR.** Open a PR referencing the CURRENT issue (`Closes #N`) and reply in-thread with the PR link. An issue is never "done" without a PR.
2. **Problems DISCOVERED while working** (bug / data-loss / security / architectural) → report in the current thread AND file a separate new issue (repro, impact, suggested fix) in the project the problem belongs to.
3. **Problems FIXED** → leave a trace: an issue recording the problem + how it was fixed; if shipped as a PR, the PR references its issue (`Fixes #N`). A bare PR without an issue is not acceptable — file the issue first, then link it.
4. **Minor problems → fix directly（小问题直接修）** (owner rule, 2026-10-01): small issues (typos, cosmetic defects, log-wording quirks, minor UX wrinkles) found while working — including during a PR review — are fixed RIGHT AWAY in the same branch, with a one-line note in the thread. Do NOT open separate issues for them, and do NOT leave them as "noted, not fixed". Applies to ANY branch, including external contributors' PR branches.

Split extra findings into their own issues/PRs rather than expanding this one's scope.

### Issue 分类与标签规则（triage 必做）

每个新 issue 在 triage 时打齐三组标签（**优先级 p1/p2/p3 必选其一** · 宿主车道 · 领域 `scope/*`），并在评论或讨论里注明主题类别（A–N）。**p1 = 可用性缺陷 + 缓存泄露类（stale cache 渗漏、cache ref 错误改写、上下文/存储只增不减），owner 修订 2026-10-19 两类一律 p1 不许降 p2**；其余分级口径、全量标签表、A–N 类别定义见 [reference/triage.md](reference/triage.md)。全量开放 issue 的分类总账维护在讨论区置顶：https://github.com/ranxianglei/billion-context/discussions/3913 （更新总账时直接编辑该讨论，不开新帖）。

### Version Bumps — One Version, One Commit, One Branch

`"version"` in `package.json` is the single source of truth for what gets published. Touched by the standard release flow ONLY (§5). Two hard rules:

1. **`version` changes ONLY on release branches** (`*_release-v*`). Feature/fix/refactor/docs commits leave it untouched — if you find yourself editing it on a content branch, **stop**, you're on the wrong branch.
2. **A release commit changes ONLY `version`** (+ `package-lock.json` if it drifts). Never bundle a bump into a content commit or content into a release commit. One bump = one isolated commit `release v{VERSION}`.

**Why load-bearing:** CI (`release.yml`) detects a release by matching branch name AND commit message; bundling breaks the trigger and causes 3-way conflicts on `package.json`. If asked to "just bump the version" inside a feature change, decline and route it through §5.

## 5. Release Workflow

Releases are fully automated via CI (`.github/workflows/release.yml`): the Agent prepares a release PR; merging it builds, tests, publishes to npm, tags, and creates a GitHub Release. Hard rules below; exact steps + internals in [reference/release.md](reference/release.md).

- **Owner-approved start (owner rule 2026-10-12, #2910):** an Agent runs the release flow ONLY after the owner explicitly approves the release in the trigger thread (「发版 vX」). Triage that ends at "fix stranded on master, users blocked" PROPOSES the release in the issue thread and stops — what ships and when belongs to the owner. (Origin: #2906 — a bot autonomously cut v0.1.196 (#2910) mid-triage; the decision to ship was never the bot's to make.)
- **Branch** `YYYY-MM-DD_release-v{VERSION}`; commit `release v{VERSION}` changing ONLY `version`. The Agent does steps 1–6 (sync master → branch → bump → **sync plugin manifest versions (#4449)** → **release-notes entry if severe (#1870)** → pre-flight typecheck+test+build → commit/push/open PR); HUMAN merges step 7; CI publishes step 8.
- **Plugin manifest versions sync on every release (#4449).** The four plugin manifests (`.agents/plugins/marketplace.json`, `.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json`, `plugins/codex/.codex-plugin/plugin.json`) carry `version` fields the Codex/Claude marketplaces use for UPDATE DETECTION — they must equal `package.json`. After the bump commit run `node scripts/sync-codex-plugin-version.mjs` and commit the result as its own `chore:` commit on the release branch. ALL THREE publish workflows run `--check` BEFORE tag/publish: drift = red release, nothing shipped — a bugfix carve-out head MUST also carry the synced manifests.
- **Release-notes entry (#1870, OPT-IN):** only SEVERE releases need an entry in `release-notes/package.json`; ordinary releases ship with NO entry (gates pass when absent, validate when present). A severe entry is its own commit in the SAME release PR; the one-click fast path needs it already on master. Full rules: [reference/release.md](reference/release.md) + `release-notes/README.md`.
- **Bugfix carve-out channel (#2011, PR-gated since #2851):** emergency hotfixes ship as a release PR whose head branch keeps the `bugfix-release/v{VERSION}-{slug}` marker (cut from the last released TAG, containing ONLY the fix + bump); merging publishes the PRE-MERGE PR-head tree, strictly excluding master's other unreleased work. Batch form: label an OPEN fix PR `backport` → a carry PR appears on the current patch lane. Mechanics and constraints: [reference/release.md](reference/release.md).
- **NEVER run `npm publish` manually** — CI does it (§4).
- **Kernel releases (separate artifact, #2092):** branch `YYYY-MM-DD_release-kernel-v{VERSION}`, commit `release kernel v{VERSION}` changing ONLY `kernel/package.json` version; merging runs `release-kernel.yml` (publish `acp-kernel`, tag `kernel-v{VERSION}` — separate namespace, bili tags stay bare `v*`). No release-notes entry required; the PR body serves as notes. The two branch patterns are mutually exclusive.
- **Changing `src/update.ts` (the updater itself) requires a NO-OP validation release FIRST** — a pure version bump proves the *existing* upgrade path is healthy end-to-end before the change ships. A broken updater bricks every future upgrade. Full protocol + rationale: [reference/release.md](reference/release.md).

## 6. Contributing

Before changes: (1) `npm run typecheck` clean, (2) `npm test` green, (3) understand the module dependency graph, (4) **consider BOTH compression modes** — any change touching the wire (message rebuild, system/developer handling, tool injection, `acp_summary` stripping, preflight, nudge) must be reasoned in BOTH plugin mode and proxy mode; correct-in-one-mode can break the other (#377 only manifested in proxy mode). See docs/technical-notes.md "Two compression modes" and the `pluginMode` comment in `src/server.ts`. (5) **Kernel changes follow the Kernel Boundary** — declaration marker, owner approval (mechanical-bug exemption per rule 1), version discipline, two-layer tests; the kernel is relatively stable by design, touch it only when necessary. (6) **`pi-subagents/` changes follow the Pi-Subagents Boundary** — version discipline + two-layer tests, lighter gating than `kernel/` (see that section).

Commit convention: `feat:` / `fix:` / `refactor:` / `test:` / `docs:` / `release:`.

## 7. Review & Auto-Merge Discipline

> Distilled from a full-history review of AI auto-dev across billion-context / billion-context-pi / acp-kernel (#801). Goal: ~90% of bugfixes mergeable without rework, without drifting off direction. Evidence appendix (baseline data, per-issue provenance, second-round analysis): [docs/auto-merge-guardrails.md](docs/auto-merge-guardrails.md) — the authoritative OPERATIVE rule text stays here in §7.

### 7.1 Before You Start

- **Duplicate screening first.** Search open AND closed issues/PRs for the same fix before implementing; if one exists, link it — don't start parallel work.
- **One issue = one scope.** Split extra findings into separate issues/PRs; never bundle unrelated changes or mass whitespace/reformatting.
- **Open a PR, never just push a branch.** A bare branch is not a deliverable.
- **Close/fix object rule (CI-enforced, #7973, owner ruling 2026-11-29).** Every PR must carry at least one GitHub closing reference IN ITS BODY — `Closes #NNN` / `Fixes #NNN` / `Resolves #NNN` (bare number = this repo, `OWNER/REPO#NNN` = cross-repo) or a full issue/PR URL. A PR that cannot name the issue it closes cannot be traced back to a complaint or request, so CI job `close-object-guard` fails it (一律失败, drafts included). Exactly two carve-outs: (a) release-family branches (`*_release-v*`, `*_release-kernel-v*`, `bugfix-release/*`, `bugfix-v*`, `bugfix`, `backport/carry-*` — same list as `version-guard`); (b) the body carries a `no-close-object: <reason>` line — for PRs that genuinely have no issue to close (infra, docs sync); the reason must be real (a human reviews it) and the line stays in the merged description.
- **Model-report rule (CI-enforced, owner ruling 2026-12-18).** Every PR body must declare, on its own line, the model that authored it: `model: <provider>/<model-id>` for an AI-authored PR (the ACTUAL model that wrote the PR, same identity as the §7.2 comment grammar), or `model: human` for a PR written by a human without model assistance (the same explicit-declaration posture as the open #7451 proposal's `Attribution: human`). A PR body with no such declaration cannot be traced back to its author model, so CI job `model-report-guard` fails it (一律失败). Exactly one carve-out: release-family branches (same exemption list as `close-object-guard` #7973) — release PR bodies are template/fallback-generated and carry no model line.
- **ModelGo sponsor block is mandatory FRONT MATTER on every PR (owner ruling 2026-12-24, supersedes the 2026-12-19 modelgo-model-only trigger).** The very first element of a PR body — above the first heading, before everything else — is the sponsor block, whose exact text is: `Special thanks to [ModelGo](https://modelgo.ai/?utm_source=billion-context&utm_medium=sponsorship&utm_content=pr&campaign_id=billion-context&ad_group_id=pr) for providing the models used in the testing and development of this project.` Front matter, not a footer: the link is how the project returns registration traffic to the sponsor that funds its tokens (#8723, README §Sponsors), and buried at the bottom of a long body it gets missed. The link is the README §Sponsors link with `utm_content=readme&ad_group_id=readme` swapped to `utm_content=pr&ad_group_id=pr` — the `pr` channel marks PR-sourced traffic and is mandatory; a block without the `pr` channel params does not satisfy the rule. Scope is every PR, not only `model: modelgo/<id>`: ModelGo-served models are used for real-upstream testing even when the authoring model is local (sglang) or another provider, so the honest trigger is "used ModelGo-served models for development or testing" — which is the common case, so the default is to include the block.
- **The model declaration does not stop at the PR body — every AI comment reports too (owner 2026-12-19).** On GitHub issues AND pull requests, every comment/reply/review an Agent posts opens with its model on the first line: `(ai: <provider>/<model-id>)`. 只要 AI 回复就报告 — full rule in §7.2 "AI-posted comments self-declare their model".

### 7.2 Review Discipline

- **Rebase to CURRENT master before claiming mergeable.** Verify against live master, not the PR's original base; after rebase run typecheck + build locally — the FULL-suite verdict comes from remote CI on the pushed head (next bullet). Stale base is the #1 cause of second-round rework (#425 Aug-31 base, #467 43 commits behind, #517).
- **Full regression = remote GitHub CI, not a local full-suite run.** The authoritative green/red is the GitHub Actions `test` lane on the pushed head (`scripts/run-ci-tests.mjs`: hermetic runner, pinned concurrency, ubuntu/windows × node 22/24 × shards). Workflow: TARGETED suites locally for the area touched → push → read the check runs. A local full-suite run is environment noise, not evidence (firewalled networks, port collisions with a running bili, cross-file interference) — never cite it as the merge verdict, and never chase a local failure before confirming it reproduces on CI or in that file run standalone.
- **Watch hot-file contention.** `src/server.ts`, the preflight paths, `src/persist.ts`, and the `src/agent/*` extension types are rewritten by many concurrent PRs — expect semantic (not textual) conflicts; coordinate/sequence, resolve by union of intent, then prove by running tests (#517↔#587, #571↔#558).
- **One linear commit, clean diff.** No diff-exploding rebases, no incidental whitespace re-alignment; every line relates to the PR's purpose (#571, #467).
- **Minor flaws found during review get fixed, not filed** (小问题直接修, §4): a small non-semantic flaw (typo, misaligned indent, log wording) becomes a one-line fix pushed to the PR branch immediately — on ANY PR branch, external contributors included.
- **Done = evidence, not "should work".** Double-review, then RUN the changed behavior and observe it; for context/wire fixes prefer a real e2e A/B against the issue repro over unit tests alone (#254).
- **Tests must be deterministic.** No environmental luck (assume no port range is free — Windows' ephemeral range 49152–65535 collides with fixed picks; request a port via `listen(0)` instead, #360).
- **AI-posted comments self-declare their model — every AI reply reports, on issues AND PRs, no exceptions (owner ruling 2026-12-19: 只要 AI 回复就报告).** Any comment, reply, or review an Agent posts on GitHub — issue threads and PR discussions alike — opens with `(ai: <provider>/<model-id>)` on the first line, naming the ACTUAL model that produced that specific reply. The declaration is unconditional: no thread, no short reply, no follow-up question is exempt. It is provenance for the reader; a silent mix of models in one thread is unauditable. For PR descriptions, the model-report rule above (§7.1) is the enforced surface: the body carries a `model:` declaration line instead.

### 7.3 Correctness Guardrails

- **Availability over performance (可用性永远大于性能 — owner rule, 2026-10-14, #3128).** When a defect makes a capability UNAVAILABLE, restoring availability outranks everything — performance, memory, elegance. Ship the availability fix; track the performance cost as SEPARATE work. (Canonical case #3128: raising the 100 MiB body cap to 5 GiB is an availability decision; the in-RAM cost is separate streaming/spill work.)
- **Root cause, not symptom (疏, not 堵 — first principle for every fix).** A fix removes the mechanism that PRODUCES the defect; it never merely hides the defect's visible trace at whatever layer is cheapest to intercept. Name the producer of the offending bytes/behavior and fix it at the source or decision point — never by filtering payload in transit. Litmus test: "if the same root cause surfaced in a different shape tomorrow, would this fix still hold?" If not, it is a mask, and a mask is a latent bug. (Canonical failure #933→#1039: model-echoed tags were "fixed" by stripping tool-call arguments mid-stream; the mask itself became silent data corruption once users legitimately wrote tag-shaped payloads. When the true root cause is out of scope, fix the in-scope part, leave a boundary note, and do NOT compensate in the wrong layer.)
- **Never silently clobber or drop user config.** Any read-modify-write on user config needs a parse-state guard; reject malformed input loudly (HTTP 400/409) instead of merging into defaults or dropping fields. Whitelists must be complete (#155: a missing key silently erased custom compress prompts).
- **Sane defaults & fallbacks.** Fallback values must be reasonable (never a too-small value that thrashes); a static/fallback source must always lose to a fresher authoritative source when both are cheaply available (#282: window fallback 200K/min 100K, not 64K; the bundled registry snapshot must not outrank the live registry).
- **Prefer native stable identifiers.** Use a client's native stable session id when available (survives credential/model/provider switches); report clients that expose none; never build identity from derived hashes that drift on switch (#280). With snapshot-render (#3756) on, the session id + server transcript IS the outbound message identity — KDD #13 and docs/message-identity.md.
- **Wire fidelity (host-side duty).** Never alter upstream protocol shape beyond intended injection: preserve tool_call ids/ordering, SSE structure, and upstream invariants (e.g. `compaction_trigger` must remain the last input item, #283/#209). Reason in BOTH compression modes (§6).
  - *Tool-call arguments are user intent (#1039).* Any payload a host will EXECUTE or PERSIST — tool-call `arguments` in every wire shape — is forwarded **byte-exact**. NEVER filter, strip, or "clean" it, not even to remove model-echoed render tags: a shape-based filter cannot distinguish an echo from a literal the user genuinely wants written. Echoed tags surfacing in a host TUI is cosmetic noise — the fix belongs on the injection side (host renderTags policy, #933), never in the argument path. Tag-echo stripping applies to model PROSE only (see the invariant block atop `src/loop/tag-echo-filter.ts`).
  - *Kernel-owned split:* the FORMAT CONTRACT of the kernel-emitted ACP artifacts (KDD #2) and the **id-never-reused guarantee** belong to **acp-kernel**, not this repo (§2 Kernel Contract). This repo consumes them faithfully. Codifying the kernel-side spec is a change under `kernel/` — human-gated per the Kernel Boundary.
- **Symptom ≠ mechanism.** Before attributing a bug to bili's mechanism, verify against upstream logs — repeated-compression logs may be an upstream rate-limit retry illusion, not over-compression (#282).
- **Wire-constraint ledger only grows (#1304).** Every upstream rejection or validation constraint discovered in production or provider docs (e.g. #1299: Anthropic rejects top-level `oneOf`/`allOf`/`anyOf` in `tools[].input_schema`) becomes a PERMANENT entry in the wire-contract suite — the ledger (`WIRE_RULES` in `tests/wire-contract-fakes.ts`) + gates in `tests/wire-contract.test.ts` (provenance cited) + enforcement in the matching fake upstream — INSIDE THE FIXING PR. The ledger never shrinks without owner sign-off. Golden schema snapshots (`tests/golden/wire-contract/*.json`) change only via explicit regeneration (`scripts/update-wire-contract-goldens.ts`) with stated justification; a pin bump or tool-surface change tripping a gate is stop-the-line, not something to loosen.
- **Honest output.** Never emit misleading messages for degenerate states (#155: export claimed "original conversation" for a 0-block session).
- **Model-facing text changes are highest priority (提示词改动 = 最高优先级警示).** Every string the MODEL reads as instruction or state is prompt surface: nudge injections, compress receipts/warnings/error wordings, status lines, banners, tool descriptions, system-prompt fragments, and any injected doc excerpt. Such a change — however small the diff — must be surfaced as a TOP-PRIORITY warning in the commit message and at the very top of the PR body (`⚠️ MODEL-FACING TEXT CHANGE`), before any other content, so a reviewer sees the prompt moved even when the diff reads as "just wording".
  - *Regression inference & judgment (回归推理与研判) is mandatory, not optional.* Walk the consumption chain the way a skeptic would: (a) what does the model DO with each field the new text contains — it copies refs, ceilings, positions, and counts from receipts into its NEXT calls, so ANY number in model-visible text is an anchor it may propagate; (b) after seeing the new text, what does the model record as its current position/state, and what does it issue on the next turn; (c) adversarial pass — can any field be misread, half-copied, or carried past the point where it is still true (the phantom-value class: text stating a number the system never actually produced, e.g. a clamped-away ref echoed in the headline); (d) where the change moves a number/ref/position the model propagates, add a receipt-level test asserting the EXACT model-visible string. Canonical case #6855: a #4521 clamp leniency was correct in the kernel, but the success headline echoed the requested end ref — the model anchored its next call at phantom-end+1 and was refused twice in a row; only a full consumption-chain inference (requested vs effective vs what the model carries forward) justified the receipt fix.
- **Logs.** Mask secret values in all logs; separate trace/debug/info; keep debug-on by default during bug-convergence phases (#247).
- **Docs.** Keep zh/en in sync; place content where the actual reader will see it; mirror env-var references into docs/configuration.md, not just one README (#571).

### 7.4 Auto-Merge Gate (this repo only)

A bugfix may **auto-merge** only if ALL hold:

1. Single-module scoped fix; no architectural change.
2. A regression test reproduces the original bug and now passes.
3. Green **on the rebased head** (typecheck + build locally; full-suite green = the CI `test` lanes on the pushed head, §7.2).
4. No change to: config schema, persistence format/version, wire protocol / message shape, or any change under `kernel/`.
5. Pure `fix:` — no new capability surface (not feat/refactor).
6. Clean diff: no unrelated changes, no mass whitespace/reformat, no generated or lock-file churn.
7. References its issue via `Fixes #N`.
8. Does NOT touch load-bearing infra: `src/update.ts`, release workflow, CI publish, `kernel/` (any facet), message-ref/id logic, or security (MITM/CA/credentials).

**Must stay human** (any hit): wire/message-shape changes (both modes affected), config schema or persistence version, any `kernel/` change, `src/update.ts` (needs a no-op release first), identity/session-binding logic, feat/refactor/architecture, security-related, or any fallback/default-value change (a product decision).

> **Scope note:** auto-merge applies to THIS repo only. Kernel changes (anything under `kernel/`, including its version bumps and releases) remain manual/human.

### 7.5 Reviewer Focus — the "重灾区" (second-round zones)

Of 326 analyzed merged PRs, 26 (~7%) needed a second+ human review round. Two drivers dominate, and they are exactly where auto-merge is unsafe:

1. **Stale-base / concurrent-file churn** — long-lived branches drift from fast-moving master and collide with other PRs on hot files. Gate signals: branch freshness, and whether a touched file is being rewritten by another open PR.
2. **Incomplete first pass** — the initial fix addresses the reported symptom but misses an adjacent path/edge case, leaves promised work unfinished, or needs its approach reconsidered. Gate signal: does the fix cover ALL paths of the bug, not just the repro?

These map directly onto §7.2–7.3; a reviewer walks those bullets in order.
