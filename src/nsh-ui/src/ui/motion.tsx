// Motion, layout transition, and spinner primitives backed by NSH's native
// LayoutAnimation, createMotion, ShaderTransition, and Canvas animations.
// Follows Emil Kowalski & Apple Fluid Interfaces craft discipline:
// - GPU-composited transitions (`transform`, `opacity`) and color-only paint fades (never `box-shadow`).
// - Strong custom ease-out curves (`cubic-bezier(0.23, 1, 0.32, 1)`) — never `ease-in` on UI.
// - Subtle tactile press feedback (`scale(0.97)`).
// - Origin-aware popovers reveal all options together.
// - Instant primary scene switching (100+/day navigation never blocks behind ShaderTransition).

import {
  Animated,
  Canvas,
  Easing,
  LayoutAnimation,
  ShaderEffect,
  ShaderTransition,
  Text,
  View,
  cleanup,
  computed,
  createAnimatedValue,
  createMotion,
  effect,
  lifecycle,
  platform,
  shadersAvailable,
  signal,
  untracked,
  type Align,
  type AnimatedNode,
  type CompositeAnimation,
  type Easing as EasingType,
  type JSX,
  type LayoutAnimationConfig,
  type Motion,
  type MotionName,
  type MotionSpec,
  type Placement,
  type StyleProp,
  type TextStyle,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import {
  MOTION_DURATION as sharedMotionDuration,
  MOTION_EASE_DRAWER_BEZIER, MOTION_EASE_STANDARD, MOTION_EASE_STANDARD_BEZIER, REDUCED_MOTION_FADE_MS, motionReduced,
} from "../../../../design-system/packages/nsh-ui/src/motion";
import { SelectionCapsule as SharedSelectionCapsule, type CapsuleFrame, type SelectionCapsuleProps } from "../../../../design-system/packages/nsh-ui/src/selectionCapsule";
import { createSheetMotion as createSharedSheetMotion, type SheetMotionOptions as SharedSheetMotionOptions } from "../../../../design-system/packages/nsh-ui/src/sheetMotion";
export type { SheetEdge } from "../../../../design-system/packages/nsh-ui/src/sheetMotion";
import { Collapsible } from "nsh/base";
import { backendConnection, windowShellId } from "../bridge";
import { formatDuration } from "../format";
import { compactLayout, isLightAppearance, palette, radii, space } from "../theme";

export {
  MOTION_EASE_DRAWER, MOTION_EASE_DRAWER_BEZIER, MOTION_EASE_EXIT, MOTION_EASE_SMOOTH,
  MOTION_EASE_SMOOTH_BEZIER, MOTION_EASE_STANDARD, MOTION_EASE_STANDARD_BEZIER, REDUCED_MOTION_FADE_MS,
  createPopupFade, createRowMetrics, motionReduced, paintTransition, popoverOrigin,
  popupMenuTransform, pressTransition, SlidingRowHighlight, tactileActiveStyle, type PaintTransitionStyle,
} from "../../../../design-system/packages/nsh-ui/src/motion";

export const MOTION_DURATION = {
  ...sharedMotionDuration,
  /** Session transcript dissolve-out before mounting the next session (ms). */
  sessionFadeOutDesktop: 110,
  sessionFadeOutMobile: 140,
  /** Session transcript dissolve-in once the next session is ready (ms). */
  sessionFadeInDesktop: 165,
  sessionFadeInMobile: 210,
  /** Grace window before surfacing a loading placeholder on slow/remote session loads (ms). */
  sessionLoadingGrace: 280,
} as const;

/** Critically damped default UI spring (Apple damping ratio ~1.0, no bounce). */
export const MOTION_SPRING_DEFAULT = {
  stiffness: 320,
  damping: 36,
  mass: 1,
} as const;

/** Snappy critically damped UI spring for compact controls. */
export const MOTION_SPRING_SNAPPY = {
  stiffness: 420,
  damping: 41,
  mass: 1,
} as const;

/** Critically damped spring for accordion / thinking / tool-card height disclosures (~250ms settle, zero overshoot). */
export const MOTION_SPRING_DISCLOSURE = {
  stiffness: 360,
  damping: 34,
  mass: 1,
} as const;

/**
 * True inside the deterministic headless `nsh test` host (non-web OS + dev
 * fixture connection + host-page shell). Used to skip infinite UI-thread loops
 * and settle height-reveal unmount transitions synchronously in tests, while
 * keeping full native & web animations on desktop, mobile, and browser targets.
 */
export function isHeadlessMotionSync(): boolean {
  return (
    platform.os !== "web" &&
    windowShellId() === "host-page" &&
    backendConnection().kind === "dev"
  );
}

/**
 * Platform-calibrated duration (ms): phone/compact layouts receive full spatial
 * travel timing while desktop runs at ~2/3 and keyboard-triggered actions trim
 * further. Collapses to `REDUCED_MOTION_FADE_MS` when Reduce Motion is active.
 */
export function motionDuration(
  mobileMs: number,
  opts?: { desktopMs?: number; trigger?: "pointer" | "keyboard" },
): number {
  if (motionReduced()) return REDUCED_MOTION_FADE_MS;
  const base = compactLayout() ? mobileMs : (opts?.desktopMs ?? Math.round((mobileMs * 2) / 3));
  return opts?.trigger === "keyboard" && !compactLayout() ? Math.round(base * 0.72) : base;
}

/** Shared screen-coordinate rectangle returned by `measureViewRect`. */
export interface MeasuredRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Measures a view's window-relative rectangle for FLIP / shared-element transitions. */
export async function measureViewRect(node: ViewRef | null | undefined): Promise<MeasuredRect | null> {
  if (!node) return null;
  try {
    const measured = await node.measure();
    if (!measured || measured.bounds.size.width <= 0 || measured.bounds.size.height <= 0) return null;
    return {
      x: measured.pagePosition.x,
      y: measured.pagePosition.y,
      width: measured.bounds.size.width,
      height: measured.bounds.size.height,
    };
  } catch {
    return null;
  }
}

function reducedOpacitySpec(
  from = 0,
  to = 1,
  duration: number = REDUCED_MOTION_FADE_MS,
): MotionSpec {
  return {
    keyframes: { opacity: [from, to] },
    duration,
    easing: MOTION_EASE_STANDARD_BEZIER,
    ignoreReduceMotion: true,
  };
}

export type LayoutPresetName = "easeInEaseOut" | "spring" | "linear";

const LAYOUT_EASE_OUT_CONFIG: LayoutAnimationConfig = {
  duration: 180,
  create: { type: "easeOut", property: "opacity", duration: 140 },
  update: { type: "easeOut", duration: 180 },
  delete: { type: "easeOut", property: "opacity", duration: 120 },
};

const LAYOUT_SPRING_CONFIG: LayoutAnimationConfig = {
  duration: 200,
  create: { type: "easeOut", property: "opacity", duration: 140 },
  update: { type: "spring", springDamping: 1.0 },
  delete: { type: "easeOut", property: "opacity", duration: 120 },
};

/** Runs a snappy native layout transition for the next tree commit (no-op under Reduce Motion). */
export function animateLayout(
  onEnd?: () => void,
  preset: LayoutPresetName = "easeInEaseOut",
): void {
  if (motionReduced()) {
    onEnd?.();
    return;
  }
  const config =
    preset === "spring"
      ? LAYOUT_SPRING_CONFIG
      : preset === "linear"
        ? LayoutAnimation.create(160, "linear", "opacity")
        : LAYOUT_EASE_OUT_CONFIG;
  LayoutAnimation.configureNext(config, onEnd);
}

export type EnterMotionKind = Extract<
  MotionName,
  "fadeInUp" | "fadeInDown" | "fadeInLeft" | "fadeInRight" | "zoomIn" | "popIn" | "fadeIn"
>;

function buildEnterSpec(
  kind: EnterMotionKind,
  duration: number,
  delay: number,
  easing: EasingType = MOTION_EASE_STANDARD_BEZIER,
): MotionSpec {
  switch (kind) {
    case "zoomIn":
      return {
        keyframes: { opacity: [0, 1], scale: [0.96, 1] },
        duration,
        delay,
        easing,
      };
    case "popIn":
      return {
        keyframes: { opacity: [0, 1], scale: [0.95, 1], translateY: [4, 0] },
        duration,
        delay,
        easing,
      };
    case "fadeInDown":
      return {
        keyframes: { opacity: [0, 1], translateY: [-5, 0], scale: [0.97, 1] },
        duration,
        delay,
        easing,
      };
    case "fadeInUp":
      return {
        keyframes: { opacity: [0, 1], translateY: [6, 0] },
        duration,
        delay,
        easing,
      };
    case "fadeInLeft":
      return {
        keyframes: { opacity: [0, 1], translateX: [-6, 0] },
        duration,
        delay,
        easing,
      };
    case "fadeInRight":
      return {
        keyframes: { opacity: [0, 1], translateX: [6, 0] },
        duration,
        delay,
        easing,
      };
    case "fadeIn":
    default:
      return {
        keyframes: { opacity: [0, 1] },
        duration,
        delay,
        easing,
      };
  }
}

/**
 * Creates a crisp Emil-tuned entrance motion handle (`scale: 0.96→1`, `4–6px`
 * nudge, strong `cubic-bezier(0.23, 1, 0.32, 1)` ease-out). Collapses to a
 * calm 150ms opacity fade when Reduce Motion is enabled.
 */
export function enterMotion(
  kind: EnterMotionKind = "fadeIn",
  duration: number = MOTION_DURATION.fast,
  delay = 0,
): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  return createMotion({
    enter: buildEnterSpec(kind, duration, delay),
  });
}

export type { CapsuleFrame };

export function SelectionCapsule(props: Omit<SelectionCapsuleProps, "compact" | "instantMotion">) {
  return <SharedSelectionCapsule {...props} compact={compactLayout()} instantMotion={isHeadlessMotionSync()} />;
}

/**
 * Tracks directional index movement (`1` = right/next, `-1` = left/prev, `0` = same)
 * for sibling tabs so `SmoothSwap` enters content from the selected tab's side.
 */
export function createDirectionTracker(
  orderedKeys: () => ReadonlyArray<string>,
  currentKey: () => string,
): () => -1 | 0 | 1 {
  const direction = signal<-1 | 0 | 1>(0);
  let lastKey = untracked(currentKey);
  effect(() => {
    const next = currentKey();
    if (next === lastKey) return;
    const list = untracked(orderedKeys);
    const prevIdx = list.indexOf(lastKey);
    const nextIdx = list.indexOf(next);
    lastKey = next;
    if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
      direction.set(nextIdx > prevIdx ? 1 : -1);
    } else {
      direction.set(0);
    }
  });
  return direction;
}

export type SheetMotionOptions = Omit<SharedSheetMotionOptions, "compact" | "instant">;

export function createSheetMotion(options: SheetMotionOptions) {
  return createSharedSheetMotion({ ...options, compact: compactLayout, instant: isHeadlessMotionSync });
}

export function dockedPaneEnterSpec(edge: "left" | "right" | "bottom"): MotionSpec {
  if (motionReduced()) {
    return reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS);
  }
  const keyframes: MotionSpec["keyframes"] =
    edge === "bottom"
      ? { opacity: [0, 1], translateY: [44, 0] }
      : edge === "left"
        ? { opacity: [0, 1], translateX: [-44, 0] }
        : { opacity: [0, 1], translateX: [44, 0] };
  return {
    keyframes,
    duration: motionDuration(340, { desktopMs: 260 }),
    easing: MOTION_EASE_DRAWER_BEZIER,
  };
}

/**
 * In-panel glide for docked inspector panes (`AuxPane`) so the docked width
 * slot settles immediately without layout-width reflow while content glides in
 * cleanly from its docked edge (`left`, `right`, or `bottom`).
 */
export function dockedPaneEnterMotion(edge: "left" | "right" | "bottom"): Motion {
  return createMotion({ enter: dockedPaneEnterSpec(edge) });
}

/** The card settles into place while the native dialog layer fades. */
export function modalEnterMotion(): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  return createMotion({
    enter: {
      keyframes: { opacity: [0, 1], scale: [0.96, 1], translateY: [6, 0] },
      duration: motionDuration(360, { desktopMs: MOTION_DURATION.sheetInDesktop }),
      easing: MOTION_EASE_DRAWER_BEZIER,
    },
  });
}

/** Translation of a drawer or bottom sheet inside its fading dialog layer. */
export function drawerEnterMotion(edge: "left" | "right" | "bottom" = "left"): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  const keyframes: MotionSpec["keyframes"] =
    edge === "bottom"
      ? { translateY: [24, 0] }
      : edge === "right"
        ? { translateX: [24, 0] }
        : { translateX: [-24, 0] };
  return createMotion({
    enter: {
      keyframes,
      duration: motionDuration(MOTION_DURATION.sheetInMobile, { desktopMs: MOTION_DURATION.drawerIn }),
      easing: MOTION_EASE_DRAWER_BEZIER,
    },
  });
}

/**
 * Origin-aware popover/menu transform (`scale: 0.96→1`, subtle
 * 4px directional nudge emerging from the trigger along `placement`).
 */
export function popoverEnterMotion(
  placement: Placement = "bottom",
  _align: Align = "start",
  duration: number = MOTION_DURATION.popover,
): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  const keyframes: MotionSpec["keyframes"] =
    placement === "top"
      ? { scale: [0.96, 1], translateY: [4, 0] }
      : placement === "left"
        ? { scale: [0.96, 1], translateX: [4, 0] }
        : placement === "right"
          ? { scale: [0.96, 1], translateX: [-4, 0] }
          : { scale: [0.96, 1], translateY: [-4, 0] };

  return createMotion({
    enter: {
      keyframes,
      duration,
      easing: MOTION_EASE_STANDARD_BEZIER,
    },
  });
}

/** Decelerating non-uniform delay steps (ms) so group entrances feel organic and stay <= 280ms. */
const NON_UNIFORM_STAGGER_DELAYS: ReadonlyArray<number> = [0, 34, 62, 84, 100];

function computeNonUniformDelay(index: number, maxIndex: number, stepMs: number): number {
  const cap = Math.max(0, Math.min(maxIndex, NON_UNIFORM_STAGGER_DELAYS.length - 1));
  const clamped = Math.max(0, Math.min(index, cap));
  const base = NON_UNIFORM_STAGGER_DELAYS[clamped] ?? 100;
  const ratio = stepMs > 0 ? Math.min(1.15, stepMs / 34) : 1;
  return Math.min(100, Math.round(base * ratio));
}

/**
 * Non-uniform staggered entrance for rare / first-run welcome moments (e.g.
 * `WelcomeStudio`). Shrinking delay gaps (`0, 34, 62, 84, 100ms`) with 180ms
 * duration keep total group entrance under 280ms. Collapses delays under Reduce Motion.
 */
export function nonUniformStaggerMotion(
  index: number,
  maxIndex = 4,
  kind: EnterMotionKind = "fadeInUp",
): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  const delay = computeNonUniformDelay(index, maxIndex, 34);
  return createMotion({
    enter: buildEnterSpec(kind, 180, delay),
  });
}

/**
 * Backwards-compatible staggered entrance upgraded to non-uniform decelerating
 * delays (capped at <= 100ms delay + 180ms duration = <= 280ms total).
 */
export function staggerEnterMotion(
  index: number,
  maxIndex = 4,
  kind: EnterMotionKind = "fadeInUp",
  stepMs = 34,
): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  const delay = computeNonUniformDelay(index, maxIndex, stepMs);
  return createMotion({
    enter: buildEnterSpec(kind, 180, delay),
  });
}

export interface SceneTransitionProps {
  value: string | number | boolean;
  duration?: number;
  /** Opt-in shader crossfade (off by default: 100+/day route switches stay instant). */
  animated?: boolean;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}

/**
 * Scene container wrapper. Renders instantaneously by default so high-frequency
 * primary navigation never stalls behind full-viewport shader snapshots; pass
 * `animated` only for rare, deliberate transition surfaces.
 */
export function SceneTransition(props: SceneTransitionProps) {
  return (
    <If
      when={Boolean(props.animated) && shadersAvailable()}
      else={
        <View style={[{ flex: 1, minWidth: 0, minHeight: 0 }, props.style]}>
          {props.children}
        </View>
      }
    >
      <ShaderTransition
        value={props.value}
        fallback="fade"
        duration={props.duration ?? MOTION_DURATION.fast}
        style={[{ flex: 1, minWidth: 0, minHeight: 0 }, props.style]}
      >
        {props.children}
      </ShaderTransition>
    </If>
  );
}

export interface SpinnerProps {
  size?: number;
  color?: string;
  strokeWidth?: number;
}

export function Spinner(props: SpinnerProps) {
  return (
    <View
      style={{
        width: props.size ?? 14,
        height: props.size ?? 14,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        animationName: lifecycle() === "background" || motionReduced() ? "none" : "spin",
        animationDuration: MOTION_DURATION.loop,
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    >
      <Canvas
        style={{
          width: props.size ?? 14,
          height: props.size ?? 14,
          flexShrink: 0,
          pointerEvents: "none",
        }}
        draw={(cx, size) => {
          if (size.width <= 0 || size.height <= 0) return;
          const color = props.color ?? palette().accent;
          const sw = props.strokeWidth ?? 1.7;
          const cxMid = size.width / 2;
          const cyMid = size.height / 2;
          const r = Math.max(2, Math.min(cxMid, cyMid) - sw);
          cx.save();
          cx.lineCap = "round";
          cx.lineWidth = sw;
          cx.strokeStyle = palette().border;
          cx.beginPath();
          cx.arc(cxMid, cyMid, r, 0, Math.PI * 2);
          cx.stroke();
          cx.strokeStyle = color;
          cx.beginPath();
          cx.arc(cxMid, cyMid, r, -Math.PI / 2, Math.PI * 0.8);
          cx.stroke();
          cx.restore();
        }}
      />
    </View>
  );
}

export interface BrandSpinnerProps {
  size?: number;
  color?: string;
  variant?: "bars" | "matrix";
}

/** The working pulse's period (theme `motionTiming.pulse`, tuned for crisp orbital flow). */
const MATRIX_ORBIT_MS = 1400;
/** Clockwise ring index (0..7) for each cell of the 3×3 Bit Matrix; center cell (4) is -1. */
const MATRIX_CELL_RING_STEP: ReadonlyArray<number> = [
  0, 1, 2,
  7, -1, 3,
  6, 5, 4,
];
const MATRIX_SAMPLES = 16;
const MATRIX_INPUT_RANGE: number[] = Array.from({ length: MATRIX_SAMPLES + 1 }, (_, i) => i / MATRIX_SAMPLES);

function matrixCellWaveRanges(ringStep: number): { opacity: number[]; scale: number[] } {
  const opacity: number[] = [];
  const scale: number[] = [];
  if (ringStep < 0) {
    // Center anchor cell: soft breathing heartbeat twice per orbit.
    for (let i = 0; i <= MATRIX_SAMPLES; i += 1) {
      const t = i / MATRIX_SAMPLES;
      const wave = 0.5 - 0.5 * Math.cos(t * Math.PI * 4);
      opacity.push(Number((0.76 + 0.24 * wave).toFixed(3)));
      scale.push(Number((0.92 + 0.08 * wave).toFixed(3)));
    }
    return { opacity, scale };
  }
  const peak = ringStep / 8;
  for (let i = 0; i <= MATRIX_SAMPLES; i += 1) {
    const t = i / MATRIX_SAMPLES;
    // Directional clockwise wake: sharp leading edge, soft trailing tail.
    let delta = t - peak;
    if (delta < 0) delta += 1;
    // Leading head sits right at delta=0, trailing glow fades over delta in [0, 0.52].
    const trail = delta <= 0.52
      ? Math.pow(Math.cos((delta / 0.52) * (Math.PI / 2)), 1.6)
      : delta >= 0.9
        ? Math.pow(Math.cos(((1 - delta) / 0.1) * (Math.PI / 2)), 2)
        : 0;
    opacity.push(Number((0.22 + 0.78 * trail).toFixed(3)));
    scale.push(Number((0.74 + 0.32 * trail).toFixed(3)));
  }
  return { opacity, scale };
}

const MATRIX_WAVE_TABLES = MATRIX_CELL_RING_STEP.map(matrixCellWaveRanges);

/**
 * OpenBitFun brand loading indicator (`bars` 3-bar equalizer pulse or `matrix` 3×3
 * fluid clockwise orbital light wave). Runs natively on the UI thread with one
 * shared `AnimatedValue`, automatically pausing when hidden.
 */
export function BrandSpinner(props: BrandSpinnerProps) {
  const isMatrix = () => (props.variant ?? "bars") === "matrix";
  const phase = createAnimatedValue(0);
  let activeLoop: CompositeAnimation | null = null;
  const shouldRunMatrix = computed(
    () => isMatrix() && lifecycle() !== "background" && !isHeadlessMotionSync() && !motionReduced(),
  );

  effect(() => {
    if (shouldRunMatrix()) {
      phase.set(0);
      activeLoop = Animated.loop(
        Animated.timing(phase, {
          toValue: 1,
          duration: MATRIX_ORBIT_MS,
          easing: Easing.linear,
        }),
      );
      void activeLoop.start();
    } else if (activeLoop) {
      activeLoop.stop();
      activeLoop = null;
      phase.set(0);
    }
  });
  cleanup(() => {
    if (activeLoop) {
      activeLoop.stop();
      activeLoop = null;
    }
  });

  const cellNodes = MATRIX_WAVE_TABLES.map(table => ({
    opacity: phase.interpolate({ inputRange: MATRIX_INPUT_RANGE, outputRange: table.opacity }),
    scale: phase.interpolate({ inputRange: MATRIX_INPUT_RANGE, outputRange: table.scale }),
  }));

  return (
    <If
      when={isMatrix()}
      else={
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
            gap: Math.max(2, Math.round((props.size ?? 14) * 0.16)),
            height: props.size ?? 14,
          }}
        >
          <Each of={[0, 1, 2]} key={idx => idx}>
            {idx => (
              <View
                style={{
                  width: Math.max(2, Math.round((props.size ?? 14) * 0.18)),
                  height:
                    idx() === 1
                      ? Math.max(8, Math.round((props.size ?? 14) * 0.85))
                      : Math.max(5, Math.round((props.size ?? 14) * 0.56)),
                  borderRadius: radii.pill,
                  backgroundColor: props.color ?? palette().accent,
                  animationName: lifecycle() === "background" || motionReduced() ? "none" : "pulse",
                  animationDuration: MOTION_DURATION.loop,
                  animationDelay: idx() * 140,
                  animationTimingFunction: "ease-in-out",
                  animationIterationCount: "infinite",
                }}
              />
            )}
          </Each>
        </View>
      }
    >
      <View
        style={{
          width: props.size ?? 16,
          height: props.size ?? 16,
          flexShrink: 0,
          display: "grid",
          gridTemplateColumns: "1fr 1fr 1fr",
          gap: Math.max(1.5, Math.round((props.size ?? 16) * 0.12)),
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Each of={[0, 1, 2, 3, 4, 5, 6, 7, 8]} key={cell => cell}>
          {cell => {
            const index = untracked(cell);
            const node = cellNodes[index]!;
            return (
              <View
                style={{
                  width: "100%",
                  height: "100%",
                  borderRadius: Math.max(1, Math.round((props.size ?? 16) * 0.12)),
                  backgroundColor: props.color ?? palette().accent,
                  opacity: shouldRunMatrix() ? node.opacity : index === 4 ? 1 : 0.62,
                  scale: shouldRunMatrix() ? node.scale : 1,
                }}
              />
            );
          }}
        </Each>
      </View>
    </If>
  );
}

/**
 * Native UI-thread luminous flow for active streaming status labels ("Thinking…",
 * "Running", "Delegating", "Exploring"). Smoothly breathes text luminance between
 * `mutedColor` and `brightColor` while `active` is true, and settles cleanly to a
 * static palette color when inactive or hidden.
 */
export function ActiveFlowText(props: {
  active: boolean | (() => boolean);
  text: string | (() => string);
  mutedColor?: () => string;
  brightColor?: () => string;
  staticColor?: () => string;
  style?: StyleProp<TextStyle>;
}) {
  const pulse = createAnimatedValue(0);
  let activeLoop: CompositeAnimation | null = null;
  const isActive = computed(() => (typeof props.active === "function" ? props.active() : props.active));
  const animated = computed(
    () => isActive() && lifecycle() !== "background" && !isHeadlessMotionSync() && !motionReduced(),
  );

  effect(() => {
    if (animated()) {
      pulse.set(0);
      activeLoop = Animated.loop(
        Animated.sequence([
          Animated.timing(pulse, {
            toValue: 1,
            duration: 920,
            easing: Easing.inOut(Easing.sin),
          }),
          Animated.timing(pulse, {
            toValue: 0,
            duration: 920,
            easing: Easing.inOut(Easing.sin),
          }),
        ]),
      );
      void activeLoop.start();
    } else if (activeLoop) {
      activeLoop.stop();
      activeLoop = null;
      pulse.set(0);
    }
  });
  cleanup(() => {
    if (activeLoop) {
      activeLoop.stop();
      activeLoop = null;
    }
  });

  const animatedColor = computed<string | AnimatedNode>(() => {
    if (!animated()) {
      return props.staticColor ? props.staticColor() : (props.mutedColor ? props.mutedColor() : palette().textMuted);
    }
    const low = props.mutedColor ? props.mutedColor() : palette().textMuted;
    const high = props.brightColor ? props.brightColor() : palette().text;
    return pulse.interpolate({
      inputRange: [0, 1],
      outputRange: [low, high],
    });
  });

  const resolvedText = () => (typeof props.text === "function" ? props.text() : props.text);

  return (
    <Text style={[props.style, { color: animatedColor() }]}>
      {resolvedText()}
    </Text>
  );
}

/**
 * Lightweight UI-thread luminous flow for short active status labels
 * (e.g. "Running", "Spawning", "运行中"). Uses a single `<Text>` node with a
 * single GPU opacity pulse (preserving kerning, ligatures, and complex scripts
 * instead of splitting text into per-character `<Text>` nodes).
 */
export function GlintFlowText(props: {
  active: boolean | (() => boolean);
  text: string | (() => string);
  phaseOffset?: number;
  durationMs?: number;
  style?: StyleProp<TextStyle>;
}) {
  const sweep = createAnimatedValue(0);
  const duration = props.durationMs ?? 1550;
  const rawPhase = props.phaseOffset ?? 0;
  const phase = rawPhase > 0 && rawPhase < 1 ? rawPhase : 0;
  let revision = 0;

  const isActive = computed(() => (typeof props.active === "function" ? props.active() : props.active));
  const animated = computed(
    () => isActive() && lifecycle() !== "background" && !isHeadlessMotionSync() && !motionReduced(),
  );

  effect(() => {
    const ticket = ++revision;
    if (!animated()) {
      void sweep.stop();
      sweep.set(0);
      return;
    }
    void sweep.stop().then(() => {
      if (ticket !== revision) return;
      sweep.set(phase);
      if (phase > 0) {
        void sweep.timing(1, { duration: duration * (1 - phase), easing: "linear" }).then(({ finished }) => {
          if (!finished || ticket !== revision) return;
          sweep.set(0);
          void sweep.keyframes([0, 1], { duration, easing: "linear", iterations: "infinite" });
        });
      } else {
        void sweep.keyframes([0, 1], { duration, easing: "linear", iterations: "infinite" });
      }
    });
  });

  cleanup(() => {
    revision++;
    void sweep.stop();
  });

  const resolvedText = computed(() => (typeof props.text === "function" ? props.text() : props.text));
  const breathOpacity = sweep.interpolate({
    inputRange: [0, 0.45, 0.55, 1],
    outputRange: [0.56, 1, 1, 0.56],
  });

  return (
    <Text
      style={[
        props.style,
        {
          color: animated() ? palette().text : palette().textMuted,
          opacity: animated() ? breathOpacity : 1,
        },
      ]}
    >
      {resolvedText()}
    </Text>
  );
}

/** Single shared 1 Hz clock signal for all live elapsed-duration captions. */
const sharedSecondNow = signal(Date.now());
let secondClockSubscribers = 0;
let secondClockTimer: ReturnType<typeof setInterval> | null = null;

function stopSharedSecondClock(): void {
  if (secondClockTimer !== null) {
    clearInterval(secondClockTimer);
    secondClockTimer = null;
  }
}

function syncSharedSecondClock(): void {
  if (secondClockSubscribers <= 0 || lifecycle() === "background") {
    stopSharedSecondClock();
    return;
  }
  if (secondClockTimer === null) {
    sharedSecondNow.set(Date.now());
    secondClockTimer = setInterval(() => {
      if (secondClockSubscribers <= 0 || lifecycle() === "background") {
        stopSharedSecondClock();
        return;
      }
      sharedSecondNow.set(Date.now());
    }, 1000);
  }
}

/**
 * Live elapsed duration caption anchored to the start of the displayed activity.
 */
export function ElapsedDurationText(props: {
  startedAt?: () => number | undefined;
  active?: () => boolean;
  minSeconds?: number;
  prefix?: string;
  style?: StyleProp<TextStyle>;
}) {
  const mountedAt = Date.now();
  const minSeconds = props.minSeconds ?? 2;
  const originMs = () => {
    const reported = props.startedAt?.();
    return typeof reported === "number" && reported > 0 ? reported : mountedAt;
  };
  let subscribed = false;
  const release = () => {
    if (!subscribed) return;
    subscribed = false;
    secondClockSubscribers = Math.max(0, secondClockSubscribers - 1);
    syncSharedSecondClock();
  };
  effect(() => {
    const running = (props.active ? props.active() : true) && lifecycle() !== "background";
    if (!running) {
      release();
      return;
    }
    if (!subscribed) {
      subscribed = true;
      secondClockSubscribers += 1;
      syncSharedSecondClock();
    }
  });
  cleanup(release);

  const visibleText = computed(() => {
    const running = props.active ? props.active() : true;
    if (!running) return "";
    const elapsedSec = Math.max(0, Math.floor((sharedSecondNow() - originMs()) / 1000));
    if (elapsedSec < minSeconds) return "";
    const formatted = formatDuration(elapsedSec * 1000);
    return formatted ? `${props.prefix ?? ""}${formatted}` : "";
  });

  return (
    <If when={visibleText()}>
      {text => {
        const reveal = subtleCrossfadeMotion();
        return (
          <Text
            style={[
              {
                fontVariant: ["tabular-nums"],
              },
              props.style,
              reveal.style,
            ]}
          >
            {text()}
          </Text>
        );
      }}
    </If>
  );
}

/**
 * Cohesive entrance for a newly arriving live conversation block (thinking row,
 * tool card, explore group, answer text segment, waiting row, or turn notice).
 */
export function liveBlockEnterMotion(opts?: {
  travel?: number;
  delay?: number;
  duration?: number;
}): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  const duration = opts?.duration ?? 185;
  const delay = opts?.delay ?? 0;
  const travel = opts?.travel ?? 5;
  return createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: [travel, 0] },
      duration,
      delay,
      easing: MOTION_EASE_STANDARD_BEZIER,
    },
  });
}

/** Gentle scale + opacity entrance for compact inline status badges & affordances. */
export function inlineStateEnterMotion(delay = 0): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0, 1, REDUCED_MOTION_FADE_MS) });
  }
  return createMotion({
    enter: {
      keyframes: { opacity: [0, 1], scale: [0.94, 1] },
      duration: MOTION_DURATION.popover,
      delay,
      easing: MOTION_EASE_STANDARD_BEZIER,
    },
  });
}

/**
 * In-place morph transition without remounting children: plays a subtle GPU
 * settle whenever `morphKey()` changes after initial mount (`skipInitial`
 * default true). Ideal for icon swaps (spinner → settled icon), verb changes
 * ("Running" → "Ran"), generated session titles, and Send ↔ Stop glyph swaps.
 */
export function MorphSlot(props: {
  morphKey: () => string;
  mode?: "rise" | "scale" | "fade";
  duration?: number;
  skipInitial?: boolean;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}) {
  const motion = createMotion();
  const initialSentinel = Symbol("morph-init");
  let previous: string | symbol = props.skipInitial === false ? initialSentinel : untracked(() => props.morphKey());

  effect(() => {
    const next = props.morphKey();
    if (next === previous) return;
    previous = next;
    if (isHeadlessMotionSync()) return;
    if (motionReduced()) {
      void motion.play(reducedOpacitySpec(0.45, 1, REDUCED_MOTION_FADE_MS));
      return;
    }
    const duration = props.duration ?? 150;
    const mode = props.mode ?? "rise";
    const keyframes =
      mode === "scale"
        ? { opacity: [0.3, 1], scale: [0.86, 1] }
        : mode === "fade"
          ? { opacity: [0.3, 1] }
          : { opacity: [0.28, 1], translateY: [2.5, 0] };
    void motion.play({
      keyframes,
      duration,
      easing: MOTION_EASE_STANDARD_BEZIER,
    });
  });

  return (
    <View style={[props.style, motion.style]}>
      {props.children}
    </View>
  );
}

/**
 * Spring-animated height disclosure backed by NSH's native `<Collapsible reveal>`.
 * Lazily mounts `content` only on the first open so collapsed transcript cards
 * never build heavy diff/markdown trees or fire detail loads ahead of time, while
 * keeping content mounted across smooth spring collapses on desktop/mobile/web.
 * Inner content fades in cleanly once the height reveal opens (~40% progress)
 * and dissolves rapidly on collapse so no stray border peeks out.
 */
export function SmoothDisclosure(props: {
  open: () => boolean;
  style?: StyleProp<ViewStyle>;
  contentGap?: number;
  contentStyle?: StyleProp<ViewStyle>;
  children: JSX.Element;
  content: () => JSX.Element;
}) {
  const openedOnce = signal(untracked(() => props.open()));
  const contentMotion = createMotion();
  let wasOpen = untracked(() => props.open());

  effect(() => {
    const isOpen = props.open();
    if (isOpen && !untracked(openedOnce)) {
      openedOnce.set(true);
    }
    if (isOpen !== wasOpen) {
      wasOpen = isOpen;
      if (!isHeadlessMotionSync()) {
        if (motionReduced()) {
          void contentMotion.play(reducedOpacitySpec(isOpen ? 0 : 1, isOpen ? 1 : 0, REDUCED_MOTION_FADE_MS));
        } else if (isOpen) {
          void contentMotion.play({
            keyframes: { opacity: [0, 1], translateY: [-8, 0] },
            delay: 30,
            duration: 200,
            easing: MOTION_EASE_DRAWER_BEZIER,
          });
        } else {
          // Dissolve inner content & rail slightly faster than the height spring
          // settles so no stray vertical border peeks out at the end of collapse.
          void contentMotion.play({
            keyframes: { opacity: [1, 0] },
            duration: 130,
            easing: MOTION_EASE_STANDARD_BEZIER,
          });
        }
      }
    }
  });

  const shouldReveal = () => !isHeadlessMotionSync() && !motionReduced();

  return (
    <Collapsible
      open={props.open()}
      reveal={shouldReveal()}
      revealSpring={MOTION_SPRING_DISCLOSURE}
      style={props.style}
      content={
        <If when={openedOnce()}>
          {() => (
            <View
              style={[
                props.contentGap ? { paddingTop: props.contentGap } : undefined,
                props.contentStyle,
                contentMotion.style,
              ]}
            >
              {props.content()}
            </View>
          )}
        </If>
      }
    >
      {props.children}
    </Collapsible>
  );
}

/**
 * GPU-composited chevron rotation (`0deg → 90deg` on `cubic-bezier(0.23, 1, 0.32, 1)`).
 * Replaces abrupt `chevron-right` / `chevron-down` icon swaps on collapsible rows.
 */
export function rotatingChevronStyle(expanded: boolean): ViewStyle {
  return {
    transform: [{ rotate: expanded ? "90deg" : "0deg" }],
    transitionProperty: motionReduced() ? "none" : "transform",
    transitionDuration: motionReduced() ? 0 : MOTION_DURATION.fast,
    transitionTimingFunction: MOTION_EASE_STANDARD,
  };
}

/**
 * Ultra-fast opacity-only settle (`0.86 → 1` over `110ms`) for scene/tab/page
 * swaps: readable and interactive immediately at `t = 0`, removing harsh binary
 * hard-cuts without introducing sluggish travel or layout shift.
 */
export function subtleCrossfadeMotion(): Motion {
  if (motionReduced()) {
    return createMotion({ enter: reducedOpacitySpec(0.65, 1, REDUCED_MOTION_FADE_MS) });
  }
  return createMotion({
    enter: {
      keyframes: { opacity: [0.86, 1] },
      duration: 110,
      easing: MOTION_EASE_STANDARD_BEZIER,
    },
  });
}

/**
 * Wraps a switching scene/tab/page body so every key change settles smoothly on the GPU.
 * When `direction` is non-zero (`1` = entering from right, `-1` = entering from left),
 * pairs a subtle directional slide (`12px`) with opacity fade so tab content enters from
 * the newly selected tab's side. Collapses to opacity-only under Reduce Motion.
 */
export function SmoothSwap(props: {
  swapKey: () => string;
  direction?: () => -1 | 0 | 1;
  skipInitial?: boolean;
  style?: StyleProp<ViewStyle>;
  children: (key: string) => JSX.Element;
}) {
  let mountCount = 0;
  return (
    <Each of={[props.swapKey()]} key={k => k}>
      {k => {
        const keyVal = untracked(k);
        const shouldAnimate = !(props.skipInitial && mountCount === 0);
        mountCount += 1;
        const dir = shouldAnimate ? untracked(() => props.direction?.() ?? 0) : 0;
        const travel = untracked(compactLayout) ? 64 : 18;
        const motion = !shouldAnimate
          ? null
          : dir !== 0 && !motionReduced()
            ? createMotion({
                enter: {
                  keyframes: {
                    opacity: [0.35, 1],
                    translateX: [dir * travel, 0],
                  },
                  duration: motionDuration(360, { desktopMs: 185 }),
                  easing: MOTION_EASE_DRAWER_BEZIER,
                },
              })
            : subtleCrossfadeMotion();
        return (
          <View style={[{ flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }, props.style, motion?.style]}>
            {props.children(keyVal)}
          </View>
        );
      }}
    </Each>
  );
}

// Sweep across the glyphs as one native text run, preserving kerning, CJK and
// ligatures. Only the ink's opacity changes, so every theme keeps its contrast.
const ACTIVITY_SWEEP = `
fn shade(uv: vec2f) -> vec4f {
  let ink = sample_content(uv);
  let center = fract(nsh.time / 2.4) * 1.8 - 0.4;
  let wave = 1.0 - smoothstep(0.0, 0.4, abs(uv.x - center));
  return vec4f(ink.rgb, ink.a * (0.72 + 0.28 * wave));
}`;

// Give a meaningful caption time to be read. Queue transitions and short-lived
// returns to older parallel calls need to persist before replacing it.
const ACTIVITY_READ_MS = 1400;
const ACTIVITY_SETTLE_MS = 180;
const ACTIVITY_TRANSIENT_MS = 1000;
const ACTIVITY_INITIAL_GRACE_MS = 450;

export interface ActivityCaption {
  text: string;
  /** A resumed goal is still running after a newer sibling finished.
   * A continuation is the last known goal during an inter-round gap. */
  kind: "active" | "resumed" | "continuation" | "fallback";
}

/** One stable line. Coalesce bursts into the latest caption, never a backlog. */
export function ActivityFlowText(props: {
  caption: () => ActivityCaption;
  style: StyleProp<TextStyle>;
}) {
  const instant = computed(() => isHeadlessMotionSync() || lifecycle() === "background");
  const animated = computed(() => !instant() && !motionReduced());
  // The matrix spinner is visible immediately. Give the first streamed phrase
  // a chance to arrive before mounting a generic label for a fraction of a second.
  const first = untracked(props.caption);
  const initial = !untracked(instant) && first.kind === "fallback" ? "" : first.text;
  const current = signal(initial);
  let displayedKind = first.kind;
  const outgoing = signal("");
  const progress = createAnimatedValue(1);
  const fadeOut = progress.interpolate({ inputRange: [0, 0.65], outputRange: [1, 0] });
  const riseOut = progress.interpolate({ inputRange: [0, 1], outputRange: [0, -space.xs] });
  const riseIn = progress.interpolate({ inputRange: [0, 1], outputRange: [space.xs, 0] });
  let readableUntil = initial ? Date.now() + ACTIVITY_READ_MS : 0;
  let pending: { caption: ActivityCaption; timer: ReturnType<typeof setTimeout> } | undefined;
  let disposed = false;

  function swap({ text: next, kind }: ActivityCaption) {
    pending = undefined;
    const previous = untracked(current);
    displayedKind = kind;
    readableUntil = kind === "fallback" ? 0 : Date.now() + ACTIVITY_READ_MS;
    if (!untracked(animated)) {
      progress.set(1);
      outgoing.set("");
      current.set(next);
      return;
    }
    progress.set(0);
    outgoing.set(previous);
    current.set(next);
    void progress.timing(1, { duration: MOTION_DURATION.contentSwap, easing: "easeInOut" })
      .then(({ finished }) => {
        if (finished && !disposed) outgoing.set("");
      });
  }

  effect(() => {
    const next = props.caption();
    const immediate = instant();
    // Further argument fragments or output for the same task must not reset
    // the timer. Only a different candidate can replace a pending change.
    if (!immediate && pending?.caption.text === next.text && pending.caption.kind === next.kind) return;
    const continuingPending = pending?.caption.text === next.text;
    if (pending) clearTimeout(pending.timer);
    pending = undefined;
    const previous = untracked(current);
    if (next.text === previous) return;
    // When the remaining task finishes, don't replay the already completed
    // sibling just because it was listed last in the batch.
    if (next.kind === "continuation" && displayedKind === "resumed" && !continuingPending) return;
    const transient = next.kind === "fallback" || next.kind === "resumed";
    const settle = transient ? ACTIVITY_TRANSIENT_MS : ACTIVITY_SETTLE_MS;
    const delay = previous
      ? Math.max(settle, readableUntil - Date.now())
      : next.kind === "fallback" ? ACTIVITY_INITIAL_GRACE_MS : 0;
    if (immediate || delay <= 0) swap(next);
    else pending = { caption: next, timer: setTimeout(() => swap(next), delay) };
  });
  cleanup(() => {
    disposed = true;
    if (pending) clearTimeout(pending.timer);
    void progress.stop();
  });

  return (
    <View style={{ flex: 1, minWidth: 0, overflow: "hidden" }} accessibilityLiveRegion="polite">
      <If when={outgoing()}>
        {text => (
          <Text
            accessibilityElementsHidden
            style={[props.style, {
              position: "absolute", left: 0, right: 0, top: 0,
              color: palette().textSecondary, opacity: fadeOut, transform: [{ translateY: riseOut }],
            }]}
          >
            {text()}
          </Text>
        )}
      </If>
      <View style={{ minWidth: 0, opacity: progress, transform: [{ translateY: riseIn }] }}>
        <If when={animated() && shadersAvailable()} else={
          <ActiveFlowText
            active={animated} text={current} style={props.style}
            mutedColor={() => palette().textSecondary} staticColor={() => palette().text}
          />
        }>
          <ShaderEffect source={ACTIVITY_SWEEP} style={{ alignSelf: "flex-start", maxWidth: "100%" }}>
            <Text style={[props.style, { color: palette().text }]}>{current()}</Text>
          </ShaderEffect>
        </If>
      </View>
    </View>
  );
}
