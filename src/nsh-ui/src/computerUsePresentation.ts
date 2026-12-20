import { tr, type MessageKey } from "./i18n";
import { formatCount } from "./format";
import { toolInputRecord } from "./toolPresentation";

const actions: Record<string, MessageKey> = {
  start_control: "computerUse.start", stop_control: "computerUse.stop", control_status: "computerUse.status",
  list_windows: "computerUse.windows", list_apps: "computerUse.apps", list_displays: "computerUse.displays",
  get_app_state: "computerUse.observe", build_interactive_view: "computerUse.observe", build_visual_mark_view: "computerUse.observe",
  describe_screen: "computerUse.observe", get_app_shortcuts: "computerUse.shortcuts", screenshot: "computerUse.capture",
  activate_app: "computerUse.activate", open_app: "computerUse.open", app_batch: "computerUse.batch",
  click: "computerUse.click", click_target: "computerUse.click", click_element: "computerUse.click",
  visual_click: "computerUse.click", interactive_click: "computerUse.click", app_click: "computerUse.click",
  key_chord: "computerUse.keys", app_key_chord: "computerUse.keys", paste: "computerUse.paste",
  type_text: "computerUse.type", app_type_text: "computerUse.type", interactive_type_text: "computerUse.type",
  scroll: "computerUse.scroll", interactive_scroll: "computerUse.scroll", app_scroll: "computerUse.scroll",
  mouse_move: "computerUse.move", move_to_text: "computerUse.move", move_to_target: "computerUse.move",
  pointer_move_rel: "computerUse.move", drag: "computerUse.drag", app_drag: "computerUse.drag",
  wait: "computerUse.wait", app_wait_for: "computerUse.wait", locate: "computerUse.locate",
  clipboard_get: "computerUse.readClipboard", clipboard_set: "computerUse.writeClipboard",
};

export function computerActionLabel(action: unknown): string {
  return tr(typeof action === "string" && Object.hasOwn(actions, action) ? actions[action] : "computerUse.control");
}

/** A PID-only selector is common. Prefer the title of this action's actual observation. */
export function computerWindowLabel(input: Record<string, unknown>, result?: unknown): string {
  const state = toolInputRecord(toolInputRecord(result).app_state);
  const app = toolInputRecord(input.app);
  for (const value of [state.window_title, toolInputRecord(state.app).name, app.name, input.app_name, app.bundle_id]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Keep typed text and clipboard contents out of the collapsed transcript. */
export function computerActionTarget(input: Record<string, unknown>, result?: unknown): string {
  const name = computerWindowLabel(input, result);
  const chord = input.keys ?? input.key;
  const keys = (Array.isArray(chord) ? chord.filter(key => typeof key === "string").join(" + ") :
    typeof chord === "string" ? chord : "").toUpperCase();
  const other = typeof input.action === "string" && !Object.hasOwn(actions, input.action) ? input.action : "";
  return [keys || other, name].filter(Boolean).join(" · ");
}

export function computerReceiptLabel(result: Record<string, unknown>): string {
  if (result.action_status === "failed") return tr("state.failed");
  if (result.status === "cancelled") return tr("chat.tool.cancelled");
  if (result.action === "app_batch" && typeof result.completed_steps === "number" && typeof result.requested_steps === "number") {
    return tr("computerUse.progress", { done: formatCount(result.completed_steps), total: formatCount(result.requested_steps) });
  }
  return result.status === "submitted" ? tr("computerUse.submitted") : "";
}
