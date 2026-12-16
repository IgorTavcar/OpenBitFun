import { Canvas, Path2D, signal, Text, View } from "nsh";
import { Radio, RadioGroup } from "nsh/base";
import { createFigureWidgetReader } from "../figureReaderStore";
import { tr } from "../i18n";
import { palette, radii, space, textStyle, uiFontWeight } from "../theme";
import { figurePaint } from "./figurePaint";
import type { FigureWidget } from "./figurePreviewDocument";
import { focusRingStyle } from "./primitives";

// The layer illustration uses a 156 × 57 view box.
const layerWidth = 156;
const layerHeight = 57;
const side = new Path2D("M5 30 55 47 150 23 150 29 55 53 5 37Z");
const face = new Path2D("M5 30 100 7 150 23 55 47Z");
const fold = new Path2D("M55 47V53");
const clamp = (min: number, value: number, max: number) => Math.min(max, Math.max(min, value));

function LayerArtwork(props: { width: number; selected: boolean; hovered: boolean }) {
  const selected = () => props.selected;
  return (
    <Canvas accessibilityElementsHidden style={{
      width: props.width, height: props.width * layerHeight / layerWidth, marginVertical: -6.4, flexShrink: 0,
    }} draw={(context, size) => {
      const colors = figurePaint();
      const info = colors.info;
      context.save();
      context.scale(size.width / layerWidth, size.height / layerHeight);
      if (selected()) context.translate(3.2 * layerWidth / Math.max(1, size.width), 0);
      context.lineWidth = 1;
      context.lineJoin = "round";
      context.strokeStyle = selected() ? info : colors.border;
      context.fillStyle = selected() ? info : colors.border;
      context.fill(side);
      context.stroke(side);
      context.fillStyle = colors.canvas;
      context.fill(face);
      context.fillStyle = selected() ? info : colors.textSecondary;
      context.globalAlpha = selected() ? 0.3 : props.hovered ? 0.22 : 0.12;
      context.fill(face);
      context.globalAlpha = 1;
      context.stroke(face);
      context.stroke(fold);
      context.restore();
    }} />
  );
}

export function FigureLayers(props: { figure: FigureWidget<"layers">; showCaption: boolean }) {
  const reader = createFigureWidgetReader(props.figure.readerKey, props.figure.initial);
  const containerWidth = signal(512);
  const wide = () => containerWidth() > 512;
  const selected = () => {
    const value = Number(reader.state().layer ?? 0);
    return Number.isInteger(value) && props.figure.data.layers[value] ? value : 0;
  };
  const layer = () => props.figure.data.layers[selected()];

  return (
    <View testID="native-figure-layers"
      style={{alignSelf: "stretch", minWidth: 0, backgroundColor: figurePaint().canvas, borderRadius: radii.md, padding: space.sm }}>
      <If when={props.showCaption}><Text style={textStyle("sectionTitle")}>{props.figure.title}</Text></If>
      <If when={props.figure.data.description}>
        {description => (
          <Text style={{ ...textStyle("body", { color: palette().textSecondary }), marginTop: 6.4 }}>{description()}</Text>
        )}
      </If>
      <View onLayout={event => containerWidth.set(event.bounds.size.width)} style={{
        flexDirection: wide() ? "row" : "column", paddingTop: 22, paddingBottom: 10,
        alignItems: wide() ? "center" : "stretch", gap: wide() ? clamp(16, containerWidth() * 0.04, 40) : space.lg,
      }}>
        <RadioGroup accessibilityLabel={props.figure.title} style={{
          flex: wide() ? 1.12 : undefined, minWidth: 0, paddingVertical: 10,
        }}>
          <Each of={props.figure.data.layers} key={(_, index) => index}>
            {(entry, index) => {
              const hovered = signal(false);
              const active = () => index() === selected();
              return (
                <Radio testID={`figure-layer-choice-${index()}`} accessibilityLabel={entry().name} checked={active()}
                  onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}
                  onChange={() => reader.update({ layer: String(index()) })} focusVisibleStyle={focusRingStyle()}
                  style={{
                    flexDirection: "row", alignItems: "center", borderRadius: radii.sm, minHeight: 36, paddingVertical: space.hair,
                    gap: clamp(8, containerWidth() * 0.017, 16), cursor: "pointer",
                  }}>
                  <LayerArtwork width={wide() ? clamp(84, containerWidth() * 0.17, 144) : 92}
                    selected={active()} hovered={hovered()} />
                  <Text style={{
                    ...textStyle("label", { color: active() || hovered() ? palette().text : palette().textSecondary }),
                    fontWeight: uiFontWeight(active() ? "600" : "400"), flex: 1, minWidth: 0,
                  }}>{entry().name}</Text>
                </Radio>
              );
            }}
          </Each>
        </RadioGroup>
        <View testID="figure-layer-detail" accessibilityLiveRegion="polite" style={{
          flex: wide() ? 1 : undefined, minWidth: 0,
          borderLeftWidth: wide() ? 1 : 0, borderTopWidth: wide() ? 0 : 1, borderColor: palette().border,
          paddingLeft: wide() ? clamp(16, containerWidth() * 0.03, 32) : 0, paddingTop: wide() ? 0 : 14,
        }}>
          <Text style={{ ...textStyle("modalTitle"), marginBottom: space.sm }}>{layer().name}</Text>
          <Text style={textStyle("prose")}>{layer().summary}</Text>
          <If when={layer().path}>
            {path => (
              <Text style={{ ...textStyle("mono", { color: palette().textSecondary }), marginTop: 14.4, userSelect: "text" }}>{path()}</Text>
            )}
          </If>
          <View style={{ paddingTop: space.xs }}>
            <Each of={layer().modules ?? []} key={(_, index) => index}>
              {(name, index) => (
                <View style={{ paddingLeft: layer().path ? 18.4 : 0, paddingVertical: space.hair }}>
                  <If when={layer().path}>
                    <View accessibilityElementsHidden style={{ position: "absolute", left: space.xs, top: 0,
                      bottom: index() === (layer().modules?.length ?? 0) - 1 ? "50%" : 0,
                      width: 1, backgroundColor: palette().border }} />
                    <View accessibilityElementsHidden style={{ position: "absolute", left: space.xs,
                      top: "50%", width: space.sm, height: 1, backgroundColor: palette().border }} />
                  </If>
                  <Text style={{ ...textStyle("mono", { color: palette().textSecondary }), userSelect: "text" }}>{name()}</Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </View>
      <If when={reader.failed()}><Text accessibilityLiveRegion="polite" style={textStyle("body")}>{tr("chat.figures.saveFailed")}</Text></If>
    </View>
  );
}
