[中文](AGENTS-CN.md) | **English**

# Remote Desktop Service (`openbitfun-remote-desktop`)

Layer: **Services** (`src/crates/services/remote-desktop`).

## Ownership

- **Negotiation and host lifetime** (`sunshine_host`, feature `host`). Authorize the active user session, negotiate Glass over Link from both peers' capabilities, supervise capture and close all resources on lock, revocation or disconnect. A read-only request must never downgrade to interactive control.
- **Media process** (`stream_host`, sibling crate `remote-desktop-stream`). The parent controls launch, permission checks, stdin bootstrap, event parsing and teardown. The feature `media` on the helper owns capture, encoding, playback feedback, audio and input. Keep its private protocol versioned. The host build must work without linking native codecs.
- **Controller** (`stream_viewer`, `viewer_tunnel`, feature `viewer`). Bind a local endpoint to a specific target and authenticated Link session. Keep the bearer in the fragment and initial socket handshake. Never log the URL. Treat viewer-local operations as controller-only, even during fleet failover.
- **Data** (`clipboard_channel`, `transfer*`). Recheck the session on both directions. Keep clipboard write receipts associated with their connection, explicit file transfers scoped to approved roots, and transfer retries safe after a lost acknowledgement. The media process has no access to these command handlers.
- **Compatibility** (`binaries`, `ports`, `tunnel`, `moonlight_viewer`). Preserve old 2.0 Sunshine and Moonlight-Web paths and virtual port assignments. Pair only through authenticated OBP. Keep admin endpoints off Link. Do not reuse or overwrite old pairing state.
- **Unlock** (`unlock`, `system_service`). Local opt-in only. Keep credentials out of transport, logs and media. Validate the active OS session again after unlock. No privileged helper may launch a client-supplied process.


## Boundaries

- Must not depend on `assembly/core`, interface crates, app crates, or UI source.
- Non-interactive child processes must go through `openbitfun_services_core::process_manager::create_tokio_command`.

## Verification

```bash
cargo test -p openbitfun-remote-desktop --features host,viewer --lib
cargo test -p openbitfun-rd-stream --features media
cargo test --manifest-path third_party/glass/Cargo.toml --lib
node --test third_party/glass/tests/viewer-*.test.mjs
```
