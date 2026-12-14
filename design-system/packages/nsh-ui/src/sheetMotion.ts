import {
  Animated, PanResponder, cleanup, createAnimatedValue, effect, signal, untracked,
  type AnimatedNode, type CompositeAnimation, type ViewStyle,
} from "nsh";
import {
  MOTION_DURATION, MOTION_EASE_DRAWER_BEZIER, MOTION_EASE_STANDARD_BEZIER, REDUCED_MOTION_FADE_MS, motionReduced,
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
  /** Return false to rubber-band and snap back instead of dismissing (e.g. unsaved form). */
  canDismiss?: () => boolean;
  onDismiss?: () => void;
}

/**
 * Apple UIScrollView asymptotic hyperbolic rubber-band resistance for over-drag:
 * soft initial give, continuous deceleration, never hits a hard linear clamp.
 */
function rubberBandProgress(overPx: number, span: number): number {
  if (overPx <= 0 || span <= 0) return 0;
  return (1 - 1 / ((overPx * 0.55) / span + 1)) * 0.14;
}

/**
 * Interruptible presence + 1:1 velocity-aware drag-to-dismiss engine shared by
 * phone bottom sheets (`ModalDialog`), side drawers (`CompactDrawer`,
 * `OverlaySidebarDrawer`, `AuxPaneSheet`), and desktop centered dialogs.
 *
 * One `AnimatedValue` (`progress: 0..1`) drives surface travel AND backdrop dim
 * in lockstep using NSH's analytical UI-thread spring physics so reversing
 * mid-close or flinging to dismiss preserves exact velocity without jumps.
 */
export function createSheetMotion(options: SheetMotionOptions) {
  const present = signal(untracked(options.open));
  const progress = createAnimatedValue(0);
  let activeAnim: CompositeAnimation | null = null;
  let dragging = false;
  let pendingDismissVelocity = 0;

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

  const runSpringOrReduced = (
    target: 0 | 1,
    edge: SheetEdge,
    velocity = 0,
    onDone?: (finished: boolean) => void,
  ) => {
    stopAnim();
    const compact = Boolean(options.compact?.());
    const animation = motionReduced()
      ? Animated.timing(progress, {
          toValue: target,
          duration: REDUCED_MOTION_FADE_MS,
          easing: MOTION_EASE_STANDARD_BEZIER,
        })
      : target === 0 && velocity === 0
        // Non-gesture dismissal unmounts cleanly at deterministic ease-out speed
        // instead of keeping an invisible sheet mounted through a spring's sub-0.001 tail.
        ? Animated.timing(progress, {
            toValue: 0,
            duration:
              edge === "center"
                ? MOTION_DURATION.sheetOutDesktop
                : compact
                  ? MOTION_DURATION.sheetOutMobile
                  : MOTION_DURATION.drawerOut,
            easing: MOTION_EASE_DRAWER_BEZIER,
          })
        : Animated.spring(progress, {
            toValue: target,
            stiffness:
              target === 1
                ? edge === "center"
                  ? (compact ? 640 : 760)
                  : (compact ? 540 : 620)
                : 820,
            damping:
              target === 1
                ? edge === "center"
                  ? (compact ? 47 : 52)
                  : (compact ? 43 : 46)
                : 55,
            mass: 1,
            ...(velocity !== 0 ? { velocity } : undefined),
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
      pendingDismissVelocity = 0;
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
      runSpringOrReduced(1, untracked(options.edge));
      return;
    }

    if (!untracked(present)) return;
    endDrag();
    const dismissVelocity = pendingDismissVelocity;
    pendingDismissVelocity = 0;
    if (options.instant?.() && !options.animateHeadlessExit) {
      stopAnim();
      progress.set(0);
      present.set(false);
      return;
    }

    runSpringOrReduced(0, untracked(options.edge), dismissVelocity, finished => {
      if (finished && !options.open()) present.set(false);
    });
  });

  const restoreOpen = (velocity: number) => {
    stopAnim();
    if (motionReduced() || options.instant?.()) {
      progress.set(1);
      return;
    }
    activeAnim = Animated.spring(progress, { toValue: 1, stiffness: 420, damping: 38, mass: 1, velocity });
    void activeAnim.start();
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
      // finger takes over before the entrance or a spring has settled.
      progress.extractOffset();
      dragging = true;
    },
    onPanResponderMove: (_event, state) => {
      if (!dragging) return;
      const edge = options.edge();
      const span = Math.max(180, options.extent());
      const rawDelta = edge === "bottom" ? state.dy : edge === "left" ? -state.dx : state.dx;
      progress.set(rawDelta >= 0
        ? -Math.min(1, rawDelta / span)
        : rubberBandProgress(-rawDelta, span));
    },
    onPanResponderRelease: (_event, state) => {
      if (!dragging) return;
      endDrag();
      const edge = options.edge();
      const span = Math.max(180, options.extent());
      const rawDelta = edge === "bottom" ? state.dy : edge === "left" ? -state.dx : state.dx;
      const velocity = edge === "bottom" ? state.vy : edge === "left" ? -state.vx : state.vx;
      const allowed = options.canDismiss ? options.canDismiss() : true;
      // Kinematic deceleration projection so decisive flicks commit naturally with handoff velocity.
      const projectedDelta = rawDelta + velocity * 0.18;
      if (allowed && (rawDelta > span * 0.32 || velocity > 480 || (rawDelta > 24 && projectedDelta > span * 0.45))) {
        pendingDismissVelocity = Math.max(-8, Math.min(0, -velocity / span));
        options.onDismiss?.();
        // A guarded form can decline dismissal.
        if (!options.open()) return;
        pendingDismissVelocity = 0;
      }
      restoreOpen(Math.max(-4, Math.min(4, -velocity / span)));
    },
    onPanResponderTerminate: () => {
      if (!dragging) return;
      endDrag();
      if (options.open()) restoreOpen(0);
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
      return [{ translateY: progress.interpolate({ inputRange: [0, 1, 1.14], extrapolate: "clamp", outputRange: [span, 0, -span * 0.14] }) }];
    }
    if (edge === "left") {
      return [{ translateX: progress.interpolate({ inputRange: [0, 1, 1.14], extrapolate: "clamp", outputRange: [-span, 0, span * 0.14] }) }];
    }
    if (edge === "right") {
      return [{ translateX: progress.interpolate({ inputRange: [0, 1, 1.14], extrapolate: "clamp", outputRange: [span, 0, -span * 0.14] }) }];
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
