import { Animated, Canvas, cleanup, computed, createAnimatedValue, Easing, effect, lifecycle, Text, View, type CompositeAnimation } from "nsh";
import { formatPercent } from "../format";
import { palette, radii, space, textStyle, touchSlop } from "../theme";
import { isHeadlessMotionSync, MOTION_DURATION, motionReduced } from "./motion";
import { dismissAllTooltips, focusRingStyle, resolveTooltip } from "./primitives";

const label = "Update";

export function SidebarCapsule(props: {
  label: string;
  testID: string;
  accessibilityLabel?: string;
  tooltip?: string;
  onPress?: () => void;
  fraction?: number | null;
  announce?: boolean;
}) {
  const downloading = () => props.fraction !== undefined;
  const caption = () => textStyle("micro", { color: palette().chromeBg, tabular: downloading() });
  // CJK and Latin glyphs can measure to different heights on a native host.
  const height = () => (caption().lineHeight ?? 0) + 2 * space.hair;
  return (
    <View
      role={props.onPress ? "button" : downloading() ? "progressbar" : undefined}
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityValue={downloading() ? { text: props.accessibilityLabel } : undefined}
      accessibilityLiveRegion={props.announce ? "polite" : undefined}
      tooltip={resolveTooltip(props.tooltip, props.label)}
      hitSlop={props.onPress ? touchSlop(height(), 3) : undefined}
      hoverStyle={props.onPress ? { opacity: 0.88 } : undefined}
      activeStyle={props.onPress ? { opacity: 0.76 } : undefined}
      focusVisibleStyle={props.onPress ? focusRingStyle("chrome") : undefined}
      onPress={props.onPress ? () => {
        dismissAllTooltips();
        props.onPress?.();
      } : undefined}
      style={{
        flexShrink: 0,
        height: height(),
        paddingHorizontal: space.chip,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: radii.pill,
        borderCurve: "continuous",
        backgroundColor: palette().chromeTextMuted,
        overflow: downloading() ? "hidden" : undefined,
        cursor: props.onPress ? "pointer" : undefined,
      }}
    >
      <If when={downloading()}><WaterFill fraction={props.fraction ?? null} /></If>
      <Text style={{ ...caption(), numberOfLines: 1 }}>{props.label}</Text>
    </View>
  );
}

export function UpdateAction(props: {
  accessibilityLabel: string;
  testID: string;
  tooltip?: string;
  onPress: () => void;
}) {
  return <SidebarCapsule label={label} testID={props.testID} accessibilityLabel={props.accessibilityLabel}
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
    <SidebarCapsule testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      announce={props.restarting}
      fraction={props.restarting ? undefined : fraction()}
      label={props.restarting ? "Restarting" : formatPercent(fraction()) || label}
    />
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
      cx.fillStyle = palette().chromeText;
      cx.globalAlpha = 0.4;
      cx.fill();
    }}
  />;
}
