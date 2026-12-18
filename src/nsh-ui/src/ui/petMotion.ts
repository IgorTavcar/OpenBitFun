import { cleanup, computed, createAnimatedValue, effect, signal, untracked, type Bounds, type MouseEvent } from "nsh";
import { currentWindow } from "nsh/desktop";
import { attentionView } from "../attentionStore";
import { isOfflineSessionKey, petRowFor, petSessionBubbles, petState, type CompanionPet } from "../companionStore";
import { fleetNavigator } from "../fleetStore";
import { runningTurns } from "../state";
import { turnCue } from "../turnVisuals";
import type { DesktopPointer, ReadDesktopPointer } from "../windowShell";
import { motionReduced } from "./motion";

const REACTION_MS = 1200;
const LOOK_HOLD_MS = 960;
type Direction = "left" | "right";
type Reaction = "wave" | "jump" | "fail";

// The last two v2 rows are individual directions, clockwise from north.
// Never step across one of these rows as though it were an animation.
export function lookDirection(x: number, y: number): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) <= 1) return null;
  return Math.round(Math.atan2(x, -y) * 8 / Math.PI + 16) % 16;
}

export function petCycleMs(row: number, hover = false): number {
  if (row === 0) return hover ? 1440 : 2400;
  if (row === 1 || row === 2) return 960;
  if (row === 7) return 1160;
  return row === 6 || row === 8 ? 1800 : REACTION_MS;
}

export function createPetMotion(props: { pet: CompanionPet; readPointer?: ReadDesktopPointer }) {
  const win = currentWindow();
  const hover = signal(false);
  const drag = signal<Direction | null>(null);
  const gaze = signal<number | null>(null);
  const reaction = signal<Reaction | null>(null);
  let reactionTimer: ReturnType<typeof setTimeout> | undefined;
  let gazeTimer: ReturnType<typeof setTimeout> | undefined;
  let hit: Bounds | undefined;

  function react(next: Reaction | null) {
    if (reactionTimer !== undefined) clearTimeout(reactionTimer);
    reaction.set(next);
    if (next) reactionTimer = setTimeout(() => reaction.set(null), REACTION_MS);
  }

  // Live turn signals cover foreground completions too (these are already
  // read). A fleet-only session can instead transition through bubble states.
  let lastCue = untracked(turnCue);
  let previous = new Map(untracked(petSessionBubbles).map(item => [item.key, item.state]));
  let hadNavigator = Boolean(untracked(fleetNavigator));
  let hadAttention = Boolean(untracked(attentionView));
  effect(() => {
    const cue = turnCue();
    const items = petSessionBubbles();
    const next = new Map(items.map(item => [item.key, item.state]));
    const active = (state?: string) => state === "working" || state === "needs_you";
    const completed = items.some(b => b.state === "done" && active(previous.get(b.key)));
    const failed = items.some(b => b.state === "failed" && active(previous.get(b.key)));
    // Initial lists and hydrated turns establish a baseline, not a new task.
    // Live starts have their own cue, even when the session has no bubble.
    const firstList = (!hadNavigator && fleetNavigator()) || (!hadAttention && attentionView());
    hadNavigator = Boolean(fleetNavigator());
    hadAttention = Boolean(attentionView());
    const started = !firstList && items.some(b => active(b.state) && !active(previous.get(b.key)) && !untracked(runningTurns)[b.key]);
    previous = next;
    const live = cue !== lastCue && cue && !isOfflineSessionKey(cue.key) ? cue : null;
    lastCue = cue;
    if (untracked(drag)) return;
    if (live) {
      react(live.kind === "started" ? "jump" : live.kind === "completed" ? "wave" : live.kind === "failed" ? "fail" : null);
    } else if (completed) react("wave");
    else if (failed) react(null);
    else if (started) react("jump");
  });

  function look(x: number, y: number) {
    if (props.pet.spriteVersionNumber !== 2 || motionReduced() || drag()) return;
    const state = petState();
    if (state !== "idle" && state !== "done") return;
    gaze.set(lookDirection(x, y));
    if (gazeTimer !== undefined) clearTimeout(gazeTimer);
    gazeTimer = setTimeout(() => gaze.set(null), LOOK_HOLD_MS);
  }

  let pressed = false;
  let anchor: { x: number; y: number } | undefined;
  let lastX = 0;
  let lastDrop = 0;
  function move(x: number, y: number) {
    if (!anchor) {
      anchor = { x, y };
      lastX = x;
      return;
    }
    if (!drag() && Math.hypot(x - anchor.x, y - anchor.y) < 4) return;
    if (!drag()) {
      react(null);
      gaze.set(null);
    }
    if (x !== lastX || !drag()) drag.set(x < lastX ? "left" : "right");
    lastX = x;
  }
  function release() {
    pressed = false;
    anchor = undefined;
    if (!drag()) return;
    drag.set(null);
    lastDrop = Date.now();
    react("wave");
  }

  // Some compositors keep the pointer during their entire native move loop.
  // Only a translation counts: bubble insertion/removal also resizes the panel.
  let global = false;
  let bounds = win.state()?.bounds;
  win.on("boundsChange", event => {
    const old = bounds;
    bounds = event.bounds;
    if (!old || old.size.width !== bounds.size.width || old.size.height !== bounds.size.height) return;
    const dx = bounds.origin.x - old.origin.x;
    const dy = bounds.origin.y - old.origin.y;
    if (Math.hypot(dx, dy) < 4 || Date.now() - lastDrop < 250) return;
    if (pressed && global) {
      if (dx || !drag()) drag.set(dx < 0 ? "left" : "right");
    } else if (!motionReduced()) {
      pressed = false;
      anchor = undefined;
      drag.set(null);
      react("wave");
    }
  });

  // Native window drags can consume all view-level pointer events. Sample
  // this controller only, with one outstanding request and no hidden timer.
  effect(() => {
    const read = props.readPointer;
    if (!read || motionReduced()) return;
    const title = props.pet.displayName;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previousPoint: DesktopPointer | undefined;
    const poll = async () => {
      try {
        const p = await read(title);
        if (disposed) return;
        if (!p) {
          global = false;
          previousPoint = undefined;
          release();
          hover.set(false);
          timer = setTimeout(poll, 1000);
          return;
        }
        const state = win.state();
        if (state && hit && state.visible) {
          global = true;
          const scale = p.pixels ? state.scaleFactor || 1 : 1;
          const x = (p.localX ?? p.x / scale - state.contentBounds.origin.x) - hit.origin.x;
          const y = (p.localY ?? p.y / scale - state.contentBounds.origin.y) - hit.origin.y;
          const inside = x >= 0 && x <= hit.size.width && y >= 0 && y <= hit.size.height;
          hover.set(inside);
          if (p.down) {
            if (!previousPoint?.down && inside) pressed = true;
            // Screen pixels stay continuous when crossing a DPI boundary.
            if (pressed) move(p.x, p.y);
          } else {
            release();
            if (!inside && previousPoint && (p.x !== previousPoint.x || p.y !== previousPoint.y)) {
              look(x - hit.size.width / 2, y - hit.size.height / 2);
            }
          }
          previousPoint = p;
        }
        timer = setTimeout(poll, pressed ? 32 : 120);
      } catch {
        // E.g. Wayland prohibits global coordinates. Keep native window drag
        // and local view events, and never retry an unsupported call on a loop.
        if (!disposed) {
          global = false;
          release();
        }
      }
    };
    void poll();
    cleanup(() => {
      disposed = true;
      global = false;
      if (timer !== undefined) clearTimeout(timer);
      anchor = undefined;
      pressed = false;
      drag.set(null);
      gaze.set(null);
    });
  });

  cleanup(() => {
    if (reactionTimer !== undefined) clearTimeout(reactionTimer);
    if (gazeTimer !== undefined) clearTimeout(gazeTimer);
  });

  const direction = computed(() => {
    const state = petState();
    return !motionReduced() && !hover() && !drag() && !reaction() && (state === "idle" || state === "done")
      ? gaze() : null;
  });
  const row = computed(() => {
    if (drag()) return drag() === "left" ? 2 : 1;
    if (petState() === "failed" || reaction() === "fail") return 5;
    if (reaction() === "wave") return 3;
    if (reaction() === "jump") return 4;
    const look = direction();
    if (look !== null) return 9 + Math.floor(look / 8);
    return hover() ? 0 : petRowFor(petState());
  });
  return {
    row,
    column: () => (direction() ?? 0) % 8,
    hover,
    onLayout: (event: { bounds: Bounds }) => { hit = event.bounds; },
    onEnter: () => { hover.set(true); gaze.set(null); },
    onLeave: () => { hover.set(false); },
    onDown: () => { pressed = true; },
    onUp: () => { if (!global) release(); },
    onMove: (event: MouseEvent) => {
      if (!global && pressed && event.pressedButton === "left") move(event.pagePosition.x, event.pagePosition.y);
    },
    onWindowMove: (event: MouseEvent) => {
      if (!global && hit && !hover()) {
        look(event.pagePosition.x - hit.origin.x - hit.size.width / 2, event.pagePosition.y - hit.origin.y - hit.size.height / 2);
      }
    },
  };
}

export type PetMotion = ReturnType<typeof createPetMotion>;

// Keep the secondary motion on the compositor. BitBlob has its own authored
// breathing/squash in the sheet, so adding it a second time makes it wobble.
export function petTransforms(pet: CompanionPet, motion: PetMotion) {
  const phase = createAnimatedValue(0);
  const mode = computed(() => {
    const row = motion.row();
    if (motionReduced() || (pet.source === "builtin" && pet.id === "bitblob") || row >= 9 || (row >= 3 && row <= 5)) return 0;
    if (row === 1 || row === 2) return 480;
    if (row === 7) return 560;
    if (row === 0) return motion.hover() ? 1900 : 6400;
    return 6000;
  });
  effect(() => {
    const duration = mode();
    if (!duration) return;
    const dragging = duration === 480;
    phase.set(0);
    void phase.keyframes(dragging ? [0, -1, 0, 1, 0] : [0, 1, 0], {
      duration, iterations: "infinite", easing: dragging || duration === 560 ? "linear" : "easeInOut",
    });
    cleanup(() => { void phase.stop(); });
  });
  return computed(() => {
    const duration = mode();
    if (!duration) return [];
    const scaled = (amount: number) => phase.interpolate({ inputRange: [-1, 1], outputRange: [-amount, amount] });
    if (duration === 480) return [{ rotate: scaled(2.5) }, { translateY: scaled(1) }];
    if (duration === 560) return [{ translateY: scaled(-2) }];
    const amount = duration === 1900 ? 0.04 : 0.03;
    return [
      { translateY: scaled(duration === 1900 ? -5 : -2) },
      { scaleX: phase.interpolate({ inputRange: [0, 1], outputRange: [1, 1 + amount] }) },
      { scaleY: phase.interpolate({ inputRange: [0, 1], outputRange: [1, 1 - amount] }) },
    ];
  });
}
