import { Animated, Canvas, cleanup, computed, createAnimatedValue, Easing, effect, lifecycle, Text, View, type CompositeAnimation } from "nsh";
import { formatPercent } from "../format";
import { controlHeight, palette, radii, space, textStyle } from "../theme";
import { isHeadlessMotionSync, MOTION_DURATION, motionReduced } from "./motion";
import { Button } from "./primitives";

const label = "Update";
const capsuleSize = { minWidth: space.xl * 2, flexShrink: 0 } as const;

export function UpdateAction(props: {
  accessibilityLabel: string;
  testID: string;
  tooltip?: string;
  onPress: () => void;
}) {
  return <Button label={label} size="xs" variant="primary" surface="chrome" pill
    style={capsuleSize} testID={props.testID} accessibilityLabel={props.accessibilityLabel}
    tooltip={props.tooltip} onPress={props.onPress} />;
}

export function UpdateProgress(props: {
  fraction?: number | null;
  restarting?: boolean;
  accessibilityLabel: string;
  testID: string;
}) {
  const fraction = () => {
    const value = props.fraction;
    return value != null && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
  };
  return (
    <View role={props.restarting ? undefined : "progressbar"} testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityValue={props.restarting ? undefined : { text: props.accessibilityLabel }}
      accessibilityLiveRegion={props.restarting ? "polite" : undefined}
      style={{
        ...capsuleSize, minHeight: controlHeight.xs, paddingHorizontal: space.sm,
        alignItems: "center", justifyContent: "center", overflow: "hidden",
        borderRadius: radii.pill, borderCurve: "continuous",
        backgroundColor: palette().actionPrimaryBg,
      }}
    >
      <If when={!props.restarting}><WaterFill fraction={fraction()} /></If>
      <Text style={textStyle("micro", { color: palette().actionPrimaryFg, tabular: true })}>
        {props.restarting ? "Restarting" : formatPercent(fraction()) || label}
      </Text>
    </View>
  );
}

function WaterFill(props: { fraction: number | null }) {
  const phase = createAnimatedValue(0);
  const fill = () => props.fraction ?? 0.06;
  const level = createAnimatedValue(fill());
  const animate = computed(() => lifecycle() !== "background" && !isHeadlessMotionSync() && !motionReduced());
  const moveWave = computed(() => animate() && props.fraction !== 1);
  let loop: CompositeAnimation | undefined;
  effect(() => {
    loop?.stop();
    loop = undefined;
    phase.set(0);
    if (moveWave()) {
      loop = Animated.loop(Animated.timing(phase, {
        toValue: 1, duration: MOTION_DURATION.loop * 2, easing: Easing.linear,
      }));
      void loop.start();
    }
  });
  effect(() => {
    const next = fill();
    if (animate()) void level.timing(next, { duration: MOTION_DURATION.base, easing: "linear" });
    else level.set(next);
  });
  cleanup(() => {
    loop?.stop();
    void level.stop();
  });
  return <Canvas style={{ position: "absolute", left: 0, top: 0, width: "100%", height: "100%", pointerEvents: "none" }}
    draw={(cx, { width, height }) => {
      // Repeat the 1.0.x crest and trough twice, so each loop joins at the same phase.
      const half = width / 2;
      const crest = -space.hair * 2;
      cx.translate(phase.mul(-width), level.mul(-height + crest).add(height));
      cx.beginPath();
      cx.moveTo(0, 0);
      for (const x of [0, width]) {
        cx.bezierCurveTo(x + half / 3, crest, x + 2 * half / 3, crest, x + half, 0);
        cx.bezierCurveTo(x + half + half / 3, -crest, x + half + 2 * half / 3, -crest, x + width, 0);
      }
      cx.lineTo(2 * width, height + space.hair);
      cx.lineTo(0, height + space.hair);
      cx.closePath();
      cx.fillStyle = palette().actionPrimaryFg;
      cx.globalAlpha = 0.32;
      cx.fill();
    }}
  />;
}
