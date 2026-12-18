**中文** | [English](AGENTS.md)

# 远程桌面服务（`openbitfun-remote-desktop`）

所属分层：**服务实现层（Services）**（`src/crates/services/remote-desktop`）。

## 职责归属

- **受管侧车二进制发现（`binaries`）**：定位按需拉取的 GPL-3.0 侧车二进制（被控端 `sunshine` 与查看端 `moonlight-web`，由 fork 仓库 GitHub Actions 发布并通过 `scripts/ci/install-remote-desktop.mjs` 安装），保证 OpenBitFun 主体保持 MIT 协议且无 GPL 静态链接。
- **端口槽位与 EasyTier 隧道（`ports`、`tunnel`）**：在 `127.0.0.1` 与 `openbitfun-link` 虚拟端口（`47984..=48175`）之间做纯 1:1 Tokio TCP/UDP 透传，直接承载 Sunshine/Moonlight 原生加密的 TCP（HTTPS/HTTP/RTSP）与 UDP（视频+FEC / ENet 控制 / Opus 音频）流量，不再重复造编解码与采集轮子。
- **被控端编排（`sunshine_host`，特性 `host`）**：以隔离配置拉起受管 `sunshine` 进程（`origin_web_ui_allowed = pc`、`upnp = disabled`），强制校验 `device::remote_control_allowed()`，通过 OBP 自动完成免 PIN 配对（`GET/POST https://127.0.0.1:<base+1>/api/pin`），并在关闭开关或断开时立即回收 Sunshine 与隧道。
- **查看端编排（`moonlight_viewer`，特性 `viewer`）**：拉起仅监听 `127.0.0.1` 的受管 `moonlight-web`（`web-server`），自动登录并经 OBP `fleet_call` 自动完成免 PIN 配对，解析 `"Desktop"` 应用并返回 `/api/session-login?...` 直连地址给独立 NSH `<WebView>` 窗口。

## 边界约束

- 不得依赖 `assembly/core`、interface crate、应用层 crate 或 UI 源码。
- 所有非交互式子进程必须经 `openbitfun_services_core::process_manager::create_tokio_command` 启动。

## 验证命令

```bash
cargo test -p openbitfun-remote-desktop --features host,viewer --lib
```
