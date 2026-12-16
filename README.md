<div align="center">

**English** · [中文](README.zh-CN.md) · [日本語](README.ja.md)

<br />

<img src="./png/openbitfun-wordmark.png" alt="OpenBitFun" width="380" />

<h3>Built to keep going.</h3>

<p>
  <b>An open-source Agent workspace built for native speed.</b><br />
  Fast, light, and synced in real time across your desktop, phone, and browser.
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
  <a href="https://openbitfun.com/"><b>Website</b></a> &nbsp;·&nbsp;
  <a href="https://openbitfun.com/download"><b>Download 2.0</b></a> &nbsp;·&nbsp;
  <a href="https://market.openbitfun.com/miniapp/"><b>Mini App Marketplace</b></a> &nbsp;·&nbsp;
  <a href="#join-the-community"><b>Community</b></a> &nbsp;·&nbsp;
  <a href="./CONTRIBUTING.md"><b>Contribute</b></a>
</p>

</div>

---

## What's new in 2.0

Everything you loved from 1.x—rebuilt on the **native NSH framework** and a next-generation real-time link:

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>⚡ Native Speed, Tiny Footprint</h4>
      Opens in an instant and stays silky smooth all day, with remarkably low memory usage even across multiple busy sessions.
    </td>
    <td width="33%" valign="top">
      <h4>📱 One Experience Everywhere</h4>
      Desktop, phone, and browser share the exact same interface—pick up any device and feel right at home.
    </td>
    <td width="33%" valign="top">
      <h4>🚀 Instant Real-Time Sync</h4>
      Send instructions and watch progress live with near-zero lag—remote control feels like sitting right at your desk.
    </td>
  </tr>
</table>

<sub>Existing 1.x sessions, workspaces, and settings carry right over. Remote control requires 2.0 on both ends.</sub>

<br />

<div align="center">
  <video src="https://github.com/user-attachments/assets/ff1780fa-d248-40f1-9582-82e0de3d2f46" controls width="820"></video>
</div>

<p align="center">
  <img src="./png/openbitfun-desktop.png" alt="The OpenBitFun desktop home screen" width="49%" />
  <img src="./png/openbitfun-desktop-session.png" alt="The OpenBitFun desktop multi-agent session" width="49%" />
  <br />
  <img src="./png/openbitfun-desktop-settings.png" alt="The OpenBitFun desktop settings screen" width="49%" />
  <img src="./png/openbitfun-desktop-task-board.png" alt="The OpenBitFun desktop task board" width="49%" />
</p>

## Switch computers like switching tabs

Sign in on your home laptop, office workstation, and servers to connect them automatically. Click any machine and its files, terminals, and live sessions are right there—responsive like local, with zero screen streaming.

Step away from your desk and keep going from your phone, browser ([super.openbitfun.com](https://super.openbitfun.com/)), or WeChat / Feishu / Telegram. Close the app anytime—tasks keep running on your machine until they finish.

<div align="center">
  <img src="./png/openbitfun-multi-device.png" alt="Switching between connected computers and controlling them from a phone" width="100%" />
</div>

<details>
<summary>Connection details, remote workspaces, and privacy</summary>

- **Zero setup**: Sign in with the same account on each device to connect automatically over OpenBitFun Link (direct P2P on the same network, hole-punched or relayed elsewhere)—no server to deploy. See the [connection FAQ](./src/apps/relay-server/FAQ.md) and [self-hosting guide](./src/apps/relay-server/README.md#for-community-developers-and-forks).
- **Remote workspaces & offline dispatch**: Work directly over SSH, Docker, or WSL, dispatch long jobs to an always-on machine, or share configured models across your online devices. See [remote workspaces](./docs/features/remote-workspaces.md).
- **End-to-end encrypted**: Control traffic is encrypted end to end, sessions and files stay on your own machines, and synced settings never leak secrets. See [privacy boundaries](./src/apps/relay-server/FAQ.md#what-can-the-services-see) and [architecture](./docs/architecture/unified-client-architecture.md).

</details>

## Four modes for the way you work

![Four working modes: Minimal, Standard, Ultimate, and Creative](./png/openbitfun-harness-modes.png)

| Mode | Best for |
| --- | --- |
| **Minimal** | Jump straight in and iterate together |
| **Standard** | Plan, execute step by step, and verify |
| **Ultimate** | Break down hard problems with multiple agents |
| **Creative** | Build a Mini App or customize OpenBitFun itself |

<sub>Also includes specialist modes for Deep Research, Computer Use, and Personal Assistants, plus <code>/goal</code> for sustained multi-turn runs and session forking.</sub>

## Turn an idea into a Mini App in one prompt

A Git insights panel, a slide studio, a daily workflow form—describe what you need, and an agent builds a dedicated tool with its own UI and built-in AI. Keep refining it through chat, and open it on desktop, mobile, or browser.

Explore or share tools on the [Mini App Marketplace](https://market.openbitfun.com/miniapp/).

## Extend OpenBitFun with OpenBitFun

<table>
  <tr>
    <td width="50%" valign="top">
      <b>Specialist Agents</b><br />
      Pick a model, define a role, and equip it with the tools it needs to work the way you do.
    </td>
    <td width="50%" valign="top">
      <b>Tools &amp; Automation</b><br />
      Connect MCP servers, save reusable Skills, customize Hooks, and schedule Routines.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Works with Your Ecosystem</b><br />
      Use Claude Code, Codex, and OpenCode side by side—and import existing configs and sessions in one click.
    </td>
    <td width="50%" valign="top">
      <b>Built to Modify Itself</b><br />
      Fully open source—you can even ask OpenBitFun's Code Agent to change and extend OpenBitFun itself.
    </td>
  </tr>
</table>

<sub>Learn more: <a href="./docs/interactive-capabilities/capabilities/feature.agents.md">Agent management</a> · <a href="./docs/features/agent-hooks.md">Hooks</a> · <a href="./docs/architecture/product-architecture.md">Architecture</a></sub>

## Built to run long and stay steady

A **Rust engine** powers long, complex runs—pick up right where you left off without slowing down.

In **DeepSWE v1.1**: **GLM-5.3-Flash** reached **64.6%** pass rate (42.9 min P50) · **DeepSeek-V4-Flash** reached **56.6%** pass rate (19.6 min P50).

![DeepSWE v1.1 comparison: pass rate, runtime P50, and token P50](./png/openbitfun-deepswe-v1.1.png)

## More to explore

![A selection of OpenBitFun's features](./png/openbitfun-feature-wall.jpg)

## Where we're headed

<table>
  <tr>
    <td width="33%" valign="top">
      <b>Lights-Out Factory</b><br />
      Plan during the day, let work continue overnight, review the results by morning.
    </td>
    <td width="33%" valign="top">
      <b>Infinite Radius</b><br />
      From desktops and phones to even more devices—work continues wherever you are.
    </td>
    <td width="33%" valign="top">
      <b>App Evolution</b><br />
      From personal tools to industry workspaces, letting more people shape their own software.
    </td>
  </tr>
</table>

<details>
<summary><b>Download and run from source (Desktop · CLI · Mobile)</b></summary>

- **Download**: Grab the macOS, Windows, or Linux package from the [download page](https://openbitfun.com/download) or [GitHub Releases](https://github.com/openBitFun/OpenBitFun/releases) ([user guide](https://playbook.openbitfun.com) · [verify downloads](./docs/verify-downloads.md)).
- **Desktop from source**: Requires Node.js 22.12+, pnpm 12.26.0, and Rust 1.97+ (Linux also needs GTK4, libadwaita, and WebKitGTK 6.0 dev packages). `pnpm install` automatically provisions the pinned NSH CLI (`v0.9.0-main.9c98022`):
  ```bash
  pnpm install
  pnpm run desktop:dev
  ```
- **CLI / TUI**: Run `pnpm run cli:install` — see the [CLI guide](./src/apps/cli/README.md).
- **2.0 Native Mobile (iOS / Android / HarmonyOS)**: Shares the same NSH UI as desktop — see the [mobile guide](./src/apps/mobile-nsh/README.md) (legacy 1.x mobile clients remain in [OpenBitFun-Mobile](https://github.com/openBitFun/OpenBitFun-Mobile)).

</details>

## Join the community

<table>
  <tr>
    <td width="160" align="center">
      <a href="./png/openbitfun-community-wechat.png">
        <img src="./png/openbitfun-community-wechat.png" alt="WeChat QR code for joining the OpenBitFun community" width="136" />
      </a>
    </td>
    <td valign="middle">
      <b>Build with it. Help shape it.</b><br /><br />
      Scan with WeChat to join the OpenBitFun community group, share ideas in <a href="https://github.com/openBitFun/OpenBitFun/issues">Issues</a> / <a href="https://github.com/openBitFun/OpenBitFun/discussions">Discussions</a>, or check the <a href="./CONTRIBUTING.md">contribution guide</a>.<br /><br />
      <sub>Core code is licensed under the <a href="./LICENSE">MIT License</a> · Report vulnerabilities via our <a href="./SECURITY.md">security policy</a></sub>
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
