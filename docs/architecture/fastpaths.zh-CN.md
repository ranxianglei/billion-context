# 模块：快路径（增量车道 / v5 水位 / D-lane / legacy）

> [架构总览](../architecture.zh-CN.md) 的一个模块 · English: [fastpaths.md](./fastpaths.md) · 截至 2026-11-08，master

![快路径模块](./assets/fastpaths.zh-CN.svg)
（位图备选：[fastpaths.zh-CN.png](./assets/fastpaths.zh-CN.png)）

## 职责

插件宿主（dsh threads、pi、opencode……）每轮把完整历史重发一次。这个模块是一族机制，专治这些回合上重复的 wire 工作——解析、规范转换、快照钉存——同时保证与真做一遍**逐字节一致**。一个请求恒走其中一条路；各路径按构造互斥（形状门 + 粘滞绑定）。

## 基本原理

- **要么命中、要么完整 legacy——没有中间态。** 任何疑点（坏戳/旧戳、形状不符、失步、熔断）整轮走原封未动的 legacy 路径；legacy 重新盖真值头，客户端一轮收敛。
- **降级不猜。** 一次验证未过是成本，不是信任快结果的许可证（可用性大于性能，#3128）。
- **快车道是一个请求的优化，不是新协议。** pf-*/信封头是协议头：出代理前剥掉（`UPSTREAM_HOP_HEADERS`），模型端点永远看不到。

## 工作机制

**回合形状。** plugin-turn 回合携带 `x-bili-plugin-turn` 信封(#3248)。形状门选车道:anthropic wire → 增量 divert;openai 形 → 全量重发解析(曾经服务它们的 v5 水位快路径已于 #9435 退役,`x-bili-pf-seq`/`x-bili-pf-count`/`x-bili-pf-tail-ids` 握手随它一并删除;`fastpath-scan.ts` 作为 egress-incremental 探针的结构扫描器幸存)。

**① 增量 plugin-turn 车道**（`threads-lane.ts`，#3248）：基于宿主 msgid 的 diff + ack + resync；只解析差量。服务 anthropic-wire divert 回合。

**② v5 水位快路径——已退役(#9435)。** 引擎(骑 `x-bili-pf-*` 握手戳的验证命中尾窗解析)已删除:调用方随 #9174 消失,rollout 键停在零。`fastpath.ts` 仅幸存 `rekeyWindowCores`(egress-incremental 探针的窗口重编号助手);客户端 `pf-channel.ts` 状态机是惰性残留。历史形态:验证命中后,管道输入变成「上一轮 canonical cores(模块级 WeakMap)+ 仅尾窗 [K..T) 新解析」——整包解析、全量转换、`lastMessages` 钉存全跳过(#5403 的 OOM 生产者)。

**③ D-lane 快照渲染**（`snapshot-render.ts`，#3756）：出站前缀由服务端正史行渲染（行 seq = 消息身份）；尾巴保持客户端逐字。任何失步 → 整轮 legacy。

**legacy 全量重发。** 原封未动的全量解析路径——所有形状的默认、剩余快车道的兜底安全网。它在响应上重盖真值头，miss 的回合一轮自愈。

## 命中时跳过的活 / 诚实边界

跳过:只解析差量(增量);前缀按行重渲(D-lane)。诚实边界:保元素数的前缀字节改写**不可检测**(这个信任模型变化在人工评审档,KDD §7.4——承载这一权衡的车道已于 #9435 退役)。已退役 v5 车道的其余边界随它消失:多模态尾部降级(KDD #15 ②)与种子账本 marker-strip 继承。

## 关键入口

`src/server/fastpath.ts`(仅 rekey 助手) · `src/server/fastpath-scan.ts`(结构扫描器,egress 探针) · `src/server/threads-lane.ts`(增量) · `src/server/snapshot-render.ts`(D-lane) · `src/agent/pf-channel.ts`(客户端状态机,惰性残留) · `src/agent/incremental-client.ts` · `src/server/lane-decisions.ts`(路由)

## 相关

[lanes](./lanes.zh-CN.md) · [pipeline](./pipeline.zh-CN.md) · [identity](./identity.zh-CN.md) · [#5643 演进：四条收敛到快照表底座](https://github.com/ranxianglei/billion-context/issues/5643) · [#9435 水位快路径退役](https://github.com/ranxianglei/billion-context/issues/9435)
