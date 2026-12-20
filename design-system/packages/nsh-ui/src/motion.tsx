import {
  Animated, View, cleanup, createAnimatedValue, effect, platform, reduceMotion, signal, untracked,
  type Align, type AnimatedNode, type CompositeAnimation,
  type Placement, type Signal, type ViewRef, type ViewStyle,
} from "nsh";
import { sizeToken } from "./appearance";

/** Layout, native animations and paint transitions use the same time scale. */
export const MOTION_LINEAR = "linear" as const;

/** Duration (ms) for calm opacity-only transitions under OS Reduce Motion. */
export const REDUCED_MOTION_FADE_MS = 75;

/**
 * Mouse-wheel line height (in points) for desktop `<Scroll>` and `<List>` views
 * so desktop native wheel travel matches Chromium / WebUI instead of NSH's
 * smaller platform defaults (10 pt on macOS, 16 pt on Windows, viewport-scaled
 * on Linux). Windows multiplies this by the OS scroll-lines setting
 * (`SPI_GETWHEELSCROLLLINES`, default 3 -> ~99 pt/notch); trackpad pixel
 * gestures and Web/mobile hosts ignore it.
 */
export function desktopWheelLineHeight(targetOs: string = platform.os): number {
  return targetOs === "windows" ? 33 : targetOs === "linux" ? 53 : 40;
}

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
  instant: 40,
  fast: 70,
  reducedFade: REDUCED_MOTION_FADE_MS,
  popover: 100,
  menuIn: 80,
  menuInMobile: 95,
  menuOut: 55,
  drawerOut: 90,
  base: 100,
  contentSwap: 100,
  drawerIn: 120,
  sheetInDesktop: 100,
  sheetOutDesktop: 70,
  sheetInMobile: 140,
  sheetOutMobile: 95,
  capsuleDesktop: 90,
  capsuleMobile: 105,
  lightboxDesktop: 140,
  lightboxMobile: 210,
  lightboxOut: 95,
  toast: 110,
  slow: 180,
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
): PaintTransitionStyle {
  return {
    transitionProperty: "background-color, border-color, color, opacity",
    transitionDuration: Math.max(0, ms),
    transitionTimingFunction: MOTION_LINEAR,
  };
}

/**
 * GPU-friendly transition style for discrete pressable controls (`Button`,
 * `IconButton`, `PillChip`, `SegmentedTabs`, etc.) pairing color/opacity fades
 * with tactile `transform` press response (drops `transform` under Reduce Motion).
 */
export function pressTransition(
  ms: number = MOTION_DURATION.fast,
): PaintTransitionStyle {
  if (motionReduced()) {
    return paintTransition(Math.min(ms, REDUCED_MOTION_FADE_MS));
  }
  return {
    transitionProperty: "transform, background-color, border-color, color, opacity",
    transitionDuration: Math.max(0, ms),
    transitionTimingFunction: MOTION_LINEAR,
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
    const fade = Animated.timing(fadeValue(), {
      toValue: opening ? 1 : 0,
      duration: reduced ? REDUCED_MOTION_FADE_MS : opening ? enterMs : exitMs,
      easing: MOTION_LINEAR,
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
          duration: MOTION_DURATION.instant,
          easing: MOTION_LINEAR,
        });
        void activeFade.start();
      }
      return;
    }

    if (!hadVisible || instant) {
      activeMove?.stop();
      activeFade?.stop();
      pillY.set(rect.y);
      pillHeight.set(rect.height);
      pillOpacity.set(1);
      hadVisible = true;
      return;
    }

    activeMove?.stop();
    activeMove = Animated.timing(pillY, {
      toValue: rect.y,
      duration: MOTION_DURATION.fast,
      easing: MOTION_LINEAR,
    });
    void activeMove.start();

    if (untracked(pillHeight) !== rect.height) {
      pillRef()?.animateLayout({ type: "linear", duration: MOTION_DURATION.fast });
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
        transform: [{ translateY: pillY }],
        pointerEvents: "none",
        ...paintTransition(MOTION_DURATION.menuOut),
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
