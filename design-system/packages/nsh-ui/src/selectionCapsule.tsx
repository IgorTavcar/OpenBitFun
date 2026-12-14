import { Animated, View, cleanup, createAnimatedValue, effect, signal, untracked,
  type CompositeAnimation, type ViewStyle } from "nsh";
import { MOTION_DURATION, MOTION_EASE_SELECTION_BEZIER, motionReduced } from "./motion";

/** Measured layout box for one tab inside a tablist container. */
export interface CapsuleFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Selection indicator shared by tabs with measured label frames.
 * Keep the animated center and width in tablist coordinates. A second click
 * can retarget them in flight without jumping to the previous destination.
 * Wrapped tabs change rows only while invisible. Reflow snaps into place.
 */
export interface SelectionCapsuleProps {
  value: () => string;
  frames: () => Record<string, CapsuleFrame>;
  style: () => ViewStyle;
  mode?: "pill" | "underline";
  compact?: boolean;
  instantMotion?: boolean;
  testID?: string;
}

const CAPSULE_SPRING_UNIT_PX = 200;

export function SelectionCapsule(props: SelectionCapsuleProps) {
  const mode = () => props.mode ?? "pill";
  const displayedBox = signal<CapsuleFrame | null>(null);
  // Store center and width in 200px units so NSH's fixed 0.001 rest threshold
  // corresponds to 0.2px / 0.2px/s instead of spinning ~50 invisible frames chasing 0.001px.
  const center = createAnimatedValue(0);
  const width = createAnimatedValue(1 / CAPSULE_SPRING_UNIT_PX);
  const opacity = createAnimatedValue(1);
  const midpoint = (box: CapsuleFrame) => box.x + box.width / 2;
  let committedValue: string | null = null;
  let destination: CapsuleFrame | null = null;
  let activeAnim: CompositeAnimation | null = null;

  const stopFlight = () => {
    const previous = activeAnim;
    activeAnim = null;
    previous?.stop();
  };
  cleanup(stopFlight);

  const springTo = (x: number, w: number, alpha: number, done?: () => void) => {
    const springConfig = props.compact
      ? { stiffness: 1000, damping: 60, mass: 1 }
      : { stiffness: 1400, damping: 72, mass: 1 };
    const animation = Animated.parallel([
      Animated.spring(center, { ...springConfig, toValue: x / CAPSULE_SPRING_UNIT_PX }),
      Animated.spring(width, { ...springConfig, toValue: w / CAPSULE_SPRING_UNIT_PX }),
      Animated.timing(opacity, {
        duration: MOTION_DURATION.fast,
        easing: MOTION_EASE_SELECTION_BEZIER,
        toValue: alpha,
      }),
    ]);
    activeAnim = animation;
    void animation.start(({ finished }) => {
      if (activeAnim !== animation) return;
      activeAnim = null;
      if (finished) done?.();
    });
  };

  const moveTo = (x: number, w: number, alpha: number, duration: number, done?: () => void) => {
    const config = { duration, easing: MOTION_EASE_SELECTION_BEZIER };
    const animation = Animated.parallel([
      Animated.timing(center, { ...config, toValue: x / CAPSULE_SPRING_UNIT_PX }),
      Animated.timing(width, { ...config, toValue: w / CAPSULE_SPRING_UNIT_PX }),
      Animated.timing(opacity, { ...config, toValue: alpha }),
    ]);
    activeAnim = animation;
    void animation.start(({ finished }) => {
      if (activeAnim !== animation) return;
      activeAnim = null;
      if (finished) done?.();
    });
  };

  effect(() => {
    const nextValue = props.value();
    if (!nextValue) {
      stopFlight();
      committedValue = null;
      destination = null;
      displayedBox.set(null);
      return;
    }
    const target = props.frames()[nextValue];
    if (!target || target.width <= 0 || target.height <= 0) return;

    const from = untracked(displayedBox);
    const sameSelection = committedValue === nextValue;
    const instant = motionReduced() || props.instantMotion;
    // Layout events from unrelated tabs must not interrupt the active transition.
    if (!instant && sameSelection && destination &&
        destination.x === target.x && destination.y === target.y &&
        destination.width === target.width && destination.height === target.height) return;

    stopFlight();
    committedValue = nextValue;
    destination = target;
    const x = midpoint(target);
    if (!from || sameSelection || instant) {
      center.set(x / CAPSULE_SPRING_UNIT_PX);
      width.set(target.width / CAPSULE_SPRING_UNIT_PX);
      opacity.set(1);
      displayedBox.set(target);
      return;
    }

    if (Math.abs(from.y - target.y) <= 4) {
      displayedBox.set(target);
      springTo(x, target.width, 1);
      return;
    }

    const shift = target.y > from.y ? 8 : -8;
    moveTo(midpoint(from) + shift, from.width, 0, MOTION_DURATION.instant, () => {
      center.set((x - shift) / CAPSULE_SPRING_UNIT_PX);
      width.set(target.width / CAPSULE_SPRING_UNIT_PX);
      displayedBox.set(target);
      springTo(x, target.width, 1);
    });
  });

  return (
    <If when={displayedBox()}>
      {box => (
        <View
          testID={props.testID}
          focusable={false}
          accessibilityElementsHidden
          style={[
            {
              pointerEvents: "none",
              position: "absolute",
              left: box().x,
              width: box().width,
              ...(mode() === "underline" ? { bottom: -1, height: 2 } : { top: box().y, height: box().height }),
              opacity,
              transform: [
                { translateX: center.mul(CAPSULE_SPRING_UNIT_PX).sub(midpoint(box())) },
                { scaleX: width.div(box().width / CAPSULE_SPRING_UNIT_PX) },
              ],
            },
            props.style(),
          ]}
        />
      )}
    </If>
  );
}
