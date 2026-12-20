import { expect, open, test } from "nsh/test";
import { canonicalVisualizePath, extractVisualizeDirectives } from "../src/ui/markdown";
import { formatAxisTick, niceAxisScale } from "../src/visualize/chartScale";
import { parseFigureMessage } from "../src/visualize/figureDocument";
import {
  defaultRendererCapabilities,
  isNativeFigureSource,
  NATIVE_FIGURE_KINDS,
  openUiFigureOf,
  readFigure,
  resolveFigureRenderer,
  staticHtmlText,
} from "../src/visualize/figureSpec";

test("visualize parser accepts legacy fenced references", () => {
  const uri = "openbitfun://current-session/artifacts/visualizations/v2/commit-history.html";
  const parsed = extractVisualizeDirectives(`Summary\n\n\`\`\`\nvisualize${JSON.stringify({ path: uri, title: "Commit history" })}\n\`\`\``);

  expect(parsed.text).toBe("Summary");
  expect(parsed.figures).toEqual([{
    path: uri,
    slug: "commit-history",
    title: "Commit history",
  }]);
});

test("visualize parser presents legacy v1 artifact paths as canonical v2 paths", () => {
  const parsed = extractVisualizeDirectives(
    `visualize${JSON.stringify({ path: "openbitfun://current-session/artifacts/visualizations/v1/commit-history.html" })}`,
  );

  expect(parsed.figures[0]?.path).toBe("openbitfun://current-session/artifacts/visualizations/v2/commit-history.html");
});

test("visualize native envelope resolves to an OpenUI document", () => {
  const source = `<figure data-openbitfun-visualize><figcaption>Architecture</figcaption><script type="application/json" data-openbitfun-openui>${JSON.stringify({
    kind: "openui-lang",
    content: 'root = Col([Title("Architecture")])',
    values: { selected: "runtime" },
  })}</script></figure>`;

  expect(openUiFigureOf(source)).toEqual({
    kind: "openui-lang",
    content: 'root = Col([Title("Architecture")])',
    title: "Architecture",
    values: { selected: "runtime" },
    streaming: false,
  });
});

test("visualize native envelope accepts a direct OpenUI JSON payload", () => {
  expect(openUiFigureOf(JSON.stringify({ kind: "openui-lang", content: 'root = Text("Ready")' }))).toEqual({
    kind: "openui-lang",
    content: 'root = Text("Ready")',
    title: "",
    values: {},
    streaming: false,
  });
});

test("visualize native envelope recovers arbitrary HTML as native text", () => {
  expect(openUiFigureOf('<div><script>alert("no")</script></div>')).toBe(null);
  expect(openUiFigureOf(JSON.stringify({ kind: "openui-lang", content: "" }))).toBe(null);
});

test("OpenUI script attributes are unordered and other scripts cannot shadow the payload", () => {
  const source = '<FIGURE DATA-OPENBITFUN-VISUALIZE><script type="application/json">{}</script><figcaption>A &amp; B</figcaption>' +
    '<SCRIPT data-openbitfun-openui id="p" TYPE=application/json>{"kind":"openui-lang","content":"root = Title(1)"}</SCRIPT></FIGURE>';
  expect(openUiFigureOf(source)?.title).toBe("A & B");
  expect(openUiFigureOf("<template>" + source + "</template>")).toBe(null);
});

test("unknown and mixed legacy charts keep observations without drawing a different plot", () => {
  const bar = { type: "bar", rows: [{ month: "Jul", prs: 8 }] };
  expect(readFigure(JSON.stringify(bar))[0].kind).toBe("native");
  for (const kind of ["radar", "treemap", "gauge", "not-a-chart"]) {
    const figure = readFigure(JSON.stringify({ charts: [bar, { ...bar, type: kind }] }))[0];
    expect(figure.kind).toBe("snapshot");
    expect(figure.kind === "snapshot" && figure.text.includes("prs = 8")).toBe(true);
  }
  expect(staticHtmlText('<style>SECRET</style><p>Saved: <b>8</b></p><span hidden>PRIVATE</span><script>run()</script>')).toBe("Saved: 8");
});

test("commit and PR activity mounts a native chart and switches plot type", async () => {
  const app = await open("./fixtures/commitPrFigure.tsx");
  await app.waitFor("label:genui-chart-line");
  expect(app.shows("text:commits")).toBe(true);
  expect(app.shows("text:PRs")).toBe(true);
  await app.press("label:genui-button-Compare bars");
  await app.waitFor("label:genui-chart-bar");
});

test("canonicalVisualizePath only normalizes an exact leading v1 URI prefix", () => {
  expect(canonicalVisualizePath("openbitfun://current-session/artifacts/visualizations/v1/demo.html")).toBe(
    "openbitfun://current-session/artifacts/visualizations/v2/demo.html",
  );
  const embedded = "notes/openbitfun://current-session/artifacts/visualizations/v1/demo.html";
  expect(canonicalVisualizePath(embedded)).toBe(embedded);
});

test("resolveFigureRenderer routes Native-first with explicit WebView escape hatch", () => {
  const withWebView = defaultRendererCapabilities({ webView: true });
  const withoutWebView = defaultRendererCapabilities({ webView: false });

  // 1. OpenUI native envelope always routes to native-openui.
  const openUi = JSON.stringify({ kind: "openui-lang", content: 'root = Title("Hi")' });
  expect(resolveFigureRenderer(openUi, withWebView).kind).toBe("native-openui");
  expect(resolveFigureRenderer(openUi, withoutWebView).kind).toBe("native-openui");

  // 2. All pre-PR-#4066 declarative charts and specialist widgets route natively in NSH.
  for (const kind of [
    "line",
    "area",
    "bar",
    "pie",
    "donut",
    "scatter",
    "sparkline",
    "ranking",
    "horizontalBar",
    "stackedBar",
    "stackedBar100",
    "stackedArea",
    "funnel",
    "waterfall",
    "histogram",
    "heatmap",
    "box-plot",
    "sankey",
    "simulation",
  ]) {
    expect(NATIVE_FIGURE_KINDS.has(kind)).toBe(true);
    const spec = JSON.stringify({ kind, rows: [{ x: "A", y: 10 }] });
    expect(isNativeFigureSource(spec)).toBe(true);
    expect(resolveFigureRenderer(spec, withWebView).kind).toBe("native-figure");
  }

  // 3. Explicit renderer: "webview" on a declarative spec opts into WebView when available, reference-card otherwise.
  const explicitWebViewSpec = JSON.stringify({ kind: "bar", renderer: "webview", rows: [{ x: "A", y: 10 }] });
  expect(isNativeFigureSource(explicitWebViewSpec)).toBe(false);
  expect(resolveFigureRenderer(explicitWebViewSpec, withWebView).kind).toBe("webview");
  const degraded = resolveFigureRenderer(explicitWebViewSpec, withoutWebView);
  expect(degraded.kind).toBe("reference-card");
  if (degraded.kind === "reference-card") {
    expect(degraded.reason).toBe("webview-unavailable");
    expect(degraded.text).toContain("y = 10");
  }

  // 4. Unknown kinds and broken OpenUI JSON never silently route to WebView.
  const unknown = JSON.stringify({ kind: "not-a-chart", rows: [{ x: "A", y: 10 }] });
  expect(resolveFigureRenderer(unknown, withWebView).kind).toBe("reference-card");
  const brokenOpenUi = '<figure data-openbitfun-visualize><script type="application/json" data-openbitfun-openui>{"kind":"openui-lang","content":""}</script></figure>';
  expect(resolveFigureRenderer(brokenOpenUi, withWebView).kind).toBe("reference-card");

  // 5. Explicit Canvas/animation/game HTML uses WebView escape hatch when available, reference-card otherwise.
  const pendulum = '<figure data-openbitfun-renderer="webview"><figcaption>Pendulum</figcaption><canvas id="sim"></canvas><script>requestAnimationFrame(()=>{})</script></figure>';
  expect(resolveFigureRenderer(pendulum, withWebView).kind).toBe("webview");
  const noWebView = resolveFigureRenderer(pendulum, withoutWebView);
  expect(noWebView.kind).toBe("reference-card");
  if (noWebView.kind === "reference-card") {
    expect(noWebView.reason).toBe("webview-unavailable");
    expect(noWebView.text).toContain("Pendulum");
  }
});

test("parseFigureMessage validates protocol types, bounds, URL schemes and JSON state", () => {
  expect(parseFigureMessage(JSON.stringify({ type: "height", height: 320 }))).toEqual({ type: "height", height: 320 });
  expect(parseFigureMessage(JSON.stringify({ type: "height", height: -5 }))).toBe(null);
  expect(parseFigureMessage(JSON.stringify({ type: "follow-up", prompt: "Explain spikes" }))).toEqual({
    type: "follow-up",
    prompt: "Explain spikes",
  });
  expect(parseFigureMessage(JSON.stringify({ type: "follow-up", prompt: "   " }))).toBe(null);
  expect(parseFigureMessage(JSON.stringify({ type: "open-external", href: "https://example.com" }))).toEqual({
    type: "open-external",
    href: "https://example.com",
  });
  expect(parseFigureMessage(JSON.stringify({ type: "open-external", href: "javascript:alert(1)" }))).toBe(null);
  expect(parseFigureMessage(JSON.stringify({ type: "widget-state", state: '{"step":2}' }))).toEqual({
    type: "widget-state",
    state: '{"step":2}',
  });
  expect(parseFigureMessage(JSON.stringify({ type: "widget-state", state: "{not-json" }))).toBe(null);
  expect(parseFigureMessage(JSON.stringify({ type: "error", message: "boom" }))).toEqual({
    type: "error",
    message: "boom",
  });
  expect(parseFigureMessage(JSON.stringify({ type: "unknown" }))).toBe(null);
});

test("NativeFigure renders area/scatter/empty states, persists tab state across remount, and WebView falls back cleanly", async () => {
  const app = await open("./fixtures/figureRouterFixture.tsx", { width: 900, height: 2000 });
  await app.waitFor("label:native-figure-area");
  expect(app.shows("label:native-figure-scatter")).toBe(true);
  expect(app.shows("text:No observations")).toBe(true);
  // Pendulum HTML mounts WebView when WebView capability is enabled.
  expect(app.shows("label:figure-pendulum-fig")).toBe(true);

  // Select row and send follow-up via session-scoped callback.
  await app.press("text:eu-west");
  await app.press("text:Explain latency");
  expect(app.texts().join("\n")).toContain('Explain latency\nSelected values: {"region":"eu-west","ms":95}');

  // Switch tab, unmount and remount: NativeTabs keeps selected tab by figureKey (plan §6.2).
  await app.press("text:Renderer");
  await app.waitFor("Native NSH drawing details.");
  await app.press("text:Toggle mount");
  await app.press("text:Toggle mount");
  await app.waitFor("Native NSH drawing details.");

  // Disabling WebView capability degrades pendulum figure cleanly to recoverable reference card.
  await app.press("text:Toggle webview");
  await app.waitFor("Regenerate native figure");
  expect(app.shows("label:figure-pendulum-fig")).toBe(false);
  expect(app.texts().join("\n")).toContain("Double Pendulum");
});

test("niceAxisScale rounds axis bounds to clean ticks without ugly decimals", () => {
  const commits = niceAxisScale(0, 1617);
  expect(commits.min).toBe(0);
  expect(commits.max).toBe(2000);
  expect(commits.ticks).toEqual([0, 500, 1000, 1500, 2000]);
  expect(commits.ticks.map(t => formatAxisTick(t))).toEqual(["0", "500", "1,000", "1,500", "2,000"]);

  const signed = niceAxisScale(-37, 84);
  expect(signed.min).toBeLessThanOrEqual(-37);
  expect(signed.max).toBeGreaterThanOrEqual(84);
  expect(signed.ticks.every(t => Number.isInteger(t))).toBe(true);

  const flat = niceAxisScale(0, 0);
  expect(flat.ticks.length).toBeGreaterThan(1);
});

test("resolveFigureRenderer routes all pre-PR-4066 specialist widgets and advanced chart specs natively", () => {
  const noWebView = defaultRendererCapabilities({ webView: false });

  const waterfall = '<figure data-openbitfun-visualize><figcaption>Trace</figcaption><script type="application/json">{"version":2,"kind":"request-waterfall","spans":[{"id":"a","name":"GET /","startMs":0,"durationMs":40}]}</script></figure>';
  const flame = '<figure data-openbitfun-visualize><figcaption>CPU</figcaption><script type="application/json">{"version":2,"kind":"flame-chart","frames":[{"id":"r","name":"Render"}],"samples":[{"stack":["r"],"durationMs":5}]}</script></figure>';
  const stack = '<figure data-openbitfun-visualize><figcaption>Crash</figcaption><script type="application/json">{"version":2,"kind":"stack-trace","error":{"name":"Error","message":"boom"},"frames":[{"name":"run","file":"a.ts","line":10}]}</script></figure>';
  const directStandardChart = JSON.stringify({
    id: "release",
    title: "Duration per platform",
    rows: [{ release: "A", linux: 20, mac: 30 }],
    spec: { type: "stackedBar", x: "release", y: ["linux", "mac"] },
  });
  const chartWithRefLine = JSON.stringify({
    id: "with-ref",
    title: "Latency",
    rows: [{ month: "Jan", ms: 42 }],
    spec: { type: "line", x: "month", y: ["ms"], referenceLines: [{ axis: "y", value: 50, label: "SLA" }] },
  });

  expect(resolveFigureRenderer(waterfall, noWebView).kind).toBe("native-figure");
  expect(resolveFigureRenderer(flame, noWebView).kind).toBe("native-figure");
  expect(resolveFigureRenderer(stack, noWebView).kind).toBe("native-figure");
  expect(resolveFigureRenderer(directStandardChart, noWebView).kind).toBe("native-figure");
  expect(resolveFigureRenderer(chartWithRefLine, noWebView).kind).toBe("native-figure");
});

test("Native specialist widgets and advanced charts mount and interact natively without WebView", async () => {
  const app = await open("./fixtures/specialistsFigureFixture.tsx", { width: 900, height: 3200 });
  await app.waitFor("label:native-figure-request-waterfall");
  await app.waitFor("id:native-figure-flame");
  await app.waitFor("id:native-figure-trace");
  expect(app.shows("label:native-figure-simulation")).toBe(true);
  expect(app.shows("label:native-figure-ranking")).toBe(true);
  expect(app.shows("label:native-figure-funnel")).toBe(true);
  expect(app.shows("label:native-figure-heatmap")).toBe(true);
  expect(app.shows("label:native-figure-sankey")).toBe(true);
  expect(app.shows("label:native-figure-box-plot")).toBe(true);

  // Request waterfall: clicking a child span reveals its attributes.
  await app.press("text:Read orders");
  await app.waitFor("rows=42");

  // Flame chart: toggling Functions opens inclusive/self summary table.
  await app.press("text:Functions");
  await app.waitFor("text:renderTree");

  // Stack trace: active frame renders source excerpt; runtime frames toggle expands cleanly.
  await app.press("label:loadOrders · src/orders.ts · 42");
  await app.waitFor("text:42  return list.items.length;");
  await app.press("text:Runtime frames (1)");
  await app.waitFor("label:processTicksAndRejections · node:internal/process · 95");

  // Filtered bar chart: switching Platform pills works interactively.
  await app.press("text:macOS");
  expect(app.shows("text:Baseline")).toBe(true);
});
