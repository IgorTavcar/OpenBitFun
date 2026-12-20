# CI 辅助脚本

添加失败诊断时保持正常验证条件不变。不要修改 feature 集合、增加门禁测试栈大小，或用诊断重跑替代原始结果。
子进程必须设置 `windowsHide: true`。

## Rust 栈溢出诊断

`rust-stack-diagnostics.mjs` 包装已有的 `cargo test` 命令，记录测试输出并读取 Cargo 的 JSON
产物消息，确定测试可执行文件、feature 和 profile。成功和普通测试失败均不触发额外命令。
正常 CI 路径不二次构建、不安装调试器，也不修改默认栈或调试配置。

```bash
node scripts/ci/rust-stack-diagnostics.mjs --output /tmp/rust-stack-diagnostics -- --locked -p openbitfun-core --features product-full --lib
```

第一个 `--` 后的参数传给 `cargo test`，其中可包含第二个 `--` 后的 libtest 参数。包装器负责
`--message-format`。每次调用使用独立的输出目录。CI 在 Linux、macOS 和 Windows 上对 core 库测试启用包装器，
仅在 Linux 保留 `product-full`。其他原生 libtest 命令可复用同一包装器和上传方式，无需硬编码包名或测试名。

失败日志出现 Rust 栈溢出标记或 Windows 报告 `STATUS_STACK_OVERFLOW`（`0xc00000fd`）时，按以下步骤处理。

- 保存原始日志、Cargo 结果、产物元数据及工具链版本。
- 用已构建测试程序的 `--list` 输出核对完整测试名。若名称有歧义、仅定位到工作线程、发现测试失败，
  或原生栈溢出没有具名测试线程，则保留证据后停止，不猜测失败用例，也不宣称已单独复现。
- 在所属包目录中恢复动态库搜索路径，使用原栈设置重跑唯一匹配的测试。若调试器可用，在调试器下运行，
  并使用 `RUST_MIN_STACK=16777216` 做对照。
- 总计限时三分钟，发现测试最多 30 秒，调试器最多 60 秒，每次单独重跑最多 30 秒。
  超时清理时 POSIX 终止诊断进程组，Windows 使用 `taskkill /PID <pid> /T /F`，预留最多五秒清理。
  清理进程树失败须明确报告并终止直接子进程。
- 始终保留原始 Cargo 退出码。

上传完成后下载 `rust-stack-diagnostics-Linux`、`rust-stack-diagnostics-macOS` 或
`rust-stack-diagnostics-Windows`。先看 `summary.json` 和 `cargo-test.log`，再对比
`original-stack.log`、调试器日志和 `large-stack.log`。大栈运行成功提示存在栈压力，无法区分递归与较大的异步状态。
零测试、超时、缺少动态库或调试器、独立重跑报错均不算成功复现。单独重跑没有捕获原始进程，
依赖共享状态或执行顺序的故障可能不会重现。

| 平台 | 调试器 | 动态库搜索环境 | 调试日志 |
| --- | --- | --- | --- |
| Linux | PATH 中的 GDB | `LD_LIBRARY_PATH` | `gdb.log` |
| macOS | PATH 中的 LLDB（Xcode 命令行工具） | `DYLD_FALLBACK_LIBRARY_PATH`，为兼容 SIP 也在 LLDB 目标环境中设置 | `lldb.log` |
| Windows | PATH 或 Windows Kits 10 Debuggers 下对应架构的 CDB | 不区分大小写的 PATH | `cdb.log` |

CDB 是 Debugging Tools for Windows 的控制台组件，仅安装 WinDbg 图形界面不够。
CI 中不要启动图形调试器或安装 SDK。记录调试器缺失或启动受限的情况并继续大栈对照。
GDB 禁用 debuginfod。CDB 使用本地 PDB 路径，不从符号服务器下载。
LLDB 使用批处理崩溃命令。CDB 在栈溢出、访问冲突、快速失败和致命应用退出异常处停止。

自动重跑仅适用于 Linux、macOS、Windows 原生 libtest 目标，不支持文档测试、自定义测试框架、
跨目标运行器或自定义运行器环境注入。调试器使用原始调试信息，剥离符号的 CI 构建可能仅提供部分符号或地址。
不自动重建调试版本。需要更多证据时在本地带调试信息复现，或针对具体 future 布局或检查点添加探针。
日志包含普通测试输出，禁止记录凭据。

## 原生桌面发布脚本

- `install-nsh.mjs` 安装固定版本的 NSH CLI 并加入 `GITHUB_PATH`。脚本固定 SHA-256 摘要，
  升级时同步更新 `src/apps/desktop-nsh/native/Cargo.toml` 的 `nsh-*` crate。
  `pnpm install` 使用 `--postinstall` 复用匹配版本，或下载到 `~/.nsh` 并链接到 `node_modules/.bin/nsh`。
  CI 的 postinstall 或 `OPENBITFUN_SKIP_NSH_INSTALL=1` 时跳过下载。`pnpm run nsh:install` 使用 `--ensure`。
- `install-remote-desktop.mjs` 从 fork CI Release 按平台下载并校验固定 SHA-256 的便携版 GPL-3.0
  Sunshine（被控端）与 Moonlight-Web（查看端）sidecar 二进制到
  `~/.openbitfun/remote-desktop/{sunshine,moonlight-web}`（支持 `--target <rust-triple>` 用于发布/跨目标构建）。
  `pnpm install` 通过 `--postinstall` 按需拉取（CI 或 `OPENBITFUN_SKIP_REMOTE_DESKTOP_INSTALL=1` 时跳过）；
  `pnpm run remote-desktop:install` 使用 `--ensure`。桌面打包脚本（`desktop-nsh-package-common.mjs`）以及
  Release/Nightly 工作流会在打包前拉取并缓存对应目标平台的 sidecar，并在启用
  `OPENBITFUN_REQUIRE_REMOTE_DESKTOP_INSTALL=1` 下将其打入发布包（macOS 为 `Contents/Resources/remote-desktop`，
  Windows/Linux 为 `remote-desktop/`），同时保留 macOS `.framework` 符号链接并自底向上签名嵌套
  `.framework`/`.app` bundle（`package-native-macos-release.sh`）以及 Windows `.exe`/`.dll`（`desktop-package.yml`）。
- `desktop-release-env.mjs` 通过 `GITHUB_ENV` 将发布渠道更新端点与 minisign 发布公钥编译进原生后端。
  正式发布需要齐备的公私钥。
- `package-native-macos-release.sh` 将 `target/desktop-nsh/OpenBitFun.app` 打包到
  `target/<target>/release/bundle/{macos,dmg}`。配置 Apple 签名后执行 Developer ID 签名、公证及票据装订。
  DMG 和带签名的 `OpenBitFun-Desktop-<version>-macos-<arch>.app.tar.gz` 都与本地构建共用
  `scripts/release-assets.mjs` 的命名规则。`verify-macos-signing.sh` 与 `repair-macos-stapling.sh`
  读取上述布局。发布构建要求保留 `Contents/MacOS/openbitfun-desktop` 链接，供已安装的 Tauri 版本升级
  （`OPENBITFUN_REQUIRE_LEGACY_BRIDGE=true`）。

清单布局见[发布说明](../../docs/development/releasing.md)。

## 针对性验证

```bash
node --test scripts/ci/rust-stack-diagnostics.test.mjs
node --test scripts/ci/native-release-tooling.test.mjs scripts/ci/classify-build-impact.test.mjs
node --test --test-name-pattern='keeps Rust CI independent' scripts/check-github-config.test.mjs
```

修改工作流后还要运行 `pnpm run check:github-config`。部分无关的 shell 测试依赖 Linux 工具，
在 Windows Bash 桥接环境中无法运行。脚本测试无法证明真实远程工作区、Relay、对等设备或分离派发行为。
