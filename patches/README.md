# Dependency patches

## xterm 6.1.0-beta.141: respect hidden rendering

`@xterm__xterm@6.1.0-beta.141.patch` backports the render-pause routing from
[xterm PR #6283](https://github.com/xtermjs/xterm.js/pull/6283), reviewed at
`c279844f2a8cfcff9dd3466805d354b634c56223`.

The pinned release's DOM renderer redraws rows directly for selection, blur and
focus changes. This bypasses RenderService's visibility and synchronized-output
gates after an inactive OpenBitFun terminal releases its WebGL renderer. The
patch routes those row redraws through the existing renderer event, checks
visibility again when a queued frame runs, and clears the selection replay flag
before replaying it. Parsing, buffer retention, selection state and overlays,
focus classes, cursor behavior and PTY lifetime retain their existing owners.
Visible DOM row redraws are scheduled through RenderService, as WebGL redraws
already are; this changes scheduling and requires native interaction coverage.

This is not an xterm version upgrade. It does not include the newer upstream
selection-range algorithm from `5c2b19f2c89eef1fb9743746f093bf93264762a2`.
The beta release requires a named `_onRequestRedraw` emitter for the backport;
its prior anonymous emitter already exposed the same public event.

Reproduction uses the npm release's source commit
`8f9045ed882aa663a63935e216501f43d757188d`:

1. Check out that commit in a separate upstream directory and run
   `npm ci --ignore-scripts` with its package lock, including esbuild 0.25.12.
2. Use `src/common/Version.ts` from the published beta package. This is the
   only source difference between that checkout and the published sources.
3. Run `npm run package` before applying changes. Both `lib/xterm.js` and
   `lib/xterm.mjs`, plus both source maps, must match the unpatched npm package
   byte for byte. This control was verified when creating this patch.
4. Apply the two TypeScript source diffs from this patch and run
   `npm run package` again. Remove the trailing `sourceMappingURL` comment from
   the generated UMD bundle (`lib/xterm.js`). Its updated map would exceed the
   repository's 5 MiB limit for the patch, and the original map has stale offsets.
   Keep the generated ESM bundle and its updated map together.
5. Use `pnpm patch @xterm/xterm@6.1.0-beta.141 --edit-dir <staging-directory>`.
   Copy the two changed sources, both bundles, and the ESM map to staging,
   then use `pnpm patch-commit <staging-directory>`. Preserve the workspace's
   existing patch entries. Never modify the shared pnpm store directly.

Both package entry points carry the same source change. The Web UI consumes the
ESM entry point, which retains source-map support.

Run `node --test tests/e2e/scripts/xterm-render-pause.test.mjs` against the
installed package. It checks the actual RenderService source with controlled
frames and observers, including selection replay and synchronized output. It
does not establish actual DOM rendering, OS input or performance. Native
selection and heavy-output verification are documented in
[`tests/e2e/AGENTS.md`](../tests/e2e/AGENTS.md); results and outstanding work are
tracked in the [workload report](../docs/performance/06-workload-residency-baseline-2026-11-05.md).

## NSH `v0.10.0` minimal patches

OpenBitFun pins the official `longbridge/nsh` `v0.10.0` release (GitHub Release
CLI + `crates.io` `=0.10.0` crates) and keeps only product-essential patches
under `patches/nsh-0.10.0/`. Previous `0.9.0` patches for `nsh-core`, iOS,
Android, macOS panel dragging / reflow / popup caching / display-link floors,
Windows DirectWrite text rendering / compositor clock / scroll snapping, Linux
IME / frame-clock ticks, and web custom wheel-glide timing were retired in favor
of upstream `0.10.0`; the temporary `main`-only `cli.patch` (for optional Git
dependencies) was dropped upon returning to the tagged crates.io release.

The desktop and web build scripts use `scripts/nsh-motion-runtime.mjs` to stage
patched copies under `target/nsh-runtime`. The Rust crate archives are verified
against the pinned crates.io release checksums. HarmonyOS uses the commit in
`src/apps/mobile-nsh/nsh.lock`. Update these patches together with the NSH pin
in `scripts/ci/install-nsh.mjs`.

### Desktop `dev:server` restart exit code (`macos.patch`, `windows.patch`, `linux.patch`)

When running under `pnpm run desktop:dev` (`OPENBITFUN_NSH_DEV_SERVER` set), an
in-app restart request exits with status code `75` so
`scripts/desktop-nsh-dev.mjs` relaunches the runner against the existing dev
server instead of quitting.

### Windows DirectWrite 125% hinting threshold (`windows.patch`)

Upstream `nsh-platform-windows` `0.10.0` switches smoothed text from
`DWRITE_RENDERING_MODE_DEFAULT` to `DWRITE_RENDERING_MODE_NATURAL_SYMMETRIC` at
`scale > 1.01` (125% DPI). Keeping `DWRITE_RENDERING_MODE_DEFAULT` through 125%
(`scale < 1.49`) lets DirectWrite follow TrueType-hinted UI fonts' `gasp` tables
and CJK hinting bytecode (such as `Microsoft YaHei UI` / `Microsoft JhengHei UI`)
at both 100% (96 DPI) and 125% (120 DPI), switching to symmetric antialiasing at
150%+ (144 DPI and above).

### Windows shader bitmap pixel-snapping & owning-window scale (`windows.patch`)

Upstream `nsh-platform-windows` `0.10.0` blits shader and GPU-view bitmaps in
`shader::draw_bitmap` onto fractional DIP bounds (`rect_f(-o, -o, w, h)`) under
an unsnapped world transform with `D2D1_INTERPOLATION_MODE_LINEAR`, and reads
`surface.scale()` instead of the owning window's scale. Under pure 2D
translations at 100%, 125%, and 150% DPI, any fractional layout offset or
rounded pixel dimension (`18 pt × 1.25 = 22.5 px` vs a `23 px` bitmap, or odd
point coordinates at `1.5×`) bilinearly resamples captured glyphs and crisp
lines, whereas `200%` lands on exact integers.

`windows.patch` mirrors `render/motion_cache.rs` for 1:1 pure-translation shader
bitmaps — snapping the destination rect to whole device pixels sized directly to
`bitmap.GetPixelSize() / scale` and blitting with `Matrix3x2::identity()` and
`D2D1_INTERPOLATION_MODE_NEAREST_NEIGHBOR` (keeping linear filtering when scaled,
rotated, or rendered below native resolution) — and resolves the owning window's
DPI via `crate::app_window::window_showing(surface, view).1`. This patch can be
dropped once upstream fixes Windows shader bitmap snapping and secondary-window
scale resolution.

### Windows DPI-change SVG re-rasterization & 1:1 icon snapping (`windows.patch`)

Upstream `nsh-platform-windows` `0.10.0` rasterizes `<Image>` SVGs at exact icon
device pixels (`frame * scale`) when mounted, and `<Canvas>` SVGs via
`image::load_bitmap(..., surface.scale())`, but:

1. Neither `Surface::resized` nor `app_window::resize_to` notifies mounted
   `<Image>`, `<Canvas>`, or descendant shader views when display DPI changes
   (`WM_DPICHANGED`, monitor switches, or restore after a DPI change). Fixed-size
   UI icons keep the same point-space frame, so `mount.rs` never re-runs
   `image::resized` and every mounted SVG stays stretched from its old DPI
   bitmap.
2. `image::resized` only reloads when `longest > current`, so scaling down
   (e.g. 200% -> 150%/125%/100%) keeps oversized bitmaps and bilinearly resamples
   thin strokes instead of re-rasterizing 1:1.
3. `image::want`, `image::load_menu_icon`, and `canvas::set` read
   `surface.scale()` instead of the owning window's scale, and `tray::refresh`
   rescales the old template raster instead of reloading the SVG at the new
   `SM_CXSMICON` pixel size.
4. `image::draw_one` draws exact 1:1 bitmaps (both `DrawBitmap` and tinted
   `CLSID_D2D1ColorMatrix` `DrawImage`) at unsnapped fractional device-pixel
   origins with `D2D1_INTERPOLATION_MODE_LINEAR`, smearing thin SVG strokes at
   fractional DPIs (125%, 150%).

`windows.patch` adds `Surface::scale_changed_in` (invoked on DPI changes in both
`Surface::resized` and `app_window::resize_to`, plus a draw-time scale mismatch
fallback in `image::draw`), resolves owning-window scale via
`app_window::window_showing`, reloads SVGs and icon-sized images on both
scale-up and scale-down (cancelling obsolete in-flight reloads and re-rasterizing
vector `CanvasBitmap`s and SVG tray icons), and snaps 1:1 pure-translation
unblurred image draws to Direct2D's aliased clip grid (`ceil(edge - 0.5)`) with
`D2D1_INTERPOLATION_MODE_NEAREST_NEIGHBOR`. This patch can be dropped once
upstream fixes Windows dynamic DPI image/SVG rescaling and 1:1 icon snapping.

### Windows DirectWrite UTS #51 emoji presentation & span font collection (`windows.patch`)

Upstream `nsh-platform-windows` `0.10.0` delegates emoji font selection entirely
to DirectWrite's `IDWriteFontFallback`, which only runs when a span's primary
font lacks a code point. Because standard Windows UI fonts (`Microsoft YaHei UI`,
`Segoe UI`, `Arial`, `Segoe UI Symbol`) and custom registered fonts include
ASCII digits/symbols (`0`–`9`, `#`, `*`) as well as monochrome glyphs for BMP
and SMP emoji characters (`☺`, `⚠`, `❤`, `⚽`, `🃏`, `🀄`, etc.), DirectWrite:

1. Splits keycap sequences (`1️⃣`, `2️⃣`, `#️⃣`, `*️⃣`) and ZWJ emoji (`❤️‍🔥`,
   `❤️‍🩹`) across two fonts — leaving the base digit/symbol in the text font
   and falling back `U+20E3` alone to a hollow combining box (`Segoe UI` /
   `Segoe UI Symbol`), preventing `Segoe UI Emoji`'s OpenType GSUB ligatures
   from firing.
2. Ignores `U+FE0F` (VS16) and Unicode `Emoji_Presentation=Yes` for code points
   covered by a primary or earlier fallback font (`Arial`, `Segoe UI Symbol`, or
   a custom font — hijacking them into monochrome glyphs), and fails to map
   newer Unicode 16/17 emoji supported by `Segoe UI Emoji` when Windows'
   built-in system fallback table lags behind.
3. Calls `SetFontCollection(custom, r)` in `DWriteTextEngine::build` only when
   `face.custom` is true, leaving non-custom (system) inline spans inside a
   custom-font paragraph looking up their family in the custom collection.

`windows.patch` adds UTS #51 emoji-presentation run segmentation
(`apply_emoji_presentation_runs`) for both `DWriteTextEngine::build` and
`canvas::make_layout` — routing keycap, VS16, default `Emoji_Presentation`,
skin-tone modifier, regional-indicator, tag, and ZWJ sequences to the stack's
first color font or `Segoe UI Emoji` while preserving plain text and `U+FE0E`
(VS15) text presentation — and resets `SetFontCollection` explicitly for both
custom and system inline spans. This patch can be dropped once upstream adds
Windows DirectWrite emoji segmentation and resets span font collections.

### macOS `ShaderEffect` / `Shader` / `GpuView` leaf-boxing fix (`macos.patch`)

Upstream NSH `v0.10.0` (#5174) boxes default-prop plain `View` nodes as
layer-only leaves inside leaf-taking parents during `MountItem::Insert`, which
runs before `MountItem::Shader` / `MountItem::GpuView` in a bottom-up batch.
Because `VIEW_IDS` does not include `MountItem::Shader` or `MountItem::GpuView`
and neither handler materializes an existing leaf view, an unlabelled
`<ShaderEffect>` (such as `ActivityFlowText` in live tool rows) stays detached
from the `NSView` hierarchy (`window() == None`) while `ensure_container()`
moves its child text layer out of the visible `cell_box`, leaving the caption
blank except during plain-`<Text>` outgoing swaps.

`macos.patch` adds `MountItem::Shader` and `MountItem::GpuView` to `VIEW_IDS`,
materializes already-boxed leaf views before attaching a shader or GPU view,
and drains `cell_box` in `unleaf_content_layer()` once the view has its backing
layer. This patch can be dropped once upstream fixes macOS shader/GPU leaf
materialization.

Verify on macOS against the staged crate:

```sh
mac=$(node --input-type=module -e 'import { platformSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(platformSource("macos"))')
cargo test --manifest-path "$mac/Cargo.toml" --no-default-features --features "js,shader" --test draw_on_show -- shader_effect
```

### Desktop `TextView` link-scheme menus (`base.patch`)

NSH displays custom menu items throughout a Markdown view. The desktop runner
applies `base.patch` so each `TextViewMenuItem` can opt into `linkSchemes`.
Only links with a listed URI scheme show the item. An empty string matches
paths, including Windows drive paths. Plain text, anchors and query-only links
keep their usual menus. The UI still resolves the selected link and checks local
shell access.

The stock `nsh test` binary uses its own copy of `nsh-base`. To verify the
filter when upgrading NSH, test the staged crate:

```sh
base=$(node --input-type=module -e 'import { baseSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(baseSource())')
cargo test --manifest-path "$base/Cargo.toml" --lib --no-default-features context_menu_link_schemes
```

### Web runtime (`web.patch` and LAN `randomUUID` fix)

- `web.patch` prevents `nsh.js` from painting a duplicate DOM text run layer on
  views backed by a native `<input>` or `<textarea>` (`op_t` / `op_in`).
- The staging fix in `scripts/nsh-motion-runtime.mjs` resolves the UUID
  generator before NSH installs it on the app's `Crypto` object. On plain HTTP
  LAN pages the browser does not supply `crypto.randomUUID`; looking it up again
  after installation recurses infinitely and prevents sending a chat turn. Keep
  the native method on secure origins and use NSH's `getRandomValues` fallback
  elsewhere.

Verify both web fixes with:

```sh
node --test scripts/nsh-motion-runtime.test.mjs
```

### HarmonyOS mobile adapter (`harmonyos.patch`)

`harmonyos.patch` applies OpenBitFun's HarmonyOS launcher icon, device types,
keyboard resize, fullscreen video gesture, and base64 data-URL media fixes to
the separately locked `richerfu/nsh-platform-harmonyos` adapter.
