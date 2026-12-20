# AGENTS.md

## Scope

This file applies to `design-system/**`. Repository-wide rules in the root `AGENTS.md` still apply.

## Architecture

- Public packages live under `packages/`; private authoring and validation tools live under `tooling/`; Design Lab lives under `apps/`.
- `@openbitfun/nsh-ui` owns shared native controls, accessibility, and interaction patterns for `openbitfun-rs`. Components receive appearance, labels, and callbacks from their host. Keep product routes, stores, backend calls, and platform APIs at the host boundary.
- `@openbitfun/ui` owns React anatomy, behavior, accessibility, and stable variants. Keep it independent from product routes, stores, locale catalogs, platform APIs, and concrete themes.
- `@openbitfun/design-tokens` owns theme-independent names and system scales. `@openbitfun/theme-openbitfun` supplies replaceable reference and semantic values.
- Components consume semantic or system CSS variables. Raw colors are forbidden in public component CSS. Component-private variables use the `--_` prefix.
- Floating surfaces use the document overlay coordinator through `Portal`. Opening order owns global ranks; keep `open` through retained exits and declare `ownerRef` for sibling/coordinate child portals. Modal focus, inert state and dismissal must use the same owner. Notification layout regions remain neutral, with one `OverlayLayer` per card. See the UI README overlay contract.
- Menu and Listbox row spacing is owned by `overlay.menu.rowGap`, separately from in-row and section spacing. Use `MenuList` around menu rows inside custom scroll/animation wrappers; do not repair individual consumers with row margins or private list-gap overrides.
- Single-line text slots use `OverflowText`: plain text defaults to fade-out truncation plus an interaction marquee; rich composition keeps its layout unless explicitly opted in. Keep icons/actions outside the text slot, mark the owning control with `data-overflow-trigger`, and preserve wrapping or native editing where appropriate. See the UI package README for the shared interaction contract.
- Files under `dist/` are generated and must not be edited or committed.
- Design Lab packages `apps/design-lab/native` through the NSH tooling. The development server watches the NSH library source and its shared preview specimens.
- Design Lab derives navigation, counts, token scopes, and detail routes from `@openbitfun/nsh-ui/catalog`. Keep each descriptor in sync with its exported component in `@openbitfun/nsh-ui/registry`. The React package publishes its own registry.

## CSS invalidation

- Prefer component-owned classes for sibling rules in dynamic views; tag-only or universal sibling selectors can invalidate unrelated elements even under a scoped ancestor or CSS Module.
- Use layout `gap` only where spacing semantics remain equivalent. Preserve adjacency, specificity, and state overrides when narrowing selectors; `:where()` can add class constraints without raising specificity.
- Use Selector Stats for cause analysis and ordinary traces for performance comparisons. Invalidation records alone do not prove a scrolling speedup. Generated content (Markdown, raw HTML, math) may keep semantic tag selectors; for measured hotspots add renderer-owned classes, using `:where(.owned-class)` to narrow without raising specificity. Do not blanket-ban sibling selectors.

## Publication boundary

- Public manifests expose only `dist/`, README, and package metadata.
- React and React DOM stay peer dependencies of `@openbitfun/ui`.
- Workspace dependencies use the `workspace:` protocol and must be converted to semver ranges by `pnpm pack`.
- New public package boundaries require a real consumer; do not create empty placeholder packages.

## Verification

Use the narrowest matching command:

```bash
pnpm run design-system:build
pnpm run design-system:test
pnpm run design-system:check
```

Run `pnpm run design-system:check` for cross-package or release-boundary changes. Token and theme changes must also run the repository-level `pnpm run theme:color-audit:all`.

For shared icon rendering or geometry changes, use the focused package checks:

```bash
pnpm --dir design-system run build:ui && node --test design-system/packages/ui/tests/icon.test.mjs design-system/packages/ui/tests/icon-slots.test.mjs
```

For composer geometry and queue anatomy, disclosure and status presentation:

```bash
pnpm --dir design-system run build:ui && node --test design-system/packages/ui/tests/chat-composer.test.mjs
```

These package contracts do not establish native rendering or live remote behavior.

Do not use browser automation or mock screenshots as visual proof. Design Lab is the manual authoring surface; source, build, HTTP, and package checks do not establish final visual fidelity.

For SplitView geometry, drag cancellation, and cached resize bounds:

```bash
pnpm --dir design-system run build:ui && node --test design-system/packages/ui/tests/split-view.test.mjs
```

For Select presentation, compact/expanded labels, native form participation and keyboard selection:

```bash
pnpm --dir design-system run build:ui && node --test design-system/packages/ui/tests/select.test.mjs design-system/packages/ui/tests/registry.test.mjs
```

These package and DOM checks do not establish native rendering or live remote behavior.

For Spinner presentations, FlowChat integration and decorative playback:

```bash
pnpm --dir design-system run build:ui && node --test design-system/packages/ui/tests/spinner.test.mjs design-system/packages/ui/tests/brand.test.mjs design-system/packages/ui/tests/registry.test.mjs
```

Package tests do not prove native transition rendering.

For ColorPicker HEX drafts, flower selection, curved lightness dragging and keyboard input:

```bash
pnpm --dir design-system run build:ui && node --test design-system/packages/ui/tests/color-picker.test.mjs design-system/packages/ui/tests/registry.test.mjs
```

These package and DOM checks do not establish visual fidelity or live remote behavior.

For Subagent motion rendering and playback, build UI and run the focused brand
contract above. The 20 authored artworks live in
`packages/ui/src/brand/assets/subagent-avatars` (checked by
`node scripts/check-subagent-avatar-assets.mjs`); Design Lab is their only
renderer since the React desktop UI was retired.

