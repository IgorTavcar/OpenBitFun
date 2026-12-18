---
name: visualize
description: "Show a visual or an interactive tool in the conversation. Use for diagrams, maps, charts, spatial explanations, project architecture, comparisons, mockups and working simulations such as clocks. Use proactively when an illustration or an adjustable input would make an explanation easier to understand. An explicit request for a webpage, application or downloadable file asks for that deliverable."
---

# Visual answers in FlowChat

Reuse these instructions for follow-up requests while they remain visible. If the instructions have been removed or truncated by context compaction, load this skill again. Follow the current request when choosing the output format.

## Output contract

Use the current artifact and reference formats in every new response. Write figures under the session-relative path `artifacts/visualizations/v2/<slug>.html`. Put an inline reference on its own line as `visualize{"path":"artifacts/visualizations/v2/<slug>.html"}`. Do not construct internal runtime URLs or use the legacy `visualizations/v1/` namespace. Existing v1 figures remain readable when a user asks to revise or reuse one, but new writes and new references must use v2.

Choose the format from what the reader needs to see or do:

- **Markdown table**: use for a comparison the reader can understand by scanning rows and columns.
- **Native declarative figure (preferred for editorial visuals & specialist views)**:
  - `version: 2, kind: "layers"` — interactive 3D stacked architecture layers with dependency direction, selected-layer path, and representative modules. Use this single figure for a layered system overview.
  - `version: 2, kind: "tabs"` — illustrated introduction with flow `nodes` (built-in isometric icons or custom `drawing` SVG paths), selectable `variants`, editorial milestone `outline`, tables, progress indicators, and form controls.
  - `version: 2, kind: "calendar"` — day/week/month schedule with tone-coded events.
  - Standard chart configurations & specialist widgets (`bar`, `line`, `area`, `pie`, `scatter`, `stackedBar`, `stackedArea`, `heatmap`, `sankey`, `boxPlot`, `waterfall`, `funnel`, `histogram`, `sparkline`, `simulation`, `request-waterfall`, `flame-chart`, `stack-trace`). Simple charts render natively; advanced charts and traces render through the built-in offline renderer automatically.
- **Native OpenUI figure (`kind: "openui-lang"`)**: default for custom interactive layouts, KPI strips, dashboards, timelines (`List(..., true)`), responsive card grids (`Grid(..., 240)`), forms, pickers, tables, maps, and custom `Svg` schematics. Desktop and mobile readers evaluate OpenUI directly into native NSH components with native theme, layout, and accessibility.
- **Explicit WebView escape hatch**: use only for free-form content that needs a browser runtime — pendulums, particle/physics simulations, mini-games, complex `requestAnimationFrame` animations, interactive `<canvas>`, or custom DOM/SVG scripting. Emit a self-contained offline HTML fragment with `data-openbitfun-renderer="webview"` (or wrap it in OpenUI `HtmlView(...)`). Never use WebView as a fallback for standard UI.
- **Fenced `mermaid`**: use only when the user explicitly asks for Mermaid or when a plain text diagram is the complete requested deliverable.
- **Standalone webpage**: when explicitly requested, implement it in the workspace and link the entry file.

## Theme adaptation (mandatory)

Every figure MUST adapt seamlessly to both Light and Dark host themes:

- **Never hard-code dark or light backgrounds, card fills, or ink hex colors** (no `#0d1117`, `#0f172a`, `#111827`, `#1e293b`, `#ffffff`, `rgba(0,0,0,...)` page shells).
- **Standard cards, grids, tabs, comparisons, timelines, tables, and charts MUST use Native OpenUI (`data-openbitfun-openui`) or a declarative JSON figure (`layers`, `tabs`, `calendar`, `request-waterfall`, `flame-chart`, `stack-trace`, charts)** — never raw HTML/CSS. Native components automatically inherit the host theme.
- **Explicit WebView escape hatch (`data-openbitfun-renderer="webview"` / `HtmlView`)**: style exclusively with host CSS variables (`var(--background)`, `var(--card)`, `var(--surface)`, `var(--foreground)`, `var(--muted-foreground)`, `var(--border)`, `var(--primary)`, `var(--viz-series-1..12)`), never set `min-height: 100vh`, and redraw `<canvas>` on `window.addEventListener("openbitfun:figure-appearance", ...)` using `getComputedStyle(document.documentElement)`.

## Visual design rules

Match the visual structure to the content instead of defaulting to a wall of identical text cards:

- **Evolution, history, or milestones**: prefer a single editorial vertical timeline (`kind: "tabs"` with `outline`, or OpenUI `List(..., true)` paired with a summary KPI strip and trend `Chart`), rather than stacking 6–10 plain text cards.
- **Layered architecture**: use `version: 2, kind: "layers"` (2–12 ordered layers, short name, one-sentence summary, optional `path` and representative `modules`).
- **Workflows & system walkthroughs**: use `version: 2, kind: "tabs"` with `nodes` (2–5 stages with built-in icons or custom 146 × 95 `drawing` paths) and optional `variants` for mode comparison.
- **Card hierarchy**: when using OpenUI `Card`, keep each card title short (3–6 words) using `Title(..., "sm")` or `Title(..., "md")`. Put step numbers, dates, and tags in `Caption` or `Badge` above the title — never cram `"01 · 2025-04-16  Title..."` into a single oversized heading.
- **Responsive grids**: use `Grid(items, 2, 260)` (`Grid(children, columns, minChildWidth, gap)`) for 3+ cards so cards sit in a clean 2-column grid on desktop and stack on narrow panes. Reserve `Row([a, b])` for 2 balanced sibling cards or compact horizontal strips.
- **Charts & diagrams**: use ordered observations, explicit axis units/labels, and theme tokens (`accent`, `surface`, `border`, `foreground`, `muted`, `blue`, `green`, `orange`, `red`) instead of hard-coded hex colors.

## Writing figures

See `references/components.md` for full schemas and examples of:
1. Native OpenUI (`kind: "openui-lang"`),
2. Interactive declarative figures v1/v2 (`layers`, illustrated `tabs`, `calendar`, `request-waterfall`, `flame-chart`, `stack-trace`, `simulation`, and standard chart configurations), and
3. Explicit WebView escape hatch (`data-openbitfun-renderer="webview"` and `window.openai` APIs).

Write the complete artifact with one `Write` payload whose first line is `+++` followed by its session-relative v2 path (`+++ artifacts/visualizations/v2/<slug>.html`). Read the receipt; if publication fails, repair the same path before replying. FlowChat attaches the published figure automatically.
