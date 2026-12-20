import { effect, signal } from "nsh";
import { expect, open, test } from "nsh/test";
import type { BackendConnection, BackendEvent, ConnectionState } from "../src/backendConnection";
import {
  backendConnection, installBackendConnection, invokeIncomingDesktop, openHostEventChannel,
  setFleetDeviceContextReader,
} from "../src/bridge";
import { tr, trForLocale } from "../src/i18n";
import {
  disconnectIncomingHostSession, formatRemoteDesktopError, initRemoteDesktopHostIndicator,
  remoteDesktopHostSessions, type RemoteDesktopHostSessionInfo,
} from "../src/remoteDesktopStore";

const incoming: RemoteDesktopHostSessionInfo = {
  sessionId: "rd-a", controllerName: "Phone", startedAtMs: 1, displayName: "Desktop",
  transportMode: "glass_link", routeTier: "direct_lan", privacyScreenActive: false,
};
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const ids = () => remoteDesktopHostSessions().map(row => row.sessionId);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function host(
  read: () => unknown = () => ({ activeSessions: [incoming] }),
  close: () => unknown = () => ({ closed: true }),
) {
  const state = signal<ConnectionState>("connected");
  let sink!: (events: readonly BackendEvent[]) => void;
  let subscriptions = 0;
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const connection: BackendConnection = {
    kind: "native", state, error: () => "", lastSeq: () => null,
    ready: async () => ({ version: "2.0.0", platform: "macos", dataDir: null }),
    fleet: () => ({ protocol: 1, cursorState: {}, deviceId: "local-host" }),
    async invoke(command, args) {
      if (command === "fleet_events") return new Promise(() => {});
      calls.push({ command, args });
      if (command === "remote_desktop_host_status") return read();
      if (command === "remote_desktop_close") return close();
      return { closed: false };
    },
    // Keep the callback for a queued batch racing unsubscribe.
    subscribe(fn) { subscriptions++; sink = fn; return () => { subscriptions--; }; },
  };
  installBackendConnection(connection);
  setFleetDeviceContextReader(() => "other-workspace-device");
  initRemoteDesktopHostIndicator();
  return {
    connection, calls, state, subscriptions: () => subscriptions,
    indicator(seq: number, activeSessions: RemoteDesktopHostSessionInfo[], origin?: string) {
      sink([{ seq, origin, event: "remote-desktop://host-indicator", payload: { activeSessions } }]);
    },
    gap(seq: number, origin?: string) {
      sink([{ seq, event: "backend://events-dropped", payload: { origin } }]);
    },
  };
}

test("a synchronous first listener and the connection handoff share one subscription", () => {
  effect(() => {
    if (backendConnection().kind === "native") openHostEventChannel();
  });
  const first = host();
  expect(first.subscriptions()).toBe(1);
  const second = host();
  expect([first.subscriptions(), second.subscriptions()]).toEqual([0, 1]);
});

test("the host ends its own session even while a workspace on another device is selected", async () => {
  const local = host();
  await settle();
  expect(ids()).toEqual(["rd-a"]);
  await disconnectIncomingHostSession("rd-a");
  expect(local.calls.map(c => c.command)).toEqual(["remote_desktop_host_status", "remote_desktop_close"]);
  expect(local.calls[1]?.args).toEqual({ request: { sessionId: "rd-a", reason: "disconnected_by_host" } });
  expect(ids()).toEqual([]);
});

test("a refused or lost close receipt rereads local state without inventing a disconnect", async () => {
  for (const stillConnected of [true, false]) {
    let first = true;
    const local = host(() => {
      const activeSessions = first || stillConnected ? [incoming] : [];
      first = false;
      return { activeSessions };
    }, () => {
      if (stillConnected) return { closed: false };
      throw new Error("lost acknowledgement");
    });
    await settle();
    await disconnectIncomingHostSession("rd-a");
    expect(local.calls.map(c => c.command)).toEqual([
      "remote_desktop_host_status", "remote_desktop_close", "remote_desktop_host_status",
    ]);
    expect(ids()).toEqual(stillConnected ? ["rd-a"] : []);
  }
});

test("newer host events win over delayed snapshots, duplicate events and other devices", async () => {
  const status = deferred<unknown>();
  const local = host(() => status.promise);
  await settle();
  local.indicator(7, [incoming]);
  status.resolve({ activeSessions: [] });
  await settle();
  expect(ids()).toEqual(["rd-a"]);
  local.indicator(6, []);
  local.indicator(7, []);
  local.indicator(9, [], "another-host");
  expect(ids()).toEqual(["rd-a"]);
  local.indicator(8, []);
  expect(ids()).toEqual([]);
});

test("refreshes incoming sessions after local event gaps and a transport reconnect", async () => {
  let live = true;
  const local = host(() => ({ activeSessions: live ? [incoming] : [] }));
  await settle();
  live = false;
  local.gap(5, "another-host");
  await settle();
  expect(ids()).toEqual(["rd-a"]);
  local.gap(6);
  await settle();
  expect(ids()).toEqual([]);
  local.state.set("reconnecting");
  await settle();
  live = true;
  local.state.set("connected");
  await settle();
  expect(ids()).toEqual(["rd-a"]);
});

test("late events and receipts from a replaced connection cannot hide its successor's indicator", async () => {
  const ack = deferred<unknown>();
  const initial = host(undefined, () => ack.promise);
  await settle();
  const closing = disconnectIncomingHostSession("rd-a");
  const next = host();
  await settle();
  initial.indicator(4, []);
  ack.resolve({ closed: true });
  await closing;
  expect(ids()).toEqual(["rd-a"]);
  expect(next.calls.map(c => c.command)).toEqual(["remote_desktop_host_status"]);
  for (const connection of [initial.connection, { ...next.connection, kind: "mesh" as const },
    { ...next.connection, kind: "websocket" as const }]) {
    if (connection.kind !== "native") installBackendConnection(connection);
    expect(await invokeIncomingDesktop(connection, { sessionId: "rd-a", reason: "disconnected_by_host" })
      .catch(error => error.message)).toBe("viewer_disconnected");
  }
  expect(next.calls.map(c => c.command)).toEqual(["remote_desktop_host_status"]);
});

test("Linux media failures distinguish missing runtime, portal consent and launch failure", () => {
  expect(formatRemoteDesktopError("stream_pipewire_missing")).toContain("libpipewire-0.3-0t64");
  expect(formatRemoteDesktopError("stream_slots_busy")).toBe(tr("remoteDesktop.error.sessionsBusy"));
  expect(formatRemoteDesktopError("screen_share_consent")).toBe(tr("devices.screenAccessPortal"));
  for (const code of ["stream_start_failed", "stream_start_timeout", "stream_pipe_failed",
    "stream_process_exited", "stream_probe_failed", "stream_probe_timeout"]) {
    expect(formatRemoteDesktopError(code)).toBe(tr("remoteDesktop.error.streamStart"));
  }
});

test("the compact host banner expands distinct sessions and ends just the selected one", async () => {
  for (const locale of ["en-US", "zh-CN", "zh-TW"] as const) {
    const width = locale === "zh-CN" ? 900 : 320;
    const app = await open("./fixtures/remoteDesktopHostApp.tsx", {
      width, height: 480, platform: "macos", host: { params: { locale } },
    });
    const list = "id:remote-desktop-incoming-list";
    const watch = "id:remote-desktop-end-watch";
    const control = "id:remote-desktop-end-control";
    const older = "id:remote-desktop-end-legacy";
    await app.waitFor(list);
    expect(app.shows(watch)).toBe(false);
    await app.press(list);
    await app.waitFor(control);
    const banner = app.layout("remote-desktop-host-banner")!;
    expect(banner.x).toBeGreaterThanOrEqual(0);
    expect(banner.x + banner.width).toBeLessThanOrEqual(width);
    for (const button of [watch, control, older]) {
      const rect = app.layout(button)!;
      expect(rect.x + rect.width).toBeLessThanOrEqual(width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(banner.y + banner.height);
    }
    expect(app.texts()).toContain(trForLocale(locale, "remoteDesktop.viewOnly"));
    expect(app.texts()).toContain(trForLocale(locale, "remoteDesktop.controlMode"));
    expect(app.texts()).toContain(trForLocale(locale, "common.connected"));
    await app.press(control);
    await app.waitUntil(() => !app.shows(control));
    expect(app.shows(watch)).toBe(true);
    await app.press(older);
    await app.waitUntil(() => !app.shows(list));
    expect(app.shows(watch)).toBe(true);
    await app.press(watch);
    await app.waitUntil(() => !app.shows("remote-desktop-host-banner"));
  }
});
