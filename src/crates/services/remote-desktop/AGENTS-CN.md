**中文** | [English](AGENTS.md)

# 远程桌面服务（`openbitfun-remote-desktop`）

所属分层：**服务实现层（Services）**（`src/crates/services/remote-desktop`）。

## 职责归属

- **协商与被控端生命周期**（`sunshine_host`，特性 `host`）。核验活动用户会话，根据双方声明协商经 Link 传输的 Glass，监管采集，在锁屏、撤权或断开时回收资源。只读请求严禁降级到可操作会话。
- **媒体进程**（`stream_host`、同级 crate `remote-desktop-stream`）。父进程负责启动、权限检查、标准输入引导、事件解析与退出清理。辅助程序的 `media` 特性负责采集、编码、播放反馈、声音和输入。保持私有协议版本化，被控端主程序应能独立构建，无需链接原生编解码器。
- **控制端**（`stream_viewer`、`viewer_tunnel`，特性 `viewer`）。本地端点绑定指定目标和经过认证的 Link 会话。会话令牌仅放在 URL 片段和首条套接字握手中，禁止记录 URL。切换舰队入口时控制端本地操作仍限于原控制端。
- **数据**（`clipboard_channel`、`transfer*`）。两个方向都要复核会话。剪贴板写入回执绑定所属连接，显式文件传输限定授权根目录，丢失回执后可安全重试。媒体进程不调用这些命令处理器。
- **兼容路径**（`binaries`、`ports`、`tunnel`、`moonlight_viewer`）。保持旧版 2.0 的 Sunshine、Moonlight-Web 路径和虚拟端口分配。仅经认证 OBP 配对，禁止经 Link 暴露管理端点。不得复用或覆盖原配对状态。
- **解锁**（`unlock`、`system_service`）。仅允许本地明确启用。凭据不得进入传输链路、日志或媒体进程。解锁后复核活动系统会话。提权辅助程序不得启动由客户端指定的进程。


## 边界约束

- 不得依赖 `assembly/core`、interface crate、应用层 crate 或 UI 源码。
- 所有非交互式子进程必须经 `openbitfun_services_core::process_manager::create_tokio_command` 启动。

## 验证命令

```bash
cargo test -p openbitfun-remote-desktop --features host,viewer --lib
cargo test -p openbitfun-rd-stream --features media
cargo test --manifest-path third_party/glass/Cargo.toml --lib
node --test third_party/glass/tests/viewer-*.test.mjs
```
