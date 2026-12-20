import { Buffer } from "buffer";
import { host, platform } from "nsh";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { browserCalendarStyles } from "../../../../design-system/packages/nsh-ui/src/calendarWebStyles";
import { rendererAssets } from "../documentRenderers";
import { readFigureReaderState } from "../figureReaderStore";
import { currentLocale, tr } from "../i18n";
import { componentAppearance, palette, radii, resolvedScheme, space, textSize } from "../theme";
import type { Widget, WidgetOf } from "../visualize/figureSchema";
import { readEchartsScript, readRendererAsset, resolveBrowserAsset } from "./documentRendererAssets";
import { materializeFigureAtlas } from "./figureAtlas";
import { buildFigureBindingGuest, figureBindingRelay, type FigureSourceRow } from "./figureBindingGuest";

const SHELL_POLICY = "default-src 'none'; frame-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
const FRAME_POLICY = "default-src 'none'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";
const DATA_ROOT = "openbitfun-figure-data";

export type NativeFigureKind = Widget["kind"];
export interface FigureWidget<K extends NativeFigureKind = NativeFigureKind> {
  title: string;
  readerKey: string;
  data: WidgetOf<K>;
  initial: Record<string, string>;
}

export type FigurePreviewDocument = (
  | { html: string; inject?: string; src?: never; reader?: { key: string; nonce: string } }
  | { src: string; html?: never; inject?: never; reader?: never }
) & {
  streetMap?: { failed: boolean; load: (signal: AbortSignal) => Promise<FigurePreviewDocument> };
  saveStreet?: () => void;
  sources?: readonly FigureSourceRow[];
  invalidBindings?: boolean;
  bindingNonce?: string;
};

type FigureDeclaration = { script?: DefaultTreeAdapterTypes.Element; caption?: DefaultTreeAdapterTypes.Element };

function figureDeclarations(source: string): FigureDeclaration[] {
  if (!/data-openbitfun-visualize/i.test(source)) return [];
  type Parent = DefaultTreeAdapterTypes.ParentNode;
  const declarations: FigureDeclaration[] = [];
  const pending: Parent[] = [parseFragment(source)];
  while (pending.length > 0) {
    for (const child of pending.pop()!.childNodes) {
      if (!("tagName" in child)) continue;
      if (child.tagName === "figure" && child.attrs.some(attr => attr.name === "data-openbitfun-visualize")) {
        const declaration: FigureDeclaration = {};
        for (const node of child.childNodes) {
          if (!("tagName" in node)) continue;
          if (node.tagName === "figcaption") declaration.caption ??= node;
          if (node.tagName === "script" && node.attrs.some(attr => attr.name === "type" && attr.value === "application/json")) {
            declaration.script ??= node;
          }
        }
        declarations.push(declaration);
      }
      pending.push(child);
    }
  }
  return declarations;
}

/** HTML snapshots with a direct JSON declaration use a built-in renderer. */
export function hasFigureDeclaration(source: string): boolean {
  return figureDeclarations(source).some(declaration => declaration.script);
}

function figureThemeCss(): string {
  const colors = palette();
  const tokens = {
    background: colors.canvas,
    foreground: colors.text,
    "muted-foreground": colors.textMuted,
    border: colors.border,
    primary: colors.accent,
    "primary-foreground": colors.actionSolidFg,
    "surface-raised": colors.surfaceTertiary,
    blue: colors.accent,
    green: colors.success,
    red: colors.danger,
    "viz-success": colors.success,
    "viz-warning": colors.warning,
    "viz-info": colors.gitLanes[3],
    "viz-danger": colors.danger,
    ...Object.fromEntries(colors.gitLanes.map((color, index) => [`viz-series-${index + 1}`, color])),
  };
  const declarations = Object.entries(tokens).map(([key, color]) => `--${key}:${color.replace(/[<>{};]/g, "")}`).join(";");
  return `:root{${declarations};color-scheme:${resolvedScheme()}}
    body{margin:0;color:var(--foreground);background:var(--background);font:${textSize(14)}px/1.5 system-ui,sans-serif}
    :where(button,input,select){font:inherit;color:inherit;background:var(--background);border:1px solid var(--border);border-radius:${radii.sm}px}
    :where(button,select){padding:${space.xs}px ${space.sm}px}
    :where(button){cursor:pointer}
    :where(:focus-visible){outline:2px solid var(--primary);outline-offset:2px}
    .text-muted{color:var(--muted-foreground)}.text-small{font-size:${textSize(12)}px}`;
}

function encode(source: string): string {
  return Buffer.from(source).toString("base64");
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function documentHead(scriptPolicy: string, style: string, localBindings = false): string {
  const assets = localBindings ? "img-src data: blob:; connect-src data: blob:" : "img-src data:";
  return `<!doctype html><html lang="${currentLocale()}" data-scheme="${resolvedScheme()}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}; ${assets}; script-src ${scriptPolicy}">` +
    `<style>${figureThemeCss()}${style}</style></head>`;
}

async function htmlPreview(source: string, localBindings: boolean, nonce?: string): Promise<FigurePreviewDocument> {
  const encoded = encode(`${documentHead("'unsafe-inline'", "", localBindings)}<body>${source}</body></html>`);
  const browserShell = platform.os === "web" ? await host.call<string | {
    url: string; bindingUpdates: boolean;
  } | null>("openbitfun.figurePreviewShell", { capabilities: !!nonce }) : null;
  if (browserShell) {
    const url = typeof browserShell === "string" ? browserShell : browserShell.url;
    return { src: `${url}#${encoded}`, bindingNonce: typeof browserShell !== "string" && browserShell.bindingUpdates ? nonce : undefined };
  }
  return {
    html: `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SHELL_POLICY}">` +
      `<style>html,body,iframe{width:100%;height:100%;margin:0;border:0}iframe{display:block}</style>` +
      `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="data:text/html;base64,${encoded}"></iframe>` +
      (nonce ? `<script>${figureBindingRelay}</script>` : ""),
    bindingNonce: platform.os === "web" ? undefined : nonce,
  };
}

let nativeRenderer: { asset: string; load: Promise<string> } | undefined;

function loadNativeRenderer(asset: string): Promise<string> {
  if (nativeRenderer?.asset === asset) return nativeRenderer.load;
  const load = readRendererAsset(asset);
  nativeRenderer = { asset, load };
  void load.catch(() => { if (nativeRenderer?.load === load) nativeRenderer = undefined; });
  return load;
}

async function declarationPreview(source: string, key: string, followUp: boolean, previewTitle: string): Promise<FigurePreviewDocument> {
  const assets = rendererAssets();
  if (!assets?.figureScript || !assets.echartsScript) throw new Error("This app has no declarative figure renderer");
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  const reader = { key, nonce };
  const state = await readFigureReaderState(key);
  const widget = {
    "visualize.day": tr("chat.figures.widget.day"),
    "visualize.month": tr("chat.figures.widget.month"),
    "visualize.next": tr("chat.figures.widget.next"),
    "visualize.previous": tr("chat.figures.widget.previous"),
    "visualize.view": tr("chat.figures.widget.view"),
    "visualize.week": tr("chat.figures.widget.week"),
  };
  const labels = {
    widget,
    previewTitle,
    all: tr("common.all"), data: tr("chat.figures.data"), empty: tr("chat.figures.noData"),
    unavailable: tr("chat.figures.declarationUnavailable"), more: tr("chat.figures.showMore"),
    start: tr("chat.figures.start"), end: tr("chat.figures.end"),
    selection: tr("chat.figures.selection"), followUp: tr("chat.figures.followUp"),
    draftUnavailable: tr("chat.figures.draftUnavailable"),
    saveFailed: tr("chat.figures.saveFailed"),
  };
  const style = `${browserCalendarStyles(componentAppearance())}
    .figure-widget{
      --openbitfun-color-surface-canvas:var(--background);--openbitfun-color-content-primary:var(--foreground);
      --openbitfun-color-border-default:var(--border);--openbitfun-color-accent-default:var(--primary)
    }.figure-widget>.visual-answer{margin:0}
    main,.viz-content,.viz-content>section{display:flex;flex-direction:column;gap:${space.sm}px;min-width:0}
    main{padding:${space.sm}px;overflow-wrap:anywhere}
    .viz-content>section+section{padding-top:${space.md}px;border-top:1px solid var(--border)}
    h1,h2,p{margin:0}h1{font-size:${textSize(18)}px}h2{font-size:${textSize(15)}px}
    .viz-controls,.viz-filter,label:has(input[type=range]){display:flex;align-items:center;flex-wrap:wrap;gap:${space.xs}px}
    .viz-controls:empty,output:empty,.viz-notice:empty{display:none}.viz-plot{width:100%;min-width:0}
    button[aria-pressed=true]{background:var(--surface-raised);border-color:var(--primary)}
    button[aria-pressed=false],output{color:var(--muted-foreground)}
    details{border-top:1px solid var(--border);padding-top:${space.xs}px}
    summary{cursor:pointer}.viz-table{max-width:100%;overflow:auto}
    table{width:100%;border-collapse:collapse;text-align:start}
    th,td{text-align:start;padding:${space.xs}px ${space.sm}px;border-bottom:1px solid var(--border)}
    th{background:var(--surface-raised)}
    dl{display:grid;grid-template-columns:auto 1fr;gap:${space.xs}px ${space.sm}px;margin:0}dd{margin:0}`;
  // The original HTML is inert input. Only the shipped script is executable in this document.
  const data = `<body><main id="${DATA_ROOT}" data-source="${encode(source)}" data-labels="${escapeAttr(JSON.stringify(labels))}"` +
    ` data-reader="${escapeAttr(JSON.stringify({ nonce, state, followUp }))}"></main>`;
  if (platform.os === "web") {
    const scripts = await Promise.all([assets.echartsScript, assets.figureScript].map(resolveBrowserAsset));
    const origins = [...new Set(scripts.map(script => new URL(script).origin))].join(" ");
    const html = documentHead(escapeAttr(origins), style) + data;
    return { html: `${html}${scripts.map(script => `<script src="${escapeAttr(script)}"></script>`).join("")}</body></html>`, reader };
  }
  const scripts = await Promise.all([readEchartsScript(assets.echartsScript), loadNativeRenderer(assets.figureScript)]);
  const script = scripts.join("\n;\n");
  const html = documentHead("'unsafe-inline'", style) + data;
  // The combined scripts exceed WebView2's UTF-16 HTML navigation limit.
  if (platform.os === "windows") {
    return { html: `${html}</body></html>`, reader, inject: `if (document.getElementById('${DATA_ROOT}')?.dataset.source) {\n${script}\n}` };
  }
  const inline = script.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
  return { html: `${html}<script>${inline}</script></body></html>`, reader };
}

async function createHtmlFigure(
  source: string, readerKey: string, resolvedBindings: unknown,
  atlas: Awaited<ReturnType<typeof materializeFigureAtlas>>,
): Promise<FigurePreviewDocument> {
  const fragment = atlas?.html ?? source;
  const nonce = source.startsWith("<!-- vis-bindings\n") ? Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex") : undefined;
  const bindings = buildFigureBindingGuest(source, resolvedBindings, Buffer.byteLength(fragment, "utf8"), nonce);
  const canUpdate = bindings.sources.some(row => row.declaration.type === "tool" || row.declaration.type === "library");
  const preview = await htmlPreview(bindings.prefix + fragment, !!bindings.prefix, canUpdate ? nonce : undefined);
  return {
    ...preview,
    streetMap: atlas?.streetPending ? {
      failed: atlas.streetFailed,
      load: async online => {
        const upgraded = await materializeFigureAtlas(source, { readerKey, online });
        return createHtmlFigure(source, readerKey, resolvedBindings, upgraded);
      },
    } : undefined,
    saveStreet: atlas?.saveStreet,
    sources: bindings.sources,
    invalidBindings: bindings.invalid,
  };
}

export async function createFigurePreviewDocument(
  source: string, readerKey: string, followUp: boolean, title: string,
  options: { bindings?: unknown; online?: AbortSignal } = {},
): Promise<FigurePreviewDocument> {
  const atlas = await materializeFigureAtlas(source, { readerKey, online: options.online });
  if (!atlas && hasFigureDeclaration(source)) return declarationPreview(source, readerKey, followUp, title);
  return createHtmlFigure(source, readerKey, options.bindings, atlas);
}
