# H6 msgid 平面 — 首批真实数据（2026-12-01）

回归位 H6 上线（assert.mjs h6Eval / layers.json H6，enforced perCell）。
裁定（gate owner，2026-12-01）：客户端本应发 msgid 的车道（dsh/pi/opencode/opencode2），
身份表中出现任何自生成 `h_`（RAW 内容派生，fastpath.ts:458）= **fail**。
GA wire 按 #6525 v1 设计内容派生 → N/A。eg_debug.ids 仅作诊断（收集已知可能不全），不作断言依据。

## 四格 S0 dsh 离线重判（H6 上线后）

| cell | overall | H6 | identity (total/raw/kernel/client) | 表 |
|---|---|---|---|---|
| dsh-IC-IC-S0-CA | fail | **fail** | 71 / 45 / 0 / 26 | messages |
| dsh-IR-IR-S0-CA | fail | **fail** | 48 / 46 / 0 / 2 | messages |
| dsh-AM-AM-S0-CB | fail | **fail** | 160 / 124 / 8 / 28 | egress_flow + egress_state |
| dsh-IR-IR-S0-CB | fail | **fail** | 124 / 98 / 4 / 22 | egress_flow + egress_state |

## 解读

1. **部分送达**：不是 0 送达——每格都有 2–28 行 client id（纯用户消息 turn 的
   消息被 pin 上了），但带工具调用的 turn 整 turn 降级成 h_ RAW
   （msgid-pin all-or-nothing："degradation, never a guess"）。
2. **eg_debug 疑点坐实**：四格 eg_debug 全部 `body.x-bili-msg-ids` 观测为 0
   （bodyIds=0），但 DB 里确有 2–28 个 client id——要么 id 走了非 body 通道，
   要么 eg_debug 收集确实有漏（用户 2026-12-01 第 1 点质疑待 owner 核查）。
3. 这组红是**真信号**（回归先行）：msgid 平面此前矩阵全盲，D6 召回在
   哈希身份下照样绿。修复方向（owner 侧）：工具消息的宿主 id 覆盖 /
   或 dsh 侧对 tool 消息也铸 id。

## 未决

- dsh 版本是否支持 tool 消息 UUID 戳（#4491 实现范围）——待查。
- eg_debug.ids 收集路径 vs 实际 pin 通道差异——待 owner 核查。
- pi/opencode 车道同位数据待各自格子跑完（批跑进行中）。
