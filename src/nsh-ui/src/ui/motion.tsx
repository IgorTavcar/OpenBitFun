// Motion, layout transition, and spinner primitives backed by NSH's native
// LayoutAnimation, createMotion, ShaderTransition, and Canvas animations.
// Use native linear timing for paint, layout and transforms.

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
  type JSX,
  type Motion,
  type MotionName,
  type MotionSpec,
  type Placement,
  type StyleProp,
  type TextStyle,
  type ViewRef,
  type ViewStyle,
  type WheelEvent,
} from "nsh";
import {
  MOTION_DURATION as sharedMotionDuration,
  MOTION_LINEAR, REDUCED_MOTION_FADE_MS, motionReduced,
} from "../../../../design-system/packages/nsh-ui/src/motion";
import { SelectionCapsule as SharedSelectionCapsule, type CapsuleFrame, type SelectionCapsuleProps } from "../../../../design-system/packages/nsh-ui/src/selectionCapsule";
import { createSheetMotion as createSharedSheetMotion, type SheetMotionOptions as SharedSheetMotionOptions } from "../../../../design-system/packages/nsh-ui/src/sheetMotion";
export type { SheetEdge } from "../../../../design-system/packages/nsh-ui/src/sheetMotion";
import { Collapsible } from "nsh/base";
import { backendConnection, windowShellId } from "../bridge";
import { formatDuration } from "../format";
import { compactLayout, isLightAppearance, palette, radii, space } from "../theme";

export {
  MOTION_LINEAR, REDUCED_MOTION_FADE_MS,
  createPopupFade, createRowMetrics, motionReduced, paintTransition, popoverOrigin,
  popupMenuTransform, pressTransition, SlidingRowHighlight, tactileActiveStyle, type PaintTransitionStyle,
} from "../../../../design-system/packages/nsh-ui/src/motion";

export const MOTION_DURATION = {
  ...sharedMotionDuration,
  /** Session transcript dissolve-in once the next session is ready (ms). */
  sessionFadeInDesktop: 165,
  sessionFadeInMobile: 210,
  /** Grace window before surfacing a loading placeholder on slow/remote session loads (ms). */
  sessionLoadingGrace: 280,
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

/** Use an explicit duration for each form factor. */
export function motionDuration(mobileMs: number, opts?: { desktopMs: number }): number {
  if (motionReduced()) return REDUCED_MOTION_FADE_MS;
  return compactLayout() ? mobileMs : opts?.desktopMs ?? mobileMs;
}

/** Only for wheel events forwarded to another view. NSH handles events over
 * Scroll and List directly. Match nsh_core::scroll::wheel_line_height. */
export function wheelDeltaPoints(event: Pick<WheelEvent, "delta" | "deltaMode">): number {
  if (event.deltaMode === "points") return event.delta.y;
  const line = platform.os === "windows" ? 33 : platform.os === "linux" ? 53 : 40;
  return event.delta.y * line;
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
    easing: MOTION_LINEAR,
    ignoreReduceMotion: true,
  };
}

/** Run the next layout commit on the same linear clock as paint transitions. */
export function animateLayout(onEnd?: () => void): void {
  if (motionReduced()) {
    onEnd?.();
    return;
  }
  LayoutAnimation.configureNext(LayoutAnimation.create(160, "linear", "opacity"), onEnd);
}

export type EnterMotionKind = Extract<
  MotionName,
  "fadeInUp" | "fadeInDown" | "fadeInLeft" | "fadeInRight" | "zoomIn" | "popIn" | "fadeIn"
>;

function buildEnterSpec(
  kind: EnterMotionKind,
  duration: number,
  delay: number,
): MotionSpec {
  const keyframes: MotionSpec["keyframes"] = { opacity: [0, 1] };
  switch (kind) {
    case "zoomIn": keyframes.scale = [0.96, 1]; break;
    case "popIn":
      keyframes.scale = [0.95, 1];
      keyframes.translateY = [4, 0];
      break;
    case "fadeInDown": keyframes.translateY = [-5, 0]; break;
    case "fadeInUp": keyframes.translateY = [6, 0]; break;
    case "fadeInLeft": keyframes.translateX = [-6, 0]; break;
    case "fadeInRight": keyframes.translateX = [6, 0]; break;
  }
  return { keyframes, duration, delay, easing: MOTION_LINEAR };
}

/** Reduced motion limits the entrance to opacity. */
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
    easing: MOTION_LINEAR,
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
      easing: MOTION_LINEAR,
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
      easing: MOTION_LINEAR,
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
      easing: MOTION_LINEAR,
    },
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
// Each tick advances one cell around the perimeter. The center stays still.
const MATRIX_INPUT_RANGE = Array.from({ length: 9 }, (_, i) => i / 8);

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

  const cellOpacity = MATRIX_CELL_RING_STEP.map(step => step < 0 ? 1 : phase.interpolate({
    inputRange: MATRIX_INPUT_RANGE,
    outputRange: MATRIX_INPUT_RANGE.map((_, i) => 1 - Math.min((i - step + 8) % 8, 4) * 0.19),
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
                  animationTimingFunction: "linear",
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
            return (
              <View
                style={{
                  width: "100%",
                  height: "100%",
                  borderRadius: Math.max(1, Math.round((props.size ?? 16) * 0.12)),
                  backgroundColor: props.color ?? palette().accent,
                  opacity: shouldRunMatrix() ? cellOpacity[index] : index === 4 ? 1 : 0.62,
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
            easing: Easing.linear,
          }),
          Animated.timing(pulse, {
            toValue: 0,
            duration: 920,
            easing: Easing.linear,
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
    inputRange: [0, 0.5, 1],
    outputRange: [0.56, 1, 0.56],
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
      easing: MOTION_LINEAR,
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
      easing: MOTION_LINEAR,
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
      easing: MOTION_LINEAR,
    });
  });

  return (
    <View style={[props.style, motion.style]}>
      {props.children}
    </View>
  );
}

/** Mount heavy body content only after the first open. NSH retains its state. */
export function SmoothDisclosure(props: {
  open: () => boolean;
  style?: StyleProp<ViewStyle>;
  contentGap?: number;
  contentStyle?: StyleProp<ViewStyle>;
  children: JSX.Element;
  content: () => JSX.Element;
}) {
  const openedOnce = signal(untracked(() => props.open()));
  const contentMotion = enterMotion("fadeIn");
  effect(() => {
    if (props.open()) openedOnce.set(true);
  });
  return (
    <Collapsible
      open={props.open()}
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
 * GPU-composited chevron rotation (`0deg → 90deg`).
 * Replaces abrupt `chevron-right` / `chevron-down` icon swaps on collapsible rows.
 */
export function rotatingChevronStyle(expanded: boolean): ViewStyle {
  return {
    transform: [{ rotate: expanded ? "90deg" : "0deg" }],
    transitionProperty: motionReduced() ? "none" : "transform",
    transitionDuration: motionReduced() ? 0 : MOTION_DURATION.fast,
    transitionTimingFunction: MOTION_LINEAR,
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
      easing: MOTION_LINEAR,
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
                  easing: MOTION_LINEAR,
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
  const fadeOut = progress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });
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
    void progress.timing(1, { duration: MOTION_DURATION.contentSwap, easing: "linear" })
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
