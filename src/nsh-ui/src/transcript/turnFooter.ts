import { cleanup, effect, signal } from "nsh";
import { getConfig } from "../api";
import { backendConnection, listenEvent } from "../bridge";

export const TURN_FOOTER_PATH = "app.flow_chat.turn_footer";

export interface TurnFooterPreferences {
  model: boolean;
  duration: boolean;
  token_usage: boolean;
  ttft: boolean;
  output_rate: boolean;
}

// An unresolved read must not briefly reveal fields the user has hidden.
// Null is the legacy layout for hosts without this preference.
export type TurnFooterReader = () => TurnFooterPreferences | null | undefined;

const readers = new Set<(device: string | null) => void>();

/** Settings can stay open alongside a transcript. Refresh only the owner of the saved leaf. */
export function refreshTurnFooter(device: string | null): void {
  for (const read of readers) read(device);
}

/** One read per pane, shared by all virtualized turns, including split and side questions. */
export function useTurnFooterPreferences(deviceId: () => string): TurnFooterReader {
  const preferences = signal<TurnFooterPreferences | null | undefined>(undefined);
  effect(() => {
    const device = deviceId();
    backendConnection();
    let revision = 0;
    preferences.set(undefined);
    const reload = (origin: string | null) => {
      if (origin && device && origin !== device) return;
      const read = ++revision;
      void getConfig(TURN_FOOTER_PATH, true, { target: device }).then(value => {
        if (read !== revision) return;
        preferences.set(value && typeof value === "object" ? value as TurnFooterPreferences : null);
      }).catch(() => {
        // Preserve the last successful read if a refresh fails.
        if (read === revision && preferences() === undefined) preferences.set(null);
      });
    };
    reload(device);
    readers.add(reload);
    const stopSync = listenEvent<{ keys?: string[] }>("account://settings-applied", (change, meta) => {
      const keys = change?.keys;
      if (!keys?.length || keys.some(key => key.startsWith(TURN_FOOTER_PATH + ".") ||
        key === TURN_FOOTER_PATH || TURN_FOOTER_PATH.startsWith(key + "."))) reload(meta.origin);
    });
    const stopControl = listenEvent<{ optionId?: string }>("agentic://openbitfun-control-applied", (change, meta) => {
      if (change?.optionId?.startsWith("turn-footer-")) reload(meta.origin);
    });
    cleanup(() => {
      ++revision;
      readers.delete(reload);
      stopSync();
      stopControl();
    });
  });
  return preferences;
}
