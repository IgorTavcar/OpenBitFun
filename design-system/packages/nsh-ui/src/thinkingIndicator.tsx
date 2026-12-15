import { Canvas, cleanup, createAnimatedValue, effect, lifecycle, Path2D, reduceMotion } from "nsh";
import { sizeToken, token } from "./appearance";

const nodes = [[19.5, 3.75], [3.5, 10.5], [35.5, 10.5], [19.5, 19.5], [3.5, 28.5], [35.5, 28.5], [19.5, 35.25]] as const;
const branches = [[0, 1, 3, 4, 6], [0, 2, 3, 5, 6]].map(indices => indices.map(index => nodes[index]));
const length = branches[0].slice(1).reduce((sum, [x, y], index) => sum + Math.hypot(x - branches[0][index][0], y - branches[0][index][1]), 0);
const nodeLevels = [0, 1, 1, 2, 3, 3, 4];
const form = [0, 0.08, 0.155, 0.23, 0.32];
const dissolve = [0.84, 0.775, 0.71, 0.645, 0.58];
const frames = { "2xs": "size2xs", xs: "sizeXs", sm: "sizeSm", md: "sizeMd", lg: "sizeLg" } as const;
let paths: Path2D[] | undefined;
let cutouts: Path2D | undefined;

export function ThinkingIndicator(props: { active?: boolean; size?: number | keyof typeof frames; label?: string; color?: string }) {
  const time = createAnimatedValue(0);
  const playing = () => props.active !== false && !reduceMotion() && lifecycle() !== "background";
  effect(() => {
    time.set(0);
    if (!playing()) return;
    void time.keyframes([0, 1], { duration: 2200, iterations: "infinite", easing: "linear" });
    cleanup(() => { void time.stop(); });
  });
  const drawLength = time.interpolate({ inputRange: [0, 0.02, 0.43, 0.62, 0.95, 1], outputRange: [length, length, 0, 0, length, length], easing: "linear" });
  const opacity = time.interpolate({ inputRange: [0, 0.02, 0.62, 0.95, 1], outputRange: [0, 1, 1, 0, 0] });
  const nodeOpacity = nodeLevels.map(level => time.interpolate({
    inputRange: [form[level], form[level] + (level === 0 ? 0.12 : 0.15), dissolve[level], dissolve[level] + 0.16],
    outputRange: [0, 1, 1, 0], extrapolate: "clamp", easing: "linear",
  }));
  const size = () => typeof props.size === "number" ? props.size : sizeToken(`control.icon.${frames[props.size ?? "sm"]}`);
  return <Canvas role={props.label ? "image" : undefined} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}
    style={{ width: size(), height: size(), flexShrink: 0 }} draw={(ctx, extent) => {
      ctx.scale(extent.width / 42, extent.height / 42);
      ctx.translate(1.5, 1.5);
      ctx.strokeStyle = ctx.fillStyle = props.color ?? token("color.content.secondary");
      ctx.lineWidth = 2;
      ctx.lineCap = "round";
      paths ??= branches.map(points => new Path2D(points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x} ${y}`).join(" ")));
      cutouts ??= new Path2D(`M-1.5 -1.5H40.5V40.5H-1.5Z ${nodes.map(([x, y]) => `M${x - 4} ${y}a4 4 0 1 0 8 0a4 4 0 1 0-8 0Z`).join(" ")}`);
      ctx.save();
      ctx.clip(cutouts, "evenodd");
      if (playing()) {
        ctx.setLineDash([length, length]);
        ctx.lineDashOffset = drawLength;
        ctx.globalAlpha = opacity;
      }
      for (const branch of paths) ctx.stroke(branch);
      ctx.restore();
      for (const [index, [x, y]] of nodes.entries()) {
        ctx.globalAlpha = playing() ? nodeOpacity[index] : 1;
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }} />;
}
