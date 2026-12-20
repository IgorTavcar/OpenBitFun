// Intent-aware transcript scroll controller shared by primary, secondary,
// BTW, and cloud-superagent conversation threads.
//
// Design:
// 1. Native scroll physics stay in charge for manual interaction: wheel/trackpad
//    scrolling and momentum belong to the native `<List>` / `<Scroll>`.
// 2. Single owner of bottom-following: keep `maintainVisibleContentPosition={{}}`
//    for prepend anchoring only; when `following()` is true and content grows,
//    drive a velocity-continuous critically-damped spring on the native display
//    frame clock (`requestAnimationFrame`) via instant `scrollToOffset` writes
//    (`animated: false`). This avoids NSH's fixed-duration `animated: true`
//    retarget stalls and zero-velocity restarts, delivering true 120Hz glide.
//    Initial positioning, reduced motion, and large (>1 viewport) jumps still snap.
// 3. Immediate upward-intent detection: observes `onWheel`, `onScrollDragStart`,
//    and `onScroll` (including inside the bottom band) so the first upward
//    gesture detaches follow without fighting the user.
// 4. Overscroll, reflow, and prepend immunity: clamps `offset.y` to `[0, rawMax]`
//    so macOS rubber-band bounce and content shrinkage never falsely detach, and
//    requires genuine downward progress toward the end so prepend anchoring or
//    short underfilled lists never falsely re-lock follow.
// 5. Latch-proof upward history paging: unifies `<List onLoadMoreAtStart>`,
//    scroll-geometry near-start detection, upward wheel on shallow/underfilled
//    or unmeasured lists, and touch pull-down into one `onReachStart` contract,
//    eliminating the dead zone where NSH latches `onLoadMoreAtStart` while
//    `following()` is true.
// 6. Coarse signals only & constant work per scroll frame.

import { signal, type Point, type ScrollEvent, type Signal, type WheelEvent } from "nsh";
import { isHeadlessMotionSync, motionReduced } from "./ui/motion";

/** Matches `<List loadMoreAtStartThreshold={0.5}>` so scroll-geometry detection aligns with NSH. */
export const START_LOAD_THRESHOLD_RATIO = 0.5;

export interface ScrollContainerTarget {
  scrollToEnd(options?: { animated?: boolean }): void;
  scrollToOffset?(options: { offset: number; animated?: boolean }): void;
  scrollTo?(options: { x?: number; y?: number; animated?: boolean }): void;
}

export interface TranscriptScrollControllerOptions {
  /** Distance from the end (in points) within which downward scrolling re-engages follow. */
  reengageThreshold?: number;
  /** Optional distance threshold (in points) that toggles `farFromEnd`. */
  farThreshold?: number;
  /** Fraction of viewport height from the start that counts as near-start for upward paging. */
  startThresholdRatio?: number;
  /** Called whenever scroll settles at or re-engages the latest tail. */
  onAtBottom?: () => void;
  /** Called once when the viewport transitions from idle into active scrolling. */
  onScrollStart?: () => void;
  /** Called when a detached reader reaches the start edge or scrolls up at the top of a short list. */
  onReachStart?: () => void;
  /** Clock provider (injectable for deterministic tests). */
  now?: () => number;
  /** Injectable animation-frame scheduler for unit tests. */
  requestFrame?: (cb: (ts: number) => void) => number;
  cancelFrame?: (id: number) => void;
}

export interface TranscriptScrollSnapshot {
  following: boolean;
  offsetY: number;
  scrolled: boolean;
  farFromEnd: boolean;
}

export interface TranscriptScrollController {
  /** Whether the viewport is locked to follow new streaming output. */
  readonly following: Signal<boolean>;
  /** Whether the list is scrolled past the top (`clampedY > 4`). */
  readonly scrolled: Signal<boolean>;
  /** Whether the viewport is farther than `farThreshold` points from the end. */
  readonly farFromEnd: Signal<boolean>;
  /** Plain non-reactive check for whether the user is actively scrolling or flinging. */
  isScrolling(): boolean;
  /** Let a programmatic jump settle before prepending history to its target. */
  navigationSettlesAt(): number;
  /** The measured transcript fits in the viewport, so it cannot cross a paging threshold. */
  isUnderfilled(): boolean;
  /** Captures follow mode and scroll offset so a pane transfer can restore it. */
  snapshot(): TranscriptScrollSnapshot;
  /** Restores follow mode and schedules offset restoration for the next attached `<List>`. */
  restore(snapshot: TranscriptScrollSnapshot): void;
  /** Attaches or detaches the underlying `<List>` / `<Scroll>` ref. */
  attach(ref: ScrollContainerTarget | undefined): void;
  /** Binds or clears the handler invoked when upward paging should load earlier history. */
  setStartReachHandler(handler: (() => void) | null): void;
  /** Resets geometry and re-engages follow (e.g. session switch). */
  reset(): void;
  /** Cancels pending frames/timers and releases the attached ref. */
  dispose(): void;
  /** Observes `<List onLoadMoreAtStart>` without dropping latched approaches during follow mode. */
  handleLoadMoreAtStart(): void;
  /** Observes touch pull-down gestures when a short/unmeasured list cannot scroll further up. */
  handleTouchPullStart(): void;
  /** Observes wheel/trackpad scroll events without blocking native scrolling. */
  handleWheel(event: WheelEvent, onUnderfilledUp?: () => void): void;
  /** Observes the start of a touch or scrollbar drag. */
  handleScrollDragStart(event: { offset: Point }): void;
  /** Observes the end of a touch or scrollbar drag. */
  handleScrollDragEnd(event: { offset: Point }): void;
  /** Observes momentum start after a fling. */
  handleMomentumStart(event: { offset: Point }): void;
  /** Observes momentum end after a fling settles. */
  handleMomentumEnd(event: { offset: Point }): void;
  /** Observes native scroll offset & content size updates. */
  handleScroll(event: ScrollEvent): void;
  /** Notifies the controller that a live tail block grew by `deltaHeight` points. */
  handleTailResize(deltaHeight: number): void;
  /** Notifies the controller that transcript rows or content structurally changed. */
  notifyContentChanged(): void;
  /**
   * Scrolls by `deltaPoints` without re-engaging follow, to bring an expansion that
   * landed below the viewport into view (a folded group's steps, whose rows the list
   * inserts in place, leaving the rows under the click where they were). The list
   * clamps it inside its content.
   */
  revealPoints(deltaPoints: number): void;
  /**
   * Notifies the controller that older rows were prepended above an unchanged tail.
   * When following and the list already has scrollable extent, native
   * `maintainVisibleContentPosition` keeps the viewport anchored; when underfilled
   * or unmeasured, snap to the end immediately in the same frame so prepended
   * history never flashes over the tail. When detached, guard against native
   * anchor offset adjustments falsely re-engaging follow.
   */
  notifyPrepended(): void;
  /** Explicitly re-engages follow and scrolls to the latest end (e.g. Latest pill / Send). */
  jumpToEnd(options?: { animated?: boolean }): void;
  /**
   * Detaches auto-follow for an intentional programmatic jump (TurnJumpRail,
   * search match reveal) so initial frames near the bottom cannot accidentally
   * re-lock follow and upward paging waits for the jump to settle.
   */
  detachForNavigation(suppressMs?: number): void;
  /**
   * Detaches auto-follow when the reader explicitly requests earlier history
   * (e.g. pressing "Load earlier"), protecting against prepend bottom re-lock
   * without delaying subsequent upward paging.
   */
  detachForEarlierHistory(suppressMs?: number): void;
}

/** Default bottom re-engage band in points when scrolling downward. */
const DEFAULT_REENGAGE_THRESHOLD = 20;
/** Minimum upward delta (points) in `onScroll` that immediately detaches follow. */
const UPWARD_STEP_EPSILON = 2;
/** Minimum drop below adjusted high-water mark that detaches follow. */
const HIGH_WATER_DETACH_EPSILON = 4;
/** Grace period (ms) after upward wheel/scroll or prepend before bottom zone can re-engage. */
const WHEEL_DETACH_GRACE_MS = 340;
/** Quiet window (ms) after wheel/scroll before hover effects resume. */
const SCROLL_ACTIVE_SETTLE_MS = 140;
/** Window (ms) during which a recent downward wheel counts as downward intent. */
const DOWNWARD_WHEEL_INTENT_MS = 400;
/** Delay after smooth-scroll motion pauses before verifying newly measured cells did not outgrow the jump target. */
const JUMP_SETTLE_DELAY_MS = 180;
/** Bounded follow-up passes when `jumpToEnd({ animated: true })` crosses unmeasured virtualized cells. */
const JUMP_SETTLE_MAX_PASSES = 5;
/** Window (ms) in which an in-flight programmatic `scrollToOffset` echo may still land after `ScrollBy`. */
const PROGRAMMATIC_ECHO_TTL_MS = 250;
/** Max distance (points) for matching a native `onScroll` echo against an issued `scrollToOffset` (covers float32/Retina rounding). */
const PROGRAMMATIC_ECHO_EPSILON = 1.0;
/** Max queued programmatic offsets retained for FIFO echo matching. */
const MAX_PENDING_ISSUED_OFFSETS = 16;
/** Window (ms) after `notifyPrepended` to guard against stale pre-prepend coordinates before post-prepend `onScroll` lands. */
const PREPEND_ANCHOR_SYNC_MS = 180;
/** Window (ms) after structural content updates where an above-viewport shrink + below-viewport growth reflow must not detach follow. */
const CONTENT_REFLOW_GRACE_MS = 120;

/** Angular frequency (rad/s) of the critically-damped tail-follow spring. */
const FOLLOW_SPRING_OMEGA = 34;
/** Settle distance (points) below which the spring snaps cleanly to target. */
const FOLLOW_SPRING_STOP_DIST = 0.25;
/** Settle velocity (points/sec) below which the spring stops ticking. */
const FOLLOW_SPRING_STOP_VEL = 1.5;
/** Initial step (seconds) so the very first animation frame moves without stalling. */
const FOLLOW_SPRING_INITIAL_DT = 1 / 120;
/** Clamp frame delta (seconds) so background pauses never blow up integration. */
const FOLLOW_SPRING_MAX_DT = 0.05;

/**
 * Exact closed-form critically-damped spring step:
 * zero overshoot, unconditionally stable at any refresh rate (60–240Hz),
 * and C1-continuous velocity whenever `target` moves mid-flight.
 */
export function stepFollowSpring(
  pos: number,
  vel: number,
  target: number,
  dtSec: number,
  omega = FOLLOW_SPRING_OMEGA,
): { pos: number; vel: number } {
  const x0 = pos - target;
  const exp = Math.exp(-omega * dtSec);
  const c2 = vel + omega * x0;
  return {
    pos: target + (x0 + c2 * dtSec) * exp,
    vel: (vel - omega * c2 * dtSec) * exp,
  };
}

/**
 * Only animate if the destination viewport overlaps the current one. Flying
 * through unmounted history can re-anchor cells mid-flight, which looks like
 * an upward gesture to the follow controller.
 */
export function canAnimateTranscriptScroll(distance: number, viewportHeight: number): boolean {
  return Math.abs(distance) < viewportHeight && !motionReduced();
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function createTranscriptScrollController(
  options: TranscriptScrollControllerOptions = {},
): TranscriptScrollController {
  const reengageThreshold = options.reengageThreshold ?? DEFAULT_REENGAGE_THRESHOLD;
  const farThreshold = options.farThreshold ?? 0;
  const startThresholdRatio = options.startThresholdRatio ?? START_LOAD_THRESHOLD_RATIO;
  const now = options.now ?? (() => Date.now());
  const requestFrame =
    options.requestFrame ??
    ((cb: (ts: number) => void) =>
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : -1);
  const cancelFrame =
    options.cancelFrame ??
    ((id: number) => {
      if (id >= 0 && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(id);
      }
    });
  // Headless suites without an injected clock never see the user scrolling, so
  // hover assertions right after a programmatic scroll stay deterministic.
  const tracksActivity = options.now !== undefined || !isHeadlessMotionSync();

  const following = signal(true);
  const scrolled = signal(false);
  const farFromEnd = signal(false);

  let target: ScrollContainerTarget | undefined;
  let startReachHandler: (() => void) | null = options.onReachStart ?? null;
  let hasObservedScroll = false;
  let lastClampedY = 0;
  let lastRawMax = 0;
  let lastContentHeight = 0;
  let lastViewportHeight = 0;
  let pendingTailGrowth = 0;
  let highWaterY = 0;
  let lastScrolledState = false;
  let lastFarState = false;

  let userDragging = false;
  let inMomentum = false;
  /** When the last wheel or scroll step was seen; idle once `SCROLL_ACTIVE_SETTLE_MS` passed. */
  let lastActivityAt = Number.NEGATIVE_INFINITY;
  let dragStartY = 0;
  let wheelDetachUntil = 0;
  let navSuppressUntil = 0;
  let prependGraceUntil = 0;
  let prependAnchorUntil = 0;
  let awaitingPrependSync = false;
  let contentReflowGraceUntil = 0;
  let lastWheelDirection: "up" | "down" | null = null;
  let lastWheelAt = Number.NEGATIVE_INFINITY;

  /** Tracks whether NSH reported `onLoadMoreAtStart` while `following()` was true (and latched it). */
  let startEdgeObservedWhileFollowing = false;
  /** Tracks whether the detached viewport was already inside the near-start zone on the previous frame. */
  let wasNearStartWhileDetached = false;

  let followRafId: number | null = null;
  let followMode: "idle" | "snap" | "spring" = "idle";
  let springPos = 0;
  let springVel = 0;
  let springTarget = 0;
  let springLastTs = 0;
  let springReportedAtBottom = false;
  /** Highest offset issued by the active follow spring; prevents consecutive rAF frames from issuing decreasing offsets before `onScroll` echoes. */
  let lastIssuedOffset: number | null = null;
  /** FIFO queue of recent programmatic `scrollToOffset` writes used to recognize stale echoes that race with native `ScrollBy` / `follow_pin`. */
  const pendingIssuedOffsets: Array<{ offset: number; at: number }> = [];
  let restoreRafId: number | null = null;
  let unmeasuredUpProbeRafId: number | null = null;
  let deferredStartTimer: ReturnType<typeof setTimeout> | null = null;
  let jumpSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let jumpSettlePasses = 0;
  let pendingRestoreOffset: number | null = null;

  const setScrolledState = (next: boolean) => {
    if (next !== lastScrolledState) {
      lastScrolledState = next;
      scrolled.set(next);
    }
  };

  const setFarState = (next: boolean) => {
    if (next !== lastFarState) {
      lastFarState = next;
      farFromEnd.set(next);
    }
  };

  const isIdle = (at: number) => !userDragging && !inMomentum && at - lastActivityAt >= SCROLL_ACTIVE_SETTLE_MS;

  const markScrollActivity = () => {
    if (!tracksActivity) return;
    const at = now();
    if (isIdle(at)) options.onScrollStart?.();
    lastActivityAt = at;
  };

  const clearIssuedOffsets = () => {
    pendingIssuedOffsets.length = 0;
    lastIssuedOffset = null;
  };

  const pruneIssuedOffsets = (currentNow: number) => {
    let dropCount = 0;
    while (
      dropCount < pendingIssuedOffsets.length &&
      currentNow - pendingIssuedOffsets[dropCount]!.at > PROGRAMMATIC_ECHO_TTL_MS
    ) {
      dropCount += 1;
    }
    if (dropCount > 0) {
      pendingIssuedOffsets.splice(0, dropCount);
    }
  };

  const findMatchingIssuedOffset = (clampedY: number, rawY: number, clampMax?: number): number => {
    for (let i = pendingIssuedOffsets.length - 1; i >= 0; i -= 1) {
      const targetOffset = pendingIssuedOffsets[i]!.offset;
      const expected = clampMax !== undefined ? Math.min(targetOffset, clampMax) : targetOffset;
      if (
        Math.abs(clampedY - expected) <= PROGRAMMATIC_ECHO_EPSILON ||
        Math.abs(rawY - targetOffset) <= PROGRAMMATIC_ECHO_EPSILON
      ) {
        return i;
      }
    }
    return -1;
  };

  const cancelFollowFrame = () => {
    followMode = "idle";
    springVel = 0;
    springLastTs = 0;
    springReportedAtBottom = false;
    lastIssuedOffset = null;
    if (followRafId !== null) {
      cancelFrame(followRafId);
      followRafId = null;
    }
  };

  const cancelRestoreFrame = () => {
    if (restoreRafId !== null) {
      cancelFrame(restoreRafId);
      restoreRafId = null;
    }
  };

  const cancelUnmeasuredUpProbe = () => {
    if (unmeasuredUpProbeRafId !== null) {
      cancelFrame(unmeasuredUpProbeRafId);
      unmeasuredUpProbeRafId = null;
    }
  };

  const cancelDeferredStart = () => {
    if (deferredStartTimer !== null) {
      clearTimeout(deferredStartTimer);
      deferredStartTimer = null;
    }
  };

  const cancelJumpSettle = () => {
    if (jumpSettleTimer !== null) {
      clearTimeout(jumpSettleTimer);
      jumpSettleTimer = null;
    }
    jumpSettlePasses = 0;
  };

  const scheduleJumpSettle = () => {
    if (jumpSettleTimer !== null) {
      clearTimeout(jumpSettleTimer);
      jumpSettleTimer = null;
    }
    if (jumpSettlePasses <= 0 || !following() || userDragging || !target) return;
    jumpSettleTimer = setTimeout(() => {
      jumpSettleTimer = null;
      if (jumpSettlePasses <= 0 || !following() || userDragging || !target) {
        jumpSettlePasses = 0;
        return;
      }
      const distFromEnd = Math.max(0, lastRawMax - lastClampedY);
      if (hasObservedScroll && distFromEnd > 4) {
        jumpSettlePasses -= 1;
        target.scrollToEnd({ animated: false });
        options.onAtBottom?.();
        if (jumpSettlePasses > 0) {
          scheduleJumpSettle();
        }
      } else {
        jumpSettlePasses = 0;
      }
    }, JUMP_SETTLE_DELAY_MS);
  };

  const isUnderfilled = () => lastViewportHeight > 0 && lastRawMax <= HIGH_WATER_DETACH_EPSILON;

  const isNearStart = () =>
    hasObservedScroll &&
    lastViewportHeight > 0 &&
    lastClampedY <= lastViewportHeight * startThresholdRatio;

  const triggerStartReach = () => {
    if (!startReachHandler) return;
    const wait = navSuppressUntil - now();
    if (wait > 0) {
      if (deferredStartTimer !== null) return;
      deferredStartTimer = setTimeout(() => {
        deferredStartTimer = null;
        if (!startReachHandler) return;
        // Re-check in case a second programmatic navigation extended `navSuppressUntil`.
        if (now() < navSuppressUntil) {
          triggerStartReach();
          return;
        }
        if (following() && !isUnderfilled() && hasObservedScroll) return;
        if (isNearStart() || isUnderfilled() || !hasObservedScroll || startEdgeObservedWhileFollowing) {
          startEdgeObservedWhileFollowing = false;
          startReachHandler();
        }
      }, wait);
      return;
    }
    cancelDeferredStart();
    startEdgeObservedWhileFollowing = false;
    startReachHandler();
  };

  const scheduleUnmeasuredUpProbe = () => {
    if (!startReachHandler || hasObservedScroll) return;
    const syncHeadless = options.requestFrame === undefined && (isHeadlessMotionSync() || typeof requestAnimationFrame !== "function");
    if (syncHeadless) {
      triggerStartReach();
      return;
    }
    if (unmeasuredUpProbeRafId !== null) return;
    const id = requestFrame(() => {
      unmeasuredUpProbeRafId = null;
      // If native `onScroll` did not fire within a frame of an upward wheel,
      // the list is pinned at y=0 (underfilled) and cannot scroll up further.
      if (!hasObservedScroll) {
        triggerStartReach();
      }
    });
    if (id < 0) {
      triggerStartReach();
    } else {
      unmeasuredUpProbeRafId = id;
    }
  };

  const detachWithWheelGrace = (graceMs = WHEEL_DETACH_GRACE_MS) => {
    cancelFollowFrame();
    cancelJumpSettle();
    clearIssuedOffsets();
    awaitingPrependSync = false;
    prependAnchorUntil = 0;
    contentReflowGraceUntil = 0;
    if (following()) {
      following.set(false);
    }
    wheelDetachUntil = Math.max(wheelDetachUntil, now() + graceMs);
  };

  const issueInstantOffset = (offset: number) => {
    if (!target) return;
    if (target.scrollToOffset || target.scrollTo) {
      const currentNow = now();
      pruneIssuedOffsets(currentNow);
      pendingIssuedOffsets.push({ offset, at: currentNow });
      if (pendingIssuedOffsets.length > MAX_PENDING_ISSUED_OFFSETS) {
        pendingIssuedOffsets.splice(0, pendingIssuedOffsets.length - MAX_PENDING_ISSUED_OFFSETS);
      }
      lastIssuedOffset = offset;
      if (target.scrollToOffset) target.scrollToOffset({ offset, animated: false });
      else target.scrollTo!({ y: offset, animated: false });
      return;
    }
    lastIssuedOffset = null;
    target.scrollToEnd({ animated: false });
  };

  const tickFollow = (ts: number) => {
    followRafId = null;
    if (!following() || userDragging || !target) {
      cancelFollowFrame();
      return;
    }
    if (followMode === "snap") {
      followMode = "idle";
      springVel = 0;
      springLastTs = 0;
      springReportedAtBottom = false;
      lastIssuedOffset = null;
      target.scrollToEnd({ animated: false });
      options.onAtBottom?.();
      return;
    }
    if (followMode !== "spring") return;

    // Reconcile with the latest native scroll bounds in case content grew, shrank, or
    // NSH itself already moved the viewport forward (e.g. initialScrollAtEnd pin).
    // Never rewind `springPos` behind an already-issued offset when multiple 120Hz frames
    // execute before the platform delivers the previous frame's `onScroll` echo.
    if (hasObservedScroll) {
      if (lastRawMax > springTarget) springTarget = lastRawMax;
      const monotonicFloor = Math.max(lastClampedY, lastIssuedOffset ?? 0);
      if (monotonicFloor > springPos) {
        springPos = monotonicFloor;
      }
      if (springPos >= springTarget - FOLLOW_SPRING_STOP_DIST) {
        const finalTarget = springTarget;
        springPos = finalTarget;
        springVel = 0;
        springLastTs = 0;
        followMode = "idle";
        springReportedAtBottom = false;
        const alreadyIssued = lastIssuedOffset !== null && finalTarget <= lastIssuedOffset + 0.05;
        lastIssuedOffset = null;
        if (finalTarget - lastClampedY > 0.05 && !alreadyIssued) {
          issueInstantOffset(finalTarget);
        }
        return;
      }
    }

    const dtSec =
      springLastTs > 0
        ? clamp((ts - springLastTs) / 1000, 0.001, FOLLOW_SPRING_MAX_DT)
        : FOLLOW_SPRING_INITIAL_DT;
    springLastTs = ts;

    const next = stepFollowSpring(springPos, springVel, springTarget, dtSec);
    // Tail-following must never pull the viewport backward behind either the
    // observed native offset or an already-issued in-flight spring offset.
    const floorY = Math.max(hasObservedScroll ? lastClampedY : 0, lastIssuedOffset ?? 0);
    springPos = Math.max(floorY, next.pos);
    springVel = next.pos < floorY ? 0 : next.vel;

    if (!springReportedAtBottom) {
      springReportedAtBottom = true;
      options.onAtBottom?.();
    }

    const remaining = springTarget - springPos;
    if (Math.abs(remaining) <= FOLLOW_SPRING_STOP_DIST && Math.abs(springVel) <= FOLLOW_SPRING_STOP_VEL) {
      const finalTarget = springTarget;
      springPos = finalTarget;
      springVel = 0;
      springLastTs = 0;
      followMode = "idle";
      springReportedAtBottom = false;
      const alreadyIssued = lastIssuedOffset !== null && finalTarget <= lastIssuedOffset + 0.05;
      lastIssuedOffset = null;
      if (!alreadyIssued) {
        issueInstantOffset(finalTarget);
      }
      return;
    }

    issueInstantOffset(springPos);
    const id = requestFrame(tickFollow);
    if (id < 0) {
      followMode = "idle";
      springVel = 0;
      springLastTs = 0;
      springReportedAtBottom = false;
      lastIssuedOffset = null;
      target.scrollToEnd({ animated: false });
    } else {
      followRafId = id;
    }
  };

  const scheduleFollowEnd = (measuredEnd?: number) => {
    if (!following() || userDragging || !target) return;
    const syncHeadless = options.requestFrame === undefined && (isHeadlessMotionSync() || typeof requestAnimationFrame !== "function");
    if (syncHeadless) {
      cancelFollowFrame();
      target.scrollToEnd({ animated: false });
      options.onAtBottom?.();
      return;
    }

    const canSpring =
      measuredEnd !== undefined &&
      hasObservedScroll &&
      lastViewportHeight > 0 &&
      (target.scrollToOffset !== undefined || target.scrollTo !== undefined);

    if (canSpring) {
      const dest = Math.max(0, measuredEnd);
      const basePos = followMode === "spring" ? springPos : lastClampedY;
      if (dest <= basePos + FOLLOW_SPRING_STOP_DIST) {
        return;
      }
      if (!canAnimateTranscriptScroll(dest - basePos, lastViewportHeight)) {
        // Large jump (> 1 viewport) or reduced motion: snap cleanly instead of flying through unmounted cells.
        cancelFollowFrame();
        followMode = "snap";
      } else {
        if (followMode !== "spring") {
          springPos = lastClampedY;
          springVel = 0;
          springLastTs = 0;
          springTarget = dest;
          springReportedAtBottom = false;
          followMode = "spring";
        } else {
          // Spring already in flight: retarget seamlessly without resetting velocity or stalling a frame.
          springTarget = Math.max(springTarget, dest);
        }
      }
    } else if (followMode !== "spring") {
      followMode = "snap";
    } else {
      // Structural update while spring is already gliding: let the spring keep running smoothly.
      return;
    }

    if (followRafId !== null) return;
    const id = requestFrame(tickFollow);
    if (id < 0) {
      cancelFollowFrame();
      target.scrollToEnd({ animated: false });
      options.onAtBottom?.();
    } else {
      followRafId = id;
    }
  };

  const reset = () => {
    cancelFollowFrame();
    cancelJumpSettle();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    cancelDeferredStart();
    clearIssuedOffsets();
    pendingRestoreOffset = null;
    hasObservedScroll = false;
    lastClampedY = 0;
    lastRawMax = 0;
    lastContentHeight = 0;
    lastViewportHeight = 0;
    pendingTailGrowth = 0;
    highWaterY = 0;
    userDragging = false;
    inMomentum = false;
    lastActivityAt = Number.NEGATIVE_INFINITY;
    dragStartY = 0;
    wheelDetachUntil = 0;
    navSuppressUntil = 0;
    prependGraceUntil = 0;
    prependAnchorUntil = 0;
    awaitingPrependSync = false;
    contentReflowGraceUntil = 0;
    lastWheelDirection = null;
    lastWheelAt = Number.NEGATIVE_INFINITY;
    startEdgeObservedWhileFollowing = false;
    wasNearStartWhileDetached = false;
    setScrolledState(false);
    setFarState(false);
    following.set(true);
  };

  const snapshot = (): TranscriptScrollSnapshot => ({
    following: following(),
    offsetY: lastClampedY,
    scrolled: lastScrolledState,
    farFromEnd: lastFarState,
  });

  const restore = (state: TranscriptScrollSnapshot) => {
    cancelFollowFrame();
    cancelJumpSettle();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    cancelDeferredStart();
    clearIssuedOffsets();
    hasObservedScroll = false;
    lastClampedY = Math.max(0, Number.isFinite(state.offsetY) ? state.offsetY : 0);
    lastRawMax = 0;
    lastContentHeight = 0;
    lastViewportHeight = 0;
    pendingTailGrowth = 0;
    highWaterY = lastClampedY;
    userDragging = false;
    inMomentum = false;
    lastActivityAt = Number.NEGATIVE_INFINITY;
    dragStartY = 0;
    wheelDetachUntil = 0;
    prependGraceUntil = 0;
    prependAnchorUntil = 0;
    awaitingPrependSync = false;
    contentReflowGraceUntil = 0;
    lastWheelDirection = null;
    lastWheelAt = Number.NEGATIVE_INFINITY;
    startEdgeObservedWhileFollowing = false;
    wasNearStartWhileDetached = false;
    navSuppressUntil = state.following ? 0 : now() + 500;
    pendingRestoreOffset = state.following ? null : lastClampedY;
    setScrolledState(state.scrolled);
    setFarState(state.farFromEnd);
    following.set(state.following);
  };

  const handleLoadMoreAtStart = () => {
    if (following()) {
      // NSH edge-latches `onLoadMoreAtStart` per `(near_start, count)`. Record
      // that the start edge was already reached so detaching follow immediately
      // triggers upward paging even if NSH stays latched.
      startEdgeObservedWhileFollowing = true;
      return;
    }
    triggerStartReach();
  };

  const handleTouchPullStart = () => {
    if (isUnderfilled() || !hasObservedScroll || isNearStart() || startEdgeObservedWhileFollowing) {
      triggerStartReach();
    }
  };

  const handleWheel = (event: WheelEvent, onUnderfilledUp?: () => void) => {
    // Ignore pinch-to-zoom gestures (Ctrl + wheel on Windows/web).
    if (event.modifiers?.control) return;
    const dy = event.delta.y;
    const dx = event.delta.x;
    if (Math.abs(dy) < 0.5) return;
    if (Math.abs(dx) > Math.abs(dy) * 1.5 && Math.abs(dy) < 2) return;

    markScrollActivity();
    cancelRestoreFrame();
    clearIssuedOffsets();
    contentReflowGraceUntil = 0;
    pendingRestoreOffset = null;

    if (dy < -0.5) {
      lastWheelDirection = "up";
      lastWheelAt = now();
      const verticalUp = Math.abs(dx) < -dy;
      // Only detach when the list actually has scrollable extent or scroll offset.
      if (lastRawMax > HIGH_WATER_DETACH_EPSILON || lastClampedY > HIGH_WATER_DETACH_EPSILON) {
        detachWithWheelGrace();
        if (verticalUp && (isNearStart() || startEdgeObservedWhileFollowing)) {
          wasNearStartWhileDetached = isNearStart();
          triggerStartReach();
        }
      } else if (isUnderfilled() && verticalUp) {
        onUnderfilledUp?.();
        triggerStartReach();
      } else if (!hasObservedScroll && verticalUp) {
        if (startEdgeObservedWhileFollowing) {
          triggerStartReach();
        } else {
          scheduleUnmeasuredUpProbe();
        }
      }
      return;
    }

    // Downward wheel clears upward-wheel and prepend grace immediately so
    // reversing back toward the tail feels responsive.
    cancelUnmeasuredUpProbe();
    lastWheelDirection = "down";
    lastWheelAt = now();
    wheelDetachUntil = 0;
    prependGraceUntil = 0;
    if (
      !following() &&
      !userDragging &&
      now() >= navSuppressUntil &&
      hasObservedScroll &&
      lastRawMax - lastClampedY <= reengageThreshold
    ) {
      following.set(true);
      highWaterY = lastClampedY;
      wasNearStartWhileDetached = false;
      options.onAtBottom?.();
    }
  };

  const handleScrollDragStart = (event: { offset: Point }) => {
    markScrollActivity();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    pendingRestoreOffset = null;
    userDragging = true;
    dragStartY = hasObservedScroll
      ? clamp(event.offset.y, 0, Math.max(lastRawMax, event.offset.y))
      : Math.max(0, event.offset.y);
    cancelFollowFrame();
    cancelJumpSettle();
    clearIssuedOffsets();
    contentReflowGraceUntil = 0;
  };

  const handleScrollDragEnd = (event: { offset: Point }) => {
    userDragging = false;
    markScrollActivity();
    cancelRestoreFrame();
    clearIssuedOffsets();
    contentReflowGraceUntil = 0;
    pendingRestoreOffset = null;
    const endY = hasObservedScroll
      ? clamp(event.offset.y, 0, Math.max(lastRawMax, event.offset.y))
      : Math.max(0, event.offset.y);
    if (following()) {
      if (endY < dragStartY - 3) {
        detachWithWheelGrace();
        if (isNearStart() || startEdgeObservedWhileFollowing) {
          wasNearStartWhileDetached = isNearStart();
          triggerStartReach();
        }
      } else if (hasObservedScroll && lastRawMax - endY > 2) {
        scheduleFollowEnd();
      }
    } else if (
      now() >= Math.max(navSuppressUntil, prependGraceUntil) &&
      hasObservedScroll &&
      lastRawMax > HIGH_WATER_DETACH_EPSILON &&
      lastRawMax - endY <= reengageThreshold &&
      (endY > dragStartY + 2 || lastRawMax - endY <= 4)
    ) {
      following.set(true);
      highWaterY = endY;
      wasNearStartWhileDetached = false;
      options.onAtBottom?.();
    }
  };

  const handleMomentumStart = () => {
    markScrollActivity();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    pendingRestoreOffset = null;
    inMomentum = true;
    clearIssuedOffsets();
    contentReflowGraceUntil = 0;
    if (!following()) {
      cancelFollowFrame();
    }
  };

  const handleMomentumEnd = () => {
    inMomentum = false;
    // The fling has settled: hover may resume at once.
    lastActivityAt = Number.NEGATIVE_INFINITY;
    const suppressUntil = Math.max(wheelDetachUntil, navSuppressUntil, prependGraceUntil);
    if (
      !following() &&
      !userDragging &&
      now() >= suppressUntil &&
      hasObservedScroll &&
      lastRawMax > HIGH_WATER_DETACH_EPSILON &&
      lastRawMax - lastClampedY <= 4
    ) {
      following.set(true);
      highWaterY = lastClampedY;
      wasNearStartWhileDetached = false;
      options.onAtBottom?.();
    }
  };

  const handleScroll = (event: ScrollEvent) => {
    cancelUnmeasuredUpProbe();

    const currentNow = now();
    pruneIssuedOffsets(currentNow);

    const contentHeight = Math.max(0, event.contentSize.height);
    const viewportHeight = Math.max(0, event.size.height);
    const rawMax = Math.max(0, contentHeight - viewportHeight);
    const clampedY = clamp(event.offset.y, 0, rawMax);
    const distFromEnd = Math.max(0, rawMax - clampedY);

    const prevObserved = hasObservedScroll;
    const prevClampedY = lastClampedY;
    const prevRawMax = lastRawMax;
    const prevContentHeight = lastContentHeight;
    const prevViewportHeight = lastViewportHeight;
    const prevDistFromEnd = prevObserved ? Math.max(0, prevRawMax - prevClampedY) : distFromEnd;
    const maxShrink = prevObserved ? Math.max(0, prevRawMax - rawMax) : 0;
    const resized = prevObserved && Math.abs(viewportHeight - prevViewportHeight) > 1;
    const contentHeightChanged = prevObserved && Math.abs(contentHeight - prevContentHeight) > 0.5;
    const recentUpwardWheel =
      lastWheelDirection === "up" && currentNow - lastWheelAt <= WHEEL_DETACH_GRACE_MS;

    if (awaitingPrependSync && (!prevObserved || contentHeight > prevContentHeight + 0.5 || clampedY > prevClampedY + 0.5)) {
      awaitingPrependSync = false;
    }

    hasObservedScroll = true;
    lastClampedY = clampedY;
    lastRawMax = rawMax;
    lastContentHeight = contentHeight;
    lastViewportHeight = viewportHeight;
    pendingTailGrowth = 0;

    if (prevObserved && Math.abs(clampedY - prevClampedY) > 0.5) {
      markScrollActivity();
    }

    setScrolledState(clampedY > 4);
    if (farThreshold > 0) {
      setFarState(distFromEnd > farThreshold);
    }

    if (maxShrink > 0) {
      highWaterY = Math.max(0, highWaterY - maxShrink);
      if (lastIssuedOffset !== null) {
        lastIssuedOffset = Math.min(lastIssuedOffset, rawMax);
      }
      if (followMode === "spring") {
        springTarget = Math.min(springTarget, rawMax);
        springPos = Math.min(springPos, rawMax);
      }
    }
    if (highWaterY > rawMax) {
      highWaterY = rawMax;
    }

    const adjustedPrevY = Math.max(0, prevClampedY - maxShrink);
    const steppedUp = prevObserved && clampedY < adjustedPrevY - UPWARD_STEP_EPSILON;
    const droppedBelowHighWater = prevObserved && clampedY < highWaterY - HIGH_WATER_DETACH_EPSILON;
    const draggedUp = userDragging && clampedY < dragStartY - UPWARD_STEP_EPSILON;
    const movedUp = steppedUp || droppedBelowHighWater || draggedUp;
    const nearStartNow = isNearStart();

    if (!nearStartNow) {
      startEdgeObservedWhileFollowing = false;
    }

    if (following() && movedUp) {
      // An in-flight programmatic `scrollToOffset` can arrive just after NSH's own
      // `ScrollBy` (row measurement, `follow_pin`, or prepend anchor) shifted the
      // viewport forward. Recognize the stale echo, keep follow locked, and recover
      // forward instead of detaching or jumping back up the transcript.
      const echoIndex =
        !userDragging && !inMomentum && !recentUpwardWheel
          ? findMatchingIssuedOffset(clampedY, event.offset.y)
          : -1;
      if (echoIndex >= 0) {
        pendingIssuedOffsets.splice(0, echoIndex + 1);
        lastIssuedOffset = null;
        highWaterY = clampedY;
        if (followMode === "spring") {
          springPos = Math.min(springPos, clampedY);
          springVel = 0;
          springLastTs = 0;
        }
        if (distFromEnd > 0.5) {
          if (awaitingPrependSync || currentNow < prependAnchorUntil) {
            cancelFollowFrame();
            target?.scrollToEnd({ animated: false });
            options.onAtBottom?.();
          } else {
            scheduleFollowEnd(rawMax);
          }
        }
        return;
      }

      // A viewport resize or a structural settle update can shrink a row above the
      // viewport (triggering a negative NSH anchor `ScrollBy`) in the same commit
      // that a row below grows (footer, file changes, or active reveal curtain).
      // Wheel intent already detached in handleWheel. Never override a drag,
      // momentum, or a keyboard/non-wheel scroll where `contentHeight` is unchanged.
      const structuralReflow =
        !userDragging &&
        !inMomentum &&
        !recentUpwardWheel &&
        ((resized && prevDistFromEnd <= 4) ||
          (contentHeightChanged && currentNow < contentReflowGraceUntil));
      if (structuralReflow) {
        highWaterY = clampedY;
        lastIssuedOffset = null;
        if (followMode === "spring") {
          springPos = Math.min(springPos, clampedY);
          springVel = 0;
          springLastTs = 0;
        }
        if (distFromEnd > (resized ? 4 : 0.5)) {
          scheduleFollowEnd(resized ? undefined : rawMax);
        }
        return;
      }

      // Detach immediately even if the user is still inside the bottom band.
      detachWithWheelGrace();
      wasNearStartWhileDetached = nearStartNow;
      if (nearStartNow || startEdgeObservedWhileFollowing) {
        triggerStartReach();
      }
      return;
    }

    if (following()) {
      const ackIndex = findMatchingIssuedOffset(clampedY, event.offset.y, rawMax);
      if (ackIndex >= 0) {
        pendingIssuedOffsets.splice(0, ackIndex + 1);
      }
      // Already at the tail: `onAtBottom` fired when follow engaged and fires
      // with every follow frame, never once per scroll frame.
      if (clampedY > highWaterY) {
        highWaterY = clampedY;
      }
      if (followMode === "spring") {
        if (clampedY > springPos) {
          springPos = clampedY;
        }
        if (rawMax > springTarget) {
          springTarget = rawMax;
        }
        if (springPos >= springTarget - 0.05 && distFromEnd <= 0.05) {
          cancelFollowFrame();
        }
      }
      wasNearStartWhileDetached = false;
      if (jumpSettlePasses > 0 && !userDragging) {
        // Re-arm the settle check so we wait for smooth animation to finish,
        // then snap if newly bound virtualized cells grew `contentHeight` past
        // the initial `scrollToEnd` target.
        scheduleJumpSettle();
      } else if (
        !userDragging &&
        prevObserved &&
        distFromEnd > 0.5 &&
        (rawMax > prevRawMax + 0.5 || resized)
      ) {
        // Content expanded (for example, viewport resize re-wrapped markdown or
        // bottom cells measured taller) while following tail: stay pinned at end.
        const snapNow = resized || awaitingPrependSync || currentNow < prependAnchorUntil;
        scheduleFollowEnd(snapNow ? undefined : rawMax);
      }
      return;
    }

    // Currently detached: re-engage only on genuine downward progress toward
    // the end (never from a prepend anchor offset shift or an underfilled list).
    const suppressUntil = Math.max(wheelDetachUntil, navSuppressUntil, prependGraceUntil);
    const movedCloserToEnd = prevObserved && distFromEnd < prevDistFromEnd - 0.5;
    const recentDownwardWheel =
      lastWheelDirection === "down" && currentNow - lastWheelAt <= DOWNWARD_WHEEL_INTENT_MS;
    const atExactEndWithIntent =
      rawMax > HIGH_WATER_DETACH_EPSILON &&
      distFromEnd <= 4 &&
      (movedCloserToEnd || recentDownwardWheel);

    if (
      distFromEnd <= reengageThreshold &&
      !userDragging &&
      !movedUp &&
      currentNow >= suppressUntil &&
      (movedCloserToEnd || atExactEndWithIntent)
    ) {
      following.set(true);
      highWaterY = clampedY;
      wasNearStartWhileDetached = false;
      options.onAtBottom?.();
      return;
    }

    if (nearStartNow) {
      const enteredNearStart = !wasNearStartWhileDetached;
      wasNearStartWhileDetached = true;
      if (enteredNearStart || movedUp || startEdgeObservedWhileFollowing) {
        triggerStartReach();
      }
    } else {
      wasNearStartWhileDetached = false;
    }
  };

  const handleTailResize = (deltaHeight: number) => {
    if (!following() || userDragging || !target) return;
    if (!Number.isFinite(deltaHeight) || deltaHeight <= 0.1) return;

    if (awaitingPrependSync && now() < prependAnchorUntil) {
      // Earlier rows were just prepended above the viewport; wait for the
      // post-prepend `onScroll` before issuing absolute offsets so we never
      // write a stale pre-prepend coordinate back over the list.
      scheduleFollowEnd();
      return;
    }

    pendingTailGrowth += deltaHeight;
    if (
      hasObservedScroll &&
      lastViewportHeight > 0 &&
      lastContentHeight + pendingTailGrowth <= lastViewportHeight - 1
    ) {
      return;
    }
    scheduleFollowEnd(lastContentHeight + pendingTailGrowth - lastViewportHeight);
  };

  const notifyContentChanged = () => {
    if (!following() || userDragging || !target) return;
    contentReflowGraceUntil = Math.max(contentReflowGraceUntil, now() + CONTENT_REFLOW_GRACE_MS);
    scheduleFollowEnd();
  };

  const revealPoints = (deltaPoints: number) => {
    if (!target || userDragging || !hasObservedScroll) return;
    if (!Number.isFinite(deltaPoints) || Math.abs(deltaPoints) < 0.5) return;
    cancelFollowFrame();
    cancelJumpSettle();
    clearIssuedOffsets();
    contentReflowGraceUntil = 0;
    if (following()) following.set(false);
    target.scrollToOffset?.({
      offset: lastClampedY + deltaPoints,
      animated: canAnimateTranscriptScroll(deltaPoints, lastViewportHeight),
    });
  };

  const notifyPrepended = () => {
    if (!following()) {
      // Guard detached readers against native `maintainVisibleContentPosition`
      // offset shifts falsely re-engaging follow.
      prependGraceUntil = Math.max(prependGraceUntil, now() + WHEEL_DETACH_GRACE_MS);
      return;
    }
    if (userDragging || !target) return;
    pendingTailGrowth = 0;
    awaitingPrependSync = true;
    prependAnchorUntil = Math.max(prependAnchorUntil, now() + PREPEND_ANCHOR_SYNC_MS);
    if (hasObservedScroll && !isUnderfilled()) {
      if (followMode === "spring") {
        // Cancel the active spring whose target is in stale pre-prepend coordinates
        // and finish via a coordinate-free end snap once the prepend commits.
        cancelFollowFrame();
        scheduleFollowEnd();
      } else {
        lastIssuedOffset = null;
      }
      return;
    }
    cancelFollowFrame();
    target.scrollToEnd({ animated: false });
    options.onAtBottom?.();
  };

  const jumpToEnd = (jumpOptions?: { animated?: boolean }) => {
    wheelDetachUntil = 0;
    navSuppressUntil = 0;
    prependGraceUntil = 0;
    pendingTailGrowth = 0;
    cancelFollowFrame();
    cancelJumpSettle();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    cancelDeferredStart();
    pendingRestoreOffset = null;
    wasNearStartWhileDetached = false;
    following.set(true);
    highWaterY = lastClampedY;
    if (!target) return;
    const animated = Boolean(jumpOptions?.animated) && !isHeadlessMotionSync() &&
      canAnimateTranscriptScroll(lastRawMax - lastClampedY, lastViewportHeight);
    target.scrollToEnd({ animated });
    if (!animated) {
      scheduleFollowEnd();
    } else {
      jumpSettlePasses = JUMP_SETTLE_MAX_PASSES;
      scheduleJumpSettle();
    }
    options.onAtBottom?.();
  };

  const detachForNavigation = (suppressMs = 500) => {
    cancelFollowFrame();
    cancelJumpSettle();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    cancelDeferredStart();
    clearIssuedOffsets();
    awaitingPrependSync = false;
    prependAnchorUntil = 0;
    contentReflowGraceUntil = 0;
    pendingRestoreOffset = null;
    if (following()) {
      following.set(false);
    }
    navSuppressUntil = Math.max(navSuppressUntil, now() + suppressMs);
  };

  const detachForEarlierHistory = (suppressMs = WHEEL_DETACH_GRACE_MS) => {
    cancelFollowFrame();
    cancelJumpSettle();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    clearIssuedOffsets();
    awaitingPrependSync = false;
    prependAnchorUntil = 0;
    contentReflowGraceUntil = 0;
    pendingRestoreOffset = null;
    if (following()) {
      following.set(false);
    }
    prependGraceUntil = Math.max(prependGraceUntil, now() + suppressMs);
  };

  const dispose = () => {
    cancelFollowFrame();
    cancelJumpSettle();
    cancelRestoreFrame();
    cancelUnmeasuredUpProbe();
    cancelDeferredStart();
    clearIssuedOffsets();
    awaitingPrependSync = false;
    prependAnchorUntil = 0;
    contentReflowGraceUntil = 0;
    pendingRestoreOffset = null;
    userDragging = false;
    inMomentum = false;
    lastActivityAt = Number.NEGATIVE_INFINITY;
    startEdgeObservedWhileFollowing = false;
    wasNearStartWhileDetached = false;
    target = undefined;
  };

  return {
    following,
    scrolled,
    farFromEnd,
    isScrolling: () => !isIdle(now()),
    navigationSettlesAt: () => navSuppressUntil,
    isUnderfilled,
    snapshot,
    restore,
    attach: ref => {
      target = ref;
      if (!ref || pendingRestoreOffset === null) return;
      const offset = pendingRestoreOffset;
      pendingRestoreOffset = null;
      cancelRestoreFrame();
      ref.scrollToOffset?.({ offset, animated: false });
      const syncHeadless = options.requestFrame === undefined && (isHeadlessMotionSync() || typeof requestAnimationFrame !== "function");
      if (!syncHeadless) {
        const id = requestFrame(() => {
          restoreRafId = null;
          if (target !== ref || following() || userDragging) return;
          ref.scrollToOffset?.({ offset, animated: false });
        });
        if (id >= 0) restoreRafId = id;
      }
    },
    setStartReachHandler: handler => {
      startReachHandler = handler;
      if (!handler) {
        cancelUnmeasuredUpProbe();
        cancelDeferredStart();
      }
    },
    reset,
    dispose,
    handleLoadMoreAtStart,
    handleTouchPullStart,
    handleWheel,
    handleScrollDragStart,
    handleScrollDragEnd,
    handleMomentumStart,
    handleMomentumEnd,
    handleScroll,
    handleTailResize,
    notifyContentChanged,
    revealPoints,
    notifyPrepended,
    jumpToEnd,
    detachForNavigation,
    detachForEarlierHistory,
  };
}
