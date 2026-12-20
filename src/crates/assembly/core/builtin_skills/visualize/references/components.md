# FlowChat figure component contract

Use the session-relative v2 visualization path (`artifacts/visualizations/v2/<slug>.html`) for every new figure. Never write a new figure under `visualizations/v1/` or construct an internal runtime URL.

---

## 1. Specialist editorial components (version 2)

Put one figure in the HTML fragment with a `<figcaption>` and a direct child `<script type="application/json">`. Escape literal `<` inside JSON strings as `\u003c`. These widgets keep reader state on the viewing device and render natively (`layers`, `tabs`, `calendar`) or via the built-in offline renderer (`request-waterfall`, `flame-chart`, `stack-trace`).

### Illustrated introductions & timelines (`kind: "tabs"`)

Use `kind: "tabs"` with a caption naming the subject and a short `description`. Each panel answers one question; use a single panel for a single perspective. The renderer supplies typography, active pills, directional connectors, responsive layout, and a theme-aware line illustration palette.

- `nodes` (2–5 stages): each has `title`, optional short `caption`, and either a built-in `icon` (`desktop`, `runtime`, `artifacts`, `phone`, `relay`, `server`, `workspace`) or a custom `drawing` — an array of SVG path objects in a `146 × 95` viewBox, each with `d` and `tone` (`face`, `side`, `inset`, `accent`, or `solid`). Use one `accent` to highlight the meaningful part.
- `variants`: selectable alternatives. Each entry has `label` and can supply `steps` (strings), a `detail` sentence, or replacement `nodes`.
- `outline`: ordered editorial timeline or layer breakdown. Each row has `title`, `summary`, optional `path` (or date/marker), and optional boolean `highlight`. Keep labels in one language and pick representative items.
- Panels also accept optional `text`, `columns` + `rows`, `progress` (`{ label, value, max }`), `fields` (`select`, `radio`, `text`, `checkbox`, `number`, `range`), and `followUp`.

    <figure data-openbitfun-visualize>
      <figcaption>Release workflow</figcaption>
      <script type="application/json">
      {"version":2,"kind":"tabs","description":"An editor turns a draft into a reviewed change.","panels":[{"title":"Workflow","nodes":[{"icon":"desktop","title":"Open a draft","caption":"Start in the editor"},{"icon":"runtime","title":"Review","caption":"Run the checks"},{"icon":"artifacts","title":"Result","caption":"A reviewed change"}],"variants":[{"label":"Quick","steps":["Edit","Check"],"detail":"For a small change."},{"label":"Full","steps":["Plan","Edit","Review"],"detail":"For a change across modules."}]},{"title":"Milestones","outline":[{"title":"Foundation","path":"2025-04","summary":"Initial single-package CLI."},{"title":"Rust rewrite","path":"2025-06","summary":"Core, exec, and TUI moved to Rust.","highlight":true}]}]}
      </script>
    </figure>

### Layered architecture (`kind: "layers"`)

Accepts 2–12 ordered layers rendered as interactive isometric plates with a detail pane. Each layer has a short `name` and one-sentence `summary`, plus optional `path` and `modules` (representative names). Explain the dependency direction in `description`. Use this single figure for a layered overview.

    <figure data-openbitfun-visualize>
      <figcaption>System layers</figcaption>
      <script type="application/json">
      {"version":2,"kind":"layers","description":"Dependencies point down the stack.","layers":[{"name":"Application","summary":"Receives requests and coordinates operations.","path":"src/app","modules":["router","handlers"]},{"name":"Domain","summary":"Defines the rules for placing an order.","path":"src/domain","modules":["orders"]}]}
      </script>
    </figure>

### Calendar (`kind: "calendar"`)

Accepts `anchor` date, optional `view` (`day`, `week`, or `month`), `start` and `end` visible times, `now`, `timeZone`, `emptyLabel`, and `events`. Each event has `title`, `start`, and `end` (`HH:mm`, ending up to `24:00`), with optional `date`, `id`, `tone`, `detail`, and `video`. Convert timestamps to the displayed zone before writing.

### Traces & profiles (`request-waterfall`, `flame-chart`, `stack-trace`)

Use milliseconds for traces and chronological order for CPU samples. Strings and source excerpts display as text.

- **`request-waterfall`**: `spans` with unique `id`, `name`, `startMs`, `durationMs`, and optional `parentId`, `service`, `status`, scalar `attributes`, and `criticalPath`.

    {"version":2,"kind":"request-waterfall","spans":[{"id":"get","name":"GET /orders","startMs":0,"durationMs":120},{"id":"db","parentId":"get","name":"Read orders","startMs":10,"durationMs":80},{"id":"cache","parentId":"get","name":"Read cache","startMs":20,"durationMs":15}]}

- **`flame-chart`**: `frames` (`id`, `name`, optional `category`) and chronological `samples` (`stack` of frame IDs root-to-leaf, positive `durationMs`; empty stack for idle time).

    {"version":2,"kind":"flame-chart","frames":[{"id":"render","name":"Render"}],"samples":[{"stack":["render"],"durationMs":3},{"stack":[],"durationMs":1},{"stack":["render"],"durationMs":2}]}

- **`stack-trace`**: `error` (`name`, `message`, optional raw `stack`), `frames` (`name`, optional `id`, `file`, `line`, `column`, `kind` of `app`/`runtime`, `async`, `source` with `startLine` and `lines`), and optional `causes`.

---

## 2. Declarative charts & interactive figures (version 1 & standard configs)

### Compact version 1 shape

Put `version: 1`, `kind`, unique `columns`, aligned `rows` (JSON numbers or `null`), optional `filterColumn` (a string column removed from plotted dimensions), and optional `followUp`.

    <figure data-openbitfun-visualize>
      <figcaption>Build time by platform (minutes)</figcaption>
      <script type="application/json">
      {"version":1,"kind":"bar","columns":["Build","Minutes","Platform"],"filterColumn":"Platform","rows":[["Baseline",8,"Linux"],["Release",6,"Linux"],["Baseline",10,"macOS"],["Release",9,"macOS"]],"followUp":"Explain the selected build time."}
      </script>
    </figure>

| kind | Columns after filtering |
| --- | --- |
| `line`, `area`, `bar` | X label, then one or more numeric series. `null` leaves a gap. `area`/`bar` accept optional `stacked` (`absolute` or `percent`). |
| `sparkline`, `ranking` | Label, value. `ranking` sorts by value. |
| `pie`, `funnel` | Label, nonnegative value. |
| `histogram` | One numeric observation per row. The viewer computes bins. |
| `waterfall` | Label, signed movement. First movement starts at zero; omit a redundant total row. |
| `heatmap` | X label, Y label, numeric intensity. |
| `scatter` | Numeric X and Y. |
| `box-plot` | Label, minimum, lower quartile, median, upper quartile, maximum. |
| `sankey` | Source name, target name, positive weight (acyclic). |
| `simulation` | Parameter setting, then one or more computed outputs. Slider moves between supplied rows in order. |
| `table` | One or more named columns. |
| `calendar` | Local start (`YYYY-MM-DDTHH:mm`), local end, event title. |
| `request-waterfall` | Request name, numeric start, numeric end in the same unit. |
| `flame-chart` | Semicolon-separated stack from caller to callee, positive sample weight. |
| `stack-trace` | Function, source file, positive line number, optional source excerpt. |

### Standard chart configurations

Accepts a named chart object (`id`, `title`, `rows` or `columns`+`rows`, `spec`, optional `description`, `summary`, `height`, `showHeader`) or `{ "charts": [...] }` containing 2–3 charts (with optional shared `filterColumn`).

    {"id":"release","title":"Duration per platform","rows":[{"release":"A","linux":20,"mac":30},{"release":"B","linux":12,"mac":18}],"spec":{"type":"bar","x":"release","y":["linux","mac"],"yLabel":"Seconds"}}

| Type | Bindings and behavior |
| --- | --- |
| `line` | `x` and `y`. Numeric `x` sorts ascending; `null` `y` leaves a gap. Supports linear/log axes and explicit domains. |
| `area`, `stackedArea` | `x` and `y`. Stacked areas sum visible measures. |
| `bar`, `horizontalBar` | `x` and `y`. Supports `original`, `ascending`, or `descending` `sortOrder`. |
| `stackedBar`, `horizontalStackedBar`, `stackedBar100`, `horizontalStackedBar100` | Wide measures or long data with a `series` field. |
| `sparkline` | Compact inline trend (`x`, `y`). |
| `scatter` | Numeric `x`, `y`, optional `series`, optional `linear` or `quadratic` `fit`. |
| `pie` | `category` and nonnegative `value`. Optional `innerRadius` (0..1), `centerValue`, `centerLabel`. |
| `histogram` | Raw (`input: "raw"`, `x`) or pre-binned (`input: "binned"`, `x: {lower, upper, label}`, `y`). |
| `waterfall` | `x`, ordered changes in `y`, `beginning`, optional `ending`. |
| `heatmap` | `x`, `y`, `value`, optional `xOrder`, `yOrder`, `colorDomain`. |
| `leaderboard`, `rankedList` | `category`, `value`, optional `sortOrder`. |
| `funnel` | `category`, `value` in original stage order. |
| `boxPlot` | `x`, `y` or pre-computed summary fields (`minimum`, `lowerQuartile`, `median`, `upperQuartile`, `maximum`). |
| `sankey` | `stages` (2–4 fields) and additive `value` per complete path row. |

Cartesian measures support `uncertainty` (`lower`, `upper`, style `bars` or `band`), `referenceLines`, `referenceBands`, `annotations`, and value formats (`decimal`, `percent`, `currency`).

---

## 3. Native OpenUI (`kind: "openui-lang"`)

Use the OpenUI envelope for custom interactive dashboards, timelines, KPI strips, forms, maps, and native `Svg` schematics. The viewer evaluates `content` directly into NSH components without mounting a WebView.

    <figure data-openbitfun-visualize>
      <figcaption>Release pipeline</figcaption>
      <script type="application/json" data-openbitfun-openui>
      {"kind":"openui-lang","content":"root = Col([Title(\"Release pipeline\", \"lg\"), steps])\nsteps = Grid([build, test, ship], 3, 200)\nbuild = Card([Caption(\"01\"), Title(\"Build\", \"sm\"), Text(\"Compile the application\", \"sm\")])\ntest = Card([Caption(\"02\"), Title(\"Test\", \"sm\"), Text(\"Run the checks\", \"sm\")])\nship = Card([Caption(\"03\"), Title(\"Ship\", \"sm\"), Text(\"Publish the release\", \"sm\")])"}
      </script>
    </figure>

- Requires `kind: "openui-lang"` and a non-empty `content` string.
- Uses positional component arguments from `src/nsh-ui/src/genui/genuiSignatures.ts`, `$state` variables, `@Each` for derived lists, and actions `@Set`, `@Reset`, `@ToAssistant`, `@OpenUrl`, `@CopyToClipboard`.
- **Timelines**: pass `timeline = true` to `List(items, true)` — each item can be `ListItem(title, subtitle, marker)` to render an editorial vertical timeline rail with aligned step/date markers instead of a card wall.
- **Responsive grids**: use `Grid(cards, 2, 260)` (`Grid(children, columns, minChildWidth, gap)`) for 3+ cards; use `Row([cardA, cardB])` for balanced 2-column pairs (cards automatically match width and height).
- **Charts**: `Chart("line" | "bar" | "area" | "pie" | "donut" | "scatter", rows, xKey, yKeys, xLabel, yLabel)` computes clean rounded axis ticks automatically.
- **Diagrams & maps**: use `Svg`, `G`, `Rect`, `Circle`, `Line`, `Path`, `Polygon`, `SvgText` with semantic theme colors (`surface`, `card`, `border`, `foreground`, `muted`, `accent`, `blue`, `green`, `orange`, `red`), and `MapMarker(label, latitude, longitude)` for saved places.

---

## 4. Explicit WebView escape hatch

For continuous physics/pendulum simulations, particle systems, mini-games, interactive `<canvas>`, or custom `requestAnimationFrame` animations ONLY, emit a self-contained offline HTML fragment explicitly marked with `data-openbitfun-renderer="webview"` (or wrap it in OpenUI `HtmlView(html, height, title)`). Never use raw HTML/CSS for cards, grids, tabs, timelines, or standard charts — those are rejected by the publisher unless written as Native OpenUI or declarative JSON.

- **Mandatory theme adaptation**: never hard-code dark/light hex backgrounds or text colors (`#0d1117`, `#0f172a`, `#111`, `#fff`), and never set `min-height: 100vh`. Always use injected host CSS variables: `--background`, `--foreground`, `--card`, `--surface`, `--surface-raised`, `--border`, `--muted-foreground`, `--primary`, `--accent`, `--blue`, `--green`, `--red`, `--orange`, `--viz-series-1..12`.
- When drawing on `<canvas>`, read colors via `getComputedStyle(document.documentElement).getPropertyValue(...)` and listen to `window.addEventListener("openbitfun:figure-appearance", redraw)` so Light/Dark switches update immediately.
- Use `window.openai`: `notifyIntrinsicHeight(px)`, `setWidgetState(state)`, `sendFollowUpMessage(prompt)`, `openExternal(href)`.
- Do not load external network scripts or stylesheets.
