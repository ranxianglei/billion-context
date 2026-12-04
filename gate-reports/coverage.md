# bili gate 回归覆盖表（自动生成）

> 由 `node scripts/gate/ledger/matrix.mjs coverage` 生成，勿手改。
> 格 = 运行格 5 元组 (宿主, 入站wire, 出站wire, 场景, 配置)。图例: ✅ 通过 🔵 只记录 ⬜ 未跑 ❌ 红 ⛔ ENV-BLOCKED N/A 不适用。

## 主流宿主（每宿主一节）

### dsh（5 门 × 4 出站 × 7 场景 × 2 配置，有效 70 格）

| 格 ID | 层 | 覆盖 |
|---|---|---|
| dsh-IC-IC-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IC-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S0-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| dsh-IC-IC-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ✅ |
| dsh-IC-IC-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ✅ |
| dsh-IC-IC-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| dsh-IC-IC-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| dsh-IC-IC-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| dsh-IC-IC-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ❌ |
| dsh-IC-IC-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-IC-IC-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IC-IC-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| dsh-IC-IC-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| dsh-IC-IC-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IC-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S0-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ❌ |
| dsh-IC-IC-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| dsh-IC-IC-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| dsh-IC-IC-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| dsh-IC-IC-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| dsh-IC-IC-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| dsh-IC-IC-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ❌ |
| dsh-IC-IC-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IC-IC-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IC-IC-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-IC-IC-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| dsh-IC-IC-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| dsh-IC-IC-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-IC-IC-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-IC-IC-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-IC-IC-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-IC-IC-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-IC-IC-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-IC-IC-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-IC-IC-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-IC-IC-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-IC-IC-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-IC-IC-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-IC-IC-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-IC-IC-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-IC-IC-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-IC-IC-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-IC-IC-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-IC-IC-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-IC-IC-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-IC-IC-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-IC-IC-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IC-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S2-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IC-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ❌ |
| dsh-IC-IC-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IC-IC-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| dsh-IC-IC-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IC-IC-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IC-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S2-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IC-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ❌ |
| dsh-IC-IC-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IC-IC-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| dsh-IC-IC-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-IC-IC-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IC-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| dsh-IC-IC-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S3-CA | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IC-IC-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IC-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-IC-IC-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ❌ |
| dsh-IC-IC-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IC-IC-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IC-IC-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IC-IC-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IC-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S3-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| dsh-IC-IC-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-IC-IC-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ❌ |
| dsh-IC-IC-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IC-IC-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IC-IC-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-IC-IC-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IC-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S4-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IC-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| dsh-IC-IC-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IC-IC-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-IC-IC-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IC-IC-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S4-CA | H5 (重启后存储状态一致（resume from di) | 🔵 |
| dsh-IC-IC-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-IC-IC-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S4-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IC-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| dsh-IC-IC-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IC-IC-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-IC-IC-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-IC-IC-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S4-CB | H5 (重启后存储状态一致（resume from di) | 🔵 |
| dsh-IC-IC-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-IC-IC-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S5-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IC-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-IC-IC-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-IC-IC-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-IC-IC-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-IC-IC-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IC-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IC-IC-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| dsh-IC-IC-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IC-IC-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IC-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IC-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IC-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IC-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-IC-IC-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IC-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IC-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IC-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IC-S5-CB | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IC-IC-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-IC-IC-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-IC-IC-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-IC-IC-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-IC-IC-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IC-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IC-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IC-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IC-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IC-IC-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| dsh-IC-IC-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IC-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IC-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IC-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-IC-IC-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IC-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IC-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-IR-S6-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ✅ |
| dsh-IC-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IC-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IC-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IC-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IC-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IC-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IC-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-IC-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IC-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IC-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IC-AM-S6-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IC-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-IC-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-IC-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IC-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IC-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ✅ |
| dsh-IC-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IC-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IC-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IC-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IC-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IC-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IC-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IC-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IC-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-IC-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-IC-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-IC-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-IC-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-IC-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-IC-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IC-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-IC-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-IC-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-IC-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-IC-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-IC-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-IC-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⛔ |
| dsh-IC-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-IC-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-IC-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-IC-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-IC-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-IC-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-IC-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-IC-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IC-S6-CB | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IR-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IR-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | 🔵 |
| dsh-IR-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IR-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IR-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-IR-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-IR-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| dsh-IR-IR-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S0-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IR-IR-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| dsh-IR-IR-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| dsh-IR-IR-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| dsh-IR-IR-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| dsh-IR-IR-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| dsh-IR-IR-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-IR-IR-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IR-IR-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IR-IR-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-IR-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IR-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| dsh-IR-IR-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| dsh-IR-IR-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-IR-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-IR-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S0-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IR-IR-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ❌ |
| dsh-IR-IR-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| dsh-IR-IR-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| dsh-IR-IR-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| dsh-IR-IR-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| dsh-IR-IR-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-IR-IR-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IR-IR-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IR-IR-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-IR-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IR-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| dsh-IR-IR-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| dsh-IR-IR-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-IR-IR-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-IR-IR-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-IR-IR-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-IR-IR-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-IR-IR-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-IR-IR-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-IR-IR-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-IR-IR-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-IR-IR-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-IR-IR-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-IR-IR-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-IR-IR-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-IR-IR-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-IR-IR-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-IR-IR-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-IR-IR-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-IR-IR-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-IR-IR-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-IR-IR-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-IR-IR-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-IR-IR-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-IR-IR-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-IR-IR-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-IR-IR-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-IR-IR-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-IR-IR-S2-CA | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-IR-IR-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-IR-IR-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-IR-IR-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-IR-IR-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-IR-IR-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⛔ |
| dsh-IR-IR-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-IR-IR-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-IR-IR-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-IR-IR-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-IR-IR-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-IR-IR-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-IR-IR-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-IR-IR-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-IR-IR-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-IR-IR-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-IR-IR-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-IR-IR-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-IR-IR-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-IR-IR-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-IR-IR-S2-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-IR-IR-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-IR-IR-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-IR-IR-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-IR-IR-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-IR-IR-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⛔ |
| dsh-IR-IR-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-IR-IR-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-IR-IR-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-IR-IR-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-IR-IR-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-IR-IR-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-IR-IR-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-IR-IR-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-IR-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| dsh-IR-IR-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S3-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-IR-IR-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-IR-IR-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ❌ |
| dsh-IR-IR-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ❌ |
| dsh-IR-IR-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-IR-IR-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| dsh-IR-IR-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | 🔵 |
| dsh-IR-IR-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-IR-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-IR-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S3-CB | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IR-IR-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-IR-IR-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ❌ |
| dsh-IR-IR-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IR-IR-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IR-IR-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-IR-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IR-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-IR-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-IR-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S4-CA | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IR-IR-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IR-IR-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | 🔵 |
| dsh-IR-IR-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IR-IR-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-IR-IR-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-IR-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IR-S4-CA | H5 (重启后存储状态一致（resume from di) | 🔵 |
| dsh-IR-IR-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-IR-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-IR-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S4-CB | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IR-IR-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IR-IR-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | 🔵 |
| dsh-IR-IR-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IR-IR-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-IR-IR-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-IR-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IR-S4-CB | H5 (重启后存储状态一致（resume from di) | 🔵 |
| dsh-IR-IR-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-IR-IR-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-IR-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S5-CA | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IR-IR-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-IR-IR-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-IR-IR-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-IR-IR-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-IR-IR-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IR-IR-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IR-IR-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| dsh-IR-IR-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-IR-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IR-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-IR-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-IR-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-IR-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-IR-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-IR-IR-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-IR-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-IR-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-IR-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-IR-S5-CB | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IR-IR-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-IR-IR-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-IR-IR-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-IR-IR-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-IR-IR-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-IR-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-IR-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-IR-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-IR-IR-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-IR-IR-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-IR-IR-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-IR-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-IR-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-IR-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-IR-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-IR-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-IR-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-IR-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-IR-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-IR-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-IR-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-IR-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-IR-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-IR-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| dsh-IR-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| dsh-IR-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-IR-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-IR-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | 🔵 |
| dsh-IR-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-IR-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-IR-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-IR-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-IR-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-IR-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-IR-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-IR-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-IR-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-IR-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-IR-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-IR-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-IR-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-IR-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-IR-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-IR-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-IR-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-IR-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-IR-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-IR-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-IR-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-IR-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⛔ |
| dsh-IR-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-IR-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-IR-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-IR-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-IR-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-IR-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-IR-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-IR-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-AM-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-IC-S6-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-AM-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-AM-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ✅ |
| dsh-AM-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-AM-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-AM-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-AM-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-AM-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-AM-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-IR-S6-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-AM-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-AM-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ✅ |
| dsh-AM-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-AM-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-AM-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-AM-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| dsh-AM-AM-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S0-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ❌ |
| dsh-AM-AM-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| dsh-AM-AM-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| dsh-AM-AM-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| dsh-AM-AM-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| dsh-AM-AM-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| dsh-AM-AM-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-AM-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-AM-AM-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ❌ |
| dsh-AM-AM-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-AM-AM-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| dsh-AM-AM-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| dsh-AM-AM-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-AM-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-AM-AM-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S0-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| dsh-AM-AM-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ✅ |
| dsh-AM-AM-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ✅ |
| dsh-AM-AM-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| dsh-AM-AM-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| dsh-AM-AM-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| dsh-AM-AM-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-AM-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-AM-AM-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-AM-AM-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-AM-AM-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| dsh-AM-AM-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| dsh-AM-AM-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-AM-AM-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-AM-AM-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-AM-AM-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-AM-AM-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-AM-AM-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-AM-AM-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-AM-AM-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-AM-AM-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-AM-AM-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-AM-AM-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-AM-AM-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-AM-AM-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-AM-AM-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-AM-AM-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-AM-AM-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-AM-AM-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-AM-AM-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-AM-AM-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-AM-AM-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-AM-AM-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-AM-AM-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-AM-AM-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-AM-AM-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-AM-AM-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-AM-AM-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-AM-AM-S2-CA | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-AM-AM-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-AM-AM-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-AM-AM-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-AM-AM-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-AM-AM-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⛔ |
| dsh-AM-AM-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-AM-AM-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-AM-AM-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-AM-AM-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-AM-AM-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-AM-AM-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-AM-AM-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-AM-AM-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-AM-AM-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-AM-AM-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-AM-AM-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-AM-AM-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-AM-AM-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-AM-AM-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-AM-AM-S2-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-AM-AM-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-AM-AM-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-AM-AM-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-AM-AM-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-AM-AM-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⛔ |
| dsh-AM-AM-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-AM-AM-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-AM-AM-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-AM-AM-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-AM-AM-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-AM-AM-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-AM-AM-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-AM-AM-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-AM-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| dsh-AM-AM-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S3-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-AM-AM-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-AM-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-AM-AM-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ❌ |
| dsh-AM-AM-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-AM-AM-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-AM-AM-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-AM-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-AM-AM-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S3-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| dsh-AM-AM-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ❌ |
| dsh-AM-AM-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| dsh-AM-AM-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ❌ |
| dsh-AM-AM-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-AM-AM-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-AM-AM-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-AM-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-AM-AM-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S4-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-AM-AM-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-AM-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-AM-AM-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| dsh-AM-AM-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ❌ |
| dsh-AM-AM-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-AM-AM-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S4-CA | H5 (重启后存储状态一致（resume from di) | 🔵 |
| dsh-AM-AM-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-AM-AM-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-AM-AM-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S4-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-AM-AM-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-AM-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-AM-AM-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| dsh-AM-AM-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| dsh-AM-AM-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| dsh-AM-AM-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S4-CB | H5 (重启后存储状态一致（resume from di) | 🔵 |
| dsh-AM-AM-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-AM-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| dsh-AM-AM-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S5-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-AM-AM-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-AM-AM-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-AM-AM-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-AM-AM-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-AM-AM-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-AM-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-AM-AM-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-AM-AM-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-AM-AM-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-AM-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-AM-AM-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-AM-AM-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-AM-AM-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| dsh-AM-AM-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-AM-AM-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-AM-AM-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-AM-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-AM-AM-S5-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| dsh-AM-AM-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-AM-AM-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-AM-AM-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-AM-AM-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-AM-AM-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-AM-AM-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-AM-AM-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-AM-AM-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-AM-AM-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-AM-AM-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-AM-AM-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-AM-AM-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-AM-AM-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-AM-AM-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-AM-AM-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-AM-AM-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-AM-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-AM-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-AM-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-AM-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-AM-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-AM-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-AM-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-AM-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-AM-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-AM-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-AM-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-AM-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-AM-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-AM-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⛔ |
| dsh-AM-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-AM-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-AM-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-AM-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-AM-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-AM-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-AM-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-AM-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-IC-S6-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⛔ |
| dsh-GA-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-IR-S6-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⛔ |
| dsh-GA-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⛔ |
| dsh-GA-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-GA-S0-CA | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-GA-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ⛔ |
| dsh-GA-GA-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ⛔ |
| dsh-GA-GA-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⛔ |
| dsh-GA-GA-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⛔ |
| dsh-GA-GA-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⛔ |
| dsh-GA-GA-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-GA-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-GA-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-GA-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⛔ |
| dsh-GA-GA-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | ⛔ |
| dsh-GA-GA-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-GA-S0-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-GA-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ⛔ |
| dsh-GA-GA-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ⛔ |
| dsh-GA-GA-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⛔ |
| dsh-GA-GA-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⛔ |
| dsh-GA-GA-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⛔ |
| dsh-GA-GA-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-GA-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-GA-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-GA-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⛔ |
| dsh-GA-GA-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | ⛔ |
| dsh-GA-GA-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-GA-GA-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-GA-GA-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-GA-GA-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-GA-GA-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-GA-GA-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-GA-S2-CA | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-GA-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⛔ |
| dsh-GA-GA-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-GA-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-GA-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-GA-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-GA-S2-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-GA-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⛔ |
| dsh-GA-GA-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-GA-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-GA-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-GA-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-GA-S3-CA | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-GA-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⛔ |
| dsh-GA-GA-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-GA-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-GA-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-GA-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-GA-S3-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-GA-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⛔ |
| dsh-GA-GA-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-GA-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-GA-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-GA-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-GA-GA-S4-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-GA-GA-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⛔ |
| dsh-GA-GA-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-GA-GA-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-GA-GA-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-GA-GA-S4-CA | H5 (重启后存储状态一致（resume from di) | ⛔ |
| dsh-GA-GA-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| dsh-GA-GA-S4-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| dsh-GA-GA-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⛔ |
| dsh-GA-GA-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| dsh-GA-GA-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| dsh-GA-GA-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| dsh-GA-GA-S4-CB | H5 (重启后存储状态一致（resume from di) | ⛔ |
| dsh-GA-GA-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-GA-GA-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-GA-GA-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⛔ |
| dsh-GA-GA-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⛔ |
| dsh-GA-GA-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⛔ |
| dsh-GA-GA-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⛔ |
| dsh-GA-GA-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-GA-GA-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-GA-GA-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-GA-GA-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-GA-GA-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-GA-GA-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-GA-GA-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-GA-GA-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-GA-GA-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-GA-GA-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-GA-GA-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-GA-GA-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-GA-GA-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-GA-GA-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⛔ |
| dsh-GA-GA-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⛔ |
| dsh-GA-GA-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⛔ |
| dsh-GA-GA-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⛔ |
| dsh-GA-GA-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-GA-GA-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-GA-GA-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-GA-GA-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-GA-GA-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-GA-GA-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-GA-GA-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-GA-GA-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-GA-GA-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-GA-GA-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-GA-GA-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-GA-GA-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S0-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| dsh-PRX-IC-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| dsh-PRX-IC-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| dsh-PRX-IC-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| dsh-PRX-IC-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| dsh-PRX-IC-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| dsh-PRX-IC-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| dsh-PRX-IC-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S0-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| dsh-PRX-IC-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| dsh-PRX-IC-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| dsh-PRX-IC-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| dsh-PRX-IC-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| dsh-PRX-IC-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| dsh-PRX-IC-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| dsh-PRX-IC-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| dsh-PRX-IC-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| dsh-PRX-IC-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| dsh-PRX-IC-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| dsh-PRX-IC-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S4-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| dsh-PRX-IC-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S4-CA | H5 (重启后存储状态一致（resume from di) | ⬜ |
| dsh-PRX-IC-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IC-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IC-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IC-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IC-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IC-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IC-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IC-S4-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IC-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IC-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IC-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IC-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IC-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| dsh-PRX-IC-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IC-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IC-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IC-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IC-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IC-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IC-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IC-S4-CB | H5 (重启后存储状态一致（resume from di) | ⬜ |
| dsh-PRX-IC-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-PRX-IC-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-PRX-IC-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-PRX-IC-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-PRX-IC-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-PRX-IC-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-PRX-IC-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-PRX-IC-S5-CA | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-PRX-IC-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-PRX-IC-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-PRX-IC-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-PRX-IC-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-PRX-IC-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-PRX-IC-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-PRX-IC-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-PRX-IC-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-PRX-IC-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-PRX-IC-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-PRX-IC-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-PRX-IC-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-PRX-IC-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-PRX-IC-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| dsh-PRX-IC-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-PRX-IC-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IC-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| dsh-PRX-IC-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| dsh-PRX-IC-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| dsh-PRX-IC-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| dsh-PRX-IC-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| dsh-PRX-IC-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| dsh-PRX-IC-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IC-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| dsh-PRX-IC-S5-CB | A11 (degenerate-terminal 重试(#) | ✅ |
| dsh-PRX-IC-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ✅ |
| dsh-PRX-IC-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ✅ |
| dsh-PRX-IC-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | 🔵 |
| dsh-PRX-IC-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ✅ |
| dsh-PRX-IC-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| dsh-PRX-IC-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| dsh-PRX-IC-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| dsh-PRX-IC-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| dsh-PRX-IC-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| dsh-PRX-IC-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| dsh-PRX-IC-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| dsh-PRX-IC-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| dsh-PRX-IC-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| dsh-PRX-IC-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| dsh-PRX-IC-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| dsh-PRX-IC-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-IR-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| dsh-PRX-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| dsh-PRX-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| dsh-PRX-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| dsh-PRX-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| dsh-PRX-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| dsh-PRX-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| dsh-PRX-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| dsh-PRX-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| dsh-PRX-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| dsh-PRX-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| dsh-PRX-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| dsh-PRX-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| dsh-PRX-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| dsh-PRX-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| dsh-PRX-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| dsh-PRX-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| dsh-PRX-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| dsh-PRX-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| dsh-PRX-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| dsh-PRX-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| dsh-PRX-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| dsh-PRX-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| dsh-PRX-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| dsh-PRX-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| dsh-PRX-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| dsh-PRX-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| dsh-PRX-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| dsh-PRX-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| dsh-PRX-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| dsh-PRX-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⛔ |
| dsh-PRX-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| dsh-PRX-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| dsh-PRX-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| dsh-PRX-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| dsh-PRX-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| dsh-PRX-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| dsh-PRX-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| dsh-PRX-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |

### pi（3 门 × 4 出站 × 7 场景 × 2 配置，有效 42 格）

| 格 ID | 层 | 覆盖 |
|---|---|---|
| pi-IC-IC-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IC-IC-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IC-IC-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IC-IC-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | — |
| pi-IC-IC-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-IC-IC-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IC-IC-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IC-IC-S0-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IC-IC-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| pi-IC-IC-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| pi-IC-IC-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| pi-IC-IC-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | — |
| pi-IC-IC-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | — |
| pi-IC-IC-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-IC-IC-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-IC-IC-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IC-IC-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IC-IC-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| pi-IC-IC-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| pi-IC-IC-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IC-IC-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IC-IC-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ✅ |
| pi-IC-IC-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| pi-IC-IC-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-IC-IC-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | — |
| pi-IC-IC-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | — |
| pi-IC-IC-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IC-IC-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IC-IC-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IC-IC-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | — |
| pi-IC-IC-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| pi-IC-IC-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IC-IC-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IC-IC-S0-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IC-IC-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| pi-IC-IC-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| pi-IC-IC-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| pi-IC-IC-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | — |
| pi-IC-IC-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | — |
| pi-IC-IC-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-IC-IC-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-IC-IC-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IC-IC-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IC-IC-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| pi-IC-IC-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| pi-IC-IC-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IC-IC-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IC-IC-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ✅ |
| pi-IC-IC-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | 🔵 |
| pi-IC-IC-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-IC-IC-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | — |
| pi-IC-IC-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| pi-IC-IC-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IC-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IC-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IC-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IC-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IC-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IC-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IC-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IC-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IC-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IC-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IC-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IC-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IC-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IC-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IC-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IC-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IC-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IC-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IC-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IC-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IC-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IC-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IC-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IC-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IC-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IC-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IC-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IC-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IC-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IC-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IC-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| pi-IC-IC-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IC-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IC-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IC-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IC-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IC-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IC-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IC-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IC-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IC-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IC-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IC-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IC-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IC-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IC-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IC-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IC-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IC-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IC-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IC-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| pi-IC-IC-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IC-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IC-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IC-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IC-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IC-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IC-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IC-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IC-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IC-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IC-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IC-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IC-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IC-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IC-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IC-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IC-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IC-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IC-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IC-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| pi-IC-IC-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IC-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IC-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IC-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IC-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IC-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IC-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IC-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IC-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IC-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IC-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IC-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IC-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IC-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IC-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IC-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IC-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IC-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IC-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IC-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| pi-IC-IC-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IC-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IC-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IC-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IC-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IC-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IC-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IC-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IC-IC-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IC-IC-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IC-IC-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| pi-IC-IC-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| pi-IC-IC-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IC-IC-S4-CA | D8 (pck（prompt_cache_key）平面，) | 🔵 |
| pi-IC-IC-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IC-IC-S4-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IC-IC-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-IC-IC-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-IC-IC-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IC-IC-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IC-IC-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| pi-IC-IC-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| pi-IC-IC-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| pi-IC-IC-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IC-IC-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IC-IC-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| pi-IC-IC-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| pi-IC-IC-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-IC-IC-S4-CA | H5 (重启后存储状态一致（resume from di) | 🔵 |
| pi-IC-IC-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IC-IC-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IC-IC-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IC-IC-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | — |
| pi-IC-IC-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-IC-IC-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IC-IC-S4-CB | D8 (pck（prompt_cache_key）平面，) | 🔵 |
| pi-IC-IC-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IC-IC-S4-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IC-IC-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-IC-IC-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-IC-IC-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IC-IC-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IC-IC-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| pi-IC-IC-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| pi-IC-IC-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| pi-IC-IC-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IC-IC-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IC-IC-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ✅ |
| pi-IC-IC-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| pi-IC-IC-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-IC-IC-S4-CB | H5 (重启后存储状态一致（resume from di) | 🔵 |
| pi-IC-IC-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IC-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IC-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IC-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IC-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IC-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IC-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IC-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IC-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| pi-IC-IC-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| pi-IC-IC-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| pi-IC-IC-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| pi-IC-IC-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IC-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IC-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IC-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IC-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IC-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IC-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IC-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IC-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IC-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IC-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IC-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IC-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IC-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IC-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IC-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IC-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IC-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IC-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IC-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IC-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IC-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| pi-IC-IC-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| pi-IC-IC-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| pi-IC-IC-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| pi-IC-IC-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IC-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IC-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IC-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IC-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IC-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IC-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IC-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IC-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IC-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IC-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IC-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-IR-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-IC-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-IC-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IC-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IC-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IC-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IC-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IC-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IC-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IC-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IC-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IC-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IC-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IC-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IC-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IC-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IC-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-IC-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IC-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IC-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IC-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IC-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IC-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IC-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IC-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IC-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-IR-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IR-IR-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IR-IR-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IR-IR-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | — |
| pi-IR-IR-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-IR-IR-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IR-IR-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IR-IR-S0-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IR-IR-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| pi-IR-IR-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| pi-IR-IR-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| pi-IR-IR-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | — |
| pi-IR-IR-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | — |
| pi-IR-IR-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| pi-IR-IR-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ❌ |
| pi-IR-IR-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IR-IR-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IR-IR-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| pi-IR-IR-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| pi-IR-IR-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IR-IR-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IR-IR-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| pi-IR-IR-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| pi-IR-IR-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-IR-IR-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | — |
| pi-IR-IR-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | — |
| pi-IR-IR-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IR-IR-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IR-IR-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IR-IR-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| pi-IR-IR-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-IR-IR-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IR-IR-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IR-IR-S0-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IR-IR-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| pi-IR-IR-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| pi-IR-IR-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| pi-IR-IR-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | — |
| pi-IR-IR-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | — |
| pi-IR-IR-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-IR-IR-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-IR-IR-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IR-IR-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IR-IR-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| pi-IR-IR-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ❌ |
| pi-IR-IR-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IR-IR-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IR-IR-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| pi-IR-IR-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| pi-IR-IR-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-IR-IR-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | — |
| pi-IR-IR-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | — |
| pi-IR-IR-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IR-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IR-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IR-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IR-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IR-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IR-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IR-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IR-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IR-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IR-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IR-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IR-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IR-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IR-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IR-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IR-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IR-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IR-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IR-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IR-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IR-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IR-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IR-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IR-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IR-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IR-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IR-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IR-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IR-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IR-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IR-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| pi-IR-IR-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IR-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IR-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IR-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IR-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IR-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IR-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IR-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IR-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IR-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IR-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IR-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IR-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IR-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IR-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IR-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IR-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IR-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IR-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IR-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| pi-IR-IR-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IR-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IR-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IR-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IR-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IR-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IR-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IR-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IR-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IR-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IR-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IR-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IR-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IR-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IR-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IR-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IR-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IR-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IR-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IR-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| pi-IR-IR-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IR-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IR-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IR-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IR-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IR-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IR-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IR-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IR-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IR-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IR-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IR-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IR-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IR-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IR-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IR-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IR-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IR-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IR-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IR-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| pi-IR-IR-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IR-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IR-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IR-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IR-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IR-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IR-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IR-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IR-IR-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IR-IR-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IR-IR-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| pi-IR-IR-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-IR-IR-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IR-IR-S4-CA | D8 (pck（prompt_cache_key）平面，) | ✅ |
| pi-IR-IR-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IR-IR-S4-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IR-IR-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ❌ |
| pi-IR-IR-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ❌ |
| pi-IR-IR-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IR-IR-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IR-IR-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | 🔵 |
| pi-IR-IR-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| pi-IR-IR-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| pi-IR-IR-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IR-IR-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IR-IR-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| pi-IR-IR-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| pi-IR-IR-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-IR-IR-S4-CA | H5 (重启后存储状态一致（resume from di) | 🔵 |
| pi-IR-IR-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ✅ |
| pi-IR-IR-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-IR-IR-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-IR-IR-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-IR-IR-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | — |
| pi-IR-IR-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-IR-IR-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-IR-IR-S4-CB | D8 (pck（prompt_cache_key）平面，) | ✅ |
| pi-IR-IR-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-IR-IR-S4-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-IR-IR-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-IR-IR-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-IR-IR-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-IR-IR-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-IR-IR-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | 🔵 |
| pi-IR-IR-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| pi-IR-IR-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| pi-IR-IR-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-IR-IR-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-IR-IR-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | 🔵 |
| pi-IR-IR-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| pi-IR-IR-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | 🔵 |
| pi-IR-IR-S4-CB | H5 (重启后存储状态一致（resume from di) | 🔵 |
| pi-IR-IR-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ✅ |
| pi-IR-IR-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IR-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IR-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IR-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IR-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IR-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IR-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IR-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IR-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| pi-IR-IR-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| pi-IR-IR-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| pi-IR-IR-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| pi-IR-IR-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IR-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IR-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IR-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IR-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IR-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IR-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IR-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IR-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IR-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IR-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IR-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-IR-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-IR-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-IR-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-IR-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-IR-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-IR-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-IR-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-IR-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-IR-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-IR-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| pi-IR-IR-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| pi-IR-IR-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| pi-IR-IR-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| pi-IR-IR-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-IR-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-IR-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-IR-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-IR-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-IR-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-IR-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-IR-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-IR-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-IR-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-IR-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-IR-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-IR-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-IR-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-IR-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-IR-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-IR-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-IR-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-IR-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-IR-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-IR-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-IR-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-IR-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-IR-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-IR-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-IR-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-IR-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-IR-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-IR-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-IR-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-IR-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-IR-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-IR-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-IR-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-IR-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-IC-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-AM-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-IR-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-AM-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-AM-AM-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-AM-AM-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-AM-AM-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | — |
| pi-AM-AM-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-AM-AM-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-AM-AM-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-AM-AM-S0-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-AM-AM-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ❌ |
| pi-AM-AM-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| pi-AM-AM-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| pi-AM-AM-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| pi-AM-AM-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| pi-AM-AM-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-AM-AM-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-AM-AM-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-AM-AM-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-AM-AM-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ✅ |
| pi-AM-AM-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| pi-AM-AM-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-AM-AM-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-AM-AM-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ✅ |
| pi-AM-AM-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| pi-AM-AM-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-AM-AM-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| pi-AM-AM-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| pi-AM-AM-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-AM-AM-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-AM-AM-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-AM-AM-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | — |
| pi-AM-AM-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-AM-AM-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-AM-AM-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-AM-AM-S0-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-AM-AM-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| pi-AM-AM-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| pi-AM-AM-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| pi-AM-AM-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | — |
| pi-AM-AM-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | — |
| pi-AM-AM-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-AM-AM-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-AM-AM-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-AM-AM-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-AM-AM-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ❌ |
| pi-AM-AM-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ✅ |
| pi-AM-AM-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-AM-AM-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-AM-AM-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| pi-AM-AM-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ✅ |
| pi-AM-AM-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-AM-AM-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | — |
| pi-AM-AM-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| pi-AM-AM-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-AM-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-AM-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-AM-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-AM-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-AM-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-AM-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-AM-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-AM-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-AM-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-AM-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-AM-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-AM-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-AM-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-AM-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-AM-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-AM-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-AM-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-AM-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-AM-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-AM-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-AM-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-AM-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-AM-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-AM-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-AM-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-AM-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-AM-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-AM-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-AM-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-AM-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-AM-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| pi-AM-AM-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-AM-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-AM-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-AM-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-AM-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-AM-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-AM-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-AM-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-AM-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-AM-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-AM-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-AM-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-AM-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-AM-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-AM-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-AM-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-AM-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-AM-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-AM-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-AM-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| pi-AM-AM-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-AM-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-AM-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-AM-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-AM-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-AM-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-AM-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-AM-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-AM-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-AM-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-AM-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-AM-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-AM-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-AM-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-AM-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-AM-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-AM-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-AM-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-AM-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-AM-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| pi-AM-AM-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-AM-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-AM-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-AM-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-AM-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-AM-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-AM-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-AM-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-AM-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-AM-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-AM-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-AM-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-AM-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-AM-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-AM-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-AM-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-AM-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-AM-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-AM-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-AM-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| pi-AM-AM-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-AM-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-AM-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-AM-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-AM-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-AM-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-AM-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-AM-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-AM-AM-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-AM-AM-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-AM-AM-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ✅ |
| pi-AM-AM-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| pi-AM-AM-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-AM-AM-S4-CA | D8 (pck（prompt_cache_key）平面，) | 🔵 |
| pi-AM-AM-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-AM-AM-S4-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-AM-AM-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-AM-AM-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-AM-AM-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-AM-AM-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-AM-AM-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| pi-AM-AM-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| pi-AM-AM-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| pi-AM-AM-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-AM-AM-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-AM-AM-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ❌ |
| pi-AM-AM-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| pi-AM-AM-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ✅ |
| pi-AM-AM-S4-CA | H5 (重启后存储状态一致（resume from di) | 🔵 |
| pi-AM-AM-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ✅ |
| pi-AM-AM-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| pi-AM-AM-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| pi-AM-AM-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| pi-AM-AM-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| pi-AM-AM-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| pi-AM-AM-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| pi-AM-AM-S4-CB | D8 (pck（prompt_cache_key）平面，) | 🔵 |
| pi-AM-AM-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| pi-AM-AM-S4-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| pi-AM-AM-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ✅ |
| pi-AM-AM-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ✅ |
| pi-AM-AM-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| pi-AM-AM-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| pi-AM-AM-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ✅ |
| pi-AM-AM-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| pi-AM-AM-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| pi-AM-AM-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| pi-AM-AM-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| pi-AM-AM-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | 🔵 |
| pi-AM-AM-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| pi-AM-AM-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | 🔵 |
| pi-AM-AM-S4-CB | H5 (重启后存储状态一致（resume from di) | 🔵 |
| pi-AM-AM-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ✅ |
| pi-AM-AM-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-AM-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-AM-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-AM-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-AM-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-AM-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-AM-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-AM-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-AM-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| pi-AM-AM-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| pi-AM-AM-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| pi-AM-AM-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| pi-AM-AM-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-AM-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-AM-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-AM-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-AM-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-AM-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-AM-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-AM-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-AM-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-AM-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-AM-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-AM-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-AM-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-AM-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-AM-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-AM-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-AM-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-AM-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-AM-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-AM-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-AM-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-AM-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| pi-AM-AM-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| pi-AM-AM-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| pi-AM-AM-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| pi-AM-AM-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-AM-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-AM-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-AM-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-AM-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-AM-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-AM-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-AM-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-AM-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-AM-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-AM-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-AM-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| pi-AM-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| pi-AM-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| pi-AM-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| pi-AM-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| pi-AM-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| pi-AM-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| pi-AM-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| pi-AM-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| pi-AM-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| pi-AM-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| pi-AM-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| pi-AM-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| pi-AM-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| pi-AM-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| pi-AM-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| pi-AM-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| pi-AM-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| pi-AM-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| pi-AM-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| pi-AM-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| pi-AM-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| pi-AM-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |

### codex（2 门 × 4 出站 × 7 场景 × 2 配置，有效 28 格）

| 格 ID | 层 | 覆盖 |
|---|---|---|
| codex-IR-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IC-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| codex-IR-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| codex-IR-IR-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| codex-IR-IR-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| codex-IR-IR-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| codex-IR-IR-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ❌ |
| codex-IR-IR-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| codex-IR-IR-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| codex-IR-IR-S0-CA | A11 (degenerate-terminal 重试(#) | 🔵 |
| codex-IR-IR-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ❌ |
| codex-IR-IR-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ❌ |
| codex-IR-IR-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ❌ |
| codex-IR-IR-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| codex-IR-IR-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| codex-IR-IR-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| codex-IR-IR-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| codex-IR-IR-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| codex-IR-IR-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | 🔵 |
| codex-IR-IR-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| codex-IR-IR-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| codex-IR-IR-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| codex-IR-IR-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| codex-IR-IR-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | — |
| codex-IR-IR-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| codex-IR-IR-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | 🔵 |
| codex-IR-IR-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| codex-IR-IR-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| codex-IR-IR-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ✅ |
| codex-IR-IR-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ✅ |
| codex-IR-IR-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | 🔵 |
| codex-IR-IR-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⚠️ |
| codex-IR-IR-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ✅ |
| codex-IR-IR-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ✅ |
| codex-IR-IR-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ✅ |
| codex-IR-IR-S0-CB | A11 (degenerate-terminal 重试(#) | 🔵 |
| codex-IR-IR-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ✅ |
| codex-IR-IR-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ✅ |
| codex-IR-IR-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ✅ |
| codex-IR-IR-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | 🔵 |
| codex-IR-IR-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | 🔵 |
| codex-IR-IR-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | 🔵 |
| codex-IR-IR-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | 🔵 |
| codex-IR-IR-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ✅ |
| codex-IR-IR-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ✅ |
| codex-IR-IR-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | 🔵 |
| codex-IR-IR-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | 🔵 |
| codex-IR-IR-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ✅ |
| codex-IR-IR-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | 🔵 |
| codex-IR-IR-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | — |
| codex-IR-IR-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | — |
| codex-IR-IR-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | 🔵 |
| codex-IR-IR-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ✅ |
| codex-IR-IR-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | 🔵 |
| codex-IR-IR-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| codex-IR-IR-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| codex-IR-IR-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| codex-IR-IR-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| codex-IR-IR-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S4-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| codex-IR-IR-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S4-CA | H5 (重启后存储状态一致（resume from di) | ⬜ |
| codex-IR-IR-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S4-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| codex-IR-IR-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S4-CB | H5 (重启后存储状态一致（resume from di) | ⬜ |
| codex-IR-IR-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| codex-IR-IR-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| codex-IR-IR-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| codex-IR-IR-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| codex-IR-IR-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-IR-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-IR-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-IR-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-IR-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-IR-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-IR-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-IR-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-IR-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-IR-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-IR-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| codex-IR-IR-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| codex-IR-IR-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| codex-IR-IR-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| codex-IR-IR-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-IR-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-IR-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-IR-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-IR-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-IR-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-IR-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-IR-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-IR-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-IR-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-IR-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-IR-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| codex-IR-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IR-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IR-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IR-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IR-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IR-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IR-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IR-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IR-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IR-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IR-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IR-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IR-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IR-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IR-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| codex-IR-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IR-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IR-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IR-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IR-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IR-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IR-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IR-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| codex-IC-IC-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| codex-IC-IC-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| codex-IC-IC-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| codex-IC-IC-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| codex-IC-IC-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| codex-IC-IC-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| codex-IC-IC-S0-CA | A11 (degenerate-terminal 重试(#) | ⛔ |
| codex-IC-IC-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ⛔ |
| codex-IC-IC-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ⛔ |
| codex-IC-IC-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⛔ |
| codex-IC-IC-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⛔ |
| codex-IC-IC-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⛔ |
| codex-IC-IC-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| codex-IC-IC-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| codex-IC-IC-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| codex-IC-IC-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| codex-IC-IC-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| codex-IC-IC-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| codex-IC-IC-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| codex-IC-IC-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| codex-IC-IC-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| codex-IC-IC-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| codex-IC-IC-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| codex-IC-IC-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⛔ |
| codex-IC-IC-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | ⛔ |
| codex-IC-IC-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ⛔ |
| codex-IC-IC-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⛔ |
| codex-IC-IC-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⛔ |
| codex-IC-IC-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⛔ |
| codex-IC-IC-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⛔ |
| codex-IC-IC-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ⛔ |
| codex-IC-IC-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⛔ |
| codex-IC-IC-S0-CB | A11 (degenerate-terminal 重试(#) | ⛔ |
| codex-IC-IC-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ⛔ |
| codex-IC-IC-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ⛔ |
| codex-IC-IC-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⛔ |
| codex-IC-IC-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⛔ |
| codex-IC-IC-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⛔ |
| codex-IC-IC-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⛔ |
| codex-IC-IC-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⛔ |
| codex-IC-IC-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⛔ |
| codex-IC-IC-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⛔ |
| codex-IC-IC-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⛔ |
| codex-IC-IC-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⛔ |
| codex-IC-IC-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⛔ |
| codex-IC-IC-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⛔ |
| codex-IC-IC-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⛔ |
| codex-IC-IC-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⛔ |
| codex-IC-IC-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⛔ |
| codex-IC-IC-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⛔ |
| codex-IC-IC-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | ⛔ |
| codex-IC-IC-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| codex-IC-IC-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| codex-IC-IC-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| codex-IC-IC-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| codex-IC-IC-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S4-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| codex-IC-IC-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S4-CA | H5 (重启后存储状态一致（resume from di) | ⬜ |
| codex-IC-IC-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S4-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| codex-IC-IC-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S4-CB | H5 (重启后存储状态一致（resume from di) | ⬜ |
| codex-IC-IC-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| codex-IC-IC-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| codex-IC-IC-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| codex-IC-IC-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| codex-IC-IC-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IC-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IC-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IC-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IC-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IC-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IC-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IC-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IC-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IC-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IC-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| codex-IC-IC-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| codex-IC-IC-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| codex-IC-IC-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| codex-IC-IC-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IC-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IC-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IC-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IC-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IC-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IC-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IC-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IC-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IC-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IC-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IC-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-IR-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| codex-IC-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| codex-IC-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| codex-IC-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| codex-IC-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| codex-IC-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| codex-IC-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| codex-IC-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| codex-IC-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| codex-IC-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| codex-IC-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| codex-IC-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| codex-IC-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| codex-IC-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| codex-IC-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| codex-IC-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| codex-IC-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| codex-IC-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| codex-IC-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| codex-IC-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| codex-IC-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| codex-IC-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| codex-IC-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| codex-IC-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| codex-IC-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |

### opencode（1 门 × 4 出站 × 7 场景 × 2 配置，有效 14 格）

| 格 ID | 层 | 覆盖 |
|---|---|---|
| opencode-IC-IC-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S0-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| opencode-IC-IC-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| opencode-IC-IC-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| opencode-IC-IC-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| opencode-IC-IC-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| opencode-IC-IC-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| opencode-IC-IC-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| opencode-IC-IC-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S0-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| opencode-IC-IC-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| opencode-IC-IC-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| opencode-IC-IC-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| opencode-IC-IC-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| opencode-IC-IC-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| opencode-IC-IC-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| opencode-IC-IC-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| opencode-IC-IC-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| opencode-IC-IC-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| opencode-IC-IC-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| opencode-IC-IC-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S4-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| opencode-IC-IC-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S4-CA | H5 (重启后存储状态一致（resume from di) | ⬜ |
| opencode-IC-IC-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S4-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| opencode-IC-IC-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S4-CB | H5 (重启后存储状态一致（resume from di) | ⬜ |
| opencode-IC-IC-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| opencode-IC-IC-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| opencode-IC-IC-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| opencode-IC-IC-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| opencode-IC-IC-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IC-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IC-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IC-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IC-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IC-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IC-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IC-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IC-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IC-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IC-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| opencode-IC-IC-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| opencode-IC-IC-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| opencode-IC-IC-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| opencode-IC-IC-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IC-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IC-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IC-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IC-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IC-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IC-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IC-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IC-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IC-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IC-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IC-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-IR-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| opencode-IC-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| opencode-IC-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode-IC-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode-IC-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode-IC-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode-IC-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode-IC-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode-IC-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode-IC-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode-IC-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode-IC-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode-IC-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode-IC-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode-IC-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode-IC-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode-IC-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| opencode-IC-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode-IC-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode-IC-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode-IC-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode-IC-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode-IC-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode-IC-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode-IC-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |

### opencode2（1 门 × 4 出站 × 7 场景 × 2 配置，有效 14 格）

| 格 ID | 层 | 覆盖 |
|---|---|---|
| opencode2-IR-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IC-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| opencode2-IR-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S0-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| opencode2-IR-IR-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| opencode2-IR-IR-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| opencode2-IR-IR-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| opencode2-IR-IR-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| opencode2-IR-IR-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| opencode2-IR-IR-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| opencode2-IR-IR-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S0-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| opencode2-IR-IR-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| opencode2-IR-IR-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| opencode2-IR-IR-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| opencode2-IR-IR-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| opencode2-IR-IR-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| opencode2-IR-IR-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| opencode2-IR-IR-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| opencode2-IR-IR-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| opencode2-IR-IR-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| opencode2-IR-IR-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| opencode2-IR-IR-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S4-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| opencode2-IR-IR-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S4-CA | H5 (重启后存储状态一致（resume from di) | ⬜ |
| opencode2-IR-IR-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S4-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| opencode2-IR-IR-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S4-CB | H5 (重启后存储状态一致（resume from di) | ⬜ |
| opencode2-IR-IR-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| opencode2-IR-IR-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| opencode2-IR-IR-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| opencode2-IR-IR-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| opencode2-IR-IR-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-IR-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-IR-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-IR-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-IR-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-IR-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-IR-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-IR-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-IR-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-IR-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-IR-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| opencode2-IR-IR-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| opencode2-IR-IR-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| opencode2-IR-IR-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| opencode2-IR-IR-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-IR-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-IR-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-IR-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-IR-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-IR-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-IR-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-IR-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-IR-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-IR-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-IR-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-IR-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-AM-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-AM-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-AM-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-AM-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-AM-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-AM-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-AM-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-AM-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-AM-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-AM-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-AM-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-AM-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-AM-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-AM-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| opencode2-IR-AM-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-AM-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-AM-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-AM-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-AM-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-AM-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-AM-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-AM-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| opencode2-IR-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| opencode2-IR-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| opencode2-IR-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| opencode2-IR-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| opencode2-IR-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| opencode2-IR-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| opencode2-IR-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| opencode2-IR-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| opencode2-IR-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| opencode2-IR-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| opencode2-IR-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| opencode2-IR-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| opencode2-IR-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| opencode2-IR-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| opencode2-IR-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| opencode2-IR-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| opencode2-IR-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| opencode2-IR-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| opencode2-IR-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| opencode2-IR-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| opencode2-IR-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| opencode2-IR-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |

### claude（1 门 × 4 出站 × 7 场景 × 2 配置，有效 14 格）

| 格 ID | 层 | 覆盖 |
|---|---|---|
| claude-AM-IC-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-IC-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-IC-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-IC-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-IC-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-IC-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-IC-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-IC-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-IC-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-IC-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-IC-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-IC-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-IC-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-IC-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| claude-AM-IC-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-IC-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-IC-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-IC-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-IC-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-IC-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-IC-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-IC-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-IR-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-IR-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-IR-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-IR-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-IR-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-IR-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-IR-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-IR-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-IR-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-IR-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-IR-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-IR-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-IR-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-IR-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| claude-AM-IR-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-IR-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-IR-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-IR-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-IR-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-IR-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-IR-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-IR-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S0-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S0-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S0-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S0-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S0-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S0-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S0-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S0-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S0-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S0-CA | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| claude-AM-AM-S0-CA | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| claude-AM-AM-S0-CA | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| claude-AM-AM-S0-CA | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| claude-AM-AM-S0-CA | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| claude-AM-AM-S0-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S0-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S0-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S0-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S0-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S0-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S0-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S0-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S0-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S0-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S0-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S0-CA | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| claude-AM-AM-S0-CA | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| claude-AM-AM-S0-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S0-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S0-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S0-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S0-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S0-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S0-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S0-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S0-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S0-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S0-CB | A1 (不该压时不压（新读内容在 protected z) | ⬜ |
| claude-AM-AM-S0-CB | A2 (该压时压（超阈值场景 fold fires）) | ⬜ |
| claude-AM-AM-S0-CB | A3 (多次压缩正常（二次注入后再次 fold，状态回收) | ⬜ |
| claude-AM-AM-S0-CB | A7 (每次回收大小符合推荐（每 fold 的 shri) | ⬜ |
| claude-AM-AM-S0-CB | A9 (无碎压缩（单 turn 内 fold 次数 ≤2) | ⬜ |
| claude-AM-AM-S0-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S0-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S0-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S0-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S0-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S0-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S0-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S0-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S0-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S0-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S0-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S0-CB | H1 (fold 块内容断言（特定情况检查存储内容：fo) | ⬜ |
| claude-AM-AM-S0-CB | H2 (解压还原字节稳定（decompress 还原与折) | ⬜ |
| claude-AM-AM-S0-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S1-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S1-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S1-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S1-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S1-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S1-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S1-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S1-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S1-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S1-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S1-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S1-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S1-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S1-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S1-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S1-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S1-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S1-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S1-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S1-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S1-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S2-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S2-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S2-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S2-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S2-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S2-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S2-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S2-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S2-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S2-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S2-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S2-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S2-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S2-CA | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| claude-AM-AM-S2-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S2-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S2-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S2-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S2-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S2-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S2-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S2-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S2-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S2-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S2-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S2-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S2-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S2-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S2-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S2-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S2-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S2-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S2-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S2-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S2-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S2-CB | B5 (切模型后新上游缓存预热（新上游稳态 hit% ≥) | ⬜ |
| claude-AM-AM-S2-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S2-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S2-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S2-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S2-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S2-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S2-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S2-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S3-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S3-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S3-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S3-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S3-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S3-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S3-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S3-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S3-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S3-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S3-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S3-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S3-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S3-CA | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| claude-AM-AM-S3-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S3-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S3-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S3-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S3-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S3-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S3-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S3-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S3-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S3-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S3-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S3-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S3-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S3-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S3-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S3-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S3-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S3-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S3-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S3-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S3-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S3-CB | B7 (回退后缓存不永久塌方（回退后 N 轮内 hit%) | ⬜ |
| claude-AM-AM-S3-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S3-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S3-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S3-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S3-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S3-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S3-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S3-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S4-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S4-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S4-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S4-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S4-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S4-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S4-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S4-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S4-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S4-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S4-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S4-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S4-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S4-CA | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| claude-AM-AM-S4-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S4-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S4-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S4-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S4-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S4-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S4-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S4-CA | H5 (重启后存储状态一致（resume from di) | ⬜ |
| claude-AM-AM-S4-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S4-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S4-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S4-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S4-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S4-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S4-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S4-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S4-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S4-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S4-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S4-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S4-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S4-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S4-CB | B4 (重启后缓存恢复（resume 后稳态 hit% ) | ⬜ |
| claude-AM-AM-S4-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S4-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S4-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S4-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S4-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S4-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S4-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S4-CB | H5 (重启后存储状态一致（resume from di) | ⬜ |
| claude-AM-AM-S4-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S5-CA | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S5-CA | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S5-CA | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S5-CA | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S5-CA | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S5-CA | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S5-CA | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S5-CA | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S5-CA | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S5-CA | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| claude-AM-AM-S5-CA | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| claude-AM-AM-S5-CA | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| claude-AM-AM-S5-CA | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| claude-AM-AM-S5-CA | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S5-CA | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S5-CA | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S5-CA | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S5-CA | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S5-CA | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S5-CA | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S5-CA | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S5-CA | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S5-CA | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S5-CA | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S5-CA | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-AM-S5-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-AM-S5-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-AM-S5-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-AM-S5-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-AM-S5-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-AM-S5-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-AM-S5-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-AM-S5-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-AM-S5-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-AM-S5-CB | A4 (不频繁压缩（相邻 fold 间隔/turn 数 ) | ⬜ |
| claude-AM-AM-S5-CB | A5 (不出现该压不压（超阈值后 N 轮内必 fold）) | ⬜ |
| claude-AM-AM-S5-CB | A6 (压缩报错可恢复（注入失败路径后后续轮次正常，不崩) | ⬜ |
| claude-AM-AM-S5-CB | A8 (不自作主张压缩（低上下文、无 nudge/pre) | ⬜ |
| claude-AM-AM-S5-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-AM-S5-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-AM-S5-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-AM-S5-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-AM-S5-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-AM-S5-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-AM-S5-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-AM-S5-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-AM-S5-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-AM-S5-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-AM-S5-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-AM-S5-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |
| claude-AM-GA-S6-CB | D2 (流量走 bili（recorder 有请求 = ) | ⬜ |
| claude-AM-GA-S6-CB | D3 (工具调用在 wire 上（出站请求 body.t) | ⬜ |
| claude-AM-GA-S6-CB | D4 (pluginAgent 自报（宿主报 bili ) | ⬜ |
| claude-AM-GA-S6-CB | D5 (硬 nudge 注入（nudge INJECT ) | ⬜ |
| claude-AM-GA-S6-CB | D6 (标记词回忆（fold 后的折叠上下文能召回早期 ) | ⬜ |
| claude-AM-GA-S6-CB | D7 (无 unknown-tool 循环（日志无 un) | ⬜ |
| claude-AM-GA-S6-CB | D8 (pck（prompt_cache_key）平面，) | ⬜ |
| claude-AM-GA-S6-CB | D10 (输出预算字段按 wire 写出保真：主对话/旁路) | ⬜ |
| claude-AM-GA-S6-CB | A11 (degenerate-terminal 重试(#) | ⬜ |
| claude-AM-GA-S6-CB | B1 (总体缓存命中率正常（稳态段 Σcached/Σp) | ⬜ |
| claude-AM-GA-S6-CB | B2 (每次缓存命中正常（稳态段逐调用 hit% ≥ 下) | ⬜ |
| claude-AM-GA-S6-CB | B3 (不出现压缩一次 miss 多次（每次 fold ) | ⬜ |
| claude-AM-GA-S6-CB | B8 (冷启动首调（新会话第一次调用 cached≈0；) | ⬜ |
| claude-AM-GA-S6-CB | B6 (切出站 wire 后缓存恢复（切换后稳态 hit) | ⬜ |
| claude-AM-GA-S6-CB | G1 (每调用耗时（p50/p95/max，对照 bas) | ⬜ |
| claude-AM-GA-S6-CB | G2 (会话增长下耗时曲线（按 prompt token) | ⬜ |
| claude-AM-GA-S6-CB | H3 (超大字段扫描（存储无爆炸字段：单 JSON 字段) | ⬜ |
| claude-AM-GA-S6-CB | H4 (存储性能（存储文件读延迟 / 总字节随 fold) | ⬜ |
| claude-AM-GA-S6-CB | H6 (msgid 平面（车道客户端 msgid 必须落) | ⬜ |
| claude-AM-GA-S6-CB | H7 (新 Envelope 覆盖（#8117 新协议,) | ⬜ |
| claude-AM-GA-S6-CB | H8 (旧 Envelope 覆盖（#8117 旧协议,) | ⬜ |
| claude-AM-GA-S6-CB | P1 (P1 出站线形保真：recorder 逐调观测的) | ⬜ |

## 扩展宿主（50 格，S0+S4 × 4 出站 × 2 配置）

| 宿主 | 格数 | 已点亮断言数 |
|---|---|---|
| omp (ext1) | 4 | 55 |
| zcode (ext1) | 4 | 0 |
| kimi (ext1) | 4 | 0 |
| hermes (ext1) | 4 | 0 |
| gemini (ext2) | 2 | 0 |
| qwen (ext2) | 2 | 0 |
| goose (ext2) | 2 | 0 |
| iflow (ext2) | 2 | 0 |
| antigravity (ext2) | 2 | 0 |
| workbuddy (ext2) | 2 | 0 |
| copilot (ext3) | 2 | 0 |
| aider (ext3) | 2 | 0 |
| crush (ext3) | 2 | 0 |
| zed (ext3) | 2 | 0 |
| jcode (ext3) | 2 | 0 |
| qoder (ext3) | 2 | 0 |
| codebuddy (ext3) | 2 | 0 |
| trae (ext3) | 2 | 0 |
| mcode (ext3) | 2 | 0 |
| amp (ext3) | 2 | 0 |
| kiro (ext3) | 2 | 0 |

**格级点亮: 656/1672 已跑断言位**（全矩阵有效格 232：主流 182 + 扩展 50）。
