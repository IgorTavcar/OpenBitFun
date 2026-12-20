<div align="center">

[English](README.md) · [中文](README.zh-CN.md) · **日本語**

<br />

<img src="./png/openbitfun-wordmark.png" alt="OpenBitFun" width="380" />

<h3>完了まで、着実に進む。</h3>

<p>
  <b>ネイティブ級の速さを備えたオープンソース Agent ワークスペース。</b><br />
  軽快でなめらか。PC、スマートフォン、ブラウザーがリアルタイムに同期し、どこからでも作業を続けられます。
</p>

<p>
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&style=flat-square&logo=github&logoColor=white&label=Release&labelColor=273244&color=0EA5E9" alt="Release" /></a>
  <a href="https://openbitfun.com/"><img src="https://img.shields.io/badge/Website-openbitfun.com-8B5CF6?style=flat-square&labelColor=273244" alt="Website" /></a>
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F97316?style=flat-square&logo=rust&logoColor=white&labelColor=273244" alt="Rust & NSH Native" /></a>
  <a href="https://openbitfun.com/download"><img src="https://img.shields.io/badge/Platforms-Desktop%20%C2%B7%20Mobile%20%C2%B7%20Web%20%C2%B7%20CLI-06B6D4?style=flat-square&labelColor=273244" alt="Platforms" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square&labelColor=273244" alt="MIT License" /></a>
</p>

<p>
  <a href="https://trendshift.io/repositories/44672" target="_blank">
    <img src="https://trendshift.io/api/badge/repositories/44672" alt="OpenBitFun | Trendshift" width="250" height="55" />
  </a>
</p>

<p>
  <a href="https://openbitfun.com/"><b>公式サイト</b></a> &nbsp;·&nbsp;
  <a href="https://openbitfun.com/download"><b>2.0 をダウンロード</b></a> &nbsp;·&nbsp;
  <a href="https://market.openbitfun.com/miniapp/"><b>Mini App マーケット</b></a> &nbsp;·&nbsp;
  <a href="#コミュニティに参加"><b>コミュニティ</b></a> &nbsp;·&nbsp;
  <a href="./CONTRIBUTING.md"><b>コントリビュート</b></a>
</p>

</div>

---

## 新しくなった 2.0

1.x の機能はそのままに、**NSH ネイティブフレームワーク**と次世代リアルタイム接続で体験を一新しました：

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>⚡ 驚くほど軽快</h4>
      ネイティブ級の応答速度で瞬時に起動。一日中開いて複数タスクを動かしても重くならず、省メモリです。
    </td>
    <td width="33%" valign="top">
      <h4>📱 どの端末でも同じ体験</h4>
      PC、スマートフォン、ブラウザーで同じ画面を共有。端末を変えても迷わずすぐ使えます。
    </td>
    <td width="33%" valign="top">
      <h4>🚀 リアルタイム同期</h4>
      外出先からの指示や進捗確認もほぼ遅延なし。目の前に PC があるかのような操作感です。
    </td>
  </tr>
</table>

<sub>1.x のセッション・ワークスペース・設定はそのまま引き継げます。リモート操作には両端で 2.0 が必要です。</sub>

<br />

<div align="center">
  <video src="https://github.com/user-attachments/assets/ff1780fa-d248-40f1-9582-82e0de3d2f46" controls width="820"></video>
</div>

<p align="center">
  <img src="./png/openbitfun-desktop.png" alt="OpenBitFun のデスクトップホーム画面" width="49%" />
  <img src="./png/openbitfun-desktop-session.png" alt="OpenBitFun のマルチエージェントセッション" width="49%" />
  <br />
  <img src="./png/openbitfun-desktop-settings.png" alt="OpenBitFun の設定画面" width="49%" />
  <img src="./png/openbitfun-desktop-task-board.png" alt="OpenBitFun のタスクボード" width="49%" />
</p>

## タブを切り替えるように、PC を切り替える

自宅の PC、職場のマシン、サーバーにサインインするだけで自動接続。クリック一つで相手のファイル、ターミナル、セッションをそのまま手元のアプリのように軽快に操作できます。

席を離れても、スマートフォンやブラウザー（[super.openbitfun.com](https://super.openbitfun.com/)）、WeChat / Feishu / Telegram からリアルタイムに進捗確認・承認・指示出しが可能。画面を閉じてもタスクは対象マシンで進み続けます。

<div align="center">
  <img src="./png/openbitfun-multi-device.png" alt="複数 PC の切り替えとスマートフォンからのリモート操作" width="100%" />
</div>

<details>
<summary>接続方式・リモート開発環境・プライバシーについて</summary>

- **サーバー構築不要**：各端末で同じアカウントにサインインするだけで OpenBitFun Link により自動接続（同一ネットワークは直接接続、外部ネットワークも自動貫通）。詳しくは[接続 FAQ](./src/apps/relay-server/FAQ.md)および[セルフホストガイド](./src/apps/relay-server/README.md#for-community-developers-and-forks)をご覧ください。
- **リモート開発とオフライン委任**：SSH / Docker / WSL ワークスペースへの直接接続、常時稼働マシンへのタスク委任、デバイス間のモデル共有に対応。詳しくは[リモートワークスペース](./docs/features/remote-workspaces.md)を参照してください。
- **エンドツーエンド暗号化**：通信はエンドツーエンドで暗号化され、セッションやファイルは自身の端末内に保持されます。設定同期でも秘密鍵は外に出ません。詳しくは[プライバシーの境界](./src/apps/relay-server/FAQ.md#what-can-the-services-see)および[アーキテクチャ](./docs/architecture/unified-client-architecture.md)をご覧ください。

</details>

## 働き方に合わせて選べる 4 つのモード

![4 つの作業モード：Minimal、Standard、Ultimate、Creative](./png/openbitfun-harness-modes.png)

| モード | 使いどころ |
| --- | --- |
| **Minimal** | すぐ着手し、会話しながら素早く磨く |
| **Standard** | 計画を立てて順に実行し、結果まで確認する |
| **Ultimate** | 複雑な課題を分解し、複数エージェントで解決する |
| **Creative** | Mini App を作る、あるいは OpenBitFun 自体を改造する |

<sub>Deep Research、Computer Use、パーソナルアシスタントなどの専用モードや、継続実行の <code>/goal</code>・セッション分岐にも対応しています。</sub>

## ひとことで、自分だけの Mini App に

Git インサイトパネル、スライド作業場、定型フォーム——欲しいものを伝えるだけで、専用画面と AI を備えたミニツールが完成。使いながらチャットで改良でき、PC・スマートフォン・ブラウザーのどれからでも開けます。

[Mini App マーケットプレイス](https://market.openbitfun.com/miniapp/)で他のツールを探したり、自分の作品を共有したりすることもできます。

## OpenBitFun で、OpenBitFun を広げる

<table>
  <tr>
    <td width="50%" valign="top">
      <b>専門エージェントを作る</b><br />
      モデル・役割・ツールを組み合わせて、自分の仕事に合う相棒に仕立てられます。
    </td>
    <td width="50%" valign="top">
      <b>ツール連携と自動化</b><br />
      MCP で外部ツールをつなぎ、Skills・Hooks・定期実行で繰り返し作業を任せられます。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>既存エコシステムとも調和</b><br />
      Claude Code / Codex / OpenCode を並べて使え、既存の設定や履歴もワンクリックで取り込めます。
    </td>
    <td width="50%" valign="top">
      <b>自分自身を書き換える</b><br />
      完全オープンソース。OpenBitFun の Code Agent に OpenBitFun 本体の改修を頼むことさえできます。
    </td>
  </tr>
</table>

<sub>さらに詳しく：<a href="./docs/interactive-capabilities/capabilities/feature.agents.md">エージェント管理</a> · <a href="./docs/features/agent-hooks.md">Hooks</a> · <a href="./docs/architecture/product-architecture.md">プロダクト設計</a></sub>

## 長く走らせても、ブレない安定感

**Rust エンジン**が長時間の複雑なタスクをしっかり支えます。中断しても途中から再開でき、長いセッションでも軽快さが続きます。

**DeepSWE v1.1** の評価結果：**GLM-5.3-Flash** 合格率 **64.6%**（P50 42.9 分） · **DeepSeek-V4-Flash** 合格率 **56.6%**（P50 19.6 分）。

![DeepSWE v1.1 の比較：合格率、実行時間の P50、トークンの P50](./png/openbitfun-deepswe-v1.1.png)

## 広がる可能性

![OpenBitFun の機能一覧](./png/openbitfun-feature-wall.jpg)

## 目指す未来

<table>
  <tr>
    <td width="33%" valign="top">
      <b>無人ファクトリー</b><br />
      昼に方針を決め、夜に走らせ、翌朝に成果を受け取る。
    </td>
    <td width="33%" valign="top">
      <b>無限のワーク半径</b><br />
      PC やスマホからさらに多様な端末へ、どこでも作業をつなぐ。
    </td>
    <td width="33%" valign="top">
      <b>アプリの進化</b><br />
      個人の小道具から専門ワークスペースまで、誰もがソフトを形づくる。
    </td>
  </tr>
</table>

<details>
<summary><b>ダウンロードとソースからの実行（Desktop · CLI · Mobile）</b></summary>

- **ダウンロード**：[公式ダウンロードページ](https://openbitfun.com/download) または [GitHub Releases](https://github.com/openBitFun/OpenBitFun/releases) から macOS / Windows / Linux 版を入手できます（[ユーザーガイド](https://playbook.openbitfun.com) · [署名検証](./docs/verify-downloads.md)）。
- **デスクトップをソースから実行**：Node.js 22.12+、pnpm 12.26.0、Rust 1.97+ が必要です（Linux は GTK4 / libadwaita / WebKitGTK 6.0 開発パッケージも必要）。`pnpm install` で NSH CLI（`v0.10.1`）が自動導入されます：
  ```bash
  pnpm install
  pnpm run desktop:dev
  ```
- **CLI / TUI**：`pnpm run cli:install` で導入できます。詳細は [CLI ガイド](./src/apps/cli/README.md) をご覧ください。
- **2.0 ネイティブモバイル（iOS / Android / HarmonyOS）**：デスクトップと同じ NSH UI を共有しています。ビルド手順は [モバイルガイド](./src/apps/mobile-nsh/README.md) を参照してください（1.x の旧モバイル版は [OpenBitFun-Mobile](https://github.com/openBitFun/OpenBitFun-Mobile) で管理されています）。

</details>

## コミュニティに参加

<table>
  <tr>
    <td width="160" align="center">
      <a href="./png/openbitfun-community-wechat.png">
        <img src="./png/openbitfun-community-wechat.png" alt="OpenBitFun コミュニティの WeChat QR コード" width="136" />
      </a>
    </td>
    <td valign="middle">
      <b>使いながら、一緒につくる。</b><br /><br />
      WeChat でスキャンしてコミュニティグループに参加できます。<a href="https://github.com/openBitFun/OpenBitFun/issues">Issues</a> / <a href="https://github.com/openBitFun/OpenBitFun/discussions">Discussions</a> でのアイデア共有や、<a href="./CONTRIBUTING.md">コントリビュートガイド</a>からの参加も歓迎しています。<br /><br />
      <sub>コアコードは <a href="./LICENSE">MIT License</a> · 脆弱性の報告は <a href="./SECURITY.md">セキュリティポリシー</a>へ</sub>
    </td>
  </tr>
</table>

## Star History

<a href="https://www.star-history.com/?repos=gcwing%2Fopenbitfun&amp;type=date&amp;legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=gcwing/openbitfun&amp;type=date&amp;legend=top-left&amp;theme=dark" />
    <img alt="OpenBitFun Star History Chart" src="https://api.star-history.com/chart?repos=gcwing/openbitfun&amp;type=date&amp;legend=top-left" />
  </picture>
</a>
