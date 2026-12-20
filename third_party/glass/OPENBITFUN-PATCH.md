# Glass in OpenBitFun

The upstream snapshot is [Glass v0.24.1](https://github.com/Ntarasiuk/glass/tree/a9d20aa8147c3e0ab79d6367bbbd71589a028879), revision `a9d20aa8147c3e0ab79d6367bbbd71589a028879`. Keep its [MIT license](LICENSE) and the [third-party notices](NOTICES.txt) in all media packages. The local manifest builds a private library. The workspace lockfile pins its production dependencies.

## Imported surface

- The capture, encoder, input, audio, presentation feedback, pacing and format utilities come from `crates/glass-host/src`. The packet definitions come from `crates/glass-proto`.
- The viewer uses the upstream packet parser, WebCodecs decoder, audio worklet, input, key mapping and scroll handling from `web`. It is served only by the session process. It is kept outside the general NSH bundle.
- The OpenBitFun implementation owns the authenticated Link tunnel, authorization, session lifetime, user interface, unlock, transfers and clipboard. The upstream accounts, independent network endpoint, admin console, shell, installer and service are outside the import.

## Local changes to preserve

- `openbitfun-rd-stream` selects a single display and negotiates HEVC, AVC or JPEG with the receiver. The viewer reports displayed frames and receiver wait time, and requests decoder recovery. Keep the wire version and the asset list in [the pipe contract](../../src/crates/services/remote-desktop-stream/src/lib.rs) in sync with the web files. Keep keys out of URLs sent to HTTP servers and logs.
- Supply the SPS coded size to WebCodecs for both AVC and HEVC. Some implementations otherwise produce a 1280×720 surface independently of the bitstream. Accept the visible picture or crop decoder padding exactly once. On any other size, discard the frame and switch codecs before acknowledging it or enabling input.
- Run WebCodecs probes concurrently and cap the wait for the platform media service. A silent decoder gets one fresh keyframe and a replacement decoder. If it still produces no image, request a compatible codec before the first-frame deadline. Raster decoding falls back to an HTML image if bitmap decoding is missing, fails or stalls.
- Ordered Link streams have a different delivery model from upstream QUIC. Keep the bounded flight window, fast congestion response, measured recovery and off-screen pause handling. The supervisor makes no changes to the source monitor's physical mode.
- Keep the Windows DXGI cadence, asynchronous Media Foundation stream-change handling, codec parameter sets and fallback. Preserve the PipeWire and X11 paths, the portal permission checks, ScreenCaptureKit, and the bounded resize and colour conversion workers. Input state must be released on blur, mode changes and disconnection.
- Windows can use [GDI capture](src/windows/video/gdi.rs) at up to 12 fps when every available Desktop Duplication call returns `E_NOTIMPL` or `DXGI_ERROR_UNSUPPORTED`. Access denial and lost access must never enable GDI. Open a device context for the single selected monitor. Before and after each copy, verify the same selection, display identity, geometry, DPI and rotation, an active unlocked WTS session, and the default input and thread desktops on `WinSta0`. Discard the frame if any check fails. Keep this path unavailable to the privileged helper.
- The Linux GStreamer bridge in [gst](gst/) has its own manifest and lockfile. Package `libglass_gst.so` next to the media executable. Only that adjacent file is eligible for loading. Missing libraries, a mismatched ABI or an unavailable VA/NVENC encoder fall back to software AVC.
- A WebSocket may outlive the usable network path. After presentation, a recent pong for a host-issued ping is required to keep the reader alive. Expiry drops pending input. On X11 the final releases must reach the X server before the input connection is torn down.
- The WebView bridge handles read-only state, touch and local keyboard interaction. Paste shortcuts wait for a matching remote write acknowledgement where supported. Keep WebView commands restricted to a live session.

- Record a working raster fallback per connection and image type. A missing display stays in the picker. A valid display change must paint a new frame even if statistics keep arriving.
- On macOS the media process only requests screen recording or accessibility during explicit local setup. Keep the ordinary permission probe and all remote opens passive.
- Opus encoding in [opus_audio.rs](src/opus_audio.rs) uses the pure-Rust `opus-pure` crate (`Application::RestrictedLowDelay`, 48 kHz stereo, 10 ms frames, 96 kbps) instead of `opus` / `opusic-sys`, so host builds on macOS, Windows and Linux require no CMake installation.

## Input extensions

The viewer negotiates optional features at each connection. Keep the old fixed record
length. The reserved byte of a key-down record carries the A–Z ordinal (1–26) only
for a negotiated logical shortcut. A zero byte retains the ordinary physical key.
Resolve a hint on the input worker against the foreground layout, remember the
resolved key through repeats and key-up, and ignore stale layout responses. Layout
changes while a chord is held must not leave the original key down. On macOS the
input source APIs run on the main thread. On X11 allow clients time to consume a
temporary Unicode mapping before reuse and restore the original keymap. A rejected
text submission reports an error because an earlier prefix may already be visible.

Native touch is a separate Windows capability. The viewer sends the full set of
current contacts in slots 1–10 and never substitutes a mouse down for an eleventh
finger. Host and viewer drop contacts on cancellation, failed injection, lease
expiry, display changes and disconnect. Unsupported peers continue with pointer
gestures. Keep the host injection tests and the viewer snapshot tests together.

## Updating

Compare the pinned upstream tree with the selected upstream revision, including its license and security advisories. Review the native and web packet parsers together. Keep the fixed viewer file list and package tests aligned. Do not copy upstream management endpoints or broaden the helper's privileges.

```sh
node --test third_party/glass/tests/viewer-*.test.mjs
cargo test --manifest-path third_party/glass/Cargo.toml --lib
cargo test -p openbitfun-rd-stream --features media
cargo test -p openbitfun-remote-desktop --features host,viewer --lib
xvfb-run -a cargo test --manifest-path third_party/glass/Cargo.toml --lib disconnect_delivers -- --ignored
```

Verify a first picture, input release, reconnect, permission revocation, unchanged RTT after a bandwidth change and a decoder fallback on each affected platform. The media tests use synthetic frames unless explicitly run against an isolated desktop.
