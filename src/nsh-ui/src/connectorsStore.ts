// Account-wide IM bot connectors state (Telegram, Feishu, WeChat).
//
// Display-only store backed by the Fleet entry's `fleet_bots` projection,
// per-host `bot_channel_*` commands (routed via `fleet_call` to the owning
// device), `fleet_bot_migrate` (E2E peer handoff), and `fleet_bot_force_unbind`
// (Account Replica tombstone fencing).
//
// Older 2.0 hosts that do not serve `fleet_bots` fall back cleanly to the
// controller-local `remote_connect_*` commands.

import { isCommandUnavailable } from "./hostCommands";
import { signal } from "nsh";
import { invokeCommand, invokeRawCommand, listenEvent } from "./bridge";
import { FLEET_INDEX_CHANGED_EVENT } from "./fleetTypes";
import { tr } from "./i18n";
import {
  REMOTE_CONNECT_DISCLAIMER_KEY,
  agreeRemoteDisclaimer,
  declineRemoteDisclaimer,
  ensureRemoteDisclaimer,
  openRemoteDisclaimer,
  remoteDisclaimerAgreed,
  remoteDisclaimerOpen,
} from "./remoteDisclaimerStore";

export {
  REMOTE_CONNECT_DISCLAIMER_KEY,
  agreeRemoteDisclaimer,
  declineRemoteDisclaimer,
  openRemoteDisclaimer,
  remoteDisclaimerAgreed,
  remoteDisclaimerOpen,
};

export type BotChannelType = "telegram" | "feishu" | "weixin";

export type FleetBotState =
  | "unconnected"
  | "listening"
  | "awaiting_pairing"
  | "stopped"
  | "login_required"
  | "host_offline"
  | "error"
  | "unknown";

export interface FleetBotChannelView {
  botType: string;
  state: FleetBotState;
  source: "none" | "live" | "replica" | "unknown";
  ownerDeviceId?: string;
  ownerDeviceName?: string;
  ownerHostKind?: string;
  ownerOnline: boolean;
  ownerIsClientDevice: boolean;
  ownerSupportsBotsV1: boolean;
  configured: boolean;
  paired: boolean;
  enabled: boolean;
  listenerRunning: boolean;
  loginRequired: boolean;
  chatId?: string;
  botAccountId?: string;
  connectedAt?: number;
  lastError?: string;
  lastRestoreError?: string;
  pairingCode?: string;
  botLink?: string;
  canManage: boolean;
  canMigrate: boolean;
  canForceUnbind: boolean;
}

export interface FleetBotHostCandidate {
  deviceId: string;
  deviceName: string;
  hostKind: string;
  state: string;
  isClientDevice: boolean;
  supportsBotsV1: boolean;
  hostedChannels: string[];
}

export interface FleetBotsState {
  revision: number;
  channels: FleetBotChannelView[];
  hostCandidates: FleetBotHostCandidate[];
  botVerboseMode: boolean;
  anyConnected: boolean;
  legacyUnreportedDevices: string[];
}

export interface ConnectorMethodInfo {
  id: string;
  name: string;
  available: boolean;
  description: string;
}

export interface ConnectorStatus {
  botConnected: string | null;
  botVerboseMode: boolean;
  /** `undefined` when the host does not report it (an older build or remote frontend). */
  remoteControlAllowed?: boolean;
}

export interface WeixinQrState {
  sessionKey: string;
  qrImageUrl: string;
  message: string;
  status: string;
  pairingCode?: string;
  targetDeviceId?: string;
}

export const connectorsSupported = signal<boolean | null>(null);
export const connectorsLoading = signal(false);
export const connectorBusy = signal(false);
export const connectorNotice = signal("");
export const connectorError = signal("");

export const fleetBots = signal<FleetBotsState | null>(null);
export const selectedBotHostId = signal<string>("");

export const connectorStatus = signal<ConnectorStatus | null>(null);
export const connectorMethods = signal<ConnectorMethodInfo[]>([]);

export const telegramToken = signal("");
export const feishuAppId = signal("");
export const feishuAppSecret = signal("");
export const weixinIlinkToken = signal("");
export const weixinBaseUrl = signal("");
export const weixinBotAccountId = signal("");
export const weixinQr = signal<WeixinQrState | null>(null);
/** The number WeChat shows on the phone when the login asks for it (`need_verify_code`). */
export const weixinVerifyCode = signal("");

let loaded = false;
let fleetBotsUnsupported = false;

const legacyFleetBotsRefusal = /unknown|unsupported|not found|not implemented/i;

function readStr(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function readOptStr(record: Record<string, unknown>, keys: string[]): string | undefined {
  const value = readStr(record, keys);
  return value || undefined;
}

function readNum(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function parseBotState(raw: unknown): FleetBotState {
  switch (raw) {
    case "unconnected":
    case "listening":
    case "awaiting_pairing":
    case "stopped":
    case "login_required":
    case "host_offline":
    case "error":
      return raw;
    default:
      return "unknown";
  }
}

function parseBotSource(raw: unknown): "none" | "live" | "replica" | "unknown" {
  switch (raw) {
    case "none":
    case "live":
    case "replica":
      return raw;
    default:
      return "unknown";
  }
}

function parseFleetBots(raw: unknown): FleetBotsState | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.channels)) return null;

  const channels: FleetBotChannelView[] = [];
  for (const item of rec.channels) {
    if (!item || typeof item !== "object") continue;
    const ch = item as Record<string, unknown>;
    const botType = readStr(ch, ["botType", "bot_type"]).toLowerCase();
    if (!botType) continue;
    channels.push({
      botType,
      state: parseBotState(ch.state),
      source: parseBotSource(ch.source),
      ownerDeviceId: readOptStr(ch, ["ownerDeviceId", "owner_device_id"]),
      ownerDeviceName: readOptStr(ch, ["ownerDeviceName", "owner_device_name"]),
      ownerHostKind: readOptStr(ch, ["ownerHostKind", "owner_host_kind"]),
      ownerOnline: ch.ownerOnline === true || ch.owner_online === true,
      ownerIsClientDevice: ch.ownerIsClientDevice === true || ch.owner_is_client_device === true,
      ownerSupportsBotsV1: ch.ownerSupportsBotsV1 === true || ch.owner_supports_bots_v1 === true,
      configured: ch.configured === true,
      paired: ch.paired === true,
      enabled: ch.enabled === true,
      listenerRunning: ch.listenerRunning === true || ch.listener_running === true,
      loginRequired: ch.loginRequired === true || ch.login_required === true,
      chatId: readOptStr(ch, ["chatId", "chat_id"]),
      botAccountId: readOptStr(ch, ["botAccountId", "bot_account_id"]),
      connectedAt: readNum(ch, ["connectedAt", "connected_at"]),
      lastError: readOptStr(ch, ["lastError", "last_error"]),
      lastRestoreError: readOptStr(ch, ["lastRestoreError", "last_restore_error"]),
      pairingCode: readOptStr(ch, ["pairingCode", "pairing_code"]),
      botLink: readOptStr(ch, ["botLink", "bot_link"]),
      canManage: ch.canManage === true || ch.can_manage === true,
      canMigrate: ch.canMigrate === true || ch.can_migrate === true,
      canForceUnbind: ch.canForceUnbind === true || ch.can_force_unbind === true,
    });
  }

  const hostCandidates: FleetBotHostCandidate[] = [];
  if (Array.isArray(rec.hostCandidates)) {
    for (const item of rec.hostCandidates) {
      if (!item || typeof item !== "object") continue;
      const cand = item as Record<string, unknown>;
      const deviceId = readStr(cand, ["deviceId", "device_id"]);
      if (!deviceId) continue;
      hostCandidates.push({
        deviceId,
        deviceName: readStr(cand, ["deviceName", "device_name"]) || deviceId,
        hostKind: readStr(cand, ["hostKind", "host_kind"]) || "desktop",
        state: readStr(cand, ["state"]) || "offline",
        isClientDevice: cand.isClientDevice === true || cand.is_client_device === true,
        supportsBotsV1: cand.supportsBotsV1 === true || cand.supports_bots_v1 === true,
        hostedChannels: Array.isArray(cand.hostedChannels)
          ? cand.hostedChannels.filter((v): v is string => typeof v === "string")
          : [],
      });
    }
  }

  const legacyUnreportedDevices = Array.isArray(rec.legacyUnreportedDevices)
    ? rec.legacyUnreportedDevices.filter((v): v is string => typeof v === "string")
    : [];

  return {
    revision: readNum(rec, ["revision"]) ?? 0,
    channels,
    hostCandidates,
    botVerboseMode: rec.botVerboseMode === true || rec.bot_verbose_mode === true,
    anyConnected: rec.anyConnected === true || rec.any_connected === true,
    legacyUnreportedDevices,
  };
}

function parseStatus(raw: Record<string, unknown>): ConnectorStatus {
  const botConnectedRaw = raw.bot_connected ?? raw.botConnected;
  return {
    botConnected: typeof botConnectedRaw === "string" && botConnectedRaw ? botConnectedRaw : null,
    botVerboseMode: raw.bot_verbose_mode === true || raw.botVerboseMode === true,
    remoteControlAllowed:
      typeof raw.remote_control_allowed === "boolean"
        ? raw.remote_control_allowed
        : typeof raw.remoteControlAllowed === "boolean"
          ? raw.remoteControlAllowed
          : undefined,
  };
}

function parseMethods(raw: unknown): ConnectorMethodInfo[] {
  if (!Array.isArray(raw)) return [];
  const rows: ConnectorMethodInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = readStr(rec, ["id"]);
    if (!id) continue;
    rows.push({
      id,
      name: readStr(rec, ["name"]) || id,
      available: rec.available !== false,
      description: readStr(rec, ["description"]),
    });
  }
  return rows;
}

export function onlineBotHostCandidates(): FleetBotHostCandidate[] {
  const state = fleetBots();
  if (!state) return [];
  return state.hostCandidates.filter(c => c.state === "online" && c.supportsBotsV1);
}

export function defaultBotHostId(): string {
  return onlineBotHostCandidates()[0]?.deviceId ?? "";
}

function syncSelectedBotHost(state: FleetBotsState): void {
  const ready = state.hostCandidates.filter(c => c.state === "online" && c.supportsBotsV1);
  const current = selectedBotHostId();
  if (current && ready.some(c => c.deviceId === current)) return;
  selectedBotHostId.set(ready[0]?.deviceId ?? "");
}

function channelDisplayName(botType: string): string {
  switch (botType.toLowerCase()) {
    case "telegram":
      return tr("devices.telegram");
    case "feishu":
      return tr("devices.feishu");
    case "weixin":
      return tr("devices.wechat");
    default:
      return botType;
  }
}

let fleetBotWatchers = 0;
let stopFleetBotListener: (() => void) | null = null;

/**
 * Ref-counted lease on `fleet://index-changed` bot refreshes so closing the
 * Settings › Devices page stops background `fleet_bots` RPCs.
 */
export function holdFleetBotsWatch(): () => void {
  fleetBotWatchers += 1;
  if (fleetBotWatchers === 1 && !stopFleetBotListener) {
    stopFleetBotListener = listenEvent(FLEET_INDEX_CHANGED_EVENT, () => {
      if (!fleetBotsUnsupported) {
        void refreshFleetBots();
      }
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    fleetBotWatchers = Math.max(0, fleetBotWatchers - 1);
    if (fleetBotWatchers === 0 && stopFleetBotListener) {
      stopFleetBotListener();
      stopFleetBotListener = null;
    }
  };
}

export function ensureConnectors(): void {
  if (loaded) return;
  loaded = true;
  void loadConnectors();
}

export const remoteControlSaving = signal(false);

/**
 * Whether other devices may control this one (`remote_connect_set_allowed`).
 * Off makes this device read as offline to the others; it can still drive them.
 */
export async function setRemoteControlAllowed(allowed: boolean): Promise<void> {
  if (remoteControlSaving()) return;
  remoteControlSaving.set(true);
  connectorError.set("");
  try {
    await invokeCommand<unknown>("remote_connect_set_allowed", { allowed });
    await refreshConnectorStatus();
  } catch (error) {
    connectorError.set(
      `${tr("devices.remoteControlFailed")}: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    remoteControlSaving.set(false);
  }
}

export async function refreshFleetBots(): Promise<boolean> {
  try {
    const raw = await invokeCommand<unknown>("fleet_bots", {});
    const parsed = parseFleetBots(raw);
    if (!parsed) return false;
    fleetBotsUnsupported = false;
    fleetBots.set(parsed);
    connectorsSupported.set(true);
    syncSelectedBotHost(parsed);
    return true;
  } catch (error) {
    if (isCommandUnavailable(error, "fleet_bots", legacyFleetBotsRefusal)) {
      fleetBotsUnsupported = true;
    }
    return false;
  }
}

export async function refreshConnectorStatus(): Promise<void> {
  const updatedFleet = fleetBots() !== null ? await refreshFleetBots() : false;
  try {
    const rawStatus = await invokeRawCommand<Record<string, unknown>>("remote_connect_status", {});
    if (!rawStatus || typeof rawStatus !== "object") {
      if (!updatedFleet) {
        connectorsSupported.set(false);
        connectorStatus.set(null);
      }
      return;
    }
    const parsed = parseStatus(rawStatus);
    connectorStatus.set(parsed);
    if (!updatedFleet) {
      connectorsSupported.set(true);
    }
  } catch {
    // Keep existing error/support state untouched if status refresh fails after support was confirmed.
  }
}

export async function loadConnectors(): Promise<void> {
  if (connectorsLoading()) return;
  connectorsLoading.set(true);
  connectorError.set("");
  try {
    const [fleetRes, statusRes] = await Promise.allSettled([
      invokeCommand<unknown>("fleet_bots", {}),
      invokeRawCommand<Record<string, unknown>>("remote_connect_status", {}),
    ]);

    const parsedStatus =
      statusRes.status === "fulfilled" && statusRes.value && typeof statusRes.value === "object"
        ? parseStatus(statusRes.value)
        : null;
    if (parsedStatus) {
      connectorStatus.set(parsedStatus);
    }

    const parsedFleet = fleetRes.status === "fulfilled" ? parseFleetBots(fleetRes.value) : null;
    if (parsedFleet) {
      fleetBotsUnsupported = false;
      fleetBots.set(parsedFleet);
      connectorsSupported.set(true);
      syncSelectedBotHost(parsedFleet);
      return;
    }
    if (fleetRes.status === "rejected" && isCommandUnavailable(fleetRes.reason, "fleet_bots", legacyFleetBotsRefusal)) {
      fleetBotsUnsupported = true;
    }

    // Fallback for older 2.0 hosts that do not expose `fleet_bots` yet.
    fleetBots.set(null);
    if (!parsedStatus) {
      connectorsSupported.set(false);
      connectorStatus.set(null);
      return;
    }

    connectorsSupported.set(true);
    const [methodsRes, formRes] = await Promise.allSettled([
      invokeRawCommand<Array<Record<string, unknown>>>("remote_connect_get_methods", {}),
      invokeRawCommand<Record<string, unknown>>("remote_connect_get_form_state", {}),
    ]);

    if (methodsRes.status === "fulfilled") {
      connectorMethods.set(parseMethods(methodsRes.value));
    }
    if (formRes.status === "fulfilled" && formRes.value && typeof formRes.value === "object") {
      const form = formRes.value;
      telegramToken.set(readStr(form, ["telegram_bot_token"]));
      feishuAppId.set(readStr(form, ["feishu_app_id"]));
      feishuAppSecret.set(readStr(form, ["feishu_app_secret"]));
      weixinIlinkToken.set(readStr(form, ["weixin_ilink_token"]));
      weixinBaseUrl.set(readStr(form, ["weixin_base_url"]));
      weixinBotAccountId.set(readStr(form, ["weixin_bot_account_id"]));
    }
  } finally {
    connectorsLoading.set(false);
  }
}

async function saveFormState(): Promise<void> {
  await invokeCommand<unknown>("remote_connect_set_form_state", {
    telegram_bot_token: telegramToken().trim(),
    feishu_app_id: feishuAppId().trim(),
    feishu_app_secret: feishuAppSecret().trim(),
    ...(weixinIlinkToken().trim() ? { weixin_ilink_token: weixinIlinkToken().trim() } : {}),
    ...(weixinBaseUrl().trim() ? { weixin_base_url: weixinBaseUrl().trim() } : {}),
    ...(weixinBotAccountId().trim() ? { weixin_bot_account_id: weixinBotAccountId().trim() } : {}),
  });
}

function resolveTargetHost(overrideDeviceId?: string): string {
  const chosen = (overrideDeviceId ?? selectedBotHostId()).trim();
  return chosen || defaultBotHostId();
}

export async function saveAndConnectTelegram(targetDeviceId?: string): Promise<void> {
  if (!(await ensureRemoteDisclaimer(() => saveAndConnectTelegram(targetDeviceId)))) return;
  const token = telegramToken().trim();
  if (!token) {
    connectorError.set(tr("devices.store.telegramTokenFirst"));
    return;
  }
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    if (fleetBots() !== null) {
      const target = resolveTargetHost(targetDeviceId);
      if (!target) {
        connectorError.set(tr("devices.botHostNoneOnline"));
        return;
      }
      const res = await invokeCommand<Record<string, unknown>>(
        "bot_channel_connect",
        { botType: "telegram", botToken: token },
        { target },
      );
      telegramToken.set("");
      await refreshFleetBots();
      const pairingCode = readOptStr(res ?? {}, ["pairingCode", "pairing_code"]);
      connectorNotice.set(
        pairingCode
          ? tr("devices.botPairingCodeNotice", { code: pairingCode })
          : tr("devices.store.telegramConnected"),
      );
      return;
    }

    await saveFormState();
    await invokeCommand<unknown>("remote_connect_configure_bot", {
      bot_type: "telegram",
      app_id: null,
      app_secret: null,
      bot_token: token,
      weixin_ilink_token: null,
      weixin_base_url: null,
      weixin_bot_account_id: null,
    });
    await invokeCommand<Record<string, unknown>>("remote_connect_start", { method: "bot_telegram" });
    await refreshConnectorStatus();
    connectorNotice.set(tr("devices.store.telegramConnected"));
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
  } finally {
    connectorBusy.set(false);
  }
}

export async function saveAndConnectFeishu(targetDeviceId?: string): Promise<void> {
  if (!(await ensureRemoteDisclaimer(() => saveAndConnectFeishu(targetDeviceId)))) return;
  const appId = feishuAppId().trim();
  const appSecret = feishuAppSecret().trim();
  if (!appId || !appSecret) {
    connectorError.set(tr("devices.store.feishuFieldsFirst"));
    return;
  }
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    if (fleetBots() !== null) {
      const target = resolveTargetHost(targetDeviceId);
      if (!target) {
        connectorError.set(tr("devices.botHostNoneOnline"));
        return;
      }
      const res = await invokeCommand<Record<string, unknown>>(
        "bot_channel_connect",
        { botType: "feishu", appId, appSecret },
        { target },
      );
      feishuAppId.set("");
      feishuAppSecret.set("");
      await refreshFleetBots();
      const pairingCode = readOptStr(res ?? {}, ["pairingCode", "pairing_code"]);
      connectorNotice.set(
        pairingCode
          ? tr("devices.botPairingCodeNotice", { code: pairingCode })
          : tr("devices.store.feishuConnected"),
      );
      return;
    }

    await saveFormState();
    await invokeCommand<unknown>("remote_connect_configure_bot", {
      bot_type: "feishu",
      app_id: appId,
      app_secret: appSecret,
      bot_token: null,
      weixin_ilink_token: null,
      weixin_base_url: null,
      weixin_bot_account_id: null,
    });
    await invokeCommand<Record<string, unknown>>("remote_connect_start", { method: "bot_feishu" });
    await refreshConnectorStatus();
    connectorNotice.set(tr("devices.store.feishuConnected"));
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
  } finally {
    connectorBusy.set(false);
  }
}

export async function stopBotConnector(): Promise<void> {
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    await invokeRawCommand<unknown>("remote_connect_stop_bot", {});
    await refreshConnectorStatus();
    connectorNotice.set(tr("devices.store.botStopped"));
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
  } finally {
    connectorBusy.set(false);
  }
}

export async function pauseBotChannel(botType: string, ownerDeviceId: string): Promise<void> {
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    await invokeCommand<unknown>("bot_channel_stop", { botType }, { target: ownerDeviceId });
    await refreshFleetBots();
    connectorNotice.set(tr("devices.botPausedToast", { channel: channelDisplayName(botType) }));
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
  } finally {
    connectorBusy.set(false);
  }
}

export async function resumeBotChannel(botType: string, ownerDeviceId: string): Promise<void> {
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    await invokeCommand<unknown>("bot_channel_start", { botType }, { target: ownerDeviceId });
    await refreshFleetBots();
    connectorNotice.set(tr("devices.botResumedToast", { channel: channelDisplayName(botType) }));
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
  } finally {
    connectorBusy.set(false);
  }
}

export async function unbindBotChannel(botType: string, ownerDeviceId: string): Promise<boolean> {
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    await invokeCommand<unknown>("bot_channel_unbind", { botType }, { target: ownerDeviceId });
    await refreshFleetBots();
    connectorNotice.set(tr("devices.botUnboundToast", { channel: channelDisplayName(botType) }));
    return true;
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    connectorBusy.set(false);
  }
}

export async function forceUnbindBotChannel(botType: string): Promise<boolean> {
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    await invokeCommand<unknown>("fleet_bot_force_unbind", { botType });
    await refreshFleetBots();
    connectorNotice.set(tr("devices.botUnboundToast", { channel: channelDisplayName(botType) }));
    return true;
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    connectorBusy.set(false);
  }
}

export async function migrateBotChannel(
  botType: string,
  fromDeviceId: string,
  toDeviceId: string,
  toDeviceName: string,
): Promise<boolean> {
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    await invokeCommand<unknown>("fleet_bot_migrate", {
      botType,
      fromDeviceId,
      toDeviceId,
    });
    await refreshFleetBots();
    connectorNotice.set(
      tr("devices.botMigratedToast", {
        channel: channelDisplayName(botType),
        device: toDeviceName,
      }),
    );
    return true;
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    connectorBusy.set(false);
  }
}

export async function startWeixinQr(targetDeviceId?: string): Promise<void> {
  if (!(await ensureRemoteDisclaimer(() => startWeixinQr(targetDeviceId)))) return;
  connectorBusy.set(true);
  connectorError.set("");
  connectorNotice.set("");
  try {
    if (fleetBots() !== null) {
      const target = resolveTargetHost(targetDeviceId);
      if (!target) {
        connectorError.set(tr("devices.botHostNoneOnline"));
        return;
      }
      const res = await invokeCommand<Record<string, unknown>>(
        "bot_channel_weixin_qr_start",
        {},
        { target },
      );
      const sessionKey = readStr(res ?? {}, ["sessionKey", "session_key"]);
      const qrImageUrl = readStr(res ?? {}, ["qrImageUrl", "qr_image_url"]);
      const message = readStr(res ?? {}, ["message"]);
      weixinVerifyCode.set("");
      weixinQr.set({
        sessionKey,
        qrImageUrl,
        message,
        status: "wait",
        targetDeviceId: target,
      });
      return;
    }

    const res = await invokeCommand<Record<string, unknown>>("remote_connect_weixin_qr_start", {
      base_url: null,
      existing_ilink_token: null,
      existing_bot_account_id: null,
    });
    const sessionKey = readStr(res ?? {}, ["session_key", "sessionKey"]);
    const qrImageUrl = readStr(res ?? {}, ["qr_image_url", "qrImageUrl"]);
    const message = readStr(res ?? {}, ["message"]);
    weixinVerifyCode.set("");
    weixinQr.set({ sessionKey, qrImageUrl, message, status: "wait" });
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
  } finally {
    connectorBusy.set(false);
  }
}

export async function pollWeixinQr(): Promise<void> {
  const qr = weixinQr();
  if (!qr?.sessionKey) return;
  connectorBusy.set(true);
  connectorError.set("");
  try {
    // A code typed for `need_verify_code` travels with the next poll only.
    const verifyCode = qr.status === "need_verify_code" ? weixinVerifyCode().trim() || null : null;

    if (fleetBots() !== null && qr.targetDeviceId) {
      const res = await invokeCommand<Record<string, unknown>>(
        "bot_channel_weixin_qr_poll",
        {
          sessionKey: qr.sessionKey,
          verifyCode,
        },
        { target: qr.targetDeviceId },
      );
      if (verifyCode) weixinVerifyCode.set("");
      const status = readStr(res ?? {}, ["status"]) || "wait";
      const message = readStr(res ?? {}, ["message"]);
      const nextUrl = readStr(res ?? {}, ["qrImageUrl", "qr_image_url"]) || qr.qrImageUrl;
      const pairingCode = readOptStr(res ?? {}, ["pairingCode", "pairing_code"]);
      weixinQr.set({
        sessionKey: qr.sessionKey,
        qrImageUrl: nextUrl,
        message,
        status,
        pairingCode,
        targetDeviceId: qr.targetDeviceId,
      });
      if (status === "confirmed") {
        await refreshFleetBots();
        connectorNotice.set(
          pairingCode
            ? tr("devices.botPairingCodeNotice", { code: pairingCode })
            : tr("devices.store.weixinConnected"),
        );
      }
      return;
    }

    const res = await invokeCommand<Record<string, unknown>>("remote_connect_weixin_qr_poll", {
      session_key: qr.sessionKey,
      base_url: weixinBaseUrl().trim() || null,
      verify_code: verifyCode,
    });
    if (verifyCode) weixinVerifyCode.set("");
    const status = readStr(res ?? {}, ["status"]) || "wait";
    const message = readStr(res ?? {}, ["message"]);
    const nextUrl = readStr(res ?? {}, ["qr_image_url", "qrImageUrl"]) || qr.qrImageUrl;
    const ilinkToken = readStr(res ?? {}, ["ilink_token", "ilinkToken"]);
    const botAccountId = readStr(res ?? {}, ["bot_account_id", "botAccountId"]);
    const baseUrl = readStr(res ?? {}, ["base_url", "baseUrl"]);
    weixinQr.set({ sessionKey: qr.sessionKey, qrImageUrl: nextUrl, message, status });
    if (status === "confirmed" && ilinkToken) {
      weixinIlinkToken.set(ilinkToken);
      if (baseUrl) weixinBaseUrl.set(baseUrl);
      if (botAccountId) weixinBotAccountId.set(botAccountId);
      await saveFormState();
      await invokeCommand<unknown>("remote_connect_configure_bot", {
        bot_type: "weixin",
        app_id: null,
        app_secret: null,
        bot_token: null,
        weixin_ilink_token: ilinkToken,
        weixin_base_url: baseUrl || null,
        weixin_bot_account_id: botAccountId || null,
      });
      await invokeCommand<Record<string, unknown>>("remote_connect_start", { method: "bot_weixin" });
      await refreshConnectorStatus();
      connectorNotice.set(tr("devices.store.weixinConnected"));
    }
  } catch (error) {
    connectorError.set(error instanceof Error ? error.message : String(error));
  } finally {
    connectorBusy.set(false);
  }
}
