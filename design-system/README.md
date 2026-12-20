# OpenBitFun Design System

This directory is an independently buildable and publishable design-system boundary inside the OpenBitFun monorepo.

It deliberately does not depend on Web UI routes, stores, locale catalogs, Tauri APIs, or product-domain state. Applications consume only package exports.

## Packages

- `@openbitfun/design-tokens`: token contract, system scales, density modes, and generated CSS/TypeScript artifacts.
- `@openbitfun/theme-openbitfun`: replaceable OpenBitFun light, dark, and high-contrast theme values.
- `@openbitfun/ui`: theme-independent React primitives and components.
- `@openbitfun/nsh-ui` provides shared NSH controls for workspace applications. Consumers supply the runtime theme.
- `@openbitfun/token-engine`: private build-time token resolver shared by packages and authoring tools.
- `@openbitfun/design-lab`: private standalone preview and token-authoring application.

The desktop workbench, shared browser and mobile views, MiniApp Market, Playbook, and Design Lab use `@openbitfun/nsh-ui` for common controls. Product adapters bind workflow state, focus, and platform input to those controls. The component recipes resolve the shared design tokens, and the native icon catalog is generated from the published `@openbitfun/ui` icon registry. After changing an icon, run `pnpm --dir design-system/packages/nsh-ui run generate:artwork`.

The OpenBitFun theme uses a two-layer color model. Foundational colors use named numeric scales such as `ref.color.neutral.50` and `ref.color.blue.500`; mode-specific semantic colors map those values to UI roles. Reference colors are available to authoring tools as data, but emit no runtime CSS variables and are never a component styling contract.

Design Lab exposes an Overview, a searchable component catalog with interactive component-detail workbenches, a Design Tokens workbench for non-color contracts, and a dedicated Colors reference page. Colors reads the generated semantic theme catalog and foundational reference scales directly from `@openbitfun/theme-openbitfun`, compares Light, Dark, High Contrast Light, and High Contrast Dark values in one table, and documents scale, palette, and resolved mapping relationships without duplicating source values. The Design Tokens workbench keeps typography, spacing, geometry, motion, layer, opacity, and shadow authoring separate, combines a selectable token table with a focused inspector, renders token-driven previews, and can filter the catalog by component ownership. Edits are scoped to the active density and theme modes, update the effect preview immediately, persist as a local draft, and can be exported. In local development, its loopback-only authoring bridge validates changes, writes the owning token source document, rebuilds the package, and rolls back the source if validation fails.

`@openbitfun/nsh-ui/registry` maps the public NSH controls and composition parts to their implementations. Design Lab reads their descriptors from `@openbitfun/nsh-ui/catalog` for navigation, counts, token scopes, and detail routes. Component examples render the actual exports, with composed parents for slots and overlay parts. The React package maintains its own registry.

Design Lab runs in NSH. Overview, Foundations, Colors, Design Tokens, brand and character artwork, the component catalog, Patterns, and the Conversation preview share hash navigation, locale preferences, and on-device token drafts. The catalog covers desktop, mobile, and FlowChat component entries. The dev server packages NSH on first access and rebuilds the bundle when its source changes. The React component package runs its own component and stylesheet tests.

The **Patterns** page composes public controls into settings, navigation,
search/actions, device cards, provider configuration, scene toolbars, and nested
command menus. The provider specimen includes an actual modal interaction demo,
model multi-selection/custom values and expandable detail cards. The toolbar
supports tab selection, closing and addition; the command menu supports both
button and right-click entry with nested keyboard and pointer navigation.
These are local interaction previews: they do not call product APIs or save
credentials.
Review these manually in light/dark, high-contrast and density modes; build and
interaction checks do not establish pixel-level visual fidelity.

The same entry publishes `ChatComposer`, the shared context-band and
compact/expanded input anatomy used by product composers without importing
their stores, localized menus, editor, model, voice, or host actions.

`SetupWizard` publishes the guided configuration pattern used by agent creation:
a split header, tinted explanatory pane, one current-step indicator, form/editor
viewport and footer actions. It supports any consumer-controlled sequence and
stacks by available container width. Design Lab includes a working three-stage
NSH example with form fields and navigation between steps.

The NSH FlowChat package exports
`AmbientToolCard` and `ProminentToolCard`. The names describe whether a tool
result should stay in the conversational background or receive deliberate user
attention. Concrete package views cover the reusable FlowChat families for file
and command execution, search and web results, agent and session activity, Git
and review summaries, page lifecycle, code execution, todos, images, and other
routine tool traces. Product adapters continue to own parsing, stores,
localization, host capabilities, and heavy renderers passed through semantic
slots; the package owns each migrated card's anatomy, state presentation, and
interaction structure.

Design Lab exposes FlowChat as its own library category. Both framework and
tool-view entries come from `@openbitfun/nsh-ui/catalog`. The tool gallery renders
real public views used by migrated adapters and lists bespoke product cards
separately instead of substituting generic previews for them.

## Commands

```bash
pnpm run design-system:dev
pnpm run design-system:build
pnpm run design-system:test
pnpm run design-system:check
pnpm --filter @openbitfun/design-lab run test:nsh
```

The Design Lab browser entry loads the NSH bundle built from `apps/design-lab/native`. During development, the Vite runtime plugin rebuilds the bundle when the native app, shared NSH controls and specimens, or canonical brand artwork change.

## Dependency direction

```text
token-engine -> design-tokens -> theme-openbitfun
design-tokens -------------> ui
design-tokens + theme-openbitfun + nsh-ui -> design-lab
```

`@openbitfun/ui` never depends on a concrete theme. A consumer imports a theme package and UI styles separately.
The NSH artwork build and Design Lab read the canonical brand assets from `packages/ui/src/brand`.
