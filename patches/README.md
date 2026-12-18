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

## NSH `v0.10.1` minimal patches

OpenBitFun pins the official `longbridge/nsh` `v0.10.1` release (GitHub Release
CLI + `crates.io` `=0.10.1` crates) and keeps only product-essential patches
under `patches/nsh-0.10.1/`.

Retired in `v0.10.1` (shipped upstream in `longbridge/nsh` `v0.10.1`):
- Windows shader bitmap pixel-snapping & owning-window scale
  ([longbridge/nsh#6347](https://github.com/longbridge/nsh/pull/6347),
  [longbridge/nsh#6496](https://github.com/longbridge/nsh/pull/6496))
- Windows DPI-change SVG re-rasterization & 1:1 icon snapping across `<Image>`,
  `<Canvas>`, `<AppWindow>`, `Surface`, and tray icons
  ([longbridge/nsh#6505](https://github.com/longbridge/nsh/pull/6505),
  [longbridge/nsh#6498](https://github.com/longbridge/nsh/pull/6498))
- Windows DirectWrite inline-span `SetFontCollection` reset
  ([longbridge/nsh#6494](https://github.com/longbridge/nsh/pull/6494)) and
  `U+FE0E`/`U+FE0F` variation-selector routing
  ([longbridge/nsh#6517](https://github.com/longbridge/nsh/pull/6517))
- Web runtime HTTP LAN `crypto.randomUUID` self-recursion fix
  ([longbridge/nsh#6483](https://github.com/longbridge/nsh/pull/6483); the
  `patchWebUuid` staging hook in `scripts/nsh-motion-runtime.mjs` was removed)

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

Upstream `nsh-platform-windows` `0.10.1` switches smoothed text from
`DWRITE_RENDERING_MODE_DEFAULT` to `DWRITE_RENDERING_MODE_NATURAL_SYMMETRIC` at
`scale > 1.01` (125% DPI). Keeping `DWRITE_RENDERING_MODE_DEFAULT` through 125%
(`scale < 1.49`) lets DirectWrite follow TrueType-hinted UI fonts' `gasp` tables
and CJK hinting bytecode (such as `Microsoft YaHei UI` / `Microsoft JhengHei UI`)
at both 100% (96 DPI) and 125% (120 DPI), switching to symmetric antialiasing at
150%+ (144 DPI and above).

### Windows DirectWrite UTS #51 emoji presentation segmentation (`windows.patch`)

Upstream `nsh-platform-windows` `0.10.1` merged the span font-collection reset
([longbridge/nsh#6494](https://github.com/longbridge/nsh/pull/6494)) and
`U+FE0E`/`U+FE0F` variation-selector routing
([longbridge/nsh#6517](https://github.com/longbridge/nsh/pull/6517)), but
`apply_variation_selectors` fast-paths out when a string has neither variation
selector. Without full UTS #51 emoji-presentation segmentation (still tracked in
[longbridge/nsh#6510](https://github.com/longbridge/nsh/issues/6510)),
DirectWrite still lets primary/fallback text fonts (`Microsoft YaHei UI`,
`Segoe UI`, `Arial`, `Segoe UI Symbol`, or custom fonts) capture monochrome
glyphs for default `Emoji_Presentation=Yes` characters (`⚽`, `⌚`, `🃏`, `🀄`,
etc.) and split non-VS16 keycaps (`3️⃣`), skin-tone modifiers (`☝🏽`), flags,
tag sequences, and non-VS16 ZWJ sequences.

`windows.patch` adds UTS #51 emoji-presentation run segmentation
(`apply_emoji_presentation_runs`) after `apply_variation_selectors` in both
`DWriteTextEngine::build` and `canvas::make_layout` — routing keycap, VS16,
default `Emoji_Presentation`, skin-tone modifier, regional-indicator, tag, and
ZWJ sequences to the stack's first color font or `Segoe UI Emoji` while
preserving plain text and upstream's `U+FE0E` (VS15) monochrome presentation.
Keep this patch until an upstream release resolves
[longbridge/nsh#6510](https://github.com/longbridge/nsh/issues/6510).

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
layer. Upstream merged this on `main` as
[longbridge/nsh#6480](https://github.com/longbridge/nsh/pull/6480), but it was
left out of `v0.10.1` (see
[longbridge/nsh#6672](https://github.com/longbridge/nsh/pull/6672)); drop this
patch when the NSH pin reaches a release containing it (expected `0.11`).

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
shell access. Upstream merged this on `main` as
[longbridge/nsh#6495](https://github.com/longbridge/nsh/pull/6495), but it was
left out of `v0.10.1` as a new API waiting for `0.11` (see
[longbridge/nsh#6672](https://github.com/longbridge/nsh/pull/6672)); drop
`base.patch` when the NSH pin reaches a release containing it.

The stock `nsh test` binary uses its own copy of `nsh-base`. To verify the
filter when upgrading NSH, test the staged crate:

```sh
base=$(node --input-type=module -e 'import { baseSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(baseSource())')
cargo test --manifest-path "$base/Cargo.toml" --lib --no-default-features context_menu_link_schemes
```

### Web runtime (`web.patch`)

`web.patch` prevents `nsh.js` from painting a duplicate DOM text run layer on
views backed by a native `<input>` or `<textarea>` (`op_t` / `op_in`).

Verify the web runtime (including upstream's `#6483` LAN `randomUUID` fix) with:

```sh
node --test scripts/nsh-motion-runtime.test.mjs
```

### HarmonyOS mobile adapter (`harmonyos.patch`)

`harmonyos.patch` applies OpenBitFun's HarmonyOS launcher icon, device types,
keyboard resize, fullscreen video gesture, and base64 data-URL media fixes to
the separately locked `richerfu/nsh-platform-harmonyos` adapter.
