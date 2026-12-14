import { View, cleanup, computed, createMotion, effect, lifecycle, safeArea, signal, untracked, type JSX } from "nsh";
import { space } from "./appearance";
import { Button } from "./controls";
import { OverlayLayer, type AlertTone } from "./feedback";
import type { LibraryIconName } from "./icon";
import { MOTION_DURATION, MOTION_EASE_STANDARD_BEZIER, REDUCED_MOTION_FADE_MS, motionReduced } from "./motion";
import { usePopupOpen } from "./popupPresence";
import { ToastSurface } from "./toastSurface";

export type ToastTone = AlertTone;

export interface ToastEntry {
  id: string;
  message: string;
  tone: ToastTone;
}

export interface ToastOptions {
  message: string;
  tone?: ToastTone;
  /**
   * Auto-dismiss duration in milliseconds. Defaults to `DEFAULT_TOAST_DURATION_MS` (10s).
   * Pass `0` or `persistent: true` only for live status or blocking confirmation prompts.
   */
  durationMs?: number;
  /** Keep visible until dismissed or removed by state (for live status or blocking prompts). */
  persistent?: boolean;
  title?: string;
  icon?: LibraryIconName;
  action?: JSX.Element;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  dismissible?: boolean;
  dismissLabel?: string;
  /** Panels that report the same underlying state share one visible card. */
  group?: string;
  testID?: string;
  accessibilityLabel?: string;
}

export type FloatingNoticeProps = ToastOptions;

interface InternalToastEntry extends ToastEntry {
  options: ToastOptions;
  exiting?: boolean;
}

interface ToastTimerState {
  timer: ReturnType<typeof setTimeout> | null;
  remainingMs: number;
  startedAt: number;
}

const TOAST_EXIT_MS = 160;
const toasts = signal<InternalToastEntry[]>([]);
const visibleToasts = computed(() => {
  const entries = toasts();
  const latest = new Map<string, string>();
  for (const entry of entries) {
    const group = entry.options.group;
    if (group) latest.set(group, entry.id);
  }
  return entries.filter(entry => !entry.options.group || latest.get(entry.options.group) === entry.id);
});
const toastTimers = new Map<string, ToastTimerState>();
const toastExitTimers = new Map<string, ReturnType<typeof setTimeout>>();
let toastSeq = 0;
let toastStackHovered = false;

function clearToastTimer(id: string): void {
  const rec = toastTimers.get(id);
  if (rec?.timer) clearTimeout(rec.timer);
  toastTimers.delete(id);
}

function removeToastNow(id: string): void {
  clearToastTimer(id);
  const exitHandle = toastExitTimers.get(id);
  if (exitHandle) {
    clearTimeout(exitHandle);
    toastExitTimers.delete(id);
  }
  toasts.update(current => current.filter(item => item.id !== id));
}

function scheduleToastTimer(id: string, ms: number): void {
  clearToastTimer(id);
  if (ms <= 0) return;
  const record: ToastTimerState = { timer: null, remainingMs: ms, startedAt: 0 };
  toastTimers.set(id, record);
  if (toastStackHovered) return;
  record.startedAt = Date.now();
  record.timer = setTimeout(() => {
    toastTimers.delete(id);
    if (visibleToasts().some(entry => entry.id === id)) dismissToast(id);
    else removeToastNow(id);
  }, ms);
}

function setToastStackHovered(hovered: boolean): void {
  if (toastStackHovered === hovered) return;
  toastStackHovered = hovered;
  const now = Date.now();
  for (const [id, record] of Array.from(toastTimers.entries())) {
    if (toastStackHovered) {
      if (!record.timer) continue;
      clearTimeout(record.timer);
      const elapsed = Math.max(0, now - record.startedAt);
      record.remainingMs = Math.max(450, record.remainingMs - elapsed);
      record.timer = null;
      record.startedAt = 0;
    } else if (!record.timer) {
      scheduleToastTimer(id, record.remainingMs);
    }
  }
}

export function dismissToast(id: string): void {
  clearToastTimer(id);
  const existing = toasts().find(item => item.id === id);
  if (!existing || existing.exiting) return;
  const group = existing.options.group;
  if (group) {
    for (const other of toasts()) {
      if (other.id !== id && other.options.group === group) removeToastNow(other.id);
    }
  }
  toasts.update(current =>
    current.map(item => (item.id === id ? { ...item, exiting: true } : item)),
  );
  // Safety net in case the host unmounts or skips animation completion callbacks;
  // normal dismissal removes the toast directly when ToastCard's exit motion settles.
  const exitHandle = setTimeout(() => {
    toastExitTimers.delete(id);
    removeToastNow(id);
  }, TOAST_EXIT_MS + 140);
  toastExitTimers.set(id, exitHandle);
  existing.options.onDismiss?.();
}

export const DEFAULT_TOAST_DURATION_MS = 10_000;

/**
 * Unified bottom-left notification display interface.
 * All notifications default to auto-dismissing after 10 seconds unless explicitly
 * marked `persistent: true`, `dismissible: false`, or `durationMs: 0`.
 */
export function pushToast(options: ToastOptions): string;
export function pushToast(
  message: string,
  tone?: ToastTone,
  durationMs?: number,
): string;
export function pushToast(
  messageOrOptions: string | ToastOptions,
  tone: ToastTone = "neutral",
  durationMs?: number,
): string {
  const options: ToastOptions = typeof messageOrOptions === "string"
    ? { message: messageOrOptions, tone, durationMs }
    : messageOrOptions;
  const message = options.message;
  if (!message) return "";
  const resolvedTone = options.tone ?? "neutral";
  const persistent = options.persistent === true || options.dismissible === false;
  const requestedDuration = options.durationMs;
  const duration = persistent
    ? 0
    : typeof requestedDuration === "number" && Number.isFinite(requestedDuration)
      ? Math.max(0, requestedDuration)
      : DEFAULT_TOAST_DURATION_MS;
  const id = `toast-${++toastSeq}`;
  const entry: InternalToastEntry = { id, message, tone: resolvedTone, options };
  if (duration > 0) {
    const expiring = toasts().filter(item => toastTimers.has(item.id) && !item.exiting);
    for (const old of expiring.slice(0, Math.max(0, expiring.length - 2))) removeToastNow(old.id);
  }
  toasts.update(current => [...current, entry]);
  scheduleToastTimer(id, duration);
  return id;
}

/** Declarative scene-scoped adapter over `pushToast` for live status and state-owned notices. */
export function FloatingNotice(props: FloatingNoticeProps) {
  let id = "";
  effect(() => {
    const message = props.message;
    const tone = props.tone ?? "info";
    const persistent = props.persistent;
    const dismissible = props.dismissible;
    const durationMs = props.durationMs;
    untracked(() => {
      if (id) removeToastNow(id);
      id = message
        ? pushToast({
            message,
            tone,
            persistent,
            dismissible,
            durationMs,
            get title() { return props.title; },
            get icon() { return props.icon; },
            get action() { return props.action; },
            get actionLabel() { return props.actionLabel; },
            get onAction() { return props.onAction; },
            get onDismiss() { return props.onDismiss; },
            get dismissLabel() { return props.dismissLabel; },
            get group() { return props.group; },
            get testID() { return props.testID; },
            get accessibilityLabel() { return props.accessibilityLabel; },
          })
        : "";
    });
  });
  cleanup(() => { if (id) removeToastNow(id); });
  return <></>;
}

function ToastCard(props: ToastHostProps & { entry: InternalToastEntry }) {
  const options = () => props.entry.options;

  const motion = createMotion({
    enter: motionReduced()
      ? {
          keyframes: { opacity: [0, 1] },
          duration: REDUCED_MOTION_FADE_MS,
          easing: MOTION_EASE_STANDARD_BEZIER,
          ignoreReduceMotion: true,
        }
      : {
          keyframes: {
            opacity: [0, 1],
            translateY: [10, 0],
            scale: [0.97, 1],
          },
          duration: MOTION_DURATION.toast,
          easing: MOTION_EASE_STANDARD_BEZIER,
        },
  });

  let exitPlayed = false;
  effect(() => {
    if (props.entry.exiting && !exitPlayed) {
      exitPlayed = true;
      const entryId = props.entry.id;
      void motion.play(
        motionReduced()
          ? {
              keyframes: { opacity: [1, 0] },
              duration: REDUCED_MOTION_FADE_MS,
              easing: MOTION_EASE_STANDARD_BEZIER,
              ignoreReduceMotion: true,
            }
          : {
              keyframes: {
                opacity: [1, 0],
                translateY: [0, 6],
                scale: [1, 0.97],
              },
              duration: TOAST_EXIT_MS,
              easing: MOTION_EASE_STANDARD_BEZIER,
            },
      ).finally(() => {
        removeToastNow(entryId);
      });
    }
  });

  return <ToastSurface testID={options().testID} accessibilityLabel={options().accessibilityLabel ?? props.entry.message}
      title={options().title} message={props.entry.message} tone={props.entry.tone} icon={options().icon}
      compact={props.compact} surfaceColor={props.surfaceColor}
      closeLabel={options().dismissible === false ? undefined : options().dismissLabel ?? `dismiss-${props.entry.id}`}
      onDismiss={() => dismissToast(props.entry.id)} copyLabel={props.copyLabel} copiedLabel={props.copiedLabel} onCopy={props.onCopy}
      style={motion.style} actions={<>
        {options().action}
        <If when={options().onAction && options().actionLabel}>
          {label => <Button label={label()} size="xs" variant="secondary" style={{ alignSelf: "flex-start" }}
            onPress={() => options().onAction?.()} />}
        </If>
      </>} />;
}

// The active overlay owns notification hit testing, including presses outside an anchored picker.
const toastScopes = signal<symbol[]>([]);

export interface ToastHostProps {
  inOverlay?: boolean;
  bottomOffset?: number;
  compact?: boolean;
  copyLabel?: string;
  copiedLabel?: string;
  onCopy?: (text: string) => Promise<boolean>;
  surfaceColor?: string;
}

export function ToastHost(props: ToastHostProps = {}) {
  const hovered = signal(false);
  const owner = props.inOverlay ? Symbol("toast-scope") : undefined;
  const popupOpen = usePopupOpen();
  effect(() => {
    if (!owner || !popupOpen()) return;
    untracked(() => toastScopes.update(current => [...current, owner]));
    return () => untracked(() => toastScopes.update(current => current.filter(scope => scope !== owner)));
  });
  const active = () => toastScopes().at(-1) === owner;
  effect(() => {
    if (!active() || !toasts().length || lifecycle() !== "active") hovered.set(false);
    if (active()) setToastStackHovered(hovered());
  });
  cleanup(() => {
    if (!owner || untracked(toastScopes).length === 0) setToastStackHovered(false);
  });

  return (
    <If when={active() && toasts().length > 0}>
      <OverlayLayer
        accessibilityLabel="toast-host"
        style={
          props.compact
            ? {
                left: space(2) + safeArea().left,
                right: space(2) + safeArea().right,
                bottom: space(3) + safeArea().bottom + (props.bottomOffset ?? 0),
                alignItems: "flex-start",
                pointerEvents: "box-none",
              }
            : {
                left: space(4),
                bottom: space(4) + (props.bottomOffset ?? 0),
                alignItems: "flex-start",
                pointerEvents: "box-none",
              }
        }
      >
        <View
          onMouseEnter={() => hovered.set(true)}
          onMouseLeave={() => hovered.set(false)}
          style={{
            gap: space(2),
            alignItems: "flex-start",
            pointerEvents: "box-none",
          }}
        >
          <Each of={visibleToasts()} key={item => item.id}>
            {item => <ToastCard entry={item()} compact={props.compact} copyLabel={props.copyLabel}
              copiedLabel={props.copiedLabel} onCopy={props.onCopy} surfaceColor={props.surfaceColor} />}
          </Each>
        </View>
      </OverlayLayer>
    </If>
  );
}
