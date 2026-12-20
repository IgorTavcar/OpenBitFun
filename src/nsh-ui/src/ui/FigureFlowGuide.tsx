import { Canvas, computed, Path2D, signal, Text, View } from "nsh";
import { palette, radii, space, textStyle } from "../theme";
import { figurePaint } from "./figurePaint";
import type { FigureWidget } from "./figurePreviewDocument";
import { figureArtwork, type ArtworkGroup } from "./figureIllustrations";

type Panel = FigureWidget<"tabs">["data"]["panels"][number];
type Nodes = NonNullable<Panel["nodes"]>;
type Outline = NonNullable<Panel["outline"]>;

const artworkWidth = 146;
const artworkHeight = 95;
const narrowLimit = 525;
const outlineMarkerOffset = 18.4;

function GuideArtwork(props: { node: Nodes[number]; width: number }) {
  const groups = computed(() => {
    const { drawing, icon } = props.node;
    const source: readonly ArtworkGroup[] = drawing ? [{ paths: drawing }] : icon ? figureArtwork[icon] : [];
    return source.map(({ matrix, paths }) => ({
      matrix,
      paths: paths.flatMap(({ d, tone }) => {
        try { return [{ path: new Path2D(d), tone }]; }
        catch { return []; }
      }),
    }));
  });

  return (
    <Canvas accessibilityElementsHidden style={{
      flexShrink: 0, width: props.width, height: props.width * artworkHeight / artworkWidth,
    }} draw={(context, size) => {
      if (!size.width) return;
      const scale = size.width / artworkWidth;
      const colors = figurePaint();
      const info = colors.info;
      context.save();
      context.scale(scale, scale);
      context.lineWidth = 1 / scale;
      context.lineJoin = "round";
      for (const { matrix, paths } of groups()) {
        context.save();
        if (matrix) context.transform(...matrix);
        for (const { path, tone } of paths) {
          if (tone !== "inset") {
            context.fillStyle = tone === "solid" ? info : colors.canvas;
            context.fill(path);
            if (tone === "side" || tone === "accent") {
              context.globalAlpha = tone === "side" ? 0.06 : 0.15;
              context.fillStyle = tone === "side" ? colors.text : info;
              context.fill(path);
              context.globalAlpha = 1;
            }
          }
          if (tone !== "solid") {
            context.globalAlpha = tone === "inset" ? 0.25 : tone === "accent" ? 1 : 0.5;
            context.strokeStyle = tone === "accent" ? info : colors.text;
            context.stroke(path);
            context.globalAlpha = 1;
          }
        }
        context.restore();
      }
      context.restore();
    }} />
  );
}

function GuideArrow(props: { vertical: boolean; length: number; inset: number }) {
  return (
    <Canvas accessibilityElementsHidden style={{
      position: "absolute", pointerEvents: "none",
      ...(props.vertical
        ? { width: 12, height: props.length, top: "100%", left: props.inset - 6 }
        : { width: props.length, height: 12, left: "100%", top: props.inset - 6 }),
    }} draw={(context, { width, height }) => {
      context.strokeStyle = palette().text;
      context.globalAlpha = 0.5;
      context.lineWidth = 1;
      context.beginPath();
      if (props.vertical) {
        const x = width / 2, end = height - 2;
        context.moveTo(x, 0); context.lineTo(x, end);
        context.lineTo(x - 4, end - 4);
        context.moveTo(x, end); context.lineTo(x + 4, end - 4);
      } else {
        const y = height / 2, end = width - 3;
        context.moveTo(2, y); context.lineTo(end, y);
        context.lineTo(end - 4, y - 4);
        context.moveTo(end, y); context.lineTo(end - 4, y + 4);
      }
      context.stroke();
    }} />
  );
}

export function FigureFlowDiagram(props: { nodes: Nodes; width: number }) {
  const narrow = () => props.width <= narrowLimit;
  const gap = () => narrow() ? 19.2 : Math.max(20, Math.min(60, props.width * 0.07));
  const artWidth = () => narrow() ? Math.min(110, props.width * 0.3)
    : Math.max(0, Math.min(artworkWidth, (props.width - (props.nodes.length - 1) * gap()) / props.nodes.length));
  const illustrated = () => props.nodes.some(node => node.icon || node.drawing);
  const arrowInset = () => narrow() ? artWidth() / 2 : illustrated() ? Math.min(props.width * 0.057, 48) : 12.8;
  const titleAlign = () => narrow() ? "left" : "center";

  return (
    <View role="list" style={{ flexDirection: narrow() ? "column" : "row", alignItems: "stretch",
      marginTop: 6.4, marginBottom: 3.2, gap: gap() }}>
      <Each of={props.nodes} key={(_, index) => index}>
        {(node, index) => (
          <View role="group" style={{
            position: "relative", flex: narrow() ? undefined : 1, minWidth: 0,
            flexDirection: narrow() ? "row" : "column", alignItems: "center", gap: narrow() ? 12.8 : 4.8,
          }}>
            <If when={!!(node().icon || node().drawing)}><GuideArtwork node={node()} width={artWidth()} /></If>
            <View style={{ minWidth: 0, flex: narrow() ? 1 : undefined, alignSelf: narrow() ? undefined : "stretch" }}>
              <Text style={{ ...textStyle("sectionTitle"), textAlign: titleAlign(), userSelect: "text" }}>{node().title}</Text>
              <If when={node().caption}>
                {caption => <Text style={{ ...textStyle("smallBody", { color: palette().textSecondary }),
                  textAlign: titleAlign(), userSelect: "text" }}>{caption()}</Text>}
              </If>
            </View>
            <If when={index() + 1 < props.nodes.length}>
              <GuideArrow vertical={narrow()} length={narrow() ? 16 : gap()} inset={arrowInset()} />
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

export function FigureOutline(props: { outline: Outline; width: number }) {
  return (
    <View role="list" style={{ marginVertical: 3.2, paddingLeft: 11.2 }}>
      <Each of={props.outline} key={(_, index) => index}>
        {(row, index) => (
          <View role="group" style={{
            flexDirection: props.width <= narrowLimit ? "column" : "row", alignItems: "baseline",
            paddingVertical: space.sm, paddingLeft: 17.6,
            gap: props.width <= narrowLimit ? space.xs : space.md,
            borderBottomWidth: index() + 1 === props.outline.length ? 0 : 1, borderColor: palette().border,
          }}>
            <View accessibilityElementsHidden style={{
              position: "absolute", left: 0, width: 1, backgroundColor: palette().borderStrong,
              top: index() === 0 ? outlineMarkerOffset : 0,
              ...(index() + 1 === props.outline.length ? { height: outlineMarkerOffset } : { bottom: 0 }),
            }} />
            <View accessibilityElementsHidden style={{
              position: "absolute", top: outlineMarkerOffset - 4, left: -3, width: 8, height: 8,
              borderRadius: radii.pill, borderWidth: 1,
              borderColor: row().highlight ? figurePaint().info : palette().borderStrong,
              backgroundColor: row().highlight ? figurePaint().info : figurePaint().canvas,
            }} />
            <View style={{ flex: props.width <= narrowLimit ? undefined : 0.9, minWidth: 0, gap: space.hair }}>
              <Text style={{ ...textStyle("sectionTitle"), userSelect: "text" }}>{row().title}</Text>
              <If when={row().path}>
                {path => (
                  <Text style={{ ...textStyle("mono", { color: palette().textSecondary }), userSelect: "text" }}>{path()}</Text>
                )}
              </If>
            </View>
            <Text style={{ ...textStyle("body"), flex: props.width <= narrowLimit ? undefined : 1.1, minWidth: 0,
              userSelect: "text" }}>{row().summary}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}
