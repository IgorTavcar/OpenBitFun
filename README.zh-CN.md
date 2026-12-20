<div align="center">

**中文** · [English](README.md) · [日本語](README.ja.md)

<br />

<img src="./png/openbitfun-wordmark.png" alt="OpenBitFun" width="380" />

<h3>持续推进，直到完成。</h3>

<p>
  <b>快如原生的开源 Agent 工作台。</b><br />
  轻巧流畅，电脑、手机、浏览器实时同步，走到哪都能接着干。
</p>

<p>
  <a href="https://github.com/openBitFun/OpenBitFun/releases"><img src="https://img.shields.io/github/v/release/openBitFun/OpenBitFun?include_prereleases&style=flat-square&logo=github&logoColor=white&label=Release&labelColor=273244&color=0EA5E9" alt="Release" /></a>
  <a href="https://openbitfun.com/zh"><img src="https://img.shields.io/badge/Website-openbitfun.com-8B5CF6?style=flat-square&labelColor=273244" alt="Website" /></a>
  <a href="./docs/architecture/nsh-frontend.md"><img src="https://img.shields.io/badge/Rust-NSH%20Native-F97316?style=flat-square&logo=rust&logoColor=white&labelColor=273244" alt="Rust & NSH Native" /></a>
  <a href="https://openbitfun.com/zh/download"><img src="https://img.shields.io/badge/Platforms-Desktop%20%C2%B7%20Mobile%20%C2%B7%20Web%20%C2%B7%20CLI-06B6D4?style=flat-square&labelColor=273244" alt="Platforms" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square&labelColor=273244" alt="MIT License" /></a>
</p>

<p>
  <a href="https://trendshift.io/repositories/44672" target="_blank">
    <img src="https://trendshift.io/api/badge/repositories/44672" alt="OpenBitFun | Trendshift" width="250" height="55" />
  </a>
</p>

<p>
  <a href="https://openbitfun.com/zh"><b>官网</b></a> &nbsp;·&nbsp;
  <a href="https://openbitfun.com/zh/download"><b>下载 2.0</b></a> &nbsp;·&nbsp;
  <a href="https://market.openbitfun.com/miniapp/"><b>Mini App 市场</b></a> &nbsp;·&nbsp;
  <a href="#加入社区"><b>加入社群</b></a> &nbsp;·&nbsp;
  <a href="./CONTRIBUTING_CN.md"><b>参与共建</b></a>
</p>

</div>

---

## 全新 2.0

保留 1.x 全部核心能力，换上 **NSH 原生框架** 与新一代互联引擎，体验焕然一新：

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>⚡ 极致轻快</h4>
      原生级响应，点开即用，开一整天、挂多个任务也不卡、不吃内存。
    </td>
    <td width="33%" valign="top">
      <h4>📱 多端一致</h4>
      电脑、手机、浏览器同一套界面，换设备零适应成本。
    </td>
    <td width="33%" valign="top">
      <h4>🚀 实时同步</h4>
      远程发指令、看进度几乎零延迟，出门在外也像坐在电脑前。
    </td>
  </tr>
</table>

<sub>从 1.x 升级可无缝保留现有会话、工作区与设置；远程控制需两端均为 2.0。</sub>

<br />

<div align="center">
  <video src="https://github.com/user-attachments/assets/ff1780fa-d248-40f1-9582-82e0de3d2f46" controls width="820"></video>
</div>

<p align="center">
  <img src="./png/openbitfun-desktop.png" alt="OpenBitFun 桌面首页" width="49%" />
  <img src="./png/openbitfun-desktop-session.png" alt="OpenBitFun 桌面多 Agent 协作会话" width="49%" />
  <br />
  <img src="./png/openbitfun-desktop-settings.png" alt="OpenBitFun 桌面设置界面" width="49%" />
  <img src="./png/openbitfun-desktop-task-board.png" alt="OpenBitFun 桌面任务看板" width="49%" />
</p>

## 切一台设备，就像切一个标签页

家里电脑、公司主机、服务器登录即互联。点一下切换设备，文件、终端和会话瞬间就位，操作跟本机一样顺手。

离开工位，用手机、浏览器（[super.openbitfun.com](https://super.openbitfun.com/)）或微信 / 飞书 / Telegram 随时看实时进度、批权限、接着聊；关掉窗口，任务照常在目标电脑跑完。

<div align="center">
  <img src="./png/openbitfun-multi-device.png" alt="多设备切换与手机远程控制" width="100%" />
</div>

<details>
<summary>了解连接方式、远程开发环境与隐私安全</summary>

- **开箱即用**：各端登录同一账号即可自动互联（内置 OpenBitFun Link，同网自动直连、跨网自动穿透），无需自建服务器。详见[连接常见问题](./src/apps/relay-server/FAQ.zh-CN.md)与[自托管指南](./src/apps/relay-server/README.md#for-community-developers-and-forks)。
- **远程开发与离线派发**：支持直连 SSH / Docker / WSL 工作区，也支持把耗时任务离线派发给常开设备或跨设备共享模型。详见[远程工作区](./docs/features/remote-workspaces.md)。
- **端到端加密**：控制链路端到端加密，会话与文件始终保存在你自己的设备上，配置同步不外传密钥。详见[隐私边界](./src/apps/relay-server/FAQ.zh-CN.md#服务能看到什么)与[架构说明](./docs/architecture/unified-client-architecture.md)。

</details>

## 四种模式，随手切换

![四种工作模式：极简、标准、极致与创造](./png/openbitfun-harness-modes.png)

| 模式 | 什么时候用 |
| --- | --- |
| **极简 · Minimal** | 直接动手，边聊边改 |
| **标准 · Standard** | 先规划、再执行、自动核验 |
| **极致 · Ultimate** | 深度拆解，多 Agent 协作攻克难题 |
| **创造 · Creative** | 一句话做 Mini App，或改造工作台本身 |

<sub>另内置深度研究、桌面操作与个人助理等专项模式，支持 <code>/goal</code> 持续推进与随时分叉会话。</sub>

## 一句话，长出你的 Mini App

Git 看板、PPT 工作台、效率表单——说出想法，Agent 就能做出自带界面与 AI 能力的小工具，边用边聊边迭代，电脑、手机、浏览器都能直接打开。

也可以逛逛 [Mini App 市场](https://market.openbitfun.com/miniapp/)，一键安装或分享你的作品。

## 用 OpenBitFun，创造 OpenBitFun

<table>
  <tr>
    <td width="50%" valign="top">
      <b>定制专属 Agent</b><br />
      选好模型、定好角色与工具，让它像懂行的同事一样干活。
    </td>
    <td width="50%" valign="top">
      <b>工具与自动化</b><br />
      接入 MCP、沉淀 Skills、设好 Hooks 与定时任务，把重复活交给它。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>无缝兼容现有习惯</b><br />
      同台接入 Claude Code / Codex / OpenCode，也能一键导入已有配置与会话。
    </td>
    <td width="50%" valign="top">
      <b>自己改自己</b><br />
      代码完全开放——你甚至可以直接让 OpenBitFun 修改和扩展它自己。
    </td>
  </tr>
</table>

<sub>延伸阅读：<a href="./docs/interactive-capabilities/capabilities/feature.agents.md">Agent 管理</a> · <a href="./docs/features/agent-hooks.zh-CN.md">Hooks</a> · <a href="./docs/architecture/product-architecture.md">产品架构</a></sub>

## 跑得久，更跑得稳

**Rust 引擎**撑起长时间复杂任务——断了能接，长会话也不拖泥带水。

在 **DeepSWE v1.1** 评测中：**GLM-5.3-Flash** 通过率 **64.6%**（P50 42.9 分钟） · **DeepSeek-V4-Flash** 通过率 **56.6%**（P50 19.6 分钟）。

![DeepSWE v1.1 评测对比](./png/openbitfun-deepswe-v1.1.png)

## 更多可能

![OpenBitFun 功能墙](./png/openbitfun-feature-wall.jpg)

## 走向未来

<table>
  <tr>
    <td width="33%" valign="top">
      <b>黑灯工厂</b><br />
      白天定方向，夜里持续跑，明早看成果。
    </td>
    <td width="33%" valign="top">
      <b>无限半径</b><br />
      从电脑、手机到更多设备，工作随时接续。
    </td>
    <td width="33%" valign="top">
      <b>应用进化</b><br />
      从个人小工具到行业工作台，人人可塑软件。
    </td>
  </tr>
</table>

<details>
<summary><b>下载安装与源码运行（Desktop · CLI · Mobile）</b></summary>

- **安装包下载**：前往[官方下载页](https://openbitfun.com/zh/download)或 [GitHub Releases](https://github.com/openBitFun/OpenBitFun/releases)（[使用手册](https://playbook.openbitfun.com) · [下载校验](./docs/verify-downloads.zh-CN.md)）。
- **源码运行桌面端**：需 Node.js 22.12+、pnpm 12.26.0、Rust 1.97+（Linux 另需 GTK4 / libadwaita / WebKitGTK 6.0 开发包），`pnpm install` 会自动安装锁定版 NSH CLI（`v0.10.1`）：
  ```bash
  pnpm install
  pnpm run desktop:dev
  ```
- **CLI / TUI**：运行 `pnpm run cli:install`，详见 [CLI 说明](./src/apps/cli/README.md)。
- **2.0 原生移动端（iOS / Android / 鸿蒙）**：与桌面共用同一套 NSH 界面，构建方式见 [移动端说明](./src/apps/mobile-nsh/README.md)（1.x 旧版移动端仍在 [OpenBitFun-Mobile](https://github.com/openBitFun/OpenBitFun-Mobile)）。

</details>

## 加入社区

<table>
  <tr>
    <td width="160" align="center">
      <a href="./png/openbitfun-community-wechat.png">
        <img src="./png/openbitfun-community-wechat.png" alt="OpenBitFun 社区微信二维码" width="136" />
      </a>
    </td>
    <td valign="middle">
      <b>用它创造，也一起创造它。</b><br /><br />
      微信扫码申请加入社区群；也欢迎在 <a href="https://github.com/openBitFun/OpenBitFun/issues">Issues</a> / <a href="https://github.com/openBitFun/OpenBitFun/discussions">Discussions</a> 交流想法，或查看 <a href="./CONTRIBUTING_CN.md">贡献指南</a> 一起共建。<br /><br />
      <sub>核心代码基于 <a href="./LICENSE">MIT License</a> 开源 · 安全漏洞上报见 <a href="./SECURITY_CN.md">安全策略</a></sub>
    </td>
  </tr>
</table>

## Star 历史

<a href="https://www.star-history.com/?repos=gcwing%2Fopenbitfun&amp;type=date&amp;legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=gcwing/openbitfun&amp;type=date&amp;legend=top-left&amp;theme=dark" />
    <img alt="OpenBitFun Star 历史图" src="https://api.star-history.com/chart?repos=gcwing/openbitfun&amp;type=date&amp;legend=top-left" />
  </picture>
</a>
