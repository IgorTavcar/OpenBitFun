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

## NSH 0.9.0 platform animation settings

OpenBitFun plays its authored transitions on every platform. NSH also controls
native navigation, layout and widget animations below the shared UI. The
platform patches remove system motion queries there. Android samples keyframes
on the display clock so the system animator duration scale cannot change their
timing. The mobile app’s tracked Android `classes.dex` is regenerated from
these sources by the Android packaging command. Linux enables GTK animations
for the application.

The desktop, mobile and web build scripts use `scripts/nsh-motion-runtime.mjs`
to stage patched copies under `target/nsh-runtime`. The Rust crate archives
are checked against the pinned release checksums. HarmonyOS uses the commit in
the mobile app's `nsh.lock`. Update these patches together with the NSH pin.

Run `pnpm run nsh-ui:dev` for web hot reload. To verify the release bundle,
run `pnpm run desktop-nsh:web` followed by `node scripts/test-nsh-web-motion.mjs`.

## NSH 0.9.0 desktop TextView menus

NSH displays custom menu items throughout a Markdown view. The desktop runner
applies `base.patch` so each item can opt into `linkSchemes`. Only links with
a listed URI scheme show the item. An empty string matches paths, including
Windows drive paths. Plain text, anchors and query-only links keep their usual
menus. The UI still resolves the selected link and checks local shell access.

The stock `nsh test` binary uses its own copy of `nsh-base`. To verify the
filter when upgrading NSH, test the staged crate outside the workspace.

```sh
base=$(node --input-type=module -e 'import { baseSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(baseSource())')
work=$(mktemp -d)
cp -R "$base" "$work/nsh-base"
cargo test --manifest-path "$work/nsh-base/Cargo.toml" --locked --lib --no-default-features context_menu_link_schemes
```

## NSH 0.9.0 LAN Web UI

The staging fix in `scripts/nsh-motion-runtime.mjs` resolves the UUID generator
before NSH installs it on the
app's Crypto object. On plain HTTP the browser does not supply `randomUUID`.
Looking it up again after installation calls the shim recursively and prevents
sending a chat turn. Keep the native method on secure origins and use NSH's
existing `getRandomValues` fallback elsewhere. Recheck this workaround with
`node --test scripts/nsh-motion-runtime.test.mjs` when upgrading NSH.

## NSH 0.9.0 selection and keyboard focus

The platform input adapters preserve the current focus-ring state during a
copy shortcut. This lets users copy a pointer selection while a toolbar is
open. Tab navigation still reveals keyboard focus. The keyboard event continues
to the existing shortcut and clipboard handlers.

The regression fixture exercises both pointer and keyboard focus. Run it from
the repository root with a patched host, for example on the web:

```sh
NSH_RUNTIME=$(node --input-type=module -e 'import { webRuntimeEnv } from "./scripts/nsh-motion-runtime.mjs"; console.log(webRuntimeEnv(process.env, true).NSH_RUNTIME)') \
  nsh test --target web tests/e2e/native/copy-focus/selection.test.tsx
```

## NSH 0.9.0 Windows DirectWrite text clarity

Stock `nsh-platform-windows` forces grayscale antialiasing (`clearTypeLevel = 0.0`,
`DWRITE_PIXEL_GEOMETRY_FLAT`) and `DWRITE_RENDERING_MODE_NATURAL_SYMMETRIC`, which
blurs small CJK and unhinted `HarmonyOS Sans SC` glyphs on 100%–125% DPI Windows
displays. `patches/nsh-0.9.0/windows.patch` updates `build_rendering_params` in
`src/text.rs` to preserve the monitor's ClearType level, pixel geometry, and
default DirectWrite rendering mode (while keeping `DWRITE_RENDERING_MODE_ALIASED`
when font smoothing is off) and enables DirectWrite grid fitting when the monitor
uses `DWRITE_GRID_FIT_MODE_DEFAULT`. Translucent layers and canvas recordings
continue to use grayscale antialiasing automatically.

## NSH 0.9.0 smooth wheel scrolling and jitter reduction

Stock `nsh-core` smooth wheel gliding (`src/scroll/wheel_glide.rs`) uses a 200 ms
ease-in-out curve (`y1 = 0`, slow dead-start and long creeping tail) with an
unclamped retarget control point (`y1 = X1 * slope`) that overshoots on rapid
scrolling and drifts backward on direction reversal. In addition,
`nsh-core/src/scroll.rs` stops ticking a mouse-wheel glide between `glide.end()`
and `last + WHEEL_IDLE`, leaving the view stalled short of its target until a
late snap.

- `patches/nsh-0.9.0/core.patch`: replaces the wheel glide with a crisp 83–125 ms
  monotonic impulse ease-out curve (`y1` clamped to `0..=1` for `C¹` velocity
  continuity with zero overshoot and instant reversal) and ticks wheel glides
  through arrival (`now - last <= WHEEL_IDLE || now < glide.end()`). Staged for
  desktop (Windows, macOS, Linux) and mobile Rust builds via
  `scripts/nsh-motion-runtime.mjs::coreSource`.
- `patches/nsh-0.9.0/windows.patch`: snaps non-zoomed scroll translations to
  device pixels in `src/view.rs` and `src/render.rs` (matching macOS and Linux
  so Direct2D geometry and DirectWrite grid-fitted glyph baselines move in
  lockstep), paints invalid surfaces directly on `Surface::tick()` (preventing
  input messages from starving `WM_PAINT`), and routes discrete mouse-wheel
  notches on non-snapping/non-paging/non-zooming scroll views through
  `wheel_smooth` (matching Linux).
- `patches/nsh-0.9.0/macos.patch`: routes discrete notched mouse wheels on all
  non-snapping/non-paging/non-zooming scroll views through `wheel_glide` while
  keeping trackpad and Magic Mouse precise-delta gestures native.
- `patches/nsh-0.9.0/web.patch`: clamps frame deltas in `scrollSmoothly` and
  `stepScroll` so a `requestAnimationFrame` timestamp preceding `performance.now()`
  cannot step backward on frame 1, and tightens `scrollSmoothly` decay so
  non-native wheel/keyboard glides settle crisply without a trailing 1 px creep.
