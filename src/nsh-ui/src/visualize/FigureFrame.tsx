// Unified FlowChat figure renderer: Native-first + Explicit WebView Escape Hatch.
//
// Routing is capability-driven (`resolveFigureRenderer`):
// 1. OpenUI native envelopes -> `GenUIApplication`
// 2. Supported declarative figures -> `NativeFigure`
// 3. Explicit free-form HTML / Canvas / animations / `HtmlView` -> controlled offline `WebViewFigure`
// 4. Unsupported, malformed, or WebView-unavailable figures -> `LegacyFigure` reference card
//
// Follow-up messages from every path flow through `props.onFollowUp` into the owning session's draft.

import { computed, View } from "nsh";
import { GenUIApplication } from "../genui/GenUIView";
import { space } from "../theme";
import { documentWebViewsAvailable } from "../ui/markdownEditor";
import { defaultRendererCapabilities, resolveFigureRenderer, type RendererCapabilities } from "./figureSpec";
import { LegacyFigure } from "./LegacyFigure";
import { NativeFigure } from "./NativeFigure";
import { figureStateOf, resetFigureFrameState, WebViewFigure } from "./WebViewFigure";

export { figureStateOf, resetFigureFrameState, WebViewFigure };

/** Mounted for one sealed revision of a figure in its owning session. */
export function FigureFrame(props: {
  figureKey: string;
  readerKey?: string;
  source: string;
  title: string;
  capabilities?: RendererCapabilities;
  onFollowUp: (message: string) => boolean;
  onRegenerate: () => void;
  onUnavailable?: () => void;
  testID?: string;
}) {
  const resolved = computed(() => {
    const caps = props.capabilities ?? defaultRendererCapabilities({ webView: documentWebViewsAvailable() === true });
    return {
      caps,
      route: resolveFigureRenderer(props.source, caps),
    };
  });

  return (
    <View style={{ width: "100%", minWidth: 0, maxWidth: "100%", gap: space.sm }}>
      <Each of={[resolved()]} key={item => `${props.figureKey}:${item.route.kind}`}>
        {item => {
          const { caps, route } = item();
          if (route.kind === "native-openui") {
            const key = `visualize:${props.figureKey}:0`;
            return (
              <GenUIApplication
                doc={route.doc}
                cardId={key}
                stateKey={key}
                capabilities={caps}
                submit={async message => props.onFollowUp(message)}
                onRegenerate={props.onRegenerate}
              />
            );
          }
          if (route.kind === "native-figure") {
            return (
              <NativeFigure
                figureKey={props.figureKey}
                figures={route.figures}
                readerKey={props.readerKey}
                title={props.title}
                testID={props.testID}
                onFollowUp={props.onFollowUp}
              />
            );
          }
          if (route.kind === "webview") {
            return (
              <WebViewFigure
                figureKey={props.figureKey}
                source={route.source}
                title={route.title}
                readerKey={props.readerKey}
                allowExternalLinks={caps.externalLinks}
                onFollowUp={props.onFollowUp}
                onRegenerate={props.onRegenerate}
                onUnavailable={props.onUnavailable}
                testID={props.testID}
              />
            );
          }
          return (
            <LegacyFigure
              title={route.title ?? props.title}
              text={route.text}
              onRegenerate={props.onRegenerate}
            />
          );
        }}
      </Each>
    </View>
  );
}
