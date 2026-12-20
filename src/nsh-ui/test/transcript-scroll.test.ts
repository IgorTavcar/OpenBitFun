// Verifies intent-aware transcript auto-follow: immediate upward wheel/drag/scroll
// detach with zero fight, macOS overscroll bounce & reflow immunity, 120Hz
// velocity-continuous critically-damped spring tail-following, coarse threshold
// signals, and active-scroll hover suppression.

import { expect, test } from "nsh/test";
import type { ScrollEvent, WheelEvent } from "nsh";
import {
  canAnimateTranscriptScroll,
  createTranscriptScrollController,
  stepFollowSpring,
  type ScrollContainerTarget,
} from "../src/transcriptScroll";
import {
  blocksForLiveTurn,
  blocksForSingleTurn,
  buildLiveDisplayBlocks,
  buildTranscriptBlockProjection,
  TRANSCRIPT_TURN_GAP,
  type TurnRow,
} from "../src/transcript/projection";
import { hasVisibleTextFrom, type LiveModelRound } from "../src/agentEvents";

function scrollEvent(y: number, contentHeight: number, viewportHeight = 600): ScrollEvent {
  return {
    offset: { x: 0, y },
    contentSize: { width: 800, height: contentHeight },
    size: { width: 800, height: viewportHeight },
    zoomScale: 1,
  };
}

function wheelEvent(dy: number, dx = 0, control = false): WheelEvent {
  return {
    position: { x: 100, y: 100 },
    pagePosition: { x: 100, y: 100 },
    delta: { x: dx, y: dy },
    deltaMode: "points",
    modifiers: { shift: false, control, alt: false, platform: false, altGraph: false },
  };
}

function createHarness(farThreshold = 0) {
  let clockMs = 10_000;
  let nextFrameId = 1;
  const frames = new Map<number, (ts: number) => void>();
  const calls: Array<{ kind: "end" | "offset"; offset?: number; animated?: boolean }> = [];

  const target: ScrollContainerTarget = {
    scrollToEnd(opts) {
      calls.push({ kind: "end", animated: opts?.animated });
    },
    scrollToOffset(opts) {
      calls.push({ kind: "offset", offset: opts.offset, animated: opts.animated });
    },
  };

  let atBottomCount = 0;
  let scrollStartCount = 0;
  const ctrl = createTranscriptScrollController({
    farThreshold,
    now: () => clockMs,
    onAtBottom: () => {
      atBottomCount += 1;
    },
    onScrollStart: () => {
      scrollStartCount += 1;
    },
    requestFrame: cb => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: id => {
      frames.delete(id);
    },
  });
  ctrl.attach(target);

  const flushFrame = (dt = 16.67) => {
    clockMs += dt;
    const pending = [...frames.entries()];
    frames.clear();
    for (const [, cb] of pending) cb(clockMs);
  };

  return {
    ctrl,
    calls,
    get atBottomCount() {
      return atBottomCount;
    },
    get scrollStartCount() {
      return scrollStartCount;
    },
    advanceClock(ms: number) {
      clockMs += ms;
    },
    flushFrame,
    pendingFrameCount: () => frames.size,
  };
}

test("upward wheel immediately detaches auto-follow even inside the bottom band and stays detached", () => {
  const h = createHarness();
  // Currently sitting at the bottom of a scrollable 1200px transcript (max = 600).
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.ctrl.following()).toBe(true);

  // User starts scrolling up with trackpad (-6px -> y = 594, still within 20px of bottom).
  h.ctrl.handleWheel(wheelEvent(-6));
  expect(h.ctrl.following()).toBe(false);
  expect(h.ctrl.navigationSettlesAt()).toBe(0);

  // Immediate native onScroll at y=594 must NOT re-lock follow during grace window.
  h.ctrl.handleScroll(scrollEvent(594, 1200, 600));
  expect(h.ctrl.following()).toBe(false);

  // Streaming keeps arriving: controller must NOT issue scrollToEnd / scrollToOffset.
  h.calls.length = 0;
  h.ctrl.handleTailResize(24);
  h.ctrl.notifyContentChanged();
  h.flushFrame();
  expect(h.calls.length).toBe(0);

  // Reversing direction downward back to bottom re-engages immediately.
  h.ctrl.handleWheel(wheelEvent(10));
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.ctrl.following()).toBe(true);
});

test("only an upward wheel on a measured short transcript requests older history", () => {
  const { ctrl } = createHarness();
  let requests = 0;
  const wheel = (dy: number, dx = 0, control = false) => ctrl.handleWheel(wheelEvent(dy, dx, control), () => { requests++; });
  wheel(-20);
  ctrl.handleScroll(scrollEvent(0, 480));
  wheel(20);
  wheel(-20, 30);
  wheel(-20, 0, true);
  expect(requests).toBe(0);
  wheel(-20);
  expect(requests).toBe(1);
  ctrl.handleScroll(scrollEvent(1, 602));
  wheel(-20);
  expect(requests).toBe(2);
  ctrl.handleScroll(scrollEvent(200, 1500));
  wheel(-20);
  ctrl.reset();
  wheel(-20);
  expect(requests).toBe(2);
});

test("macOS rubber-band overscroll bounce past max never falsely detaches auto-follow", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.ctrl.following()).toBe(true);

  // Rubber-band overscroll pulls y past max (622 > 600), then springs back to 600.
  h.ctrl.handleScroll(scrollEvent(622, 1200, 600));
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.ctrl.following()).toBe(true);
});

test("viewport growth and content shrinkage never falsely detach auto-follow", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.ctrl.following()).toBe(true);

  // Composer collapses -> viewport grows 600 -> 680, native clamps y 600 -> 520.
  h.ctrl.handleScroll(scrollEvent(520, 1200, 680));
  expect(h.ctrl.following()).toBe(true);

  // Thinking block collapses -> content shrinks 1200 -> 1080, native clamps y 520 -> 400.
  h.ctrl.handleScroll(scrollEvent(400, 1080, 680));
  expect(h.ctrl.following()).toBe(true);
});

test("opening a Computer Use preview while a tool row shrinks keeps a following reader at the tail", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(5432, 6110, 678));
  // The row loses eight points and NSH anchors by that amount. The panel
  // reduces the available height by 88 points in this same layout.
  h.ctrl.handleScroll(scrollEvent(5424, 6102, 590));
  expect(h.ctrl.following()).toBe(true);
  h.flushFrame();
  expect(h.calls).toEqual([{ kind: "end", animated: false }]);

  h.ctrl.handleScroll(scrollEvent(5512, 6102, 590));
  h.ctrl.handleWheel(wheelEvent(-40));
  h.ctrl.handleScroll(scrollEvent(5472, 6102, 590));
  h.calls.length = 0;
  h.ctrl.handleScroll(scrollEvent(5464, 6094, 360));
  h.flushFrame();
  expect(h.ctrl.following()).toBe(false);
  expect(h.calls).toEqual([]);
});

test("non-wheel upward scroll (keyboard / scrollbar jump / headless scroll) detaches even within 20px of bottom", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.ctrl.following()).toBe(true);

  // Step up 10px to y=590 without an onWheel event.
  h.ctrl.handleScroll(scrollEvent(590, 1200, 600));
  expect(h.ctrl.following()).toBe(false);
});

test("a preview resize can coincide with a new row and a negative anchor correction", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(5432, 6110, 678));
  h.ctrl.handleScroll(scrollEvent(5424, 6166, 590));
  h.flushFrame();
  expect(h.ctrl.following()).toBe(true);
  expect(h.calls).toEqual([{ kind: "end", animated: false }]);

  h.ctrl.handleScroll(scrollEvent(5576, 6166, 590));
  h.ctrl.handleScrollDragStart({ offset: { x: 0, y: 5576 } });
  h.ctrl.handleScroll(scrollEvent(5520, 6166, 360));
  expect(h.ctrl.following()).toBe(false);
});

test("drag gestures pause chasing and never fight the user", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));

  h.ctrl.handleScrollDragStart({ offset: { x: 0, y: 600 } });
  expect(h.ctrl.isScrolling()).toBe(true);
  h.calls.length = 0;
  h.ctrl.handleTailResize(24);
  h.ctrl.notifyContentChanged();
  h.flushFrame();
  expect(h.calls.length).toBe(0);

  // User drags upward to read history and releases.
  h.ctrl.handleScroll(scrollEvent(520, 1224, 600));
  h.ctrl.handleScrollDragEnd({ offset: { x: 0, y: 520 } });
  expect(h.ctrl.following()).toBe(false);
});

test("line wraps coalesce into one 120Hz spring glide and cancel immediately on upward wheel", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  h.calls.length = 0;

  // Multiple line wraps and structural updates within the same frame coalesce to 1 rAF.
  h.ctrl.handleTailResize(22);
  h.ctrl.handleTailResize(22);
  h.ctrl.notifyContentChanged();
  expect(h.pendingFrameCount()).toBe(1);
  expect(h.calls.length).toBe(0);

  // First 120Hz frame moves immediately without stalling or overshoot.
  h.flushFrame(8.33);
  expect(h.calls.length).toBe(1);
  expect(h.calls[0]!.kind).toBe("offset");
  expect(h.calls[0]!.animated).toBe(false);
  expect(h.calls[0]!.offset!).toBeGreaterThan(600);
  expect(h.calls[0]!.offset!).toBeLessThan(644);
  expect(h.pendingFrameCount()).toBe(1);

  // Interrupting an in-flight spring with upward wheel cancels it immediately.
  h.calls.length = 0;
  h.ctrl.handleWheel(wheelEvent(-8));
  expect(h.ctrl.following()).toBe(false);
  expect(h.pendingFrameCount()).toBe(0);
  h.flushFrame(8.33);
  expect(h.calls.length).toBe(0);
});

test("new measurements retarget the 120Hz spring smoothly without velocity reset or animating a page replacement", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200));
  h.ctrl.handleTailResize(24);
  h.ctrl.handleScroll(scrollEvent(600, 1224));

  // Step 4 frames at 120Hz toward 624, feeding native onScroll back each frame.
  let prevOffset = 600;
  for (let i = 0; i < 4; i += 1) {
    h.flushFrame(8.33);
    const call = h.calls.at(-1)!;
    expect(call.kind).toBe("offset");
    expect(call.animated).toBe(false);
    expect(call.offset!).toBeGreaterThan(prevOffset);
    expect(call.offset!).toBeLessThanOrEqual(624);
    prevOffset = call.offset!;
    h.ctrl.handleScroll(scrollEvent(prevOffset, 1224));
  }

  // Content grows again mid-flight: spring keeps moving monotonically toward 648 without stalling.
  h.ctrl.handleScroll(scrollEvent(prevOffset, 1248));
  h.flushFrame(8.33);
  const nextCall = h.calls.at(-1)!;
  expect(nextCall.kind).toBe("offset");
  expect(nextCall.animated).toBe(false);
  expect(nextCall.offset!).toBeGreaterThan(prevOffset);
  expect(nextCall.offset!).toBeLessThanOrEqual(648);

  // Run until settled: lands exactly at 648 with zero overshoot.
  for (let i = 0; i < 60 && h.pendingFrameCount() > 0; i += 1) {
    h.flushFrame(8.33);
    const cur = h.calls.at(-1)!.offset!;
    expect(cur).toBeLessThanOrEqual(648.01);
    h.ctrl.handleScroll(scrollEvent(cur, 1248));
  }
  expect(Math.abs(h.calls.at(-1)!.offset! - 648)).toBeLessThan(0.01);
  expect(h.pendingFrameCount()).toBe(0);

  // Jumps exceeding one full viewport still snap instead of flying across unmounted cells.
  h.calls.length = 0;
  h.ctrl.handleTailResize(610);
  h.flushFrame(8.33);
  expect(h.calls).toEqual([{ kind: "end", animated: false }]);
  expect(h.ctrl.following()).toBe(true);
});

test("follow spring never pulls backward if native scroll already jumped ahead (e.g. initialScrollAtEnd)", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(28, 628, 600));
  h.calls.length = 0;

  // Tail grows by 26pt and schedules a spring from 28 -> 54.
  h.ctrl.handleTailResize(26);
  // Before the spring frame fires, NSH itself advances native offset to 54.
  h.ctrl.handleScroll(scrollEvent(54, 654, 600));
  h.flushFrame(8.33);

  // Must never emit an offset < 54 and must stay following.
  for (const call of h.calls) {
    if (call.kind === "offset") expect(call.offset!).toBeGreaterThanOrEqual(54);
  }
  expect(h.ctrl.following()).toBe(true);
});

test("critically damped follow spring converges monotonically without overshoot across refresh rates", () => {
  for (const hz of [60, 90, 120, 144]) {
    let pos = 0;
    let vel = 0;
    const dt = 1 / hz;
    for (let i = 0; i < hz; i += 1) {
      const next = stepFollowSpring(pos, vel, 100, dt);
      expect(next.pos).toBeGreaterThanOrEqual(pos);
      expect(next.pos).toBeLessThanOrEqual(100.0001);
      pos = next.pos;
      vel = next.vel;
    }
    expect(Math.abs(pos - 100)).toBeLessThan(0.01);
  }
});

test("farFromEnd updates coarsely at threshold and isScrolling settles after scroll activity", () => {
  const h = createHarness(400);
  h.ctrl.handleScroll(scrollEvent(1000, 1600, 600));
  expect(h.ctrl.farFromEnd()).toBe(false);
  expect(h.ctrl.isScrolling()).toBe(false);

  // Scrolling 300px from end stays below farThreshold=400 and fires onScrollStart once.
  h.ctrl.handleScroll(scrollEvent(700, 1600, 600));
  expect(h.ctrl.farFromEnd()).toBe(false);
  expect(h.ctrl.isScrolling()).toBe(true);
  expect(h.scrollStartCount).toBe(1);

  // Scrolling 450px from end crosses farThreshold=400 without re-firing onScrollStart mid-scroll.
  h.ctrl.handleScroll(scrollEvent(550, 1600, 600));
  expect(h.ctrl.farFromEnd()).toBe(true);
  expect(h.scrollStartCount).toBe(1);

  // Once the scroll has been quiet for the settle window, isScrolling returns to
  // false so hover resumes; no timer is armed per scroll event to get there.
  h.advanceClock(100);
  expect(h.ctrl.isScrolling()).toBe(true);
  h.advanceClock(60);
  expect(h.ctrl.isScrolling()).toBe(false);

  // The next scroll after a quiet period starts a new gesture.
  h.ctrl.handleScroll(scrollEvent(500, 1600, 600));
  expect(h.scrollStartCount).toBe(2);
});

test("resting at the tail reports onAtBottom on transitions, not on every scroll frame", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  const base = h.atBottomCount;
  for (let i = 0; i < 30; i += 1) h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.atBottomCount).toBe(base);

  // Leaving and coming back re-engages follow and reports it once.
  h.ctrl.handleWheel(wheelEvent(-40));
  h.ctrl.handleScroll(scrollEvent(560, 1200, 600));
  h.advanceClock(400);
  h.ctrl.handleWheel(wheelEvent(40));
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  expect(h.ctrl.following()).toBe(true);
  expect(h.atBottomCount).toBe(base + 1);
});

test("detachForNavigation suppresses bottom re-lock until expired and jumpToEnd re-engages", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(600, 1200, 600));

  h.ctrl.detachForNavigation(500);
  expect(h.ctrl.following()).toBe(false);

  // Initial animation frames near bottom must not re-lock follow.
  h.ctrl.handleScroll(scrollEvent(598, 1200, 600));
  expect(h.ctrl.following()).toBe(false);

  // Explicit jumpToEnd clears suppression and snaps to bottom.
  h.calls.length = 0;
  h.ctrl.jumpToEnd({ animated: false });
  expect(h.ctrl.following()).toBe(true);
  expect(h.calls.some(call => call.kind === "end")).toBe(true);
});

test("snapshot and restore preserve detached scroll offset and follow state across pane transfers", () => {
  const source = createHarness(200);
  source.ctrl.handleScroll(scrollEvent(1400, 2000, 600));
  source.ctrl.handleWheel(wheelEvent(-120));
  source.ctrl.handleScroll(scrollEvent(320, 2000, 600));
  expect(source.ctrl.following()).toBe(false);
  expect(source.ctrl.scrolled()).toBe(true);
  expect(source.ctrl.farFromEnd()).toBe(true);

  const snap = source.ctrl.snapshot();
  expect(snap).toEqual({ following: false, offsetY: 320, scrolled: true, farFromEnd: true });

  const dest = createHarness(200);
  dest.calls.length = 0;
  dest.ctrl.restore(snap);
  expect(dest.ctrl.following()).toBe(false);
  expect(dest.ctrl.scrolled()).toBe(true);
  expect(dest.ctrl.farFromEnd()).toBe(true);

  // Unmount of the old list (`attach(undefined)`) must not consume the pending restore.
  dest.ctrl.attach(undefined);
  const restoredCalls: Array<{ offset: number; animated?: boolean }> = [];
  dest.ctrl.attach({
    scrollToEnd() {},
    scrollToOffset(opts) {
      restoredCalls.push(opts);
    },
  });
  expect(restoredCalls).toEqual([{ offset: 320, animated: false }]);
  // One post-layout confirmation frame re-applies the offset once items measure.
  dest.flushFrame();
  expect(restoredCalls).toEqual([
    { offset: 320, animated: false },
    { offset: 320, animated: false },
  ]);

  // Initial layout scroll near bottom during grace must not falsely re-lock follow.
  dest.ctrl.handleScroll(scrollEvent(1396, 2000, 600));
  expect(dest.ctrl.following()).toBe(false);

  // Restoring a bottom-following snapshot stays following and does not force scrollToOffset.
  const followingDest = createHarness(200);
  followingDest.ctrl.restore({ following: true, offsetY: 1400, scrolled: true, farFromEnd: false });
  const followOffsetCalls: number[] = [];
  followingDest.ctrl.attach({
    scrollToEnd() {},
    scrollToOffset(opts) {
      followOffsetCalls.push(opts.offset);
    },
  });
  followingDest.flushFrame();
  expect(followingDest.ctrl.following()).toBe(true);
  expect(followOffsetCalls).toEqual([]);
});

test("notifyPrepended trusts native anchoring when filled and snaps synchronously when underfilled or unmeasured", () => {
  // Unmeasured list: snaps synchronously so prepended history never flashes over the tail.
  const unmeasured = createHarness();
  unmeasured.calls.length = 0;
  unmeasured.ctrl.notifyPrepended();
  expect(unmeasured.calls).toEqual([{ kind: "end", animated: false }]);
  expect(unmeasured.pendingFrameCount()).toBe(0);

  // Underfilled list (offset=0, contentHeight < viewportHeight): cancels queued rAF and snaps synchronously.
  const underfilled = createHarness();
  underfilled.ctrl.handleScroll(scrollEvent(0, 320, 600));
  underfilled.calls.length = 0;
  underfilled.ctrl.notifyContentChanged();
  expect(underfilled.pendingFrameCount()).toBe(1);
  underfilled.ctrl.notifyPrepended();
  expect(underfilled.calls).toEqual([{ kind: "end", animated: false }]);
  expect(underfilled.pendingFrameCount()).toBe(0);

  // Filled list (scrollable extent > 0): leaves anchoring to native maintainVisibleContentPosition.
  const filled = createHarness();
  filled.ctrl.handleScroll(scrollEvent(600, 1200, 600));
  filled.calls.length = 0;
  filled.ctrl.notifyPrepended();
  expect(filled.calls).toEqual([]);
  expect(filled.pendingFrameCount()).toBe(0);

  // Detached list (user reading earlier history): never fights the user.
  filled.ctrl.handleWheel(wheelEvent(-40));
  filled.ctrl.handleScroll(scrollEvent(0, 320, 600));
  filled.calls.length = 0;
  filled.ctrl.notifyPrepended();
  expect(filled.calls).toEqual([]);
});

test("prepending older turns preserves exact row identity and constant opening topGap for suffix diffing", () => {
  const makeTurnRow = (index: number): TurnRow => ({
    key: `s1|turn:t-${index}`,
    sessionKey: "s1",
    turn: {
      turnId: `t-${index}`,
      turnIndex: index,
      kind: "user_dialog",
      status: "completed",
      settled: true,
      user: { id: `u-${index}`, text: `Prompt ${index}`, timestampMs: 1_763_100_000_000 + index * 1000 },
      items: [{ kind: "text", id: `txt-${index}`, roundIndex: 0, text: `Reply ${index}` }],
    },
  });

  const tail = [makeTurnRow(8), makeTurnRow(9)];
  const older = [makeTurnRow(4), makeTurnRow(5), makeTurnRow(6), makeTurnRow(7)];
  const emptyLive = new Set<string>();

  const before = buildTranscriptBlockProjection(tail, false, emptyLive);
  const after = buildTranscriptBlockProjection([...older, ...tail], false, emptyLive);

  expect(before.rows[0]?.topGap).toBe(TRANSCRIPT_TURN_GAP);
  const offset = after.rows.length - before.rows.length;
  expect(offset).toBeGreaterThan(0);
  for (let i = 0; i < before.rows.length; i += 1) {
    expect(after.rows[offset + i]).toBe(before.rows[i]);
    expect(after.rows[offset + i]?.topGap).toBe(before.rows[i]?.topGap);
  }
});

test("shallow list latched onLoadMoreAtStart while following triggers onReachStart immediately upon scrolling up", () => {
  let reachStartCount = 0;
  let clockMs = 10_000;
  const ctrl = createTranscriptScrollController({
    now: () => clockMs,
    onReachStart: () => {
      reachStartCount += 1;
    },
  });
  ctrl.attach({ scrollToEnd() {} });

  // Shallow list: content=950, viewport=800 -> rawMax=150 <= 0.5*800 (400).
  // NSH scrolls to bottom (150), sees near_start=true, and latches onLoadMoreAtStart while following=true.
  ctrl.handleScroll(scrollEvent(150, 950, 800));
  expect(ctrl.following()).toBe(true);
  ctrl.handleLoadMoreAtStart();
  expect(reachStartCount).toBe(0);

  // User wheels up while a new turn is streaming: detaches follow AND fires onReachStart immediately
  // without waiting for NSH to unlatch onLoadMoreAtStart.
  ctrl.handleWheel(wheelEvent(-20));
  expect(ctrl.following()).toBe(false);
  expect(reachStartCount).toBe(1);

  // Also works when detaching via non-wheel scroll (keyboard / scrollbar / drag) with no onWheel event.
  ctrl.jumpToEnd({ animated: false });
  ctrl.handleScroll(scrollEvent(150, 950, 800));
  ctrl.handleLoadMoreAtStart();
  expect(reachStartCount).toBe(1);
  ctrl.handleScroll(scrollEvent(120, 950, 800));
  expect(ctrl.following()).toBe(false);
  expect(reachStartCount).toBe(2);
});

test("unmeasured upward wheel probes one frame and fires onReachStart only when no scroll occurs", () => {
  let reachStartCount = 0;
  let nextFrameId = 1;
  const frames = new Map<number, (ts: number) => void>();
  const ctrl = createTranscriptScrollController({
    onReachStart: () => {
      reachStartCount += 1;
    },
    requestFrame: cb => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: id => {
      frames.delete(id);
    },
  });

  // Unmeasured underfilled list (onScroll never fires): probe fires on next frame.
  ctrl.handleWheel(wheelEvent(-24));
  expect(reachStartCount).toBe(0);
  expect(frames.size).toBe(1);
  for (const [, cb] of [...frames]) cb(16);
  frames.clear();
  expect(reachStartCount).toBe(1);

  // Unmeasured tall list (onScroll fires before next frame at y=1200 > 400): probe cancels cleanly.
  ctrl.reset();
  ctrl.handleWheel(wheelEvent(-24));
  expect(frames.size).toBe(1);
  ctrl.handleScroll(scrollEvent(1200, 2000, 800));
  expect(frames.size).toBe(0);
  expect(reachStartCount).toBe(1);
});

test("prepend anchor offset shift and short detached lists never falsely re-engage follow", () => {
  const h = createHarness();
  // Short list: rawMax = 0, y = 0.
  h.ctrl.handleScroll(scrollEvent(0, 500, 600));
  h.ctrl.detachForEarlierHistory();
  expect(h.ctrl.following()).toBe(false);
  // Does not block subsequent upward paging via navSuppressUntil.
  expect(h.ctrl.navigationSettlesAt()).toBe(0);

  // Even after grace expires, staying at y=0 on an underfilled list must NOT snap back to following.
  h.advanceClock(500);
  h.ctrl.handleScroll(scrollEvent(0, 500, 600));
  expect(h.ctrl.following()).toBe(false);

  // Earlier page prepends +1100pt while detached: native maintainVisibleContentPosition
  // moves offset 0 -> 1100 and contentHeight 500 -> 1600 (rawMax 0 -> 1000, distFromEnd stays 0).
  h.ctrl.notifyPrepended();
  h.advanceClock(500);
  h.ctrl.handleScroll(scrollEvent(1000, 1600, 600));
  expect(h.ctrl.following()).toBe(false);

  // Streaming tail growth while detached must NOT yank the reader back to bottom.
  h.calls.length = 0;
  h.ctrl.handleTailResize(48);
  h.ctrl.notifyContentChanged();
  h.flushFrame();
  expect(h.calls).toEqual([]);
});

test("consecutive detachForNavigation calls defer onReachStart until the latest jump settles", async () => {
  let reachStartCount = 0;
  const ctrl = createTranscriptScrollController({
    onReachStart: () => {
      reachStartCount += 1;
    },
  });
  ctrl.attach({ scrollToEnd() {} });

  ctrl.handleScroll(scrollEvent(1200, 1800, 600));
  ctrl.detachForNavigation(40);
  ctrl.handleScroll(scrollEvent(0, 1800, 600));
  expect(reachStartCount).toBe(0);

  // Second navigation jump extends suppression before the first timer fires.
  await new Promise(resolve => setTimeout(resolve, 20));
  ctrl.detachForNavigation(60);
  ctrl.handleScroll(scrollEvent(0, 1800, 600));
  await new Promise(resolve => setTimeout(resolve, 30));
  expect(reachStartCount).toBe(0);

  // Once the extended suppression settles, onReachStart fires cleanly.
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(reachStartCount).toBe(1);
  ctrl.dispose();
});

test("following viewport resize re-pins to bottom when wrapped content grows taller", () => {
  const h = createHarness();
  // Resting at the bottom on desktop width (content 1800, viewport 800, y = 1000).
  h.ctrl.handleScroll(scrollEvent(1000, 1800, 800));
  expect(h.ctrl.following()).toBe(true);
  h.calls.length = 0;

  // Viewport narrows to phone width: wrapped markdown increases contentHeight 1800 -> 2600 while y stays 1000.
  h.ctrl.handleScroll(scrollEvent(1000, 2600, 700));
  expect(h.ctrl.following()).toBe(true);
  h.flushFrame();
  expect(h.calls).toEqual([{ kind: "end", animated: false }]);
});

test("jumpToEnd settles to true bottom when virtualized cells expand contentHeight after the initial jump", () => {
  const h = createHarness();
  // Reader scrolled up in history (content 2400, viewport 800, y = 200).
  h.ctrl.handleScroll(scrollEvent(1600, 2400, 800));
  h.ctrl.handleWheel(wheelEvent(-40));
  h.ctrl.handleScroll(scrollEvent(200, 2400, 800));
  expect(h.ctrl.following()).toBe(false);
  h.calls.length = 0;

  // Single Latest click triggers scrollToEnd; newly bound bottom turns expand contentHeight 2400 -> 3400.
  h.ctrl.jumpToEnd({ animated: false });
  h.flushFrame();
  expect(h.ctrl.following()).toBe(true);
  expect(h.calls.length).toBeGreaterThanOrEqual(1);
  h.calls.length = 0;

  // Initial scroll landed at old max (1600) while real measured content grew to 3400 (rawMax = 2600).
  h.ctrl.handleScroll(scrollEvent(1600, 3400, 800));
  h.flushFrame();
  expect(h.calls).toEqual([{ kind: "end", animated: false }]);
  expect(h.ctrl.following()).toBe(true);
});

test("Latest animates a nearby reply and skips a long flight through unmounted history", () => {
  expect(canAnimateTranscriptScroll(360, 600)).toBe(true);
  expect(canAnimateTranscriptScroll(360, 280)).toBe(false);
  expect(canAnimateTranscriptScroll(6400, 600)).toBe(false);
  expect(canAnimateTranscriptScroll(360, 0)).toBe(false);

  const h = createHarness();
  h.ctrl.handleWheel(wheelEvent(-6400));
  h.ctrl.handleScroll(scrollEvent(5600, 12600, 600));
  h.ctrl.jumpToEnd({ animated: true });
  expect(h.calls[0]).toEqual({ kind: "end", animated: false });
  expect(h.ctrl.following()).toBe(true);

  // Real wheel input always wins, including the pending first frame after a long jump.
  h.ctrl.handleWheel(wheelEvent(-10));
  h.calls.length = 0;
  h.flushFrame();
  expect(h.ctrl.following()).toBe(false);
  expect(h.calls.length).toBe(0);
  h.ctrl.dispose();
});

test("revealing folded steps keeps nearby motion and skips movement over a whole viewport", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(200, 2600, 600));
  h.ctrl.revealPoints(120);
  h.ctrl.revealPoints(600);
  expect(h.calls).toEqual([
    { kind: "offset", offset: 320, animated: true },
    { kind: "offset", offset: 800, animated: false },
  ]);
  expect(h.ctrl.following()).toBe(false);
  h.ctrl.dispose();
});

test("consecutive 120Hz spring frames before native onScroll echoes never rewind or emit decreasing offsets", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(6430.83, 7090, 600));
  h.ctrl.handleTailResize(90);
  h.calls.length = 0;

  // Fire 4 consecutive 120Hz frames before native delivers any `onScroll` echo.
  // Even once `springPos - lastClampedY > 8`, the spring must never rewind backward.
  const emitted: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    h.flushFrame(8.33);
    const call = h.calls.at(-1)!;
    expect(call.kind).toBe("offset");
    expect(call.animated).toBe(false);
    emitted.push(call.offset!);
  }
  expect(emitted[0]!).toBeGreaterThan(6430.83);
  expect(emitted[1]!).toBeGreaterThanOrEqual(emitted[0]!);
  expect(emitted[2]!).toBeGreaterThanOrEqual(emitted[1]!);
  expect(emitted[3]!).toBeGreaterThanOrEqual(emitted[2]!);
  expect(emitted[3]! - 6430.83).toBeGreaterThan(8);

  // Echoing the issued offsets back in FIFO order keeps follow locked.
  for (const y of emitted) {
    h.ctrl.handleScroll(scrollEvent(y, 7180, 600));
    expect(h.ctrl.following()).toBe(true);
  }
  h.ctrl.dispose();
});

test("in-flight scrollToOffset echoing after native ScrollBy or follow_pin keeps follow locked and recovers forward", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(5716, 6363, 600));
  h.ctrl.handleTailResize(30);
  h.calls.length = 0;

  // Frame 1 issues an absolute spring offset (in flight to native).
  h.flushFrame(8.33);
  expect(h.calls.length).toBe(1);
  const inFlight = h.calls[0]!.offset!;
  expect(inFlight).toBeGreaterThan(5716);

  // Native `ScrollBy(+35)` or `follow_pin` jumps the viewport ahead to 5751 before `inFlight` lands.
  h.ctrl.handleScroll(scrollEvent(5751, 6450, 600));
  expect(h.ctrl.following()).toBe(true);

  // Our own already-issued `scrollToOffset(inFlight)` executes after `ScrollBy` and echoes back.
  h.calls.length = 0;
  h.ctrl.handleScroll(scrollEvent(inFlight, 6450, 600));
  expect(h.ctrl.following()).toBe(true);

  // Recovery advances monotonically from `inFlight` toward 5850 without tripping `highWaterY`.
  h.flushFrame(8.33);
  const nextCall = h.calls.at(-1)!;
  expect(nextCall.kind).toBe("offset");
  expect(nextCall.offset!).toBeGreaterThan(inFlight);
  h.ctrl.handleScroll(scrollEvent(nextCall.offset!, 6450, 600));
  expect(h.ctrl.following()).toBe(true);

  // Once the spring lands and all issued offsets are acknowledged, genuine upward scroll still detaches.
  for (let i = 0; i < 80 && h.pendingFrameCount() > 0; i += 1) {
    h.flushFrame(8.33);
    const cur = h.calls.at(-1)!;
    if (cur.kind === "offset") h.ctrl.handleScroll(scrollEvent(cur.offset!, 6450, 600));
  }
  expect(h.ctrl.following()).toBe(true);
  h.ctrl.handleScroll(scrollEvent(5840, 6450, 600));
  expect(h.ctrl.following()).toBe(false);
  h.ctrl.dispose();
});

test("notifyPrepended cancels an active pre-prepend spring and guards against stale pre-prepend offsets", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(1510, 2110, 600));
  h.ctrl.handleTailResize(90);
  h.calls.length = 0;

  // Spring is actively gliding and already dispatched one pre-prepend `scrollToOffset`.
  h.flushFrame(8.33);
  const staleOffset = h.calls[0]!.offset!;
  expect(staleOffset).toBeGreaterThan(1510);
  expect(staleOffset).toBeLessThan(1600);
  h.calls.length = 0;

  // `autoBackfill` prepends older turns (+1400pt) while the spring is still mid-glide.
  h.ctrl.notifyPrepended();
  // A tail resize arriving before the post-prepend `onScroll` must not write a stale pre-prepend offset.
  h.ctrl.handleTailResize(8);
  h.flushFrame(8.33);
  expect(h.calls).toEqual([{ kind: "end", animated: false }]);
  expect(h.ctrl.following()).toBe(true);
  h.calls.length = 0;

  // Native applies prepend `ScrollBy(+1400)` moving offset to 2910, then the stale in-flight write lands.
  h.ctrl.handleScroll(scrollEvent(2910, 3510, 600));
  expect(h.ctrl.following()).toBe(true);
  h.ctrl.handleScroll(scrollEvent(staleOffset, 3510, 600));
  expect(h.ctrl.following()).toBe(true);
  expect(h.calls).toEqual([{ kind: "end", animated: false }]);

  // Back at the post-prepend tail, smooth 120Hz spring following resumes in post-prepend coordinates.
  h.ctrl.handleScroll(scrollEvent(2910, 3510, 600));
  h.calls.length = 0;
  h.ctrl.handleTailResize(24);
  h.flushFrame(8.33);
  expect(h.calls[0]!.kind).toBe("offset");
  expect(h.calls[0]!.offset!).toBeGreaterThan(2910);
  h.ctrl.dispose();
});

test("structural settle reflow with above-viewport shrink and below-viewport growth keeps follow locked", () => {
  const h = createHarness();
  h.ctrl.handleScroll(scrollEvent(1766, 2404, 600));
  h.ctrl.handleTailResize(38);
  h.calls.length = 0;

  // Turn settles: structural change triggers `notifyContentChanged`, then NSH emits
  // negative anchor `ScrollBy(-88)` from a shrinking row above while the footer grows below.
  h.ctrl.notifyContentChanged();
  h.advanceClock(8);
  h.ctrl.handleScroll(scrollEvent(1678, 2443, 600));
  expect(h.ctrl.following()).toBe(true);

  // Follow recovers cleanly toward the new end (1843) without detaching.
  h.flushFrame(8.33);
  const recovery = h.calls.at(-1)!;
  expect(recovery.kind).toBe("offset");
  expect(recovery.offset!).toBeGreaterThan(1678);
  h.ctrl.handleScroll(scrollEvent(1843, 2443, 600));
  expect(h.ctrl.following()).toBe(true);

  // Contrast: a keyboard/non-wheel upward scroll with unchanged `contentHeight` still detaches
  // immediately, even inside the reflow grace window.
  h.ctrl.notifyContentChanged();
  h.advanceClock(8);
  h.ctrl.handleScroll(scrollEvent(1830, 2443, 600));
  expect(h.ctrl.following()).toBe(false);
  h.ctrl.dispose();
});

test("whitespace-only text before a tool call does not shift live text cell keys across settle", () => {
  expect(hasVisibleTextFrom("  \n\nActual reply", 0, 4)).toBe(false);
  expect(hasVisibleTextFrom("  \n\nActual reply", 4)).toBe(true);

  const liveRound: LiveModelRound = {
    roundId: "r-1",
    roundIndex: 0,
    text: "  \n\nActual reply after tool",
    thinking: "",
    tools: [
      {
        toolId: "c1",
        toolName: "Read",
        detail: "",
        status: "completed",
        textOffset: 4,
      },
    ],
    completed: true,
  };

  const liveDisplay = buildLiveDisplayBlocks([liveRound], () => [liveRound]);
  expect(liveDisplay.map(b => b.kind)).toEqual(["explore", "liveText"]);
  expect((liveDisplay[1] as Extract<(typeof liveDisplay)[number], { kind: "liveText" }>).start).toBe(4);

  const liveProjected = blocksForLiveTurn({
    pane: () => [liveRound],
    sessionKeyId: "s",
    liveTurnId: "t1",
    pendingTurnId: "",
    userPrompt: { text: "Question", images: [] },
    liveDisplayBlocks: liveDisplay,
    awaitingResponse: false,
    trailingGroupAwaitingNext: false,
    waitingStartedAt: () => undefined,
    reserveFooterSpace: true,
    cardPrefix: "",
  })!;

  const settledBlocks = blocksForSingleTurn(
    {
      key: "s|turn:t1",
      sessionKey: "s",
      turn: {
        turnId: "t1",
        turnIndex: 0,
        kind: "user_dialog",
        settled: true,
        status: "completed",
        user: { text: "Question" },
        items: [
          { kind: "text", id: "ws", text: "  \n\n" },
          { kind: "tool", tool: { id: "c1", name: "Read", status: "completed" } },
          { kind: "text", id: "ans", text: "Actual reply after tool" },
        ],
      },
    },
    false,
    new Set(["t1"]),
  );

  expect(liveProjected.blocks.map(b => b.key)).toEqual(settledBlocks.map(b => b.key));
});
