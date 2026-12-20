import { parseFragment, type DefaultTreeAdapterTypes as Tree } from "parse5";
import type { GenUIDocument } from "../genui/genuiSource";

export interface FigureSpec {
  caption: string;
  spec: Record<string, unknown>;
}

export type FigureContent =
  | { kind: "openui"; doc: GenUIDocument }
  | { kind: "native"; figure: FigureSpec }
  | { kind: "snapshot"; text: string };

export interface RendererCapabilities {
  nativeOpenUi: boolean;
  nativeFigureKinds: ReadonlySet<string>;
  webView: boolean;
  webViewJavaScript: boolean;
  externalLinks: boolean;
}

export type ResolvedFigure =
  | { kind: "native-openui"; doc: GenUIDocument }
  | { kind: "native-figure"; figures: FigureSpec[] }
  | { kind: "webview"; source: string; title?: string }
  | {
      kind: "reference-card";
      reason: "unsupported-or-invalid" | "webview-unavailable";
      text: string;
      title?: string;
    };

/** Declarative chart kinds with complete native NSH renderers in NativeFigure / NativeAdvancedCharts. */
export const NATIVE_CHART_KINDS: ReadonlySet<string> = new Set([
  "line",
  "area",
  "bar",
  "pie",
  "donut",
  "scatter",
  "sparkline",
  "ranking",
  "leaderboard",
  "rankedList",
  "horizontalBar",
  "horizontalStackedBar",
  "horizontalStackedBar100",
  "stackedBar",
  "stackedBar100",
  "stackedArea",
  "funnel",
  "waterfall",
  "histogram",
  "heatmap",
  "box-plot",
  "boxPlot",
  "sankey",
]);

/** Full native declarative figure whitelist covering all pre-PR-#4066 v1/v2 widgets and charts. */
export const NATIVE_FIGURE_KINDS: ReadonlySet<string> = new Set([
  ...NATIVE_CHART_KINDS,
  "table",
  "tabs",
  "layers",
  "calendar",
  "simulation",
  "request-waterfall",
  "flame-chart",
  "stack-trace",
]);

const SPECIALIST_WIDGET_KINDS: ReadonlySet<string> = new Set([
  "request-waterfall",
  "flame-chart",
  "stack-trace",
  "simulation",
]);

export function defaultRendererCapabilities(options?: {
  nativeOpenUi?: boolean;
  nativeFigureKinds?: ReadonlySet<string>;
  webView?: boolean;
  webViewJavaScript?: boolean;
  externalLinks?: boolean;
}): RendererCapabilities {
  const webView = options?.webView ?? false;
  return {
    nativeOpenUi: options?.nativeOpenUi ?? true,
    nativeFigureKinds: options?.nativeFigureKinds ?? NATIVE_FIGURE_KINDS,
    webView,
    webViewJavaScript: options?.webViewJavaScript ?? webView,
    externalLinks: options?.externalLinks ?? true,
  };
}

const blockTags = new Set(
  "article aside blockquote br caption dd details div dl dt figcaption figure h1 h2 h3 h4 h5 h6 header li main ol p pre section summary table tr ul".split(
    " ",
  ),
);
const hiddenTags = new Set(["script", "style", "head", "template", "iframe", "object", "title"]);
const browserRuntimeTags = new Set([
  "canvas",
  "svg",
  "style",
  "form",
  "input",
  "button",
  "select",
  "textarea",
  "progress",
  "meter",
  "details",
  "dialog",
]);

/** Recover readable content without handing markup, URLs or scripts to a view. */
function visibleText(nodes: Tree.ChildNode[]): string {
  const pieces: string[] = [];
  const pending: (Tree.ChildNode | string)[] = [...nodes].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === "string") {
      pieces.push(node);
      continue;
    }
    if ("value" in node) {
      pieces.push(node.value.replace(/\s+/g, " "));
      continue;
    }
    if (
      !("tagName" in node) ||
      hiddenTags.has(node.tagName) ||
      node.attrs.some(
        attr =>
          attr.name === "hidden" ||
          (attr.name === "aria-hidden" && attr.value === "true") ||
          (attr.name === "style" && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attr.value)),
      )
    ) {
      continue;
    }
    const separator = blockTags.has(node.tagName) ? "\n" : ["td", "th"].includes(node.tagName) ? "  " : "";
    if (separator) {
      pieces.push(separator);
      pending.push(separator);
    }
    if (node.tagName === "img") pieces.push(node.attrs.find(attr => attr.name === "alt")?.value ?? "");
    for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
  return pieces
    .join("")
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean)
    .join("\n");
}

export function staticHtmlText(source: string): string {
  return visibleText(parseFragment(source).childNodes);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (record(value)) return value;
  } catch {
    /* Older figures may contain arbitrary markup. */
  }
  return undefined;
}

function attrOf(node: Tree.Element, name: string): string | undefined {
  return node.attrs.find(attr => attr.name === name)?.value;
}

function hasAttr(node: Tree.Element, name: string): boolean {
  return node.attrs.some(attr => attr.name === name);
}

function elementText(node: Tree.Element): string {
  return node.childNodes.map(child => ("value" in child ? child.value : "")).join("");
}

function hasInvalidNumber(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(item => hasInvalidNumber(item, depth + 1));
  if (record(value)) return Object.values(value).some(item => hasInvalidNumber(item, depth + 1));
  return false;
}

function chartKindOf(value: Record<string, unknown>): string {
  const chart = record(value.spec) ? value.spec : value;
  return String(chart.type ?? value.kind ?? "");
}

function supportedChart(value: unknown, kinds: ReadonlySet<string> = NATIVE_FIGURE_KINDS): boolean {
  if (!record(value) || value.renderer === "webview") return false;
  const kind = chartKindOf(value);
  if (!NATIVE_CHART_KINDS.has(kind) || !kinds.has(kind)) return false;
  if (!Array.isArray(value.rows)) return false;
  return !hasInvalidNumber(value.rows);
}

function browserDeclarativeChart(value: unknown): boolean {
  if (!record(value)) return false;
  return value.renderer === "webview";
}

export function isSupportedNativeFigure(
  figure: FigureSpec,
  kinds: ReadonlySet<string> = NATIVE_FIGURE_KINDS,
): boolean {
  const spec = figure.spec;
  if (!record(spec) || spec.renderer === "webview") return false;
  if (spec.kind === "openui-lang") return false;
  if (Array.isArray(spec.charts)) {
    return spec.charts.length > 0 && spec.charts.every(chart => supportedChart(chart, kinds));
  }
  const kind = String(spec.kind ?? "");
  if (kind === "table") {
    return kinds.has("table") && Array.isArray(spec.rows) && !hasInvalidNumber(spec.rows);
  }
  if (kind === "tabs" || kind === "layers") {
    return kinds.has(kind) && (Array.isArray(spec.panels) || Array.isArray(spec.layers));
  }
  if (kind === "calendar") {
    return (
      kinds.has("calendar") &&
      (Array.isArray(spec.events) || Array.isArray(spec.rows) || typeof spec.anchor === "string" || typeof spec.date === "string")
    );
  }
  if (SPECIALIST_WIDGET_KINDS.has(kind)) {
    if (!kinds.has(kind)) return false;
    return (
      Array.isArray(spec.spans) ||
      Array.isArray(spec.frames) ||
      Array.isArray(spec.samples) ||
      Array.isArray(spec.rows) ||
      record(spec.error)
    );
  }
  return supportedChart(spec, kinds);
}

function requiresWebViewDeclarativeFigure(figure: FigureSpec): boolean {
  const spec = figure.spec;
  if (!record(spec)) return false;
  if (spec.renderer === "webview") return true;
  if (Array.isArray(spec.charts)) {
    return (
      spec.charts.length > 0 &&
      spec.charts.every(chart => supportedChart(chart) || browserDeclarativeChart(chart)) &&
      spec.charts.some(browserDeclarativeChart)
    );
  }
  return browserDeclarativeChart(spec);
}

function describe(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(describe).filter(Boolean).join(" · ");
  if (record(value))
    return Object.entries(value)
      .map(([key, item]) => key + " = " + describe(item))
      .join(" · ");
  return String(value);
}

/** A saved chart may still have labels and observations even without an equivalent native plot. */
export function observationText(spec: Record<string, unknown>): string {
  const values = [spec.title, spec.description, spec.summary, spec.columns];
  for (const field of ["rows", "data", "places", "nodes", "links", "spans", "frames", "events"]) {
    if (Array.isArray(spec[field])) values.push(...spec[field]);
  }
  return values.map(describe).filter(Boolean).join("\n");
}

function openUiDocFromPayload(payload: Record<string, unknown>, caption: string): GenUIDocument | null {
  if (payload.kind !== "openui-lang" || typeof payload.content !== "string" || !payload.content.trim()) return null;
  return {
    kind: "openui-lang",
    content: payload.content,
    title: typeof payload.title === "string" ? payload.title : caption,
    values: record(payload.values) ? payload.values : {},
    streaming: false,
  };
}

/** Parse an OpenUI native envelope (direct JSON or `<figure data-openbitfun-visualize>`). */
export function openUiFigureOf(source: string): GenUIDocument | null {
  const trimmed = source.trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    const direct = jsonRecord(source);
    return direct ? openUiDocFromPayload(direct, "") : null;
  }
  const nodes = parseFragment(source).childNodes;
  for (const node of nodes) {
    if (!("tagName" in node) || node.tagName !== "figure" || !hasAttr(node, "data-openbitfun-visualize")) continue;
    const children = node.childNodes.filter((child): child is Tree.Element => "tagName" in child);
    const openUiScript = children.find(
      child =>
        child.tagName === "script" &&
        hasAttr(child, "data-openbitfun-openui") &&
        (attrOf(child, "type") ?? "").trim().toLowerCase() === "application/json",
    );
    if (!openUiScript) continue;
    const payload = jsonRecord(elementText(openUiScript));
    if (!payload) return null;
    const caption = children.find(child => child.tagName === "figcaption");
    return openUiDocFromPayload(payload, caption ? visibleText(caption.childNodes) : "");
  }
  return null;
}

/** Extract declarative figure JSON declarations, if any. */
export function figureSpecsOf(source: string): FigureSpec[] | null {
  const trimmed = source.trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    const direct = jsonRecord(source);
    if (!direct || direct.kind === "openui-lang" || direct.kind === "html-document") return null;
    if (
      typeof direct.kind === "string" ||
      typeof direct.type === "string" ||
      (record(direct.spec) && typeof direct.spec.type === "string") ||
      Array.isArray(direct.charts)
    ) {
      return [{ caption: typeof direct.title === "string" ? direct.title : "", spec: direct }];
    }
    return null;
  }
  const nodes = parseFragment(source).childNodes;
  const figures: FigureSpec[] = [];
  let sawVisualizeFigure = false;
  for (const node of nodes) {
    if (!("tagName" in node) || node.tagName !== "figure" || !hasAttr(node, "data-openbitfun-visualize")) continue;
    sawVisualizeFigure = true;
    const children = node.childNodes.filter((child): child is Tree.Element => "tagName" in child);
    const jsonScripts = children.filter(
      child => child.tagName === "script" && (attrOf(child, "type") ?? "").trim().toLowerCase() === "application/json",
    );
    if (jsonScripts.length === 0) continue;
    // If a non-JSON script or interactive canvas also lives in this figure, it is free-form HTML.
    const hasInteractiveChild = children.some(
      child =>
        (child.tagName === "script" && (attrOf(child, "type") ?? "").trim().toLowerCase() !== "application/json") ||
        child.tagName === "canvas",
    );
    if (hasInteractiveChild) return null;
    const script = jsonScripts.find(child => hasAttr(child, "data-openbitfun-openui")) ?? jsonScripts[0];
    const payload = jsonRecord(elementText(script));
    if (!payload || payload.kind === "openui-lang") return null;
    const caption = children.find(child => child.tagName === "figcaption");
    figures.push({ caption: caption ? visibleText(caption.childNodes) : "", spec: payload });
  }
  return sawVisualizeFigure && figures.length > 0 ? figures : null;
}

export function isNativeFigureSource(
  source: string,
  kinds: ReadonlySet<string> = NATIVE_FIGURE_KINDS,
): boolean {
  const figures = figureSpecsOf(source);
  return Boolean(figures && figures.length > 0 && figures.every(fig => isSupportedNativeFigure(fig, kinds)));
}

/** Whether the source explicitly requests the WebView escape hatch. */
export function isExplicitHtmlView(source: string): boolean {
  const trimmed = source.trimStart();
  if (!trimmed) return false;
  if (trimmed.startsWith("{")) {
    const direct = jsonRecord(source);
    return Boolean(
      direct &&
        (direct.renderer === "webview" ||
          (direct.kind === "html-document" && typeof direct.html === "string" && direct.html.trim())),
    );
  }
  const nodes = parseFragment(source).childNodes;
  return nodes.some(
    node =>
      "tagName" in node &&
      (attrOf(node, "data-openbitfun-renderer") === "webview" || attrOf(node, "data-renderer") === "webview"),
  );
}

/** Whether the source requires a browser runtime (Canvas, scripts, SVG/CSS, interactive HTML controls, or full document). */
export function requiresBrowserRuntime(source: string): boolean {
  const trimmed = source.trimStart();
  if (!trimmed || trimmed.startsWith("{")) return false;
  if (/^<!doctype\s+html\b|^<html\b/i.test(trimmed)) return true;
  // A figure that declares a `data-openbitfun-openui` script is an OpenUI envelope (valid or broken),
  // never a silent WebView fallback.
  const nodes = parseFragment(source).childNodes;
  let hasBrowserFeature = false;
  const stack: Tree.ChildNode[] = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!("tagName" in node)) continue;
    const tag = node.tagName;
    if (tag === "script") {
      if (hasAttr(node, "data-openbitfun-openui")) return false;
      const type = (attrOf(node, "type") ?? "").trim().toLowerCase();
      if (!type || type !== "application/json") hasBrowserFeature = true;
      continue;
    }
    if (browserRuntimeTags.has(tag) || attrOf(node, "role") === "tablist") {
      hasBrowserFeature = true;
    }
    for (const child of node.childNodes) stack.push(child);
  }
  return hasBrowserFeature;
}

function figureObservationSummary(figures: FigureSpec[]): string {
  return figures
    .map(fig => {
      const charts = Array.isArray(fig.spec.charts) ? fig.spec.charts.filter(record).map(observationText) : [];
      return [fig.caption, observationText(fig.spec), ...charts].filter(Boolean).join("\n");
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Single centralized routing entrypoint for FlowChat figures (plan §4).
 *
 * Routing priority:
 * 1. OpenUI native envelope -> `native-openui`
 * 2. Declarative figure fully supported by `capabilities.nativeFigureKinds` -> `native-figure`
 * 3. Explicit WebView / browser-runtime HTML / browser-backed declarative charts -> `webview` (when enabled)
 * 4. Malformed, unknown, or unavailable WebView -> `reference-card` with recoverable text/observations
 */
export function resolveFigureRenderer(
  source: string,
  capabilities: RendererCapabilities,
): ResolvedFigure {
  const openUi = openUiFigureOf(source);
  if (openUi) {
    if (capabilities.nativeOpenUi) return { kind: "native-openui", doc: openUi };
    return {
      kind: "reference-card",
      reason: "unsupported-or-invalid",
      title: openUi.title || undefined,
      text: openUi.content,
    };
  }

  const figures = figureSpecsOf(source);
  if (figures && figures.length > 0) {
    if (figures.every(fig => isSupportedNativeFigure(fig, capabilities.nativeFigureKinds))) {
      return { kind: "native-figure", figures };
    }
    const summary = figureObservationSummary(figures);
    const title = figures[0]?.caption || (typeof figures[0]?.spec.title === "string" ? figures[0].spec.title : undefined);
    if (figures.every(fig => isSupportedNativeFigure(fig, capabilities.nativeFigureKinds) || requiresWebViewDeclarativeFigure(fig))) {
      if (capabilities.webView && capabilities.webViewJavaScript) {
        return { kind: "webview", source, title };
      }
      return {
        kind: "reference-card",
        reason: "webview-unavailable",
        title,
        text: summary,
      };
    }
    return {
      kind: "reference-card",
      reason: "unsupported-or-invalid",
      title,
      text: summary,
    };
  }

  if (isExplicitHtmlView(source) || requiresBrowserRuntime(source)) {
    const direct = source.trimStart().startsWith("{") ? jsonRecord(source) : undefined;
    const html = direct && typeof direct.html === "string" ? direct.html : source;
    const title = direct && typeof direct.title === "string" ? direct.title : undefined;
    if (capabilities.webView) {
      return { kind: "webview", source: html, title };
    }
    return {
      kind: "reference-card",
      reason: "webview-unavailable",
      title,
      text: staticHtmlText(html),
    };
  }

  return {
    kind: "reference-card",
    reason: "unsupported-or-invalid",
    text: staticHtmlText(source),
  };
}

function declaration(spec: Record<string, unknown>, caption: string): FigureContent {
  const openUi = openUiDocFromPayload(spec, caption);
  if (openUi) return { kind: "openui", doc: openUi };
  const figure: FigureSpec = { caption, spec };
  if (isSupportedNativeFigure(figure)) return { kind: "native", figure };
  const text = [
    caption,
    observationText(spec),
    ...(Array.isArray(spec.charts) ? spec.charts.filter(record).map(observationText) : []),
  ];
  return { kind: "snapshot", text: text.filter(Boolean).join("\n") };
}

/** Parse once per sealed revision. Only direct JSON children declare a figure. */
export function readFigure(source: string): FigureContent[] {
  const direct = source.trimStart().startsWith("{") && jsonRecord(source);
  if (direct) return [declaration(direct, "")];
  const nodes = parseFragment(source).childNodes;
  const parts: FigureContent[] = [];
  for (const node of nodes) {
    if ("tagName" in node && node.tagName === "figure" && hasAttr(node, "data-openbitfun-visualize")) {
      const children = node.childNodes.filter((child): child is Tree.Element => "tagName" in child);
      const scripts = children.filter(
        child => child.tagName === "script" && (attrOf(child, "type") ?? "").trim().toLowerCase() === "application/json",
      );
      const script = scripts.find(child => hasAttr(child, "data-openbitfun-openui")) ?? scripts[0];
      const payload = script && jsonRecord(elementText(script));
      if (payload) {
        const caption = children.find(child => child.tagName === "figcaption");
        parts.push(declaration(payload, caption ? visibleText(caption.childNodes) : ""));
        continue;
      }
    }
    const text = visibleText([node]);
    if (text) parts.push({ kind: "snapshot", text });
  }
  return parts.length ? parts : [{ kind: "snapshot", text: "" }];
}
