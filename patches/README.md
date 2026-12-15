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

NSH supplies the platform animation engine and reports the system motion
preference to the shared UI. This keeps native navigation, layout, widgets
and UI transitions in sync with accessibility settings. Android uses the
stock NSH Java runtime with Android's own animators. When upgrading NSH,
refresh the tracked Android `classes.dex` from the matching release component.
The Android patch only changes Rust keyboard handling.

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

The desktop UI uses system fonts at every display scale. Grid fitting alone
cannot separate dense Chinese strokes that land on the same pixel row.
The Windows patch keeps NSH's symmetric grayscale antialiasing
so both axes get partial coverage without red and blue edges on opaque
backgrounds. It enables grid fitting when DirectWrite reports the default
and respects explicit grid-fit settings and disabled font smoothing.

For weights of 600 and above at up to 21 device pixels per em (14 DIPs at
150%), the renderer uses the monitor's contrast settings without imposing
the extra contrast floor used for thin strokes. This leaves more room
between dense strokes. Both settings are cached together per monitor.
The renderer switches at run boundaries and restores the original settings
before painting the next view. On a single-line, single-style label it
aligns the start to a device pixel, preserving fractional glyph spacing.
Selectable text, inline objects and rotated or scaled labels keep their positions.

DirectWrite advances describe layout widths. Italic bearings and fallback
faces can paint outside them. The patch reserves paint space at the text
view's edges and includes it in repaint and motion-cache bounds. The layout,
selection and hit-test geometry stay unchanged. Explicit clips, masks and
ancestor scroll clips still apply. A line that overflows its box keeps the
original clip on that axis, including during a live resize.

Run `nsh test src/apps/desktop-nsh/bundledFonts.test.tsx` for the family order.
On Windows, run the patched crate's
`rendering_params_use_grayscale_symmetric_antialiasing_and_floors` and
`baseline_snap_aligns_device_rows_across_fractional_offsets` tests. The
latter checks for colored edges and baseline shifts at 100%, 125%, 150%
and 200%, and for merged strokes at 14 device pixels per em.
`small_bold_uses_physical_em_size` and `bold_contrast_tracks_monitor_settings`
check weight and size thresholds, monitor parameters and cache invalidation.
`text_ink_matches_padded_reference_across_display_scales` compares tight
italic, semibold and mixed-script labels to a padded reference from 100%
through 225% in 25% steps. It also checks fractional horizontal offsets and
restoration of normal contrast. `ink_outset_preserves_overflow_on_each_axis` checks
deliberately undersized frames. To build these tests, put the staged crate under
`crates/nsh-platform-windows` in a scratch directory and copy
`examples/gallery/fonts/Pacifico-Regular.ttf` from the NSH revision in
`.cargo_vcs_info.json` to the same relative path at the scratch root.

## NSH 0.9.0 scrolling and display timing

Ordinary `Scroll` and `List` views share the same wheel handling on both axes.
`nsh_core::scroll::wheel_line_height` keeps the distance independent of viewport
size. The defaults account for the input units on each platform. AppKit uses
40 points per line, Windows uses 33 points per system scroll line and GTK
uses 53 points per notch. Precision gestures pass through in points.

- `patches/nsh-0.9.0/core.patch` uses a linear 100 ms interval for discrete
  wheel steps and animated scroll commands. Each new step extends the target
  from the interpolated position. A reversal discards queued travel and
  starts from the displayed offset. The display clock determines progress,
  so a single step takes 12 frame intervals at 120 Hz and six at 60 Hz.
  The same patch makes nested scroll views respect ancestor viewports
  when scheduling native mounts. A horizontal Markdown table can be as
  tall as every row combined, even when its enclosing list shows only a
  few rows. Once the turn reaches `PACE_AFTER`, rows clipped by the list
  share the existing offscreen budget. Visible rows and those within the
  next scroll step stay eligible immediately, including after a reversal.
  Layout, scroll extents and the content available for selection stay intact.
- `patches/nsh-0.9.0/windows.patch` uses the Windows compositor clock
  when available. Before the first swap chain, the host opts into the
  actual DXGI refresh cadence. Each active ticker requests a higher
  dynamic refresh rate and releases the request on pause, loss of
  composition or shutdown. Systems without the required APIs keep NSH's
  `DwmFlush` path. The OS chooses the actual rate. The optional FPS
  monitor samples the refresh period on each report so its frame budget
  can follow display changes.
  The patch also snaps non-zoomed scroll translations to
  device pixels in `src/view.rs` and `src/render.rs` (matching macOS and Linux
  so Direct2D geometry and DirectWrite grid-fitted glyph baselines move in
  lockstep), paints invalid surfaces directly on `Surface::tick()` (preventing
  input messages from starving `WM_PAINT`), keeps partial damage tracking active
  when cached off-screen WebViews hold a `Composition` with no visible portals
  placed (falling back to a full-frame draw automatically the instant one
  becomes visible), and routes discrete mouse-wheel notches on
  non-snapping/non-paging/non-zooming scroll views through `wheel_smooth`
  (matching Linux).
- `patches/nsh-0.9.0/linux.patch` aligns GTK4 frame-clock animation ticks with
  macOS and Windows by routing display-clock frames through
  `Animator::tick_frame` (first-frame stall compensation) while keeping hidden
  deadline timers on `Animator::tick`.
- `patches/nsh-0.9.0/macos.patch` uses the shared timing and reversal check for
  notches outside paging, snapping and zooming views. Trackpad and Magic
  Mouse precise-delta gestures keep their native path. It also avoids calling
  `NSScreen.visibleFrame` for every list update. This query can block the
  main thread for several milliseconds. Each root keeps its last popup area
  until the window or display changes, a panel uses the area, or the root
  loses its screen.
- The macOS and iOS display links request a minimum of 120 Hz during
  animation, bounded by the screen maximum and any explicit lower rate.
  The OS schedules actual frames. Idle windows can still sleep.
- The browser handles ordinary wheel and trackpad gestures directly.
  `patches/nsh-0.9.0/web.patch` uses the same linear interval for
  redirected wheel steps, keyboard scrolling and animated commands.
  These skip the animation when the user requests reduced motion.
  Multiple redirected events can share one frame callback. After a
  stall, the next frame reflects elapsed time.

Run the wheel and nested scrolling tests against the staged core and the
web runtimes. The `scroll_compat` target only needs the files in the published
crate. It exercises a 200-row table in both a scroll view and a virtual list,
including a jump to the end, a reversal and completion of deferred rows.

```sh
core=$(node --input-type=module -e 'import { coreSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(coreSource())')
work=$(mktemp -d)
cp -R "$core" "$work/nsh-core"
cargo test --manifest-path "$work/nsh-core/Cargo.toml" --locked --no-default-features --test scroll_compat
node --test scripts/nsh-motion-runtime.test.mjs
```

For macOS timing checks, use `NSApplication.run()` with a timer to replay
the same wheel events over plain messages and messages with large tables.
Repeatedly running the run loop to a one-millisecond deadline can itself
delay display callbacks, even in an empty AppKit window. Record display
link timestamps in memory and compare only intervals with active motion.
Measure callback arrival relative to `timestamp`, time inside `Surface::frame`
and completion relative to `targetTimestamp` separately. Check mount batch
sizes, list `ScrollBy` anchor corrections and total travel. A callback
deadline measures main-thread work and cannot establish physical display FPS.

With no panel open, recycling cells in a stationary window
should make no additional `visibleFrame` queries in `popup::work_area`.
Move and resize the window and open a popover to check that its area updates.

## NSH 0.9.0 macOS text reflow

Closing the inspector can move a wrapped paragraph entirely above the
transcript viewport. NSH defers the redraw until the paragraph comes back
into view. `macos.patch` clips the retained text image to its new content
layer bounds so the old lines cannot cover the next paragraph.

The `reflow` case in `draw_on_show` checks the pixels of a selectable Markdown
paragraph after two narrow and wide cycles. Run the native tests on macOS
with the same patched dependencies as the desktop runner.

```sh
work=$(mktemp -d)
mac=$(node --input-type=module -e 'import { platformSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(platformSource("macos"))')
paths=$(node --input-type=module -e 'import { coreSource, baseSource } from "./scripts/nsh-motion-runtime.mjs"; console.log(JSON.stringify([coreSource(), baseSource()]))')
cp -R "$mac" "$work/nsh-platform-macos"
cargo --config "paths = $paths" test --manifest-path "$work/nsh-platform-macos/Cargo.toml" \
  --locked --no-default-features --features js --test draw_on_show --test live_resize_text
```
