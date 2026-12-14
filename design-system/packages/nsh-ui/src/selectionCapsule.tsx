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

export function SelectionCapsule(props: SelectionCapsuleProps) {
  const mode = () => props.mode ?? "pill";
  const displayedBox = signal<CapsuleFrame | null>(null);
  const center = createAnimatedValue(0);
  const width = createAnimatedValue(1);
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
      ? { stiffness: 380, damping: 38, mass: 1 }
      : { stiffness: 460, damping: 42, mass: 1 };
    const animation = Animated.parallel([
      Animated.spring(center, { ...springConfig, toValue: x }),
      Animated.spring(width, { ...springConfig, toValue: w }),
      Animated.spring(opacity, { ...springConfig, toValue: alpha }),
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
      Animated.timing(center, { ...config, toValue: x }),
      Animated.timing(width, { ...config, toValue: w }),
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
      center.set(x);
      width.set(target.width);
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
      center.set(x - shift);
      width.set(target.width);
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
              transform: [{ translateX: center.sub(midpoint(box())) }, { scaleX: width.div(box().width) }],
            },
            props.style(),
          ]}
        />
      )}
    </If>
  );
}
