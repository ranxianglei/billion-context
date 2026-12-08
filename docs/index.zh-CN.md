# 文档总目录

> 全部系统文档集中在 `docs/`。仓库根目录只保留四个核心入口文件——`README.md`、`README.zh-CN.md`、`AGENTS.md`、`CHANGELOG.md`——外加受认可的社区 README 译本（`README.<locale>.md`，如 `README.ja.md`，批准于 2026-11-09 / #6000）。原根路径保留单行重定向占位（计划 1–2 个版本后删除，记账见 [lifecycle §5](lifecycle.md#5-卫生记录)）。
> 惰性加载的施工参考（架构 / 环境变量 / 测试 / 发版 / git-pr）：[reference/](../reference/README.md)。

## 从这里开始

| 文档 | 说明 |
|---|---|
| [README](../README.zh-CN.md) / [English](../README.md) / [日本語](../README.ja.md) / [한국어](../README.ko.md) | 项目入口：是什么、快速上手、架构总览 |
| [architecture](architecture.zh-CN.md) / [English](architecture.md) / [日本語](architecture.ja.md) | **系统架构总览**（实时维护，owner 裁定 2026-11-08）：整体架构图 + 每模块一页（各配图），见 `docs/architecture/` |
| [configuration](configuration.zh-CN.md) / [English](configuration.md) / [日本語](configuration.ja.md) | 全量配置参考（由 `website/config-reference/*.yaml` 经 `tools/gen-config-docs.mjs` 生成；手写部分有漂移守卫） |
| [clients](clients.zh-CN.md) / [English](clients.md) / [日本語](clients.ja.md) | 各客户端接入深潜：launcher / `/bili/` / 原生插件三种模式如何接线 |
| [how-it-works](how-it-works.zh-CN.svg) / [English](how-it-works.en.svg) | 一张图：请求流转 + 注入的上下文工具 |
| [README](README.zh-CN.md) / [English](README.md) / [日本語](README.ja.md) | 目录落地页：分区地图 + 保持本目录不再变乱的规则 |

## 身份与协议

| 文档 | 说明 |
|---|---|
| [message-identity](message-identity.zh-CN.md) / [English](message-identity.md) / [日本語](message-identity.ja.md) | 消息身份教义：内容哈希作跨轮 join 键、顺序 > hash、msgid 层、快照渲染 |
| [session-identity](session-identity.zh-CN.md) / [English](session-identity.md) / [日本語](session-identity.ja.md) | 匿名请求归属哪个会话 |
| [session-identity-resolution](session-identity-resolution.zh-CN.md) / [English](session-identity-resolution.md) / [日本語](session-identity-resolution.ja.md) | 已知客户端 session id 归属哪个会话（同 id 不同会话的裁决） |
| [identity-channels](identity-channels.zh-CN.md) / [English](identity-channels.md) / [日本語](identity-channels.ja.md) | 跨客户端稳定会话/消息 id 接线（#5825）：谁带身份进来、在哪里消费 |
| [client-session-ids](client-session-ids.md) | 运行期 roster：谁带 session id、子代理如何表现、bili 信任/派生/盖什么戳（owner 裁定 2026-11-22；无中文版） |
| [client-session-id-survey](client-session-id-survey.zh-CN.md) / [English](client-session-id-survey.md) | 上游 agent 行为源码调研：谁往线上发 session id、复用语义、共享 id 各路流量如何区分（矩阵 + file:line 证据） |
| [msgid-infrastructure](msgid-infrastructure.zh-CN.md) / [English](msgid-infrastructure.md) / [日本語](msgid-infrastructure.ja.md) | sessionid+msgid 的生产、校验（六份副本）、钉住与消费 |
| [msgid-protocol-convergence](proposals/msgid-protocol-convergence.zh-CN.md) / [English](proposals/msgid-protocol-convergence.md) | **提案（架构裁定）**：把五代消息身份协议收敛为一套信封协议 + 三种获取模式（客户端推送 / wire-native / harvest）+ 一条消费链 + 一个兜底，退役前四代客户端载体（PR #8279） |
| [opencode-responses-websocket](opencode-responses-websocket.zh-CN.md) / [English](opencode-responses-websocket.md) / [日本語](opencode-responses-websocket.ja.md) | OpenCode V2 Responses-over-WebSocket 集成（#1844） |
| [plugin-protocol](plugin-protocol.md) | 协作插件协议 v2（实验性，无中文版） |
| [wire-contracts](wire-contracts.zh-CN.md) / [English](wire-contracts.md) | WC 台账：可声明自定义 wire 端点（#1295）背后的上游 wire 约束永久账本；条目只被取代（SUPERSEDED），不删除 |

## 工程与运维

| 文档 | 说明 |
|---|---|
| [technical-notes](technical-notes.zh-CN.md) / [English](technical-notes.md) / [日本語](technical-notes.ja.md) | 机制深潜大杂烩（wire 行为、双压缩模式、快路径） |
| [lifecycle](lifecycle.md) | 过渡开关台账 / 退役模块盘点 / 卫生记录（CI 强制 `BILI_*` 覆盖） |
| [auto-merge-guardrails](auto-merge-guardrails.md) | `AGENTS.md` §7 背后的证据附录（AI 自动开发评审史） |
| [unified-loop-spec](unified-loop-spec.md) | 历史设计：统一压缩循环规格（已落地，以代码为准） |
| [PR #6785 详尽梳理](pr-6785-unified-storage-and-flows.zh-CN.md) / [EN](pr-6785-unified-storage-and-flows.md) | PR #6785 审查级梳理：统一存储表结构（schema v12）/ 实现逻辑 / 逐轮数据流转 / 开关总账 + 实测验证（#5874/#7064/#7398/#4491）+ 第 2 轮：op log 正史编号、惰性投影、窗口 re-anchor、常驻性能门（KDD #23） |
| [egress 块流/状态](egress-block-flow.zh-CN.md) / [EN](egress-block-flow.md) | 块正史 + checkpoint 退役（#7577）：`egress_block_flow`/`egress_block_state` 表、kstate 边车、点位 fork、kstate 裁剪 |
| [egress 平面（一站式）](egress-plane.zh-CN.md) / [EN](egress-plane.md) | egress 平面唯一入口：设计脉络（#7439→#7581→#7617）、双时钟、身份收拢、开关依赖与 on/off 解析序、操作手册 |
| [SSE egress 平面](sse-egressplane.md) / [EN](sse-egressplane.md) | 流式 egress 协议适配器（设计 + 已实现）：Google Interactions 与 Anthropic Message Threads 的入站/出站 SSE 适配器折叠进 egress op log；武装规则（#8400）；有状态上游的 reforge/fork；测试/gate 策略。当前仅英文（设计文档，中文翻译待补） |
| [退役登记表](deprecations.zh-CN.md) / [EN](deprecations.md) | l1 占位行、conversations 表、D-lane 退役触发条件、msgid 开关删除、物理 DROP 批次 |
