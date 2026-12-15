import {
  Animated, View, cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked,
  type Align, type AnimatedNode, type CompositeAnimation, type Easing as EasingType,
  type Placement, type Signal, type ViewRef, type ViewStyle,
} from "nsh";
import { sizeToken } from "./appearance";

/** Standard strong ease-out cubic-bezier tuple for NSH `createMotion` / `Animated`. */
export const MOTION_EASE_STANDARD_BEZIER: [number, number, number, number] = [0.23, 1, 0.32, 1];

/** A gentler first frame keeps the selected tab legible during reversals. */
export const MOTION_EASE_SELECTION_BEZIER: [number, number, number, number] = [0.25, 0.58, 0.34, 1];

/** Smooth symmetrical cubic-bezier tuple for on-screen moves & morphs. */
export const MOTION_EASE_SMOOTH_BEZIER: [number, number, number, number] = [0.77, 0, 0.175, 1];

/** iOS-style drawer / sheet deceleration tuple. */
export const MOTION_EASE_DRAWER_BEZIER: [number, number, number, number] = [0.32, 0.72, 0, 1];

/** Standard decelerating ease-out curve (`--ease-standard`). */
export const MOTION_EASE_STANDARD = "cubic-bezier(0.23, 1, 0.32, 1)" as const;

/** Smooth symmetrical curve for folds, accordions, and on-screen morphs (`--ease-smooth`). */
export const MOTION_EASE_SMOOTH = "cubic-bezier(0.77, 0, 0.175, 1)" as const;

/** iOS-like sheet / drawer deceleration curve (`--ease-drawer`). */
export const MOTION_EASE_DRAWER = "cubic-bezier(0.32, 0.72, 0, 1)" as const;

/** Crisp decelerating exit curve (never `ease-in`; pairs with shorter exit durations). */
export const MOTION_EASE_EXIT = "cubic-bezier(0.23, 1, 0.32, 1)" as const;

/** Duration (ms) for calm opacity-only transitions under OS Reduce Motion. */
export const REDUCED_MOTION_FADE_MS = 150;

/**
 * Reactive system Reduce Motion flag. When enabled, all motion helpers strip
 * spatial displacement and scaling, keeping state clarity via a calm ~150ms
 * opacity fade instead of abrupt cuts.
 */
export function motionReduced(): boolean {
  return reduceMotion();
}

/** Shared duration scale in milliseconds across desktop and mobile surfaces. */
export const MOTION_DURATION = {
  instant: 80,
  fast: 140,
  reducedFade: REDUCED_MOTION_FADE_MS,
  popover: 200,
  menuIn: 160,
  menuInMobile: 190,
  menuOut: 110,
  drawerOut: 180,
  base: 200,
  contentSwap: 200,
  drawerIn: 240,
  sheetInDesktop: 200,
  sheetOutDesktop: 140,
  sheetInMobile: 280,
  sheetOutMobile: 190,
  capsuleDesktop: 180,
  capsuleMobile: 210,
  lightboxDesktop: 280,
  lightboxMobile: 420,
  lightboxOut: 190,
  toast: 220,
  slow: 360,
  loop: 680,
} as const;

export type PaintTransitionStyle = Pick<
  ViewStyle,
  "transitionProperty" | "transitionDuration" | "transitionTimingFunction"
>;

/**
 * Paint-only transition style for sweeping rows, inputs, and non-scaling surfaces.
 * Intentionally excludes `box-shadow` (avoids per-frame shadow repaints).
 */
export function paintTransition(
  ms: number = MOTION_DURATION.fast,
  easing: ViewStyle["transitionTimingFunction"] = MOTION_EASE_STANDARD,
): PaintTransitionStyle {
  return {
    transitionProperty: "background-color, border-color, color, opacity",
    transitionDuration: Math.max(0, ms),
    transitionTimingFunction: easing,
  };
}

/**
 * GPU-friendly transition style for discrete pressable controls (`Button`,
 * `IconButton`, `PillChip`, `SegmentedTabs`, etc.) pairing color/opacity fades
 * with tactile `transform` press response (drops `transform` under Reduce Motion).
 */
export function pressTransition(
  ms: number = MOTION_DURATION.fast,
  easing: ViewStyle["transitionTimingFunction"] = MOTION_EASE_STANDARD,
): PaintTransitionStyle {
  if (motionReduced()) {
    return paintTransition(Math.min(ms, REDUCED_MOTION_FADE_MS), easing);
  }
  return {
    transitionProperty: "transform, background-color, border-color, color, opacity",
    transitionDuration: Math.max(0, ms),
    transitionTimingFunction: easing,
  };
}

/**
 * Tactile `:active` press style (`scale(0.97)` by default).
 * Under Reduce Motion, preserves color/paint feedback without scaling.
 */
export function tactileActiveStyle(scale = 0.97, extra?: ViewStyle): ViewStyle {
  if (motionReduced()) return extra ? { ...extra } : {};
  return { transform: [{ scale }], ...extra };
}

/** Keeps an in-tree popup mounted until its native opacity/progress animation finishes. */
export function createPopupFade(
  isOpen: () => boolean,
  enterDuration: number | (() => number) = MOTION_DURATION.base,
  exitDuration: number | (() => number) = MOTION_DURATION.fast,
  easing: EasingType = MOTION_EASE_STANDARD_BEZIER,
) {
  const present = signal(false);
  // Closed row menus should not allocate a native animation node until first use.
  let opacity: ReturnType<typeof createAnimatedValue> | undefined;
  const fadeValue = () => opacity ??= createAnimatedValue(0);
  effect(() => {
    const opening = isOpen();
    if (opening) present.set(true);
    else if (!untracked(present)) return;
    const reduced = motionReduced();
    const enterMs = typeof enterDuration === "function" ? enterDuration() : enterDuration;
    const exitMs = typeof exitDuration === "function" ? exitDuration() : exitDuration;
    const fade = reduced
      ? Animated.timing(fadeValue(), {
          toValue: opening ? 1 : 0,
          duration: REDUCED_MOTION_FADE_MS,
          easing: MOTION_EASE_STANDARD_BEZIER,
        })
      : !opening || enterMs === 0 || exitMs === 0
        ? Animated.timing(fadeValue(), {
            toValue: opening ? 1 : 0,
            duration: opening ? enterMs : exitMs,
            easing,
          })
        : Animated.spring(fadeValue(), {
            toValue: 1,
            stiffness: 1600,
            damping: 76,
            mass: 1,
          });
    void fade.start(({ finished }) => {
      if (finished && !opening && !isOpen()) present.set(false);
    });
    return () => fade.stop();
  });
  return { present, get opacity() { return fadeValue(); } };
}

/**
 * Trigger-anchored menu/select transform derived from a single `0 -> 1 -> 0`
 * popup progress value so opening and closing trace the exact same corner path
 * and stay 100% interruptible mid-flight. Returns `undefined` under Reduce Motion.
 */
export function popupMenuTransform(
  progress: AnimatedNode | null | undefined,
  placement: Placement = "bottom",
): ViewStyle["transform"] | undefined {
  if (!progress || motionReduced()) return undefined;
  const scale = progress.interpolate({ inputRange: [0, 1], outputRange: [0.97, 1] });
  if (placement === "top") {
    return [
      { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [4, 0] }) },
      { scale },
    ];
  }
  if (placement === "left") {
    return [
      { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [4, 0] }) },
      { scale },
    ];
  }
  if (placement === "right") {
    return [
      { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [-4, 0] }) },
      { scale },
    ];
  }
  return [
    { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [-4, 0] }) },
    { scale },
  ];
}

/**
 * Shared gliding row highlight pill behind menu / select items.
 * Tracks hover and keyboard focus via GPU `translateY` (`ease-out`) so the
 * highlight glides fluidly between rows instead of snapping row-by-row.
 */
const ROW_SPRING_UNIT_PX = 200;

/** A layout event only invalidates the highlight when its own row moves.
 * Grouped rows report the wrapper and the press target in separate events. */
export function createRowMetrics() {
  type Metric = { wrapY: number; itemY: number; height: number };
  const rows = new Map<string, Signal<Metric>>();
  function entry(key: string) {
    let metric = rows.get(key);
    if (!metric) {
      metric = signal({ wrapY: 0, itemY: 0, height: 0 });
      rows.set(key, metric);
    }
    return metric;
  }
  function update(key: string, patch: Partial<Metric>) {
    entry(key).update(prev => {
      const next = { ...prev, ...patch };
      return prev.wrapY === next.wrapY && prev.itemY === next.itemY && prev.height === next.height ? prev : next;
    });
  }
  return {
    update,
    set: (key: string, y: number, height: number) => update(key, { itemY: y, height }),
    clear: () => rows.clear(),
    rect(key: string | null) {
      if (key === null) return null;
      const { wrapY, itemY, height } = entry(key)();
      return height > 0 ? { y: wrapY + itemY, height } : null;
    },
  };
}

export function SlidingRowHighlight(props: {
  activeRect: () => { y: number; height: number } | null;
  backgroundColor: () => string;
  radius?: number;
  instant?: boolean;
}) {
  // Store Y in 200px units so NSH's fixed 0.001 rest threshold lands at 0.2px
  // instead of burning ~60 invisible frames chasing 0.001px on every hover move.
  const pillY = createAnimatedValue(0);
  const pillOpacity = createAnimatedValue(0);
  const pillHeight = signal(0);
  const pillRef = signal<ViewRef | null>(null);
  let hadVisible = false;
  let activeMove: CompositeAnimation | null = null;
  let activeFade: CompositeAnimation | null = null;

  cleanup(() => {
    activeMove?.stop();
    activeFade?.stop();
  });

  effect(() => {
    const rect = props.activeRect();
    const instant = motionReduced() || props.instant;
    if (!rect || rect.height <= 0) {
      hadVisible = false;
      activeFade?.stop();
      if (instant) {
        pillOpacity.set(0);
      } else {
        activeFade = Animated.timing(pillOpacity, {
          toValue: 0,
          duration: 80,
          easing: MOTION_EASE_STANDARD_BEZIER,
        });
        void activeFade.start();
      }
      return;
    }

    if (!hadVisible || instant) {
      activeMove?.stop();
      activeFade?.stop();
      pillY.set(rect.y / ROW_SPRING_UNIT_PX);
      pillHeight.set(rect.height);
      pillOpacity.set(1);
      hadVisible = true;
      return;
    }

    activeMove?.stop();
    activeMove = Animated.spring(pillY, {
      toValue: rect.y / ROW_SPRING_UNIT_PX,
      stiffness: 2000,
      damping: 86,
      mass: 1,
    });
    void activeMove.start();

    if (untracked(pillHeight) !== rect.height) {
      pillRef()?.animateLayout({
        type: "spring",
        stiffness: 2000,
        damping: 86,
      });
      pillHeight.set(rect.height);
    }

    activeFade?.stop();
    pillOpacity.set(1);
  });

  return (
    <View
      ref={el => pillRef.set(el)}
      focusable={false}
      accessibilityElementsHidden
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        height: pillHeight(),
        borderRadius: props.radius ?? sizeToken("radius.sm"),
        borderCurve: "continuous",
        backgroundColor: props.backgroundColor(),
        opacity: pillOpacity,
        transform: [{ translateY: pillY.mul(ROW_SPRING_UNIT_PX) }],
        pointerEvents: "none",
        ...paintTransition(115),
      }}
    />
  );
}

/**
 * Resolves the trigger-anchored CSS `transformOrigin` for a popover or menu
 * based on its effective `<Overlay>` `placement` and `align`.
 */
export function popoverOrigin(
  placement: Placement = "bottom",
  align: Align = "start",
): string {
  if (placement === "top") {
    if (align === "end") return "bottom right";
    if (align === "center") return "bottom center";
    return "bottom left";
  }
  if (placement === "left") {
    if (align === "end") return "right bottom";
    if (align === "start") return "right top";
    return "right center";
  }
  if (placement === "right") {
    if (align === "end") return "left bottom";
    if (align === "start") return "left top";
    return "left center";
  }
  if (align === "end") return "top right";
  if (align === "center") return "top center";
  return "top left";
}
