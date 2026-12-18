[中文](AGENTS-CN.md) | **English**

# Remote Desktop Service (`openbitfun-remote-desktop`)

Layer: **Services** (`src/crates/services/remote-desktop`).

## Ownership

- **Sidecar binary discovery (`binaries`)**: Locates on-demand GPL-3.0 sidecar binaries (`sunshine` host and `moonlight-web` viewer, built via fork GitHub Releases and provisioned by `scripts/ci/install-remote-desktop.mjs`), keeping OpenBitFun itself MIT-licensed with zero static GPL linkage.
- **Port-slot & EasyTier tunnel (`ports`, `tunnel`)**: Transparent 1:1 Tokio TCP & UDP forwarding between `127.0.0.1` and `openbitfun-link` virtual ports (`47984..=48175`), carrying Sunshine/Moonlight's native encrypted GameStream TCP (HTTPS/HTTP/RTSP) and UDP (Video+FEC / ENet Control / Opus Audio) traffic without re-implementing codecs or capture.
- **Controlled host orchestration (`sunshine_host`, feature `host`)**: Spawns an isolated managed `sunshine` process (`origin_web_ui_allowed = pc`, `upnp = disabled`), enforces `device::remote_control_allowed()`, handles OBP-authenticated zero-PIN auto-pairing (`GET/POST https://127.0.0.1:<base+1>/api/pin`), and tears down Sunshine + tunnels immediately when control is disabled or sessions close.
- **Viewer orchestration (`moonlight_viewer`, feature `viewer`)**: Spawns a managed `moonlight-web` (`web-server`) process bound strictly to `127.0.0.1`, auto-logs in, auto-pairs over OBP `fleet_call`, resolves the `"Desktop"` app, and returns a single `/api/session-login?...` URL for the standalone NSH `<WebView>` window.

## Boundaries

- Must not depend on `assembly/core`, interface crates, app crates, or UI source.
- Non-interactive child processes must go through `openbitfun_services_core::process_manager::create_tokio_command`.

## Verification

```bash
cargo test -p openbitfun-remote-desktop --features host,viewer --lib
```
