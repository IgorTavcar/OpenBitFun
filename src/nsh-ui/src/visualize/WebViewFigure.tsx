// Controlled offline WebView escape hatch for:
// 1. Advanced declarative figures (ECharts charts, request-waterfall, flame-chart,
//    stack-trace, simulation, ranking, heatmap, sankey, etc.) via the shipped
//    `figure-renderer.js` + `echarts.min.js` runtime (`createFigurePreviewDocument`)
// 2. Explicit free-form HTML/Canvas/animations/mini-games and `HtmlView` via `figureDocument`
//
// Runs incognito under an offline CSP, syncs theme CSS variables in place, persists
// height & state by `figureKey`, and routes every follow-up exclusively through `onFollowUp`.

import { cleanup, computed, effect, openUrl, signal, Text, untracked, View, WebView } from "nsh";
import type { WebViewRef } from "nsh";
import { rendererAssets } from "../documentRenderers";
import { parseFigureReaderEvent, writeFigureReaderState } from "../figureReaderStore";
import { currentLocale, tr } from "../i18n";
import { palette, radii, resolvedScheme, space, textLineHeight, textSize, uiFontWeight } from "../theme";
import { createFigurePreviewDocument, hasFigureDeclaration, type FigurePreviewDocument } from "../ui/figurePreviewDocument";
import { pushToast } from "../ui/overlays";
import { appearanceScript, figureDocument, figureStyleVariables, parseFigureMessage, usesEcharts } from "./figureDocument";
import { figureSpecsOf, observationText, staticHtmlText } from "./figureSpec";
import { LegacyFigure } from "./LegacyFigure";

const FONT_SANS = "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', system-ui, sans-serif";
const INITIAL_HEIGHT = 260;
const CANVAS_INITIAL_HEIGHT = 460;
const MAX_HEIGHT = 4000;

/** Persisted WebView widget state keyed by `figureKey` across virtual-list remounts. */
const figureStates = new Map<string, unknown>();
/** Last measured intrinsic height keyed by `figureKey` to prevent remount jumps. */
const figureHeights = new Map<string, number>();

export function resetFigureFrameState(): void {
  figureStates.clear();
  figureHeights.clear();
}

export function figureStateOf(figureKey: string): unknown {
  return figureStates.get(figureKey);
}

let echartsLoad: Promise<string> | null = null;

function loadEcharts(): Promise<string> {
  const url = rendererAssets()?.echartsScript;
  if (!url) return Promise.reject(new Error("this app ships no ECharts"));
  if (!echartsLoad) {
    echartsLoad = fetch(url).then(response => {
      if (!response.ok) throw new Error(`ECharts answered ${response.status}`);
      return response.text();
    });
    echartsLoad.catch(() => {
      echartsLoad = null;
    });
  }
  return echartsLoad;
}

function currentVars(): Record<string, string> {
  return figureStyleVariables(palette(), resolvedScheme() === "dark", FONT_SANS);
}

function wrapDeclarativeSource(source: string, title?: string): string {
  if (hasFigureDeclaration(source)) return source;
  const safeJson = source.replace(/<\/script/gi, "<\\/script").replace(/</g, "\\u003c");
  const caption = title ? `<figcaption>${title.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</figcaption>` : "";
  return `<figure data-openbitfun-visualize>${caption}<script type="application/json">${safeJson}</script></figure>`;
}

const DECLARATION_HEIGHT_OBSERVER = `(() => {
  const post = () => {
    try {
      const h = Math.ceil(document.documentElement.scrollHeight || document.body.scrollHeight || 0);
      if (h > 0 && window.nsh && window.nsh.postMessage) {
        window.nsh.postMessage(JSON.stringify({ type: 'height', height: h }));
      }
    } catch (e) {}
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(post).observe(document.documentElement);
  addEventListener('load', post);
  setTimeout(post, 120);
  setTimeout(post, 400);
})(); true;`;

function fallbackTextFor(source: string): string {
  const specs = figureSpecsOf(source);
  if (specs && specs.length > 0) {
    return specs.map(item => [item.caption, observationText(item.spec)].filter(Boolean).join("\n")).filter(Boolean).join("\n");
  }
  return staticHtmlText(source);
}

export function WebViewFigure(props: {
  figureKey: string;
  readerKey?: string;
  source: string;
  title?: string;
  initialHeight?: number;
  allowExternalLinks?: boolean;
  onFollowUp: (message: string) => boolean;
  onRegenerate: () => void;
  onUnavailable?: () => void;
  testID?: string;
}) {
  const defaultHeight = /<canvas\b/i.test(props.source) ? CANVAS_INITIAL_HEIGHT : INITIAL_HEIGHT;
  const minHeight = Math.max(space.x4l, Math.min(MAX_HEIGHT, Math.round(props.initialHeight ?? defaultHeight)));
  const height = signal(figureHeights.get(props.figureKey) ?? minHeight);
  const failed = signal(false);
  const pageError = signal("");
  const isDeclarative = Boolean(hasFigureDeclaration(props.source) || figureSpecsOf(props.source));
  const declarationDoc = signal<FigurePreviewDocument | null>(null);
  const charts = signal<string | null | undefined>(!isDeclarative && usesEcharts(props.source) ? undefined : null);
  let ref: WebViewRef | undefined;

  if (isDeclarative) {
    let active = true;
    let generation = 0;
    cleanup(() => {
      active = false;
    });
    const wrapped = wrapDeclarativeSource(props.source, props.title);
    const readerKey = props.readerKey ?? `openbitfun.nsh.figure-reader.v1:${props.figureKey}`;
    effect(() => {
      // Rebuild theme tokens in the preview document when scheme or palette changes.
      resolvedScheme();
      palette();
      const token = ++generation;
      void createFigurePreviewDocument(wrapped, readerKey, true, props.title ?? "").then(
        doc => {
          if (active && token === generation) declarationDoc.set(doc);
        },
        () => {
          if (active && token === generation) {
            failed.set(true);
            props.onUnavailable?.();
          }
        },
      );
    });
  } else if (charts() === undefined) {
    loadEcharts().then(
      script => charts.set(script),
      () => charts.set(null),
    );
  }

  // Built once per load: theme changes apply in place without resetting simulation/animation state.
  const freeFormHtml = computed(() => {
    if (isDeclarative) return null;
    const script = charts();
    if (script === undefined) return null;
    return untracked(() =>
      figureDocument({
        fragment: props.source,
        vars: currentVars(),
        state: figureStates.get(props.figureKey) ?? null,
        lang: currentLocale(),
        echarts: script ?? undefined,
      }),
    );
  });

  effect(() => {
    const vars = currentVars();
    if (!isDeclarative) ref?.injectJavaScript(appearanceScript(vars));
  });

  const resolvedHtml = computed(() => (isDeclarative ? declarationDoc()?.html ?? null : freeFormHtml()));
  const resolvedSrc = computed(() => (isDeclarative ? declarationDoc()?.src : undefined));
  const ready = computed(() => Boolean(resolvedHtml() || resolvedSrc()));

  return (
    <If
      when={!failed()}
      else={<LegacyFigure title={props.title} text={fallbackTextFor(props.source)} onRegenerate={props.onRegenerate} />}
    >
      <View style={{ width: "100%", minWidth: 0, maxWidth: "100%", gap: space.xs }}>
        <If when={props.title && !isDeclarative}>
          <Text
            style={{
              color: palette().textMuted,
              fontSize: textSize(12),
              lineHeight: textLineHeight(12, 1.3),
              fontWeight: uiFontWeight("500"),
            }}
          >
            {props.title}
          </Text>
        </If>
        <If when={ready()}>
          {() => (
            <View
              testID={props.testID}
              style={{
                width: "100%",
                minWidth: 0,
                maxWidth: "100%",
                alignSelf: "stretch",
                borderRadius: radii.md,
                borderCurve: "continuous",
                overflow: "hidden",
                minHeight: space.x4l,
              }}
            >
              <WebView
                ref={node => {
                  ref = node;
                }}
                accessibilityLabel={`figure-${props.figureKey}`}
                html={resolvedHtml() ?? undefined}
                src={resolvedSrc()}
                scrollable={false}
                incognito
                style={{ alignSelf: "stretch", height: height(), backgroundColor: palette().canvas }}
                onLoad={() => {
                  const doc = declarationDoc();
                  if (doc?.inject) ref?.injectJavaScript(doc.inject);
                  if (isDeclarative) ref?.injectJavaScript(DECLARATION_HEIGHT_OBSERVER);
                }}
                onError={() => {
                  failed.set(true);
                  props.onUnavailable?.();
                }}
                onMessage={event => {
                  const reader = declarationDoc()?.reader;
                  if (reader) {
                    const readerEvent = parseFigureReaderEvent(event.data, reader.nonce);
                    if (readerEvent) {
                      if (readerEvent.type === "state") {
                        void writeFigureReaderState(reader.key, readerEvent.state);
                      } else if (readerEvent.type === "followUp") {
                        if (props.onFollowUp(readerEvent.message)) {
                          pushToast(tr("nativeUi.askReady"), "info");
                        } else {
                          pushToast(tr("chat.figures.draftUnavailable"), "warning");
                        }
                      }
                      return;
                    }
                  }
                  const message = parseFigureMessage(event.data);
                  if (!message) return;
                  switch (message.type) {
                    case "height": {
                      const next = Math.max(space.x4l, Math.min(MAX_HEIGHT, Math.ceil(message.height)));
                      figureHeights.set(props.figureKey, next);
                      height.set(next);
                      break;
                    }
                    case "follow-up": {
                      if (props.onFollowUp(message.prompt)) {
                        pushToast(tr("nativeUi.askReady"), "info");
                      } else {
                        pushToast(tr("chat.figures.draftUnavailable"), "warning");
                      }
                      break;
                    }
                    case "open-external": {
                      if (props.allowExternalLinks === false) {
                        pushToast(tr("genui.urlRefused"), "warning");
                        break;
                      }
                      void openUrl(message.href).catch(() => pushToast(tr("nativeUi.openFailed"), "error"));
                      break;
                    }
                    case "widget-state": {
                      try {
                        figureStates.set(props.figureKey, JSON.parse(message.state));
                      } catch {
                        // Unserializable state stays inside the page.
                      }
                      break;
                    }
                    case "error": {
                      pageError.set(message.message ?? "Figure error");
                      break;
                    }
                  }
                }}
              />
            </View>
          )}
        </If>
        <If when={pageError()}>
          <Text
            accessibilityLabel={`figure-error-${props.figureKey}`}
            style={{ color: palette().danger, fontSize: textSize(12), lineHeight: textLineHeight(12, 1.4) }}
          >
            {pageError()}
          </Text>
        </If>
      </View>
    </If>
  );
}
