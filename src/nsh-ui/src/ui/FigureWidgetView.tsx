import { FigureCalendar } from "./FigureCalendar";
import { FigureLayers } from "./FigureLayers";
import { FigureTabs } from "./FigureTabs";
import { FigureTimeline } from "./FigureTimeline";
import { FigureTrace } from "./FigureTrace";
import type { FigureWidget, NativeFigureKind } from "./figurePreviewDocument";

function widgetHasKind<K extends NativeFigureKind>(data: FigureWidget["data"], kind: K): data is FigureWidget<K>["data"] {
  return data.kind === kind;
}

function figureOf<K extends NativeFigureKind>(figure: FigureWidget, kind: K): FigureWidget<K> | undefined {
  return widgetHasKind(figure.data, kind) ? { ...figure, data: figure.data } : undefined;
}

export function FigureWidgetView(props: { figure: FigureWidget; showCaption: boolean; onFollowUp?: (message: string) => void }) {
  return (
    <>
      <If when={figureOf(props.figure, "calendar")}>
        {figure => <FigureCalendar figure={figure()} showCaption={props.showCaption} />}
      </If>
      <If when={figureOf(props.figure, "stack-trace")}>
        {figure => <FigureTrace figure={figure()} showCaption={props.showCaption} />}
      </If>
      <If when={figureOf(props.figure, "layers")}>
        {figure => <FigureLayers figure={figure()} showCaption={props.showCaption} />}
      </If>
      <If when={figureOf(props.figure, "request-waterfall") ?? figureOf(props.figure, "flame-chart")}>
        {figure => <FigureTimeline figure={figure()} showCaption={props.showCaption} />}
      </If>
      <If when={figureOf(props.figure, "tabs")}>
        {figure => <FigureTabs figure={figure()} showCaption={props.showCaption} onFollowUp={props.onFollowUp} />}
      </If>
    </>
  );
}
