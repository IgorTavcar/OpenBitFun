import {
  Animated, PanResponder, cleanup, createAnimatedValue, effect, signal, untracked,
  type AnimatedNode, type CompositeAnimation, type ViewStyle,
} from "nsh";
import {
  MOTION_DURATION, MOTION_LINEAR, REDUCED_MOTION_FADE_MS, motionReduced,
} from "./motion";

export type SheetEdge = "bottom" | "left" | "right" | "center";

export interface SheetMotionOptions {
  open: () => boolean;
  edge: () => SheetEdge;
  /** Full slide distance in px (sheet height for bottom, drawer width for left/right). */
  extent: () => number;
  /** Keep mounted during exit animation even in headless test host (for in-tree overlays). */
  animateHeadlessExit?: boolean;
  compact?: () => boolean;
  instant?: () => boolean;
  /** Return false to keep the sheet open (e.g. unsaved form). */
  canDismiss?: () => boolean;
  onDismiss?: () => void;
}

/** One native progress value drives both the sheet position and backdrop. */
export function createSheetMotion(options: SheetMotionOptions) {
  const present = signal(untracked(options.open));
  const progress = createAnimatedValue(0);
  let activeAnim: CompositeAnimation | null = null;
  let dragging = false;

  const stopAnim = () => {
    const previous = activeAnim;
    activeAnim = null;
    previous?.stop();
  };
  cleanup(stopAnim);

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    progress.flattenOffset();
  };

  const moveTo = (target: 0 | 1, onDone?: (finished: boolean) => void) => {
    stopAnim();
    const centered = untracked(options.edge) === "center";
    const compact = options.compact?.();
    const duration = centered
      ? target ? MOTION_DURATION.sheetInDesktop : MOTION_DURATION.sheetOutDesktop
      : compact
        ? target ? MOTION_DURATION.sheetInMobile : MOTION_DURATION.sheetOutMobile
        : target ? MOTION_DURATION.drawerIn : MOTION_DURATION.drawerOut;
    const animation = Animated.timing(progress, {
      toValue: target,
      duration: motionReduced() ? REDUCED_MOTION_FADE_MS : duration,
      easing: MOTION_LINEAR,
    });
    activeAnim = animation;
    void animation.start(({ finished }) => {
      if (animation !== activeAnim) return;
      activeAnim = null;
      onDone?.(finished);
    });
  };

  effect(() => {
    const isOpen = options.open();
    if (isOpen) {
      if (!untracked(present)) {
        stopAnim();
        progress.set(0);
        present.set(true);
      }
      if (dragging) return;
      if (options.instant?.()) {
        stopAnim();
        progress.set(1);
        return;
      }
      moveTo(1);
      return;
    }

    if (!untracked(present)) return;
    endDrag();
    if (options.instant?.() && !options.animateHeadlessExit) {
      stopAnim();
      progress.set(0);
      present.set(false);
      return;
    }

    moveTo(0, finished => {
      if (finished && !options.open()) present.set(false);
    });
  });

  const restoreOpen = () => {
    stopAnim();
    if (motionReduced() || options.instant?.()) {
      progress.set(1);
      return;
    }
    moveTo(1);
  };

  const panResponder = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_event, state) => {
      if (!options.open() || !options.onDismiss) return false;
      const edge = options.edge();
      if (edge === "center") return false;
      if (edge === "bottom") return state.dy > 8 && Math.abs(state.dy) > Math.abs(state.dx) * 1.2;
      if (edge === "left") return state.dx < -8 && Math.abs(state.dx) > Math.abs(state.dy) * 1.2;
      return state.dx > 8 && Math.abs(state.dx) > Math.abs(state.dy) * 1.2;
    },
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => {
      stopAnim();
      // Keep the exact presentation value on the UI thread, even when a
      // finger takes over during an animation.
      progress.extractOffset();
      dragging = true;
    },
    onPanResponderMove: (_event, state) => {
      if (!dragging) return;
      const edge = options.edge();
      const span = Math.max(180, options.extent());
      const rawDelta = edge === "bottom" ? state.dy : edge === "left" ? -state.dx : state.dx;
      progress.set(-Math.max(0, Math.min(1, rawDelta / span)));
    },
    onPanResponderRelease: (_event, state) => {
      if (!dragging) return;
      endDrag();
      const edge = options.edge();
      const span = Math.max(180, options.extent());
      const rawDelta = edge === "bottom" ? state.dy : edge === "left" ? -state.dx : state.dx;
      const velocity = edge === "bottom" ? state.vy : edge === "left" ? -state.vx : state.vx;
      const allowed = options.canDismiss ? options.canDismiss() : true;
      if (allowed && (rawDelta > span * 0.32 || velocity > 480)) {
        options.onDismiss?.();
        // A guarded form can decline dismissal.
        if (!options.open()) return;
      }
      restoreOpen();
    },
    onPanResponderTerminate: () => {
      if (!dragging) return;
      endDrag();
      if (options.open()) restoreOpen();
    },
  });

  const backdropOpacity = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 1],
    extrapolate: "clamp",
  });

  const surfaceTransform = (): ViewStyle["transform"] | undefined => {
    if (motionReduced()) return undefined;
    const edge = options.edge();
    const span = Math.max(180, options.extent());
    if (edge === "bottom") {
      return [{ translateY: progress.interpolate({ inputRange: [0, 1], extrapolate: "clamp", outputRange: [span, 0] }) }];
    }
    if (edge === "left") {
      return [{ translateX: progress.interpolate({ inputRange: [0, 1], extrapolate: "clamp", outputRange: [-span, 0] }) }];
    }
    if (edge === "right") {
      return [{ translateX: progress.interpolate({ inputRange: [0, 1], extrapolate: "clamp", outputRange: [span, 0] }) }];
    }
    return [
      { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) },
      { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.975, 1] }) },
    ];
  };

  const surfaceOpacity = (): number | AnimatedNode => {
    if (motionReduced() || options.edge() === "center") {
      return progress.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolate: "clamp" });
    }
    // Edge sheets & drawers remain solid and opaque while sliding from off-screen.
    return 1;
  };

  return {
    present,
    progress,
    backdropOpacity,
    surfaceTransform,
    surfaceOpacity,
    panHandlers: panResponder.panHandlers,
  };
}
