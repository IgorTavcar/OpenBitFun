import { Canvas, cleanup, createAnimatedValue, effect, lifecycle, Path2D, reduceMotion, View } from "nsh";
import { token } from "./appearance";
import loadingMark from "./assets/loading-mark.json";

let markPath: Path2D | undefined;

export function Spinner(props: { size?: number | "xs" | "sm" | "md" | "lg"; color?: string; label?: string;
  variant?: "logo" | "bars" | "matrix" | "ring"; active?: boolean }) {
  const progress = createAnimatedValue(0);
  const spin = progress.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  const breathe = progress.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1.026, 0.974, 1.026] });
  const turn = progress.interpolate({ inputRange: [0, 0.5, 1], outputRange: ["0deg", "30deg", "60deg"] });
  const opacity = progress.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.96, 0.34, 0.96] });
  const length = () => typeof props.size === "number" ? props.size : { xs: 11, sm: 14, md: 22, lg: 28 }[props.size ?? "md"];
  const color = () => props.color ?? token("color.content.secondary");
  effect(() => {
    progress.set(0);
    if (props.active === false || reduceMotion() || lifecycle() === "background") return;
    const duration = props.variant === "ring" ? 800 : props.variant === "bars" ? 1200 : 1800;
    void progress.keyframes([0, 1], { duration, iterations: "infinite", easing: "linear" });
    cleanup(() => { void progress.stop(); });
  });
  const bars = [0, 1, 2].map(index => {
    const phase = progress.add(1 - index / 8).mod(1);
    return { alpha: phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.35, 1, 0.35] }),
      stretch: phase.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0.7, 1, 0.7] }) };
  });
  const animate = () => props.active !== false && !reduceMotion() && lifecycle() !== "background";
  return <View role={props.label ? "progressbar" : undefined} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}
    style={{ width: length(), height: length(), alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
    <If when={props.variant === "bars"} else={<If when={props.variant === "ring"} else={
      <Canvas style={{ width: length(), height: length(), opacity: animate() ? opacity : 1,
        transform: animate() ? [{ rotate: turn }, { scale: breathe }] : undefined }} draw={(ctx, size) => {
        ctx.scale(size.width / loadingMark.box[2], size.height / loadingMark.box[3]);
        ctx.fillStyle = color();
        ctx.fill(markPath ?? (markPath = new Path2D(loadingMark.nodes[0].attributes.d)), "evenodd");
      }} />
    }>
      <Canvas style={{ width: length(), height: length(), transform: [{ rotate: spin }] }}
        draw={(ctx, size) => {
          const scale = Math.min(size.height, size.width) / 24;
          ctx.scale(scale, scale);
          ctx.strokeStyle = color();
          ctx.lineWidth = 2.25;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.arc(12, 12, 8, -Math.PI / 2, Math.PI, false);
          ctx.stroke();
        }} />
    </If>}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: length() * 0.2 }}>
        <Each of={bars}>{(bar, index) => <View style={{ width: length() * 0.19, height: length() * (index() === 1 ? 0.85 : 0.55),
          backgroundColor: color(), borderRadius: 9999, opacity: animate() ? bar().alpha : 0.75,
          transform: animate() ? [{ scaleY: bar().stretch }] : undefined }} />}</Each>
      </View>
    </If>
  </View>;
}
