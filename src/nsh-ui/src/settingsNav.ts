// Lazy navigation bridge into `SettingsScene.tsx` so callers (`App.tsx`,
// `SessionsScene.tsx`, `ReviewQueue.tsx`) never pull the 438 KB settings scene
// into the initial startup bundle.

import { signal } from "nsh";
import type { SettingsPageId } from "./settingsStore";

export type SettingsSceneModule = typeof import("./scenes/SettingsScene");

export const settingsModule = signal<SettingsSceneModule | null>(null);
let inFlight: Promise<SettingsSceneModule | null> | null = null;

export function ensureSettingsModule(): Promise<SettingsSceneModule | null> {
  const ready = settingsModule();
  if (ready) return Promise.resolve(ready);
  if (!inFlight) {
    inFlight = import("./scenes/SettingsScene")
      .then(mod => {
        settingsModule.set(mod);
        return mod;
      })
      .catch(error => {
        inFlight = null;
        console.error("Failed to load SettingsScene chunk:", error);
        return null;
      });
  }
  return inFlight;
}

export function openSettingsPage(requested: SettingsPageId, requestedAnchor?: string, clearSearch = false): void {
  const ready = settingsModule();
  if (ready) {
    ready.requestSettingsPage(requested, requestedAnchor, clearSearch);
    return;
  }
  void ensureSettingsModule().then(mod => mod?.requestSettingsPage(requested, requestedAnchor, clearSearch));
}

export function openDeviceSettings(pageId: SettingsPageId, deviceId?: string, anchor?: string): void {
  const ready = settingsModule();
  if (ready) {
    ready.openDeviceSettings(pageId, deviceId, anchor);
    return;
  }
  void ensureSettingsModule().then(mod => mod?.openDeviceSettings(pageId, deviceId, anchor));
}

/** Active subpage title when mobile Settings has drilled down from its index list. */
export function settingsCompactSubpageTitle(): string | null {
  return settingsModule()?.compactSubpageTitle() ?? null;
}

/** Pops from a mobile Settings subpage back to the Settings index list; returns true if handled. */
export function popSettingsCompactSubpage(): boolean {
  return settingsModule()?.popSettingsCompactPage() ?? false;
}
