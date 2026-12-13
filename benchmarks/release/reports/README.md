# reports/

billion-context 发版 benchmark 的报告存档(对标 `gate-reports/`:那边存功能 gate 的报告与矩阵,这边存记忆能力 benchmark 的跑批报告)。

每次发版前跑 `benchmark/release-bench.sh` 得到一份归档报告,再用 `benchmark/publish-report.sh <label>` 把它提交进本目录并开一个存档 PR。日积月累就是一条「记忆能力随版本涨跌」的可追溯曲线。

## 目录结构

- `runs/<label>/` — 每次跑批一份归档,目录名 = 归档标签(默认 `<bili版本>-<日期>`,如 `0.1.219-20261209`)。每份含:
  - `report.md` — 人读报告(总览表 + 每数据集双臂明细)
  - `report.html` — 网页版(同内容)
  - `summary.json` — 机器可读指标(准确率/耗时/token/步数,供 diff 与趋势)
  - `meta.json` — 本次元数据(bili 版本 / 镜像 ID / 模型 / 端点 / 题数 / 分片 / 数据集)
- `LATEST.md` — 历史汇总,最新在上,**自动算每次与上次的指标差值**。由 `publish-report.sh` 从 `runs/` 全量重渲染(幂等,勿手改;数据源是各 `runs/<label>/`)。
- `findings/` — 诊断留档(每次跑批暴露的可疑/红格一份:`<日期>-<主题>.md`,讲清楚是哪个数据集哪个臂、证据、定性、处置)。对标 `gate-reports/findings/`。产品级缺陷同时开 issue,这里留一条指向它的诊断记录。

## 入库 vs 留本地

- **入库(本目录)**:只有上面这些**小报告产物**(每份 KB 级)。这是「跑完提交 PR 保存」的东西。
- **留本地(永不入库)**:原始跑批数据 `results/runs/<label>/`(transcript / oc-home 会话存储 / call-log,数百 MB)留在跑批工作区,`.gitignore` 掉。本目录只收提炼后的报告,不收原始日志。

## 怎么读(回归判据)

看 `LATEST.md` 差值行 + 对应 `runs/<label>/report.md` 总览表:

1. **bc 臂准确率不能比上个发版版本明显下降**(同数据集同规模)。±2 分以内 = 判分器随机噪声;下降 >3 分要查原因(看本地 `results/runs/<label>/<ds>/bc/*/metrics.json` 的 judge 字段与 call-log;调用/裁判失败的题不计入分母)。
2. **full 臂是参照系**:full 大幅下降通常不是 bc 的锅,是模型端点/服务问题(换端点重跑或查 GPU)。
3. **bc 臂耗时/token 是成本指标**:bc 本就该比 full 多花(压缩、检索都是额外调用),看趋势不看绝对值。
4. **垃圾 run 自动剔除**(steps=0 且无输出 = 超时/连接失败,不算答错);但「有效样本」骤降说明基础设施在吞题,先修环境再下结论。
5. **bc 的定位是让超窗任务可行,不是所有指标都赢 full**:LME 塞得进窗时压缩是净损失(已知特性,不算回归);MAB 超窗是 bc 主场。详见 `RELEASE.md`。

## 历史基线

- 2026-12-07,v0.1.202,qwen4-35b-a3b:LME full 80.8% / bc 71.4%(500 题);MAB full 66.1% / bc 60.1%(可比口径,剔除旧 harness 判分失败题后;原始 56.2/48.8 被旧 harness「判分失败当答错」污染,见 `findings/`)。
- 2026-12-10,v0.1.219,qwen4-35b-a3b:LME full 80.2% / bc 72.2%;MAB full 60.8% / bc 71.2%(bc 反超 +10.4;te_0 bc 臂因压缩饱和 bug 缺 16 题,见 issue #8536 与 `findings/`)。