# 模块：自更新与安装车道（`src/update.ts` + 车道模块）

> [架构总览](../architecture.zh-CN.md) 的一个模块 · English: [update.md](./update.md) · 截至 2026-11-08，master

![自更新模块](./assets/update.zh-CN.svg)
（位图备选：[update.zh-CN.png](./assets/update.zh-CN.png)）

## 职责

让机器上每一份 bili 拷贝安全地拿到最新版本——并且让拷贝间的永久分叉成为可发现的 bug。这是唯一「自己的 bug 会把以后每次发版变成事故」的模块，所以它在人工评审档（§7.4），且任何改动上线前先走 NO-OP 验证发版协议。

## 基本原理

- **每份拷贝一个写者，由安装来源定（#991/#1196）。** 走宿主自己通道装的拷贝（dsh market、opencode/pi manager、pnpm store）归宿主所有：bili **绝不**就地写它。
- **每份拷贝都有一条活的更新路径。** 全局自更新、或指全局 dist、或宿主通道——「永远冻结」是这个契约要消灭的 bug 类。
- **瞬态有界、永久即 bug。** 各车道在一个检查周期（~3 分钟）+ 一次宿主重启内收敛到注册表版本。

## 工作机制

**自更新器（`update.ts`）。** 默认每 3 分钟查一次 npm 注册表（`CHECK_INTERVAL_MS`，旋钮可覆盖 #2030；每进程首查忽略节流）。更新是 tarball 解包，**不是** `npm install`——用户机器上永不跑 lifecycle 脚本。全局安装就地换包。插件模式里注入的代码跑在**宿主进程**中：新代码要宿主重启才生效；注入坏掉则模型流量退化为不压缩直连——面板 banner 与 `/__bili/status` 的 `attribution` 可见（#3581）。版本固定：本地 pin（`bili pin [duration]`，状态在 `src/update-pin.ts`）或已装的预发布/临时构建，在有更新的 tag 通道版本时只**报告**、绝不自动安装——自动升级只在自己的 tag 通道内前进；显式 `bili update`、`bili unpin` 或 advisory 修复会解除固定（#6804）。

**安装车道。** 全局（`npm i -g`，就地自更新） · 引用车道（omp/claude/codex/kimi/zcode/hermes——无拷贝、指全局 dist） · 宿主世界（dsh profile bundle、opencode/pi 树——走宿主自己的通道更新，由全局自更新驱动 + 无全局时拷贝自己的周期检查兜底，#1196） · 启动器（`bili <client>` overlay 模式：零持久拷贝） · 源码车道（`bili install <ref>`：`src/install-ref.ts` 把分支 / tag / PR head——或规范仓库 URL（安装时解析为默认分支；其他 GitHub 仓库会被直接拒绝）——浅克隆进缓存目录、构建（ref 会写进 `dist/build-info.json` 作出处戳）、备份现装（留 2 份）、`npm i -g <dir> --install-links`——真拷贝、绝不 symlink（#1225）；装完自动 pin（默认 30 天、只检测不安装：未发布的构建永不被自动覆盖，#7806）。出处显示面：`bili --version` 与 `bili install status` 报告这份拷贝来自哪里（npm 注册表 / git 源码 / 本地源码构建）、构建时间——源码安装还给出 ref 与 commit；commit 在安装日志、`--version`、status 行里统一用同样的 8 位短格式，肉眼对得上。

**三账收敛。** 桌面 dsh profile 是 bili 唯一完全自有的拷贝；它的自愈直接换 `node_modules/billion-context`，所以 `convergeDshLedger`（`src/dsh-ledger.ts`）同一操作里还要挪 profile manifest 的声明 spec 与 lockfile 的记录（#3496）——只挪拷贝的写者会亲手造出 #3224 检测的那种漂移。既有漂移只在显式要求时收敛：`bili doctor --fix`。`plugin-install.ts` 只驱动宿主自己的通道（`dsh plugin add`），绝不在旁边装第二份（#966）。

**成熟度门。** 桌面自愈安装新版本前，`release-maturity.ts` 先查宿主的 pnpm `minimumReleaseAge` 策略——按 pnpm 自身优先级逐键解析（env `pnpm_config_*` > 项目 `pnpm-workspace.yaml`/`.npmrc` > 用户 `~/.npmrc` > 全局 config），`minimumReleaseAgeExclude` 按 pnpm version-policy 语法匹配。未成熟版本推迟到下轮（不记 strike）；发布时间或策略无法确立时 fail closed（记 strike、副本/manifest/lockfile 一律不动）——更新器绝不绕过宿主的成熟度策略（#7139）。

**通告与重启。** `advisory.ts` 观察严重缺陷并开 advisory（#1481——人来处置，机器永不自行回滚）；`update-notes.ts` 承载分级 release notes（默认只 severe，#1870）；`restart.ts` 在新代码落盘后提供可选自重启（#811）。

## 硬规则

人工评审档（§7.4）——永不自动合并；改 `update.ts` 前先走 NO-OP 验证发版；`link:`/`file:` 本地 pin 永不刷新（`isRegistryDepSpec` 门）；npm 发布只经 CI 在 release-PR 合并时发生。

## 关键入口

`src/update.ts`（更新器——承重件） · `src/update-pin.ts` · `src/release-maturity.ts`（桌面车道 pnpm 成熟度门，#7139） · `src/advisory.ts` · `src/restart.ts` · `src/plugin-install.ts` · `src/dsh-ledger.ts` · `src/dsh-channel.ts` · `src/pi-channel.ts` · `src/launcher.ts`

## 相关

[webui](./webui.zh-CN.md)（更新动作界面） · [AGENTS.md — Install-Lane & Update-Ownership Contract](../../AGENTS.md) · [reference/release.md](../../reference/release.md)
