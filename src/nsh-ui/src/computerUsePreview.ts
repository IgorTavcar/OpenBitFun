// One mounted observer per visible Computer Use turn. No capture is initiated
// here: the backend only publishes frames it already observed for this owner.
import { batch, cleanup, computed, effect, lifecycle, signal, untracked } from "nsh";
import { backendConnection, connectionState, entryDeviceId, fleetActive, invokeCommand, transport } from "./bridge";
import { fleetDeviceById } from "./fleetStore";
import { localizeHostError, tr } from "./i18n";

export interface ControlStatus {
  supported: boolean;
  owner?: string | null;
  generation: number;
  target?: string | null;
  target_revision?: number;
  preview_revision?: number;
  sequence: number;
  state: string;
  mode: string;
  action?: string | null;
  pointer?: { x: number; y: number; click: boolean } | null;
  sharing?: { target_label?: string | null } | null;
  capabilities?: string[];
}

export interface PreviewFrame {
  generation: number;
  target: string;
  target_revision?: number;
  preview_revision?: number;
  width: number;
  height: number;
  origin_x: number;
  origin_y: number;
  span_width: number;
  span_height: number;
  image_base64: string;
  mime_type: string;
}

function scoped(frame: PreviewFrame, status: ControlStatus): boolean {
  return frame.generation === status.generation && frame.target === status.target &&
    frame.target_revision === status.target_revision;
}

export function observeComputerUse(session: () => string, device: () => string) {
  const status = signal<ControlStatus | null>(null);
  const frame = signal<PreviewFrame | null>(null);
  const held = signal(false);
  const expanded = signal(true);
  const stopping = signal(false);
  const notice = signal("");
  const refresh = signal(0);
  const visible = computed(() => lifecycle() !== "background");
  const canMonitor = computed(() => !fleetActive() ||
    (transport() === "native" && entryDeviceId() === device()) ||
    Boolean(device() && fleetDeviceById(device())?.hostCapabilities?.includes("computer_use_sharing_v1")));
  let epoch = 0;
  let readOnExpand = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function invalidate() {
    ++epoch;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  cleanup(invalidate);
  effect(() => {
    const owner = session();
    const target = device();
    const connection = backendConnection();
    // Foreground input activates the target window and can leave the visible
    // controller inactive. Keep its Stop button available in that state.
    const ready = canMonitor() && (!fleetActive() || !!target) && connectionState() === "connected" && visible();
    refresh();
    invalidate();
    batch(() => {
      status.set(null);
      frame.set(null);
      stopping.set(false);
      notice.set("");
    });
    if (!ready || !owner) return;
    const token = epoch;
    const current = () => token === epoch && backendConnection() === connection;
    const route = { target };
    let previous: ControlStatus | undefined;
    readOnExpand = true;
    const poll = async () => {
      if (!current()) return;
      const wait = previous && ["idle", "stopped"].includes(previous.state) &&
        previous.capabilities?.includes("control-status-wait-v1")
        ? { generation: previous.generation, state: previous.state } : undefined;
      try {
        const next = await invokeCommand<ControlStatus>("computer_use_control_status", wait, route);
        if (!current()) return;
        if (!next?.supported || !next.capabilities?.includes("control-session-v1")) {
          status.set(null);
          frame.set(null);
          notice.set(tr("computerUse.unavailable"));
          return;
        }
        if (next.owner !== owner || next.state !== "active") {
          status.set(null);
          frame.set(null);
          readOnExpand = true;
        } else {
          const last = frame();
          // Input invalidates the host's current observation before the next
          // capture. Keep the last screenshot only within this exact binding.
          if (last && !scoped(last, next)) frame.set(null);
          if (next.preview_revision === 0) held.set(true);
          status.set(next);
          // New hosts publish a revision. Older hosts get one read per action
          // transition, including completion of a slow capture.
          const changed = next.preview_revision !== undefined
            ? held() || next.preview_revision !== frame()?.preview_revision
            : next.sequence !== previous?.sequence || next.action !== previous?.action ||
              next.generation !== previous?.generation || next.target !== previous?.target ||
              next.target_revision !== previous?.target_revision;
          if (expanded() && next.target && next.preview_revision !== 0 && (readOnExpand || changed)) {
            readOnExpand = false;
            const image = await invokeCommand<PreviewFrame | null>("computer_use_control_preview",
              { generation: next.generation }, route);
            if (!current()) return;
            if (expanded() && image && scoped(image, next) &&
                (next.preview_revision === undefined || (image.preview_revision ?? 0) >= next.preview_revision) &&
                image.mime_type === "image/jpeg" &&
                image.width > 0 && image.height > 0 && image.image_base64) {
              batch(() => {
                frame.set(image);
                held.set(false);
              });
            } else if (image && !scoped(image, next)) {
              frame.set(null);
            } else {
              held.set(true);
            }
          }
        }
        previous = next;
      } catch (error) {
        if (!current()) return;
        frame.set(null);
        notice.set(localizeHostError(error instanceof Error ? error.message : String(error)));
        return;
      }
      if (current()) timer = setTimeout(() => void poll(), status() && expanded() ? 450 : 1000);
    };
    untracked(() => void poll());
  });

  async function stop() {
    const active = status();
    if (!active || stopping() || active.owner !== session()) return;
    invalidate();
    const ticket = epoch;
    stopping.set(true);
    frame.set(null);
    try {
      const stopped = await invokeCommand<ControlStatus>("computer_use_control_stop",
        { generation: active.generation }, { target: device() });
      if (ticket !== epoch) return;
      if (stopped.state !== "stopped") throw new Error(tr("computerUse.stopFailed"));
      status.set(null);
      notice.set("");
      refresh.update(n => n + 1);
    } catch (error) {
      if (ticket === epoch) notice.set(localizeHostError(error instanceof Error ? error.message : String(error)));
    } finally {
      if (ticket === epoch) stopping.set(false);
    }
  }

  return { status, frame, held, stopping, notice, expanded, stop,
    retry: () => refresh.update(n => n + 1),
    toggle: () => {
      expanded.set(!expanded());
      if (!expanded()) {
        readOnExpand = true;
        frame.set(null);
      }
    },
  };
}
