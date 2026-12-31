# アーキテクチャ

> システムのアーキテクチャに関するハブページです。このページには**全体図**と**モジュール台帳**を掲載しています。各モジュールは、このディレクトリ内に独自のページ（英語 + `.zh-CN`）を持ち、それぞれに独自の図が用意されています。
> 中国語版: [architecture.zh-CN.md](./architecture.zh-CN.md)
> English: [architecture.md](./architecture.md)
>
> **ライブドキュメント（オーナー裁定 2026-11-08）。** モジュール境界、図示されたデータフロー、テーブル、レーン、またはワイヤーパスを変更する PR は、同じ PR 内で影響を受けるページ、図、およびこのハブテーブルを更新する必要があります。CI は機械的な部分（`tools/check-architecture-docs.mjs`）を強制します。ルールの本文は [AGENTS.md](../AGENTS.md) の "Documentation Layout" セクションにあります。

## 全体アーキテクチャ（2026-12-31 時点、master、ストレージスキーマ v12）

![全体アーキテクチャ](./architecture/assets/architecture-current.en.svg)
（ビットマップフォールバック: [architecture-current.en.png](./architecture/assets/architecture-current.en.png)）

読み方:

- **左から右へは 1 つのモデルリクエストの流れです。** ホストレーン（dsh / pi / opencode / codex / ベアプロキシクライアント）はすでにアイデンティティを保持しています（ヘッダー内のセッション ID。プラグインレーンはエンベロープ内で要素ごとのホスト msgid を保持）。イングレスアダプター（`prepare-*`）はワイヤーを正規化し、エンベロープを取り除きます。egress プレーンが**オン即アーキテクチャ**（off モードは廃止）になったため、メインパスは **egress プレーン増分プローブ**（`src/server/egress-incremental.ts`）です。rid 基準（サーバー発行の ACP `rid` タグであり、バイト接頭辞ではない）で動作し、接頭辞は egress 台帳からシードし、増分テールのみをデコードします——プレーン上ではレガシーの全量パースは廃止されました（#9633）。`lane-decisions`（egress 対応）がレーンごとの compress / nudge / billing 判断を解決し、共有 middle `runCorePipeline`（#9174）が **acp-kernel** のフォールド判定を実行します（カーネルはホスト作業によって書き換えられません）。記録シーム（`recordEgressLaneTurn`：`egress_flow` + `egress_state` + ブロックテーブル、同一トランザクション）でターンを記録し、`serveFromLedger` が**マテリアライズされた state ビュー**からエグレスを提供します — モデルが見るものを決定するのは state テーブルです（オーナー裁定 2026-12-31）。カーネル入力は state ビュー + 新規テールです（#8312）。エグレスマッピング（`coreTo*`）が 4 つのワイヤー向けに再シリアライズし、モデルエンドポイントが応答します。プレーン前のパス（レガシー全量再送、増分プラグインレーン、D レーンのスナップショットレンダリング）はレガシー全量パースパス（プローブが扱わない形態）とデグレード先として残ります。v5 ウォーターマーク fastpath は廃止されました（#9435）。
- **インディゴ色の帯は単一の SQLite ファイル**（スキーマ v12）です — 行レベルのソースオブトゥルースです。eg-on モードではレガシーのメッセージテーブル（messages / content / blocks / refs / checkpoints / state_fields / …）は作成時にスキップされます（KDD #25）— egress プレーンがソースオブトゥルースです：`egress_flow`（append-only 台帳、`rid` 採番）、`egress_state`（マテリアライズされた live ビュー）、ブロック台帳（`egress_block_flow` / `egress_block_state`）、`egress_usage`、`egress_debug`、plus the three surviving core tables（sessions / session_ext / kv_store）。カーネルの `CompressionState` 定数は `session_ext`（`kstate:constants`）に乗り、ターンごとの nudge は `session_ext`（`kstate:nudge`）+ `egress_flow` の `nudge` カラムに載ります；residual はブロックテーブル上の write-only な `kstate_json` sidecar です（#9151）— `state_fields` / `sessions.kstate_json` カラムは legacy モード専用です（#6785/#9438）。アイデンティティは**ステートレス** — op-log がそのままアイデンティティ台帳です（#7617）；`l1_world` は legacy カーソル / R3 ラッチの dual-carrier としてのみ残ります。
- **旧図が赤字で囲んでいた 3 つの構造的ペインポイントは解決されました。** 状態はもう 3 か所に分散していません（egress state ビュー + `session_ext` kstate が単一ソース）。ホストアイデンティティはステートレスです（op-log がそのままアイデンティティ台帳、#7617）。ファストパスも各スライスを個別にパッチすることはありません（egress プレーンがエグレス提供を統一）。#5643 の 6 段階チェーン（生バイト → プロトコル変換 → 書き換え → スナップショットテーブル適用 → エグレスマッピング → エグレス）は**構築済み**です — stage-0 アイデンティティはステートレスな op-log frontier（#7617）であり、egress プレーンがスナップショットテーブル適用 + マテリアライズ state です。提案ではありません。詳しくは [egress-plane](./egress-plane.md) · [中文](./egress-plane.zh-CN.md) を参照してください。

## モジュール台帳

| モジュール | 一行説明 | ページ | ステータス |
|---|---|---|---|
| `storage` | 統合 SQLite: テーブルファミリー、kstate、チェックポイント、GC | [storage.md](./architecture/storage.md) · [zh](./architecture/storage.zh-CN.md) · [ja](./architecture/storage.ja.md) | ✅ |
| `pipeline` | リクエストパイプライン（handle / prepare-* / relay / inject） | [pipeline.md](./architecture/pipeline.md) · [zh](./architecture/pipeline.zh-CN.md) · [ja](./architecture/pipeline.ja.md) | ✅ |
| `lanes` | ホストレーン（dsh / pi / opencode / codex / ベアプロキシ + lane-decisions） | [lanes.md](./architecture/lanes.md) · [zh](./architecture/lanes.zh-CN.md) · [ja](./architecture/lanes.ja.md) | ✅ |
| `kernel` | 圧縮エンジン（acp-kernel: フォールド、サマリー、リファレンス台帳） | [kernel.md](./architecture/kernel.md) · [zh](./architecture/kernel.zh-CN.md) · [ja](./architecture/kernel.ja.md) | ✅ |
| `identity` | セッションおよびメッセージのアイデンティティ（セッション ID、ペルソナフォーク、msgid チャネル、egress `rid`） | [identity.md](./architecture/identity.md) · [zh](./architecture/identity.zh-CN.md) · [ja](./architecture/identity.ja.md) | ✅ |
| `fastpaths` | ファストパスとデグレードフォールバック（増分レーン、D レーンのスナップショットレンダリング；v5 ウォーターマークは廃止 #9435） | [fastpaths.md](./architecture/fastpaths.md) · [zh](./architecture/fastpaths.zh-CN.md) · [ja](./architecture/fastpaths.ja.md) | ✅ |
| `webui` | Web パネルおよび管理画面 | [webui.md](./architecture/webui.md) · [zh](./architecture/webui.zh-CN.md) · [ja](./architecture/webui.ja.md) | ✅ |
| `update` | セルフアップデート、アドバイザリー、プラグインインストール | [update.md](./architecture/update.md) · [zh](./architecture/update.zh-CN.md) · [ja](./architecture/update.ja.md) | ✅ |

上記のハブテーブルは単一の台帳です — CI は `✅` の行にページペアが存在し、余分なページが存在しないことをチェックします。

## 他のドキュメントとの関係

- **ファイルレベルのマップ**（どのファイルが何をするか、各 1 行）: [reference/architecture.md](../reference/architecture.md) — CI は `src/` のすべてのファイルをカバーしていることを強制します。
- **構築手順**（ビルド / テスト / リリース / git の仕組み）: [reference/](../reference/README.md)。
- **アイデンティティ教義**（アイデンティティルールの背後にある「なぜ」）: [egress-identity](./egress-identity.md)（現行、eg モード）· [message-identity](./old/message-identity.md) · [session-identity](./old/session-identity.md) · [identity-channels](./old/identity-channels.md)。
- **リーダー向け概要**（README がリンクしているもの）: [how-it-works](../how-it-works.en.svg)。

## メンテナンスルール

- **同一 PR ルール**（オーナー裁定 2026-11-08）: 構造的変更 ⇒ ドキュメント + 図 + 台帳行を同じ PR で更新。「後でドキュメントを更新する」は禁止。
- **CI レーン `architecture-docs`**（`tools/check-architecture-docs.mjs`）は機械的な部分を強制します：
  1. `reference/architecture.md` がすべての追跡対象 `src/` ファイルを列挙していること（欠落なし、ゴーストなし）；
  2. すべての `✅` 台帳行に両方のページファイル（英語 + `.zh-CN`）が存在し、孤立したページが存在しないこと；
  3. すべてのページが `assets/<module>.{en,zh-CN}.svg` **および** `.png` フォールバックを参照し、それらがすべて存在すること；
  4. すべての SVG が基本的な well-formed であること（タグのバランス、エスケープされていない `&` なし — かつて壊れた英語図をレンダリングした失敗モード）。
- 図の**視覚的な鮮度**は機械的にチェックできません：同一 PR ルールおよびレビューに依存します。図はベクター優先（SVG）であり、PNG はフォールバックとして提供されます（AGENTS.md のドキュメントルールに従う）。
