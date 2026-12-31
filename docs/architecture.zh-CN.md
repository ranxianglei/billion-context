# 架构总览

> 系统架构的唯一枢纽。本页放**整体架构图**与**模块总表**；每个模块在本目录下有独立页面（中英各一份），每页配自己的图。
> English: [architecture.md](./architecture.md)
> 日本語: [architecture.ja.md](./architecture.ja.md)
>
> **实时维护文档（owner 裁定 2026-11-08）**：任何改动模块边界 / 数据流 / 表 / 车道 / 线上路径的 PR，必须**同一 PR** 更新对应页面 + 图 + 本总表。机械部分由 CI 强制（`tools/check-architecture-docs.mjs`）；规则条文见 [AGENTS.md](../AGENTS.md)「Documentation Layout」。

## 整体架构（截至 2026-12-31，master，存储 schema v12）

![整体架构](./architecture/assets/architecture-current.zh-CN.svg)
（位图备选：[architecture-current.zh-CN.png](./architecture/assets/architecture-current.zh-CN.png)）

读图方式：

- **从左到右是一次模型请求的完整路径。** 宿主车道（dsh / pi / opencode / codex / 裸代理客户端）自带身份（session id 走请求头；插件车道逐元素宿主 msgid 走信封）。入站适配器 `prepare-*` 归一化 wire 并剥掉信封。egress 平面**开即架构**（off 模式已退役），主路径是 **egress 平面增量探针**（`src/server/egress-incremental.ts`）：以 rid 为锚（服务端签发的 ACP `rid` 标签，绝非字节前缀），前缀从 egress 账本取种子、只解码增量尾——全量解析在平面上已退役（#9633）。`lane-decisions`（egress-aware）解析各车道的 compress / nudge / billing 决策；共享中段 `runCorePipeline`（#9174）跑 **acp-kernel** 折叠判定（内核从不被宿主工作改写），并经记录接缝（`recordEgressLaneTurn`：`egress_flow` + `egress_state` + 块表，同一事务）入账本轮；`serveFromLedger` 从**物化 state 视图**提供出站——state 表决定模型看到什么（owner 裁定 2026-12-31），内核输入 = state 视图 + 新尾（#8312）。出站映射 `coreTo*` 重序列化到四条 wire，模型端点应答。平面前的路径（legacy 全量重发、增量插件车道、D-lane 快照渲染）作为 legacy 全量解析路径（探针不接管的形态）与降级目标保留；v5 watermark 快路径已退役（#9435）。
- **靛色带是唯一的 SQLite 文件**（schema v12）：行级事实源。eg-on 模式下 legacy 消息表（messages / content / blocks / refs / checkpoints / state_fields / …）建库时跳过（KDD #25）——egress 平面就是事实源：`egress_flow`（追加式账本，`rid` 发号）、`egress_state`（物化活视图）、块账本（`egress_block_flow` / `egress_block_state`）、`egress_usage`、`egress_debug`，外加存活的三张核心表（sessions / session_ext / kv_store）。内核 `CompressionState` 常量走 `session_ext`（`kstate:constants`）、每轮 nudge 走 `session_ext`（`kstate:nudge`）+ `egress_flow` 的 `nudge` 列；残差是块表上只写的 `kstate_json` sidecar（#9151）——`state_fields` / `sessions.kstate_json` 列仅 legacy 模式（#6785/#9438）。身份**无状态**——op-log 就是身份账本（#7617）；`l1_world` 只作 legacy 游标 / R3 闩 dual-carrier 保留。
- **旧图右侧红盒的三个结构性痛点已解决。** 状态不再三处住（egress state 视图 + `session_ext` kstate 是唯一来源）；宿主身份无状态（op-log 就是身份账本，#7617）；快路径不再各自打补丁（egress 平面统一出站服务）。#5643 六段链（原始字节 → 协议翻译 → 改写 → 快照表应用 → 出站映射 → 出站）**已建成**——stage-0 身份是无状态 op-log frontier（#7617），egress 平面是快照表应用 + 物化 state——不再是提案。出站主干详见 [egress-plane](./egress-plane.zh-CN.md)。

## 模块总表

| 模块 | 一句话 | 页面 | 状态 |
|---|---|---|---|
| `storage` | 统一 SQLite 存储（表族 / kstate / ckpt / GC） | [storage.zh-CN.md](./architecture/storage.zh-CN.md) · [EN](./architecture/storage.md) | ✅ |
| `pipeline` | 请求管道（handle / prepare-* / relay / inject） | [pipeline.zh-CN.md](./architecture/pipeline.zh-CN.md) · [EN](./architecture/pipeline.md) | ✅ |
| `lanes` | 宿主车道（dsh / pi / opencode / codex / 裸代理 + lane-decisions；Pi Anthropic 全量请求兼容） | [lanes.zh-CN.md](./architecture/lanes.zh-CN.md) · [EN](./architecture/lanes.md) | ✅ |
| `kernel` | 压缩内核（acp-kernel：折叠 / 摘要 / ref 账本） | [kernel.zh-CN.md](./architecture/kernel.zh-CN.md) · [EN](./architecture/kernel.md) | ✅ |
| `identity` | 会话与消息身份（session id / persona fork / msgid 通道 / egress `rid`） | [identity.zh-CN.md](./architecture/identity.zh-CN.md) · [EN](./architecture/identity.md) | ✅ |
| `fastpaths` | 快路径与降级兜底（增量车道 / D-lane 快照渲染；v5 watermark 已退役 #9435） | [fastpaths.zh-CN.md](./architecture/fastpaths.zh-CN.md) · [EN](./architecture/fastpaths.md) | ✅ |
| `webui` | Web 面板与 admin 面 | [webui.zh-CN.md](./architecture/webui.zh-CN.md) · [EN](./architecture/webui.md) | ✅ |
| `update` | 自更新、advisory、插件安装 | [update.zh-CN.md](./architecture/update.zh-CN.md) · [EN](./architecture/update.md) | ✅ |

上表是唯一账本——CI 校验 `✅` 行必有 en+zh-CN 页面成对、且不存在表外的孤儿页面。

## 与其他文档的关系

- **文件级地图**（哪个文件干什么，一行一个）：[reference/architecture.md](../reference/architecture.md)——CI 强制它覆盖全部 `src/` 文件。
- **施工流程**（构建 / 测试 / 发版 / git 机制）：[reference/](../reference/README.md)。
- **身份教义**（身份规则背后的 why）：[egress-identity](./egress-identity.zh-CN.md)（现行，eg 模式）· [message-identity](./old/message-identity.zh-CN.md) · [session-identity](./old/session-identity.zh-CN.md) · [identity-channels](./old/identity-channels.zh-CN.md)。
- **面向读者的总览**（README 里那张）：[how-it-works](../how-it-works.zh-CN.svg)。

## 维护规则

- **同 PR 规则**（owner 裁定 2026-11-08）：结构变化 ⇒ 文档 + 图 + 总表行，同一 PR。不存在「文档回头补」。
- **CI 车道 `architecture-docs`**（`tools/check-architecture-docs.mjs`）强制机械部分：
  1. `reference/architecture.md` 列全全部 tracked `src/` 文件（无缺失、无幽灵条目）；
  2. 总表每个 `✅` 行都有 en + `.zh-CN` 两个页面文件，且不存在表外孤儿页面；
  3. 每个页面引用自己的 `assets/<模块>.{en,zh-CN}.svg` **和** `.png` 备选，文件必须存在；
  4. 每个 SVG 基础良构（标签配对、无未转义 `&`——曾有一次英文图因此渲染出破图）。
- 图的**视觉新鲜度**机器查不了：靠同 PR 规则 + review 兜底。图一律矢量优先（SVG），PNG 作备选随附（AGENTS.md 文档规则）。
